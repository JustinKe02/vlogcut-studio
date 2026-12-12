"""
Offline video scene detection (hard cuts, fade-in/out, gradual dissolves,
min-shot merging, max-shot soft subdivision) plus segment split/merge utilities.

- Zero external pip dependencies beyond numpy + existing backend modules
  (optionally accelerates via PySceneDetect if installed).
- Stream low-res RGB at 2fps across the entire clip, retaining only compact
  features and using a verified time-aligned proxy when available.
- Exposure-invariant chromaticity + z-normalized spatial grid deltas prevent
  false cuts on gentle global exposure shifts.
"""
from __future__ import annotations

import math
import os
import subprocess
import uuid
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Callable, List, Optional, Tuple

import numpy as np

from config import FFMPEG_BIN
from inspection_schemas import (
    MediaAssetInspectionMeta,
    ReviewStatus,
    SceneSegment,
    sec_to_us,
    us_to_sec,
)
from models import MediaAsset
from services.tasks import TaskCancelledError

from .analysis_source import resolve_analysis_source
from .probe import probe_asset_extended

_DECODE_W = 160
_DECODE_H = 90
_HIST_BINS = 16
_REVIEW_PRIORITY = {"KEEP": 3, "MAYBE": 2, "UNREVIEWED": 1, "REJECT": 0}


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _new_segment_id() -> str:
    return f"seg_{uuid.uuid4().hex[:12]}"


def _parse_time_base(time_base: str) -> Tuple[float, float]:
    if time_base and "/" in time_base:
        parts = time_base.split("/", 1)
        try:
            num, den = float(parts[0]), float(parts[1])
            if num > 0 and den > 0:
                return num, den
        except (ValueError, TypeError):
            pass
    return 1.0, 1_000_000.0


def _sec_to_pts(sec: float, time_base: str, start_pts: int) -> int:
    num, den = _parse_time_base(time_base)
    return int(start_pts) + int(round(max(0.0, sec) * den / num))


@dataclass
class _FrameFeature:
    t: float
    rgb_hist: np.ndarray      # (48,) float32 L1-normalized
    chroma_hist: np.ndarray   # (32,) float32 L1-normalized (r, g chromaticity)
    luma_grid: np.ndarray     # (9, 16) float32 z-normalized spatial luma
    chroma_grid: np.ndarray   # (9, 16, 2) float32 spatial (r, g) chromaticity
    mean_y: float
    std_y: float
    p90_y: float


def _extract_frame_feature(rgb_u8: np.ndarray, t: float) -> _FrameFeature:
    arr = rgb_u8.astype(np.float32) * (1.0 / 255.0)  # (90, 160, 3)
    r = arr[:, :, 0]
    g = arr[:, :, 1]
    b = arr[:, :, 2]

    # BT.601 luminance
    y = 0.299 * r + 0.587 * g + 0.114 * b
    mean_y = float(np.mean(y))
    std_y = float(np.std(y))
    p90_y = float(np.percentile(y, 90))

    # Exposure-invariant (r, g) chromaticity with dark stabilizer
    denom = r + g + b + 0.02
    cr = r / denom
    cg = g / denom

    # Fast 16-bin RGB histogram (48 bins total)
    rgb_bins = np.clip((arr * _HIST_BINS).astype(np.int32), 0, _HIST_BINS - 1)
    hr = np.bincount(rgb_bins[:, :, 0].ravel(), minlength=_HIST_BINS).astype(np.float32)
    hg = np.bincount(rgb_bins[:, :, 1].ravel(), minlength=_HIST_BINS).astype(np.float32)
    hb = np.bincount(rgb_bins[:, :, 2].ravel(), minlength=_HIST_BINS).astype(np.float32)
    rgb_hist = np.concatenate([hr, hg, hb])
    rgb_sum = float(rgb_hist.sum())
    if rgb_sum > 0:
        rgb_hist /= rgb_sum

    # Fast 16-bin chromaticity histogram (32 bins total)
    cr_bins = np.clip((cr * _HIST_BINS).astype(np.int32), 0, _HIST_BINS - 1)
    cg_bins = np.clip((cg * _HIST_BINS).astype(np.int32), 0, _HIST_BINS - 1)
    hcr = np.bincount(cr_bins.ravel(), minlength=_HIST_BINS).astype(np.float32)
    hcg = np.bincount(cg_bins.ravel(), minlength=_HIST_BINS).astype(np.float32)
    chroma_hist = np.concatenate([hcr, hcg])
    chr_sum = float(chroma_hist.sum())
    if chr_sum > 0:
        chroma_hist /= chr_sum

    # 9x16 spatial blocks (each block averages 10x10 pixels from 90x160)
    y_blk = y.reshape(9, 10, 16, 10).mean(axis=(1, 3))
    y_blk_mean = float(np.mean(y_blk))
    y_blk_std = float(np.std(y_blk))
    luma_grid = (y_blk - y_blk_mean) / (y_blk_std + 0.05)

    cr_blk = cr.reshape(9, 10, 16, 10).mean(axis=(1, 3))
    cg_blk = cg.reshape(9, 10, 16, 10).mean(axis=(1, 3))
    chroma_grid = np.stack([cr_blk, cg_blk], axis=-1)

    return _FrameFeature(
        t=t,
        rgb_hist=rgb_hist,
        chroma_hist=chroma_hist,
        luma_grid=luma_grid,
        chroma_grid=chroma_grid,
        mean_y=mean_y,
        std_y=std_y,
        p90_y=p90_y,
    )


def _frame_distance(a: _FrameFeature, b: _FrameFeature) -> Tuple[float, float, float]:
    """
    Compute exposure-tolerant (combined, color_term, struct_term) distance in [0, 1].
    Combines Bhattacharyya + L1 color/chromaticity distances with z-normalized
    spatial-grid structural delta so gentle global exposure shifts do NOT trigger cuts.
    """
    bc_rgb = float(np.sum(np.sqrt(np.maximum(0.0, a.rgb_hist * b.rgb_hist))))
    d_rgb_bhatt = math.sqrt(max(0.0, 1.0 - min(1.0, bc_rgb)))
    d_rgb_l1 = 0.5 * float(np.sum(np.abs(a.rgb_hist - b.rgb_hist)))
    rgb_dist = 0.5 * d_rgb_bhatt + 0.5 * d_rgb_l1

    bc_chr = float(np.sum(np.sqrt(np.maximum(0.0, a.chroma_hist * b.chroma_hist))))
    d_chr_bhatt = math.sqrt(max(0.0, 1.0 - min(1.0, bc_chr)))
    d_chr_l1 = 0.5 * float(np.sum(np.abs(a.chroma_hist - b.chroma_hist)))
    chroma_dist = 0.5 * d_chr_bhatt + 0.5 * d_chr_l1

    color_term = 0.55 * chroma_dist + 0.45 * rgb_dist

    luma_struct = min(1.0, float(np.mean(np.abs(a.luma_grid - b.luma_grid))) * 0.55)
    chroma_struct = min(1.0, float(np.mean(np.abs(a.chroma_grid - b.chroma_grid))) * 4.0)
    # Ignore <= 22% global exposure shift; still catch hard flat-black <-> flat-white cuts
    luma_jump = min(1.0, max(0.0, abs(a.mean_y - b.mean_y) - 0.22) * 1.5)
    struct_term = max(luma_struct, chroma_struct, luma_jump)

    combined = 0.50 * color_term + 0.50 * struct_term
    return combined, color_term, struct_term


def _read_exact(stream, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def _decode_stream_features(
    src_path: Path,
    duration_sec: float,
    sample_fps: float,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> List[_FrameFeature]:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    cmd = [
        FFMPEG_BIN,
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src_path),
        "-map",
        "0:V:0",
        "-vf",
        f"fps={sample_fps:.3f},scale={_DECODE_W}:{_DECODE_H}:flags=bilinear",
        "-an",
        "-sn",
        "-dn",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    frame_bytes = _DECODE_W * _DECODE_H * 3
    features: List[_FrameFeature] = []
    expected_frames = max(1, int(math.ceil(duration_sec * sample_fps)))

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        creationflags=creationflags,
    )
    try:
        idx = 0
        assert proc.stdout is not None
        while True:
            if cancel_check and cancel_check():
                proc.terminate()
                raise TaskCancelledError("任务已取消")
            raw = _read_exact(proc.stdout, frame_bytes)
            if len(raw) < frame_bytes:
                break
            arr = np.frombuffer(raw, dtype=np.uint8).reshape((_DECODE_H, _DECODE_W, 3))
            t = idx / sample_fps
            features.append(_extract_frame_feature(arr, t))
            idx += 1
            if progress_cb and (idx % 20 == 0):
                pct = min(85.0, (idx / float(expected_frames)) * 85.0)
                progress_cb(round(pct, 1), f"场景镜头检测中 ({idx}/{expected_frames} 帧)")
    finally:
        try:
            if proc.stdout:
                proc.stdout.close()
        except Exception:
            pass
        try:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=3)
            else:
                proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    return features


def _try_pyscenedetect_cuts(src_path: Path, hard_cut_threshold: float) -> Optional[List[float]]:
    """Use optional `scenedetect` package if installed; return None if unavailable."""
    try:
        from scenedetect import ContentDetector, SceneManager, ThresholdDetector, open_video  # type: ignore
    except Exception:
        return None
    try:
        video = open_video(str(src_path))
        sm = SceneManager()
        # Map normalized [0.15..0.5] threshold to ContentDetector HSV scale (~27 default)
        hsv_thresh = max(14.0, min(45.0, hard_cut_threshold * 96.0))
        sm.add_detector(ContentDetector(threshold=hsv_thresh))
        sm.add_detector(ThresholdDetector(threshold=12.0))
        sm.detect_scenes(video=video, show_progress=False)
        scene_list = sm.get_scene_list()
        if not scene_list:
            return []
        cuts: List[float] = []
        for start_tc, _ in scene_list[1:]:
            t = float(start_tc.get_seconds())
            if t > 0.0:
                cuts.append(t)
        return cuts
    except Exception:
        return None


def _contextual_cut_scores(
    features: List[_FrameFeature],
    steps: List[float],
    sample_fps: float,
    threshold: float,
) -> List[float]:
    """Distinguish a change of view from continuous camera motion.

    The local motion floor suppresses sustained high deltas from walking or
    turning. A smaller jump can still be a boundary if the two views on
    either side persist and are each stable relative to the opposite side.
    Keep raw deltas intact for motion and quality scoring.
    """
    radius = max(2, round(2.5 * sample_fps))
    if len(steps) < 2 * radius + 1 or threshold <= 0:
        return steps
    windows = np.lib.stride_tricks.sliding_window_view(
        np.pad(steps, radius, mode="reflect"), 2 * radius + 1,
    )
    baseline = np.median(windows, axis=1)
    adjusted = np.maximum(0, np.asarray(steps) - np.clip(baseline - threshold * 0.45, 0, threshold * 0.8))
    # Compare across a one-second neighbourhood on both sides of a peak.
    span = max(1, round(sample_fps))
    for i in range(span + 1, len(steps) - span):
        if not threshold * 0.55 <= steps[i] < threshold or baseline[i] > threshold * 0.4:
            continue
        if steps[i] < max(steps[i - span:i + span + 1]):
            continue
        a, b = features[i - 1 - span], features[i - 1]
        c, d = features[i], features[i + span]
        within = max(_frame_distance(a, b)[0], _frame_distance(c, d)[0])
        left, right = _frame_distance(a, c), _frame_distance(b, d)
        across = min(left[0], right[0])
        # A brightness step alone can significantly shift the RGB histogram.
        if min(left[2], right[2]) < 0.12:
            continue
        if across >= threshold * 0.72 and across - within >= threshold * 0.45:
            adjusted[i] = threshold
    return adjusted.tolist()


def _detect_cuts_from_features(
    features: List[_FrameFeature],
    sample_fps: float,
    min_shot_sec: float,
    hard_cut_threshold: float,
) -> Tuple[List[float], List[float]]:
    """
    Detect hard cuts, fade-to-black troughs, and sustained gradual dissolves.
    Returns `(cut_times, step_scores)` where `step_scores[k]` is distance(k-1, k).
    """
    n = len(features)
    if n < 2:
        return [], [0.0] * n

    step_scores = [0.0] * n
    for k in range(1, n):
        comb, _, _ = _frame_distance(features[k - 1], features[k])
        step_scores[k] = comb

    cut_scores = _contextual_cut_scores(features, step_scores, sample_fps, hard_cut_threshold)
    # 1. Hard cuts & plateau-style dissolves via contiguous above-threshold runs
    #    - 1-2 frame spike -> hard cut at peak frame
    #    - >=3 frame contiguous elevated plateau (e.g. crossfade/dissolve) -> single cut at weighted midpoint
    bridge_thresh = hard_cut_threshold * 0.85
    cut_candidates: List[Tuple[float, float]] = []  # (time, peak_score)
    k = 1
    while k < n:
        if cut_scores[k] < bridge_thresh:
            k += 1
            continue
        run_start = k
        while k < n and cut_scores[k] >= bridge_thresh:
            k += 1
        run_end = k  # exclusive
        run_scores = cut_scores[run_start:run_end]
        peak_score = max(run_scores)
        if peak_score < hard_cut_threshold:
            continue
        run_len = run_end - run_start
        if run_len <= 2:
            best_idx = max(range(run_start, run_end), key=lambda idx: cut_scores[idx])
            t_cut = features[best_idx].t
        else:
            # Sustained dissolve / transition plateau -> single cut at score-weighted center
            weights = np.array(run_scores, dtype=np.float64)
            times = np.array([features[idx].t for idx in range(run_start, run_end)], dtype=np.float64)
            center_t = float(np.sum(weights * times) / max(float(np.sum(weights)), 1e-9))
            best_idx = min(range(run_start, run_end), key=lambda idx: abs(features[idx].t - center_t))
            t_cut = features[best_idx].t
        cut_candidates.append((t_cut, peak_score))

    cut_times = [t for t, _ in cut_candidates]

    def _has_near_cut(t: float, margin: float) -> bool:
        return any(abs(t - c) < margin for c in cut_times)

    # 2. Fade-in / fade-out via interior near-black troughs
    dark_flags = [f.mean_y < 0.07 and f.p90_y < 0.14 for f in features]
    i = 0
    while i < n:
        if not dark_flags[i]:
            i += 1
            continue
        j = i
        while j < n and dark_flags[j]:
            j += 1
        # Interior dark trough flanked by visible content on both sides
        if i > 0 and j < n:
            look = max(2, int(round(2.0 * sample_fps)))
            before_peak = max(f.mean_y for f in features[max(0, i - look) : i])
            after_peak = max(f.mean_y for f in features[j : min(n, j + look)])
            trough_idx = min(range(i, j), key=lambda idx: features[idx].mean_y)
            trough_y = features[trough_idx].mean_y
            if (before_peak - trough_y >= 0.12) and (after_peak - trough_y >= 0.12):
                t_fade = features[trough_idx].t
                if not _has_near_cut(t_fade, max(0.8, min_shot_sec * 0.65)):
                    cut_times.append(t_fade)
        i = j

    # 3. Sustained gradual transitions (cross-dissolves / slow fades) over ~2s window
    win = max(2, int(round(2.0 * sample_fps)))
    gradual_thresh = max(0.42, hard_cut_threshold * 1.55)
    if n > win:
        drift_scores = [0.0] * n
        for k in range(win, n):
            w_comb, w_color, w_struct = _frame_distance(features[k - win], features[k])
            if w_comb < gradual_thresh or w_struct < 0.30 or w_color < 0.25:
                continue
            step_sum = sum(step_scores[k - win + 1 : k + 1])
            # Require monotonic drift (not oscillatory camera shake)
            if w_comb >= 0.55 * max(step_sum, 1e-5):
                drift_scores[k] = w_comb

        # Peak-pick drift windows
        k = win
        while k < n:
            if drift_scores[k] <= 0.0:
                k += 1
                continue
            end_k = k
            while end_k < n and drift_scores[end_k] > 0.0:
                end_k += 1
            peak_k = max(range(k, end_k), key=lambda idx: drift_scores[idx])
            win_lo = max(1, peak_k - win + 1)
            win_hi = peak_k + 1
            # Only add if no hard/fade cut already fell inside this dissolve window
            t_win_start = features[win_lo - 1].t
            t_win_end = features[peak_k].t
            if not any(t_win_start <= c <= t_win_end for c in cut_times):
                best_step = max(range(win_lo, win_hi), key=lambda idx: step_scores[idx])
                t_dissolve = features[best_step].t
                if not _has_near_cut(t_dissolve, max(0.9, min_shot_sec * 0.75)):
                    cut_times.append(t_dissolve)
            k = end_k

    cut_times = sorted(set(t for t in cut_times if t > 0.0))
    return cut_times, step_scores


def _boundary_cost(
    cut_t: float,
    features: List[_FrameFeature],
    step_scores: List[float],
) -> float:
    """Visual transition strength around `cut_t` (lower = closer neighbor)."""
    if not features:
        return 0.5
    i = bisect_left(features, cut_t, key=lambda f: f.t)
    best_idx = min((max(0, i - 1), min(len(features) - 1, i)), key=lambda k: abs(features[k].t - cut_t))
    if 0 < best_idx < len(step_scores):
        return step_scores[best_idx]
    return 0.5


def _merge_short_intervals(
    intervals: List[Tuple[float, float]],
    min_shot_sec: float,
    features: List[_FrameFeature],
    step_scores: List[float],
) -> List[Tuple[float, float]]:
    """Merge shots shorter than `min_shot_sec` with their visually closest neighbor."""
    if len(intervals) <= 1 or min_shot_sec <= 0.0:
        return intervals

    segs = list(intervals)
    while len(segs) > 1:
        durations = [e - s for s, e in segs]
        min_idx = int(min(range(len(durations)), key=lambda i: durations[i]))
        if durations[min_idx] >= min_shot_sec - 1e-6:
            break
        if min_idx == 0:
            segs[1] = (segs[0][0], segs[1][1])
            segs.pop(0)
        elif min_idx == len(segs) - 1:
            segs[-2] = (segs[-2][0], segs[-1][1])
            segs.pop()
        else:
            left_cost = _boundary_cost(segs[min_idx][0], features, step_scores)
            right_cost = _boundary_cost(segs[min_idx][1], features, step_scores)
            if left_cost <= right_cost:
                segs[min_idx - 1] = (segs[min_idx - 1][0], segs[min_idx][1])
                segs.pop(min_idx)
            else:
                segs[min_idx + 1] = (segs[min_idx][0], segs[min_idx + 1][1])
                segs.pop(min_idx)
    return segs


def _subdivide_long_intervals(
    intervals: List[Tuple[float, float]],
    min_shot_sec: float,
    max_shot_sec: float,
    features: List[_FrameFeature],
    step_scores: List[float],
) -> List[Tuple[float, float]]:
    """
    Softly subdivide continuous takes longer than `max_shot_sec` at local
    structural peaks near uniform `max_shot_sec` intervals so the entire video
    is covered without any duration cap.
    """
    if max_shot_sec <= 0.0:
        return intervals

    result: List[Tuple[float, float]] = []
    search_half = min(0.25 * max_shot_sec, 4.0)

    for start, end in intervals:
        dur = end - start
        if dur <= max_shot_sec + 1e-4:
            result.append((start, end))
            continue

        n_parts = max(2, int(math.ceil(dur / max_shot_sec)))
        cur_start = start
        for part_idx in range(1, n_parts):
            remaining_parts = n_parts - part_idx
            target = start + dur * (part_idx / float(n_parts))

            # Clamp search window so both current & remaining pieces respect bounds
            lo = max(
                cur_start + max(min_shot_sec, 0.5),
                target - search_half,
                end - remaining_parts * max_shot_sec,
            )
            hi = min(
                end - remaining_parts * max(min_shot_sec, 0.5),
                target + search_half,
                cur_start + max_shot_sec,
            )
            if hi < lo:
                split_t = min(end - 0.1, max(cur_start + 0.1, target))
            else:
                first = max(1, bisect_left(features, lo, key=lambda f: f.t))
                last = bisect_right(features, hi, key=lambda f: f.t)
                cand_indices = range(first, last)
                if cand_indices:
                    best_idx = max(cand_indices, key=lambda idx: (step_scores[idx], -abs(features[idx].t - target)))
                    split_t = features[best_idx].t
                else:
                    split_t = target
            result.append((cur_start, split_t))
            cur_start = split_t
        result.append((cur_start, end))
    return result


def _estimate_shot_motion(
    start_sec: float,
    end_sec: float,
    features: List[_FrameFeature],
    step_scores: List[float],
) -> float:
    if not features or len(step_scores) < 2:
        return 0.0
    first = max(1, bisect_right(features, start_sec, key=lambda f: f.t))
    last = bisect_left(features, end_sec, key=lambda f: f.t)
    vals = step_scores[first:last]
    if not vals:
        return 0.0
    # Scale typical intra-shot frame delta [0..0.35] into [0..1]
    return round(max(0.0, min(1.0, float(np.mean(vals)) * 2.5)), 4)


def detect_scenes_for_asset(
    project_id: str,
    asset: MediaAsset,
    meta: Optional[MediaAssetInspectionMeta] = None,
    min_shot_sec: float = 1.2,
    max_shot_sec: float = 25.0,
    hard_cut_threshold: float = 0.28,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> List[SceneSegment]:
    """
    Detect scene segments for an image or video MediaAsset.

    - Image assets return a single SceneSegment (0..4_000_000 us, media_type="image").
    - Video assets try optional `scenedetect` if installed, else use our built-in
      offline exposure-tolerant RGB/chromaticity + spatial-grid detector with
      fade/dissolve detection, short-shot merging, and long-take subdivision.
    """
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    if meta is None:
        meta = probe_asset_extended(project_id, asset)

    capture_time = meta.capture_time or asset.creation_time or ""
    now_str = _now_iso()

    # Static image asset -> single 4-second SceneSegment
    if meta.media_type == "image" or asset.media_type == "image":
        if progress_cb:
            progress_cb(100.0, "图片素材已生成单镜头分段")
        return [
            SceneSegment(
                segment_id=_new_segment_id(),
                project_id=project_id,
                asset_id=asset.id,
                asset_name=asset.name,
                media_type="image",
                capture_time=capture_time,
                source_start_us=0,
                source_end_us=4_000_000,
                source_start=0.0,
                source_end=4.0,
                start_pts=0,
                end_pts=4_000_000,
                time_base="1/1000000",
                orientation=meta.orientation,
                ambient_protected=bool(asset.ambient_protected),
                analysis_status="pending",
                updated_at=now_str,
            )
        ]

    duration_sec = meta.duration if meta.duration > 0 else max(0.0, float(asset.duration or 0.0))
    duration_us = meta.duration_us if meta.duration_us > 0 else sec_to_us(duration_sec)
    if duration_us <= 0:
        duration_sec = 1.0
        duration_us = 1_000_000

    src_path = Path(asset.source_path)

    # Very short video or missing source file -> single segment covering full clip
    if (not src_path.is_file()) or duration_sec <= max(min_shot_sec, 0.25):
        if progress_cb:
            progress_cb(100.0, "短视频已生成单镜头分段")
        return [
            SceneSegment(
                segment_id=_new_segment_id(),
                project_id=project_id,
                asset_id=asset.id,
                asset_name=asset.name,
                media_type="video",
                capture_time=capture_time,
                source_start_us=0,
                source_end_us=duration_us,
                source_start=0.0,
                source_end=us_to_sec(duration_us),
                start_pts=meta.start_pts,
                end_pts=_sec_to_pts(duration_sec, meta.time_base, meta.start_pts),
                time_base=meta.time_base,
                orientation=meta.orientation,
                ambient_protected=bool(asset.ambient_protected),
                analysis_status="pending",
                updated_at=now_str,
            )
        ]

    features: List[_FrameFeature] = []
    step_scores: List[float] = []

    # Keep original timing/PTS even if the camera sidecar has half the fps.
    # The optional frame-by-frame detector is too costly on continuous 4K takes
    # and does not provide motion features for their soft subdivisions.
    analysis_path = Path(resolve_analysis_source(asset))
    cuts = _try_pyscenedetect_cuts(analysis_path, hard_cut_threshold) if duration_sec <= 120.0 else None
    if cuts is None:
        sample_fps = 2.0
        features = _decode_stream_features(
            src_path=analysis_path,
            duration_sec=duration_sec,
            sample_fps=sample_fps,
            progress_cb=progress_cb,
            cancel_check=cancel_check,
        )
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")
        if analysis_path != src_path and len(features) + 2 < duration_sec * sample_fps:
            # A truncated proxy can still have correct header metadata.
            features = _decode_stream_features(
                src_path, duration_sec, sample_fps, progress_cb, cancel_check,
            )
        cuts, step_scores = _detect_cuts_from_features(
            features=features,
            sample_fps=sample_fps,
            min_shot_sec=min_shot_sec,
            hard_cut_threshold=hard_cut_threshold,
        )

    # Filter cuts strictly inside (0, duration_sec)
    valid_cuts = sorted(c for c in set(cuts) if 0.05 < c < duration_sec - 0.05)
    boundaries = [0.0] + valid_cuts + [duration_sec]
    intervals: List[Tuple[float, float]] = [
        (boundaries[i], boundaries[i + 1])
        for i in range(len(boundaries) - 1)
        if boundaries[i + 1] > boundaries[i] + 1e-4
    ]
    if not intervals:
        intervals = [(0.0, duration_sec)]

    intervals = _merge_short_intervals(intervals, min_shot_sec, features, step_scores)
    intervals = _subdivide_long_intervals(intervals, min_shot_sec, max_shot_sec, features, step_scores)

    # Convert intervals to gap-free microsecond & PTS-aligned SceneSegments
    segments: List[SceneSegment] = []
    prev_end_us = 0
    for idx, (s_sec, e_sec) in enumerate(intervals):
        start_us = 0 if idx == 0 else prev_end_us
        end_us = duration_us if idx == len(intervals) - 1 else min(duration_us, max(start_us + 1, sec_to_us(e_sec)))
        prev_end_us = end_us

        seg_start = us_to_sec(start_us)
        seg_end = us_to_sec(end_us)
        motion = _estimate_shot_motion(seg_start, seg_end, features, step_scores)

        segments.append(
            SceneSegment(
                segment_id=_new_segment_id(),
                project_id=project_id,
                asset_id=asset.id,
                asset_name=asset.name,
                media_type="video",
                capture_time=capture_time,
                source_start_us=start_us,
                source_end_us=end_us,
                source_start=seg_start,
                source_end=seg_end,
                start_pts=_sec_to_pts(start_us / 1_000_000.0, meta.time_base, meta.start_pts),
                end_pts=_sec_to_pts(end_us / 1_000_000.0, meta.time_base, meta.start_pts),
                time_base=meta.time_base,
                orientation=meta.orientation,
                motion_intensity=motion,
                ambient_protected=bool(asset.ambient_protected),
                analysis_status="pending",
                updated_at=now_str,
            )
        )

    if progress_cb:
        progress_cb(100.0, f"场景检测完成，共切分 {len(segments)} 个镜头")

    return segments


def preserve_reviewed_boundaries(
    detected: List[SceneSegment],
    previous: List[SceneSegment],
    min_shot_sec: float = 1.2,
) -> List[SceneSegment]:
    """Refresh automatic cuts without moving a review or trim to different footage.

    Anchor edited ranges, re-segment the gaps, and use fresh analysis metadata
    throughout. For overlapping manual ranges the earlier range wins shared
    time, and the next one keeps only the remaining interval.
    """
    if not detected or not previous:
        return detected
    first = detected[0]
    end = detected[-1].source_end_us
    minimum = sec_to_us(min_shot_sec)
    cuts = [s.source_start_us for s in detected]
    old = sorted(
        (s for s in previous if s.asset_id == first.asset_id and s.project_id == first.project_id),
        key=lambda s: s.source_start_us,
    )
    anchored = [
        s for s in old if s.review_status != "UNREVIEWED" or s.is_favorite
        or s.selection_order is not None or s.trim_start_us is not None or s.trim_end_us is not None
    ]
    reserved = {s.segment_id for s in anchored}
    intervals: List[Tuple[int, int, Optional[SceneSegment]]] = []

    def add_gap(start: int, stop: int) -> None:
        if start >= stop:
            return
        for cut in cuts[bisect_right(cuts, start):bisect_left(cuts, stop)]:
            # Avoid a sliver where an automatic boundary nearly matches an edit.
            if cut - start >= minimum and stop - cut >= minimum:
                intervals.append((start, cut, None))
                start = cut
        intervals.append((start, stop, None))

    cursor = first.source_start_us
    for marked in anchored:
        start = max(cursor, marked.source_start_us)
        stop = min(end, marked.source_end_us)
        if stop <= start:
            continue
        add_gap(cursor, start)
        intervals.append((start, stop, marked))
        cursor = stop
    add_gap(cursor, end)

    result: List[SceneSegment] = []
    used: set[str] = set()
    for start, stop, marked in intervals:
        mid = (start + stop) // 2
        template = detected[bisect_right(cuts, mid) - 1]
        seg = template.model_copy(deep=True)
        seg.source_start_us, seg.source_end_us = start, stop
        seg.source_start, seg.source_end = us_to_sec(start), us_to_sec(stop)
        seg.start_pts = _sec_to_pts((start - first.source_start_us) / 1e6, first.time_base, first.start_pts)
        seg.end_pts = _sec_to_pts((stop - first.source_start_us) / 1e6, first.time_base, first.start_pts)
        if marked is not None:
            seg.segment_id = marked.segment_id
            seg.review_status = marked.review_status
            seg.is_favorite = marked.is_favorite
            seg.selection_order = marked.selection_order
            if marked.trim_start_us is not None or marked.trim_end_us is not None:
                left = max(start, marked.trim_start_us if marked.trim_start_us is not None else start)
                right = min(stop, marked.trim_end_us if marked.trim_end_us is not None else stop)
                if left < right:
                    seg.trim_start_us, seg.trim_end_us = left, right
                    seg.trim_start, seg.trim_end = us_to_sec(left), us_to_sec(right)
        else:
            # IoU >= 0.65 implies the old interval contains the new midpoint.
            i = bisect_right(old, mid, key=lambda s: s.source_start_us) - 1
            if i >= 0 and old[i].segment_id not in reserved:
                overlap = min(stop, old[i].source_end_us) - max(start, old[i].source_start_us)
                union = max(stop, old[i].source_end_us) - min(start, old[i].source_start_us)
                if overlap >= 0.65 * union:
                    seg.segment_id = old[i].segment_id
            if seg.segment_id in used or seg.segment_id in reserved:
                seg.segment_id = _new_segment_id()
        used.add(seg.segment_id)
        result.append(seg)
    return result


def _dedupe_ordered(items: List[str]) -> List[str]:
    seen = set()
    out: List[str] = []
    for x in items:
        if x and x not in seen:
            seen.add(x)
            out.append(x)
    return out


def split_segment_at(seg: SceneSegment, split_sec: float) -> Tuple[SceneSegment, SceneSegment]:
    """
    Split a SceneSegment into two adjacent SceneSegments at `split_sec` (source seconds).
    Raises ValueError if `split_sec` is not strictly inside `(source_start, source_end)`.
    """
    split_us = sec_to_us(split_sec)
    min_gap_us = 10_000  # 10 ms guard
    if split_us <= seg.source_start_us + min_gap_us or split_us >= seg.source_end_us - min_gap_us:
        raise ValueError(
            f"split_sec={split_sec} must be strictly within "
            f"({seg.source_start:.3f}, {seg.source_end:.3f})"
        )

    total_us = max(1, seg.source_end_us - seg.source_start_us)
    ratio = (split_us - seg.source_start_us) / float(total_us)
    split_pts = seg.start_pts + int(round((seg.end_pts - seg.start_pts) * ratio))
    now_str = _now_iso()

    left = seg.model_copy(deep=True)
    right = seg.model_copy(deep=True)

    left.segment_id = _new_segment_id()
    left.source_end_us = split_us
    left.source_end = us_to_sec(split_us)
    left.end_pts = split_pts
    left.duplicate_group_id = None
    left.is_duplicate_recommended = False
    left.updated_at = now_str

    right.segment_id = _new_segment_id()
    right.source_start_us = split_us
    right.source_start = us_to_sec(split_us)
    right.start_pts = split_pts
    right.duplicate_group_id = None
    right.is_duplicate_recommended = False
    right.updated_at = now_str

    # Preserve/clamp optional trim ranges cleanly
    for part in (left, right):
        if part.trim_start_us is not None or part.trim_end_us is not None:
            ts = part.source_start_us if part.trim_start_us is None else max(part.source_start_us, part.trim_start_us)
            te = part.source_end_us if part.trim_end_us is None else min(part.source_end_us, part.trim_end_us)
            if te <= ts + min_gap_us:
                part.trim_start_us = None
                part.trim_end_us = None
                part.trim_start = None
                part.trim_end = None
            else:
                part.trim_start_us = ts
                part.trim_end_us = te
                part.trim_start = us_to_sec(ts)
                part.trim_end = us_to_sec(te)

    # Split keyframe lists proportionally so neither half loses thumbnails
    n_kf = len(seg.keyframe_paths)
    if n_kf >= 2:
        cut_k = max(1, min(n_kf - 1, int(round(n_kf * ratio))))
        left.keyframe_paths = list(seg.keyframe_paths[:cut_k])
        right.keyframe_paths = list(seg.keyframe_paths[cut_k:])
        left.keyframe_urls = list(seg.keyframe_urls[:cut_k])
        right.keyframe_urls = list(seg.keyframe_urls[cut_k:])

    return left, right


def merge_two_segments(seg_a: SceneSegment, seg_b: SceneSegment) -> SceneSegment:
    """
    Merge two SceneSegments from the same asset into one spanning SceneSegment.
    Raises ValueError if they belong to different assets or projects.
    """
    if seg_a.asset_id != seg_b.asset_id:
        raise ValueError(f"Cannot merge segments from different assets: {seg_a.asset_id} vs {seg_b.asset_id}")
    if seg_a.project_id != seg_b.project_id:
        raise ValueError(f"Cannot merge segments from different projects: {seg_a.project_id} vs {seg_b.project_id}")

    first, second = (seg_a, seg_b) if seg_a.source_start_us <= seg_b.source_start_us else (seg_b, seg_a)
    dur_1 = max(1, first.source_end_us - first.source_start_us)
    dur_2 = max(1, second.source_end_us - second.source_start_us)
    total_dur = float(dur_1 + dur_2)
    w1, w2 = dur_1 / total_dur, dur_2 / total_dur

    merged = first.model_copy(deep=True)
    merged.segment_id = _new_segment_id()
    merged.source_start_us = first.source_start_us
    merged.source_end_us = max(first.source_end_us, second.source_end_us)
    merged.source_start = us_to_sec(merged.source_start_us)
    merged.source_end = us_to_sec(merged.source_end_us)
    merged.start_pts = first.start_pts
    merged.end_pts = second.end_pts if second.source_end_us >= first.source_end_us else first.end_pts

    # Clear user trim ranges since boundaries changed
    merged.trim_start_us = None
    merged.trim_end_us = None
    merged.trim_start = None
    merged.trim_end = None

    merged.keyframe_paths = _dedupe_ordered(list(first.keyframe_paths) + list(second.keyframe_paths))
    merged.keyframe_urls = _dedupe_ordered(list(first.keyframe_urls) + list(second.keyframe_urls))
    merged.subjects = _dedupe_ordered(list(first.subjects) + list(second.subjects))
    merged.actions = _dedupe_ordered(list(first.actions) + list(second.actions))
    merged.tags = _dedupe_ordered(list(first.tags) + list(second.tags))

    tag_confs = dict(first.tag_confidences)
    for k, v in second.tag_confidences.items():
        tag_confs[k] = max(float(tag_confs.get(k, 0.0)), float(v))
    merged.tag_confidences = tag_confs

    if merged.scene_type == "unknown" and second.scene_type != "unknown":
        merged.scene_type = second.scene_type
    if merged.shot_scale == "unknown" and second.shot_scale != "unknown":
        merged.shot_scale = second.shot_scale
    if merged.camera_motion == "unknown" and second.camera_motion != "unknown":
        merged.camera_motion = second.camera_motion

    merged.motion_intensity = round(max(0.0, min(1.0, first.motion_intensity * w1 + second.motion_intensity * w2)), 4)
    merged.confidence = round(max(0.0, min(1.0, first.confidence * w1 + second.confidence * w2)), 4)

    summaries = [s.strip() for s in (first.summary, second.summary) if s and s.strip()]
    merged.summary = "；".join(_dedupe_ordered(summaries))

    merged.has_speech = bool(first.has_speech or second.has_speech)
    snippets = [s.strip() for s in (first.transcript_snippet, second.transcript_snippet) if s and s.strip()]
    merged.transcript_snippet = " ".join(_dedupe_ordered(snippets))[:240]
    merged.ambient_protected = bool(first.ambient_protected or second.ambient_protected)

    # Duration-weighted quality & highlight scores
    merged.quality.blur_score = round(first.quality.blur_score * w1 + second.quality.blur_score * w2, 2)
    merged.quality.exposure_score = round(first.quality.exposure_score * w1 + second.quality.exposure_score * w2, 2)
    merged.quality.noise_score = round(first.quality.noise_score * w1 + second.quality.noise_score * w2, 2)
    merged.quality.stability_score = round(first.quality.stability_score * w1 + second.quality.stability_score * w2, 2)
    merged.quality.issues = _dedupe_ordered(list(first.quality.issues) + list(second.quality.issues))

    merged.score.overall = round(first.score.overall * w1 + second.score.overall * w2, 2)
    merged.score.quality = round(first.score.quality * w1 + second.score.quality * w2, 2)
    merged.score.content = round(first.score.content * w1 + second.score.content * w2, 2)
    merged.score.visual = round(first.score.visual * w1 + second.score.visual * w2, 2)
    merged.score.audio = round(first.score.audio * w1 + second.score.audio * w2, 2)
    merged.score.editing_fit = round(first.score.editing_fit * w1 + second.score.editing_fit * w2, 2)
    merged.score.reasons = _dedupe_ordered(list(first.score.reasons) + list(second.score.reasons))

    merged.is_favorite = bool(first.is_favorite or second.is_favorite)
    status_pick: ReviewStatus = (
        first.review_status
        if _REVIEW_PRIORITY.get(first.review_status, 0) >= _REVIEW_PRIORITY.get(second.review_status, 0)
        else second.review_status
    )
    merged.review_status = status_pick
    merged.duplicate_group_id = None
    merged.is_duplicate_recommended = False
    merged.updated_at = _now_iso()

    return merged
