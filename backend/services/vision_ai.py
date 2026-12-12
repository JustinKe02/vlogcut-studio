"""
100% Local Offline RTX 4060 Smart Vision & Rough-Cut Intelligence (`vision_ai.py`):
  1. Auto-Reframe 9:16 Subject Tracking (RVM CUDA alpha centroid -> smooth editable pos_x keyframes)
  2. Subject / Object Tracking (RVM person head/torso OR NCC template patch tracking -> TextOverlay keyframes)
  3. Local Offline Semantic Video Search (OFA-Sys/chinese-clip-vit-base-patch16 on RTX 4060 CUDA + transcript hybrid)
  4. Auto Highlight Shot Picker (sharpness + vibrancy + pleasant motion + speech/highlight score -> candidate reel)
All models cached strictly in F:\\vlogcut-studio\\models\\ (zero cloud uploads).
"""
import hashlib
import json
import math
import os
import subprocess
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from itertools import islice
from pathlib import Path
from typing import Callable, Dict, Iterator, List, Optional, Tuple
from zipfile import BadZipFile

import numpy as np
from PIL import Image, ImageOps

from config import FFMPEG_BIN, MODELS_DIR
from inspection_schemas import SceneSegment
from media.analysis_source import resolve_analysis_source
from media.segment_store import SegmentStore
from models import (
    ClipKeyframe,
    MediaAsset,
    OverlayTrackKeyframe,
    ProjectState,
    TimelineClip,
)
from providers.local_provider import ACTION_PROMPTS, SCENE_TYPE_PROMPTS, LocalChineseClipVisionProvider
from services.matting import _get_matting_engine
from services.media import check_nvenc_support
from services.storage import clip_effective_duration, project_dir, source_offset_to_timeline_offset
from services.vram_manager import acquire_vram_slot, register_vram_model

_cn_clip_cache: Optional[Tuple[object, object, str]] = None
CN_CLIP_MODEL_ID = "OFA-Sys/chinese-clip-vit-base-patch16"


def _unload_cn_clip() -> None:
    global _cn_clip_cache
    _cn_clip_cache = None


register_vram_model("cn_clip", _unload_cn_clip)


def _extract_sampled_frames(
    src_path: str,
    start_sec: float,
    dur_sec: float,
    sample_fps: float,
    w: int,
    h: int,
) -> List[np.ndarray]:
    """Decode sampled RGB24 frames via FFmpeg pipe into numpy (H, W, 3) uint8 arrays."""
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    cmd = [
        FFMPEG_BIN,
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.3f}",
        "-t",
        f"{max(0.15, dur_sec):.3f}",
        "-i",
        src_path,
        "-vf",
        f"fps={sample_fps:.3f},scale={w}:{h}:flags=bilinear",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    raw = proc.stdout
    frame_bytes = w * h * 3
    count = len(raw) // frame_bytes
    frames: List[np.ndarray] = []
    for i in range(count):
        arr = np.frombuffer(raw[i * frame_bytes : (i + 1) * frame_bytes], dtype=np.uint8).reshape((h, w, 3))
        frames.append(arr.copy())
    return frames


def _smooth_series(vals: List[float], alpha: float = 0.35) -> List[float]:
    """Zero-phase forward-backward EMA smoothing for buttery camera motion."""
    if len(vals) <= 2:
        return list(vals)
    fwd = [vals[0]]
    for v in vals[1:]:
        fwd.append(alpha * v + (1.0 - alpha) * fwd[-1])
    bwd = [fwd[-1]]
    for v in reversed(fwd[:-1]):
        bwd.append(alpha * v + (1.0 - alpha) * bwd[-1])
    bwd.reverse()
    return bwd


def _extract_person_centroids_rvm(frames: List[np.ndarray]) -> List[Tuple[float, float, float]]:
    """
    Use local RTX 4060 RVM model to compute (cx, top_y, area_ratio) in [0,1] for each sampled frame.
    Falls back to visual gradient saliency center if subject area is tiny.
    """
    if not frames:
        return []
    backend_kind, engine = _get_matting_engine()
    h, w, _ = frames[0].shape
    results: List[Tuple[float, float, float]] = []

    if backend_kind == "torch_cuda":
        import torch

        r1 = r2 = r3 = r4 = None
        for f in frames:
            with torch.no_grad():
                t = (
                    torch.from_numpy(f)
                    .to("cuda", non_blocking=True)
                    .permute(2, 0, 1)
                    .unsqueeze(0)
                    .float()
                    / 255.0
                )
                _, pha, r1, r2, r3, r4 = engine(t, r1, r2, r3, r4, 0.5)
                alpha = pha[0, 0].clamp(0.0, 1.0).cpu().numpy()
            results.append(_alpha_to_centroid(alpha, f))
    else:
        rec = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
        ds_arr = np.array([0.5], dtype=np.float32)
        in_names = [inp.name for inp in engine.get_inputs()]
        out_names = [o.name for o in engine.get_outputs()]
        for f in frames:
            src_t = np.transpose(f.astype(np.float32) / 255.0, (2, 0, 1))[None, ...]
            outs = engine.run(
                out_names,
                {
                    in_names[0]: src_t,
                    in_names[1]: rec[0],
                    in_names[2]: rec[1],
                    in_names[3]: rec[2],
                    in_names[4]: rec[3],
                    in_names[5]: ds_arr,
                },
            )
            alpha = np.clip(outs[1][0, 0], 0.0, 1.0)
            rec = [outs[2], outs[3], outs[4], outs[5]]
            results.append(_alpha_to_centroid(alpha, f))
    return results


def _alpha_to_centroid(alpha: np.ndarray, rgb: np.ndarray) -> Tuple[float, float, float]:
    h, w = alpha.shape
    mask = alpha > 0.35
    area = float(np.mean(mask))
    if area >= 0.015:
        ys, xs = np.where(mask)
        weights = alpha[ys, xs]
        cx = float(np.average(xs, weights=weights)) / max(1.0, float(w))
        # Upper-body / head height (~20th percentile of subject Y)
        top_y = float(np.percentile(ys, 20)) / max(1.0, float(h))
        return cx, top_y, area
    # Fallback: visual gradient energy centroid
    gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    gx = np.abs(np.diff(gray, axis=1, prepend=gray[:, :1]))
    gy = np.abs(np.diff(gray, axis=0, prepend=gray[:1, :]))
    mag = gx + gy + 1e-4
    xs = np.linspace(0.0, 1.0, w)[None, :]
    ys = np.linspace(0.0, 1.0, h)[:, None]
    cx = float(np.sum(mag * xs) / np.sum(mag))
    cy = float(np.sum(mag * ys) / np.sum(mag))
    return cx, max(0.2, min(0.7, cy)), 0.0


def auto_reframe_clip(
    asset: MediaAsset,
    clip: TimelineClip,
    smoothness: float = 0.72,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> List[ClipKeyframe]:
    """Generate smooth horizontal tracking keyframes to reframe landscape clip cleanly into 9:16 portrait."""
    s = max(0.0, clip.source_start)
    src_dur = max(0.3, clip.source_end - clip.source_start)
    sample_fps = 2.0 if src_dur <= 45.0 else 1.0

    if progress_cb:
        progress_cb(18, f"正在采样分析 {asset.name} 画面主体位置...")
    frames = _extract_sampled_frames(asset.source_path, s, src_dur, sample_fps, 320, 180)
    if not frames:
        raise RuntimeError("未能从素材解码到画面帧")

    if progress_cb:
        progress_cb(45, f"RTX GPU 正在追踪人物中心 ({len(frames)} 帧)...")
    centroids = _extract_person_centroids_rvm(frames)
    raw_cx = [c[0] for c in centroids]
    ema_alpha = max(0.08, min(0.7, 1.0 - smoothness))
    sm_cx = _smooth_series(raw_cx, alpha=ema_alpha)

    out_dur = clip_effective_duration(clip)
    n = len(sm_cx)
    # Thin keyframes cleanly (keep start, end, and <= 18 representative motion points)
    step = max(1, n // 16)
    indices = sorted(set(list(range(0, n, step)) + [n - 1]))
    kfs: List[ClipKeyframe] = []
    for i in indices:
        t_local = round((i / max(1, n - 1)) * out_dur, 3) if n > 1 else 0.0
        # Map subject cx in [0..1] to pos_x shift in [-0.45..+0.45]
        pos_x = round(max(-0.45, min(0.45, (0.5 - sm_cx[i]) * 1.15)), 3)
        kfs.append(
            ClipKeyframe(
                id=f"kf_rf_{uuid.uuid4().hex[:6]}",
                time=t_local,
                scale=max(1.0, clip.transform.scale),
                pos_x=pos_x,
                pos_y=clip.transform.pos_y,
                rotation=float(clip.transform.rotation),
                opacity=clip.transform.opacity,
            )
        )
    if progress_cb:
        progress_cb(100, f"横转竖自动追人完成（生成 {len(kfs)} 个平滑跟踪关键帧）")
    return kfs


def _track_patch_ncc(
    frames: List[np.ndarray], init_x: float, init_y: float
) -> List[Tuple[float, float]]:
    """Lightweight Normalized Cross-Correlation local patch tracker for arbitrary objects."""
    if not frames:
        return []
    h, w, _ = frames[0].shape
    grays = [
        (0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2]).astype(np.float32)
        for f in frames
    ]
    ph, pw = 18, 18
    cx = int(round(max(0.08, min(0.92, init_x)) * (w - 1)))
    cy = int(round(max(0.08, min(0.92, init_y)) * (h - 1)))

    def crop_patch(img: np.ndarray, x: int, y: int) -> np.ndarray:
        y0 = max(0, min(h - 2 * ph, y - ph))
        x0 = max(0, min(w - 2 * pw, x - pw))
        p = img[y0 : y0 + 2 * ph, x0 : x0 + 2 * pw]
        p = p - float(np.mean(p))
        norm = float(np.linalg.norm(p)) + 1e-5
        return p / norm

    tmpl = crop_patch(grays[0], cx, cy)
    coords: List[Tuple[float, float]] = [(cx / float(w), cy / float(h))]
    search_r = 26
    stride = 3

    for g in grays[1:]:
        best_score = -2.0
        best_x, best_y = cx, cy
        y_min = max(ph, cy - search_r)
        y_max = min(h - ph - 1, cy + search_r)
        x_min = max(pw, cx - search_r)
        x_max = min(w - pw - 1, cx + search_r)
        for yy in range(y_min, y_max + 1, stride):
            for xx in range(x_min, x_max + 1, stride):
                cand = crop_patch(g, xx, yy)
                sc = float(np.sum(tmpl * cand))
                if sc > best_score:
                    best_score = sc
                    best_x, best_y = xx, yy
        cx, cy = best_x, best_y
        if best_score > 0.55:
            tmpl = 0.85 * tmpl + 0.15 * crop_patch(g, cx, cy)
        coords.append((cx / float(w), cy / float(h)))

    xs = _smooth_series([c[0] for c in coords], alpha=0.35)
    ys = _smooth_series([c[1] for c in coords], alpha=0.35)
    return list(zip(xs, ys))


def _track_point_stream(asset, clip, init_x, init_y, progress_cb):
    """Track original-frame coordinates with bounded memory and retain direction changes."""
    from services.visual_restore import BoxTracker

    ratio = min(1.0, 640 / max(asset.width, asset.height))
    w, h = max(40, round(asset.width * ratio)), max(40, round(asset.height * ratio))
    duration = clip.source_end - clip.source_start
    fps = max(1.0, min(15.0, asset.fps or 30))
    x = int(np.clip(round(init_x*w)-18, 0, w-36))
    y = int(np.clip(round(init_y*h)-18, 0, h-36))
    tracker = BoxTracker((x, y, 36, 36))
    points = []
    cmd = [FFMPEG_BIN, "-nostdin", "-loglevel", "error", "-ss", str(clip.source_start),
           "-t", str(duration), "-i", asset.source_path, "-an",
           "-vf", f"fps={fps},scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    try:
        while True:
            raw = proc.stdout.read(w*h*3)
            if not raw:
                break
            xx, yy, _, _ = tracker.step(np.frombuffer(raw, np.uint8).reshape(h, w, 3))
            elapsed = source_offset_to_timeline_offset(clip, len(points)/fps)
            points.append((elapsed, init_x+(xx-x)/w, init_y+(yy-y)/h))
            if progress_cb and len(points) % 10 == 0:
                progress_cb(20 + min(70, 70*len(points)/max(1, duration*fps)), "正在跟踪指定点与复核光流…")
        if proc.wait() or not points:
            raise RuntimeError("未能解码目标片段，请重新选择跟踪区间")
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        proc.stdout.close()

    # Split at the largest position error until subpixel precision or the
    # FFmpeg expression budget is reached, keeping fast turns over static spans.
    data = np.asarray(points, dtype=np.float64)
    keep = [0, len(points)-1] if len(points) > 1 else [0]
    while len(keep) < min(48, len(points)):
        axis = data[:, 0]
        residual = [(np.interp(axis, axis[keep], data[keep, i])-data[:, i])*dim
                    for i, dim in ((1, w), (2, h))]
        errors = np.hypot(*residual)
        worst = int(np.argmax(errors))
        if errors[worst] < 1.25 or worst in keep:
            break
        keep.append(worst)
        keep.sort()
    if progress_cb:
        progress_cb(100, f"已绑定 {len(keep)} 个跟踪点，{tracker.uncertain} 帧跟踪不确定，请复核")
    return [OverlayTrackKeyframe(time=round(t, 4), pos_x=float(np.clip(px, 0, 1)),
                                 pos_y=float(np.clip(py, 0, 1))) for t, px, py in data[keep]]


def track_subject_in_clip(
    asset: MediaAsset,
    clip: TimelineClip,
    target_mode: str = "person",
    init_x: float = 0.5,
    init_y: float = 0.35,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> List[OverlayTrackKeyframe]:
    """Track a person with RVM or a point with forward/backward flow and NCC."""
    if target_mode == "point" and asset.media_type == "video":
        try:
            import cv2  # noqa: F401
        except ImportError:
            pass  # Legacy installations retain the previous NumPy NCC path.
        else:
            return _track_point_stream(asset, clip, init_x, init_y, progress_cb)
    s = max(0.0, clip.source_start)
    src_dur = max(0.3, clip.source_end - clip.source_start)
    sample_fps = 3.0 if src_dur <= 30.0 else 1.5

    if progress_cb:
        progress_cb(20, f"正在采样 {asset.name} 准备主体跟踪...")
    frames = _extract_sampled_frames(asset.source_path, s, src_dur, sample_fps, 320, 180)
    if not frames:
        raise RuntimeError("未能解码画面帧")

    if target_mode == "person":
        if progress_cb:
            progress_cb(50, f"RTX GPU 正在执行人物主体跟踪 ({len(frames)} 帧)...")
        cents = _extract_person_centroids_rvm(frames)
        xs = _smooth_series([c[0] for c in cents], alpha=0.3)
        ys = _smooth_series([max(0.08, min(0.85, c[1] - 0.04)) for c in cents], alpha=0.3)
        pts = list(zip(xs, ys))
    else:
        if progress_cb:
            progress_cb(50, f"正在执行指定点目标跟踪 ({len(frames)} 帧)...")
        pts = _track_patch_ncc(frames, init_x, init_y)

    out_dur = clip_effective_duration(clip)
    n = len(pts)
    step = max(1, n // 24)
    indices = sorted(set(list(range(0, n, step)) + [n - 1]))
    kfs: List[OverlayTrackKeyframe] = []
    for i in indices:
        t_local = round((i / max(1, n - 1)) * out_dur, 3) if n > 1 else 0.0
        kfs.append(
            OverlayTrackKeyframe(
                time=t_local,
                pos_x=round(max(0.04, min(0.92, pts[i][0])), 3),
                pos_y=round(max(0.05, min(0.9, pts[i][1])), 3),
            )
        )
    if progress_cb:
        progress_cb(100, f"主体跟踪完成（已绑定 {len(kfs)} 个平滑跟踪点）")
    return kfs


# ---------------- Local Offline Chinese-CLIP Semantic Video Search ---------------- #
def _load_cn_clip(progress_cb: Optional[Callable[[float, str], None]] = None):
    global _cn_clip_cache
    if _cn_clip_cache is not None:
        return _cn_clip_cache

    acquire_vram_slot("cn_clip", evict_others=True)
    import torch
    from transformers import ChineseCLIPModel, ChineseCLIPProcessor

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if progress_cb:
        progress_cb(12, "正在加载本地中文 CLIP 视觉语义检索模型...")
    try:
        proc = ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
        mdl = ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
    except Exception as exc:
        if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
            raise RuntimeError("严格离线模式已开启，本地尚未缓存中文 CLIP 视觉索引模型，请先在模型中心下载。") from exc
        if progress_cb:
            progress_cb(18, "首次建立视觉索引：下载中文 CLIP 离线模型（完成后可永久断网搜索）...")
        proc = ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID)
        mdl = ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID)

    mdl = mdl.to(device)
    mdl.eval()
    _cn_clip_cache = (proc, mdl, device)
    return _cn_clip_cache


# Sample real video presentation timestamps. The FFmpeg fps filter can drop an
# entire short clip or return a frame from later in the interval than i / fps.
_MAX_SCAN_FRAMES = 180
_MAX_INDEX_FRAMES = 256
_INDEX_VERSION = "pts-v2"


def _source_key(asset: MediaAsset) -> Tuple[str, str, str]:
    """Invalidate cached measurements if either the original or its preview changes."""
    path = resolve_analysis_source(asset)
    if not Path(path).is_file():
        path = asset.source_path
    key = hashlib.sha256(f"{_INDEX_VERSION}|{asset.duration}|{asset.media_type}".encode())
    for filename in dict.fromkeys((asset.source_path, path)):
        stat = Path(filename).stat()
        key.update(f"|{filename}|{stat.st_size}|{stat.st_mtime_ns}".encode())
    return path, asset.source_path, key.hexdigest()


def _sample_frames(
    source: Tuple[str, str, str], start: float, end: float, count: int,
    size: Tuple[int, int], *, photo: bool = False, sparse: bool = False,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Iterator[Tuple[float, Image.Image]]:
    """Seek across long recordings, decode consecutively inside short windows."""
    import av

    path, original, _ = source
    if photo:
        try:
            with Image.open(original) as im:
                yield 0.0, ImageOps.exif_transpose(im).convert("RGB").resize(size)
            return
        except (OSError, ValueError):
            pass  # Try the preview for formats unsupported by Pillow.

    # Aim just inside EOF. A low-fps stream can have a much earlier last PTS.
    targets = np.linspace(start, max(start, end - 0.05), count)
    step = (end - start) / max(1, count - 1)
    last_time = -1.0
    for filename in dict.fromkeys((path, original)):
        try:
            with av.open(filename) as container:
                stream = next((s for s in container.streams.video
                               if not (s.disposition & s.disposition.attached_pic)), None)
                if stream is None:
                    continue
                # Frame threading speeds up continuous decoding but delays the
                # first frame after every seek. Keep sparse reads low-latency.
                stream.thread_count = 2 if sparse else 4
                if not sparse:
                    stream.thread_type = "AUTO"
                base = float(stream.time_base)
                origin = (container.start_time / av.time_base if container.start_time is not None
                          else (stream.start_time or 0) * base)
                frames = None
                for target in targets:
                    if cancel_check and cancel_check():
                        raise RuntimeError("任务已取消")
                    if target <= last_time:
                        continue
                    if frames is None or sparse:
                        if target > 0:
                            container.seek(int((origin + target) / base), stream=stream, backward=True)
                        frames = container.decode(stream)
                    picked = None
                    # Reuse nearby keyframes for the coarse scan only. In a local
                    # window every sample is taken at/after its target, up to EOF.
                    lead = min(1.0, step / 3) if sparse and target < targets[-1] else 0.0
                    for frame in frames:
                        if frame.pts is None:
                            continue
                        t = max(0.0, float(frame.pts * frame.time_base) - origin)
                        if t >= end:
                            break
                        if t < start - 1e-6 or t <= last_time:
                            continue
                        picked = (t, frame)
                        if t >= target - lead - 1e-6:
                            break
                    if picked is None:
                        continue
                    last_time, frame = picked
                    turns = round(getattr(frame, "rotation", 0) / 90) % 4
                    w, h = size[::-1] if turns % 2 else size
                    image = frame.reformat(width=w, height=h, format="rgb24").to_image()
                    if turns:
                        image = image.rotate(90 * turns, expand=True)
                    yield last_time, image
                    if photo:
                        return
        except (av.error.FFmpegError, OSError, ValueError):
            pass  # Missing or unreadable preview: try the source from the last known position.
        if last_time >= targets[-1] - 0.25:
            return


def _read_visual_index(project: ProjectState) -> Dict[str, Tuple[List[Dict], np.ndarray]]:
    """Reuse only current assets with matching source fingerprints and row order."""
    pdir = project_dir(project.id)
    try:
        meta = (pdir / "visual_index_meta.json").read_bytes()
        with np.load(pdir / "visual_index.npz", allow_pickle=False) as data:
            if str(data["metadata_hash"]) != hashlib.sha256(meta).hexdigest():
                return {}
            rows = json.loads(meta)
            mat = data["embeddings"]
        if mat.ndim != 2 or len(rows) != len(mat):
            return {}
        grouped: Dict[str, List[int]] = {}
        for i, row in enumerate(rows):
            grouped.setdefault(row["asset_id"], []).append(i)
        cached = {}
        for asset in project.assets:
            indices = grouped.get(asset.id)
            if not indices or not Path(asset.source_path).is_file():
                continue
            signature = _source_key(asset)[2]
            if all(rows[i]["signature"] == signature for i in indices):
                cached[asset.id] = ([rows[i] for i in indices], mat[indices])
        return cached
    except (OSError, KeyError, TypeError, IndexError, ValueError, EOFError, BadZipFile):
        return {}  # Legacy/incomplete index: retain transcript search until rebuilt.


def index_project_visuals(
    project: ProjectState,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict:
    """Build or incrementally update the project's on-disk Chinese-CLIP index."""
    pdir = project_dir(project.id)
    valid_assets = [a for a in project.assets if Path(a.source_path).is_file()
                    and (a.media_type == "image" or a.duration > 0)]
    if not valid_assets:
        raise ValueError("当前工程没有可用的本地视频素材")

    cached = _read_visual_index(project)
    provider = None
    chunks: List[np.ndarray] = []
    meta_rows: List[Dict] = []
    for ai, asset in enumerate(valid_assets):
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")
        if progress_cb:
            pct = 25.0 + ai / len(valid_assets) * 68.0
            progress_cb(pct, f"建立本地视觉索引 [{ai + 1}/{len(valid_assets)}]: {asset.name}")
        if asset.id in cached:
            rows, mat = cached[asset.id]
            meta_rows.extend(rows)
            chunks.append(mat)
            continue

        if provider is None:
            _load_cn_clip()
            provider = LocalChineseClipVisionProvider(use_matting=False)
        source = _source_key(asset)
        photo = asset.media_type == "image"
        stride = 2.0 if asset.duration <= 60.0 else 4.0
        count = 1 if photo else min(_MAX_INDEX_FRAMES, math.ceil(asset.duration / stride) + 1)
        frames = _sample_frames(source, 0, asset.duration, count, (224, 224),
                                photo=photo, sparse=asset.duration > 60, cancel_check=cancel_check)
        while True:
            batch = list(islice(frames, 16))
            if not batch:
                break
            embs = provider.encode_images([im for _, im in batch])
            if embs is None or len(embs) != len(batch):
                raise RuntimeError("本地视觉模型未能编码画面")
            chunks.append(embs)
            for t, _ in batch:
                meta_rows.append({
                    "asset_id": asset.id, "asset_name": asset.name, "source_time": round(t, 6),
                    "thumbnail_url": asset.thumbnail_url, "signature": source[2],
                })

    if not chunks:
        raise RuntimeError("未能为任何视频素材提取画面帧")
    if cancel_check and cancel_check():
        raise RuntimeError("任务已取消")

    # Readers reject mismatched pairs, including a concurrent interrupted rebuild.
    meta = json.dumps(meta_rows, ensure_ascii=False).encode()
    temp = pdir / f"visual_index_{uuid.uuid4().hex}.npz"
    try:
        np.savez_compressed(temp, embeddings=np.concatenate(chunks), metadata_hash=hashlib.sha256(meta).hexdigest())
        temp.with_suffix(".json").write_bytes(meta)
        temp.replace(pdir / "visual_index.npz")
        temp.with_suffix(".json").replace(pdir / "visual_index_meta.json")
    finally:
        temp.unlink(missing_ok=True)
        temp.with_suffix(".json").unlink(missing_ok=True)

    if progress_cb:
        progress_cb(100, f"本地视觉语义索引构建完成（共索引 {len(meta_rows)} 个关键画面帧）")
    return {"indexed_frames": len(meta_rows), "asset_count": len({r["asset_id"] for r in meta_rows})}


def search_project_visuals(project: ProjectState, query: str, top_k: int = 8) -> Dict:
    """Search current assets by transcript and visual similarity."""
    q = (query or "").strip()
    if not q:
        return {"hits": [], "indexed": False}

    assets = {a.id: a for a in project.assets}
    hits: List[Dict] = []
    clips = sorted((c for c in project.clips if not c.disabled and c.track.startswith("V")),
                   key=lambda c: (c.track != "V1", c.timeline_start))

    def add_hit(aid: str, t: float, score: float, reason: str) -> None:
        asset = assets[aid]
        timeline_time = None
        for clip in clips:
            if clip.asset_id == aid and clip.source_start <= t < clip.source_end:
                offset = source_offset_to_timeline_offset(clip, t - clip.source_start)
                timeline_time = round(clip.timeline_start + offset, 6)
                break
        hits.append({
            "asset_id": aid, "asset_name": asset.name, "source_time": t, "timeline_time": timeline_time,
            "score": round(score, 3), "reason": reason, "thumbnail_url": asset.thumbnail_url,
        })

    for sub in project.subtitles:
        if sub.asset_id not in assets or sub.is_silence or sub.deleted:
            continue
        if q.lower() in sub.text.lower() or q.lower() in (sub.secondary_text or "").lower():
            add_hit(sub.asset_id, sub.source_start, 0.95, f"台词命中：「{sub.text.strip()[:22]}」")

    cached = _read_visual_index(project)
    if cached:
        _load_cn_clip()
        vector = LocalChineseClipVisionProvider(use_matting=False).encode_text(q)
        if vector is None:
            raise RuntimeError("本地视觉模型未能编码查询")
        for aid, (rows, mat) in cached.items():
            sims = mat @ vector
            picked: List[float] = []
            for i in np.argsort(-sims):
                t = float(rows[i]["source_time"])
                if any(abs(t - prev) < 4.0 for prev in picked):
                    continue
                sc = float(sims[i])
                pct = int(max(0.0, min(1.0, (sc - 0.12) / 0.25)) * 100)
                add_hit(aid, t, sc, f"本地视觉语义匹配 ({pct}%)")
                picked.append(t)
                if len(picked) >= top_k:
                    break

    hits.sort(key=lambda x: -x["score"])
    return {"hits": hits[:top_k], "indexed": bool(cached)}


# ---------------- Local Auto Highlight Shot Picker (Stage 4) ---------------- #
@dataclass
class _FrameQuality:
    time: float
    score: float
    reason: str
    appearance: np.ndarray
    screen_like: bool


def _bright_portrait_panel(gray: np.ndarray) -> bool:
    """A soft cue for a lit portrait display missed by a shot's majority labels."""
    import cv2

    height, width = gray.shape
    _, _, components, _ = cv2.connectedComponentsWithStats((gray > 0.78).astype(np.uint8))
    for x, y, w, h, area in components[1:].tolist():
        if not (0.003 * gray.size <= area <= 0.40 * gray.size and 0.32 <= w / h <= 0.85):
            continue
        # A bright skyline/silhouette is usually irregular or lacks a dark surround.
        if area < 0.58 * w * h:
            continue
        border = max(2, w // 4)
        around = gray[max(0, y - border):min(height, y + h + border),
                      max(0, x - border):min(width, x + w + border)]
        panel = gray[y:y+h, x:x+w]
        outside = (around.sum() - panel.sum()) / max(1, around.size - panel.size)
        if outside < 0.42 and panel.mean() - outside > 0.35:
            return True
    return False


@lru_cache(maxsize=192)
def _measure_window(source: Tuple[str, str, str], start: float, end: float,
                    sparse: bool, photo: bool = False) -> List[_FrameQuality]:
    """Cache only compact visual features. Speech and manual tags can change between runs."""
    duration = end - start
    count = min(_MAX_SCAN_FRAMES, math.ceil(duration / 2) + 1) if sparse else math.ceil(duration * 2) + 1
    frames = _sample_frames(source, start, end, 1 if photo else count, (240, 135), photo=photo, sparse=sparse)
    results = []
    prev_gray = None
    for t, im in frames:
        rgb = np.asarray(im, dtype=np.float32) / 255.0
        gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
        lap = (-4.0 * gray[1:-1, 1:-1] + gray[:-2, 1:-1] + gray[2:, 1:-1]
               + gray[1:-1, :-2] + gray[1:-1, 2:])
        sharp = float(np.var(lap)) * 450.0
        maximum = rgb.max(axis=2)
        sat = float(np.mean((maximum - rgb.min(axis=2)) / (maximum + 1e-4)))
        contrast = float(np.std(gray))
        # Sparse samples may be minutes apart. Never interpret their difference as shake.
        motion = 0.05 if sparse or prev_gray is None else float(np.mean(np.abs(gray - prev_gray)))
        prev_gray = gray
        score = (min(1.0, sharp) * 0.36 + min(1.0, sat * 1.8) * 0.22
                 + min(1.0, contrast * 3.5) * 0.18 + max(0.0, 1.0 - abs(motion - 0.07) * 5.0) * 0.14)
        reasons = [label for label, ok in (("画面清晰锐利", sharp > 0.35), ("色彩饱满", sat > 0.28)) if ok]
        reason = " · ".join(reasons) or "平稳构图镜头"
        appearance = np.asarray(im.resize((4, 3)), dtype=np.float32).ravel() / 255.0
        results.append(_FrameQuality(t, score, reason, appearance, _bright_portrait_panel(gray)))
    return results


@dataclass
class _Highlight:
    asset: MediaAsset
    start: float
    length: float
    score: float
    reason: str
    appearance: np.ndarray
    preferred: bool = False
    scene: str = ""
    action: str = ""
    duplicate: str = ""


_SCREEN_OR_DATA = (
    "手机", "屏幕", "视频通话", "视频电话", "通话界面", "聊天记录", "个人信息", "电话号码", "身份证",
    "银行卡", "二维码", "条形码", "面单", "快递单", "取件码", "收件人", "收货地址", "运单", "证件",
    "phone screen", "video call", "personal information", "shipping label",
)


@dataclass
class _ShotHint:
    segment: SceneSegment
    scene: str
    action: str
    change: bool
    risk: float
    adjustment: float

    def kept_window(self, length: float) -> Tuple[float, float]:
        """Center the requested duration within the user's reviewed trim."""
        s = self.segment
        lo = s.trim_start_us / 1e6 if s.trim_start_us is not None else s.trim_start
        hi = s.trim_end_us / 1e6 if s.trim_end_us is not None else s.trim_end
        lo = max(s.source_start, lo if lo is not None else s.source_start)
        hi = min(s.source_end, hi if hi is not None else s.source_end)
        length = min(length, max(0.0, hi - lo))
        return (lo + hi - length) / 2, length


def _inspection_hints(project: ProjectState) -> Tuple[Dict[str, List[_ShotHint]], Dict[str, List[float]]]:
    """Read current reviews and captions every time, independently of the pixel cache."""
    hints: Dict[str, List[_ShotHint]] = {}
    sensitive_frames: Dict[str, List[float]] = {}
    if not (project_dir(project.id) / "inspection.db").is_file():
        return hints, sensitive_frames

    store = SegmentStore(project.id)
    segments = store.list_segments(sort_by="source_start")
    if not segments:
        return hints, sensitive_frames

    for s in segments:
        text = " ".join([s.summary, s.scene_type, *s.tags, *s.subjects, *s.actions]).lower()
        # Prefer specific settings in a multi-frame caption over generic indoor/outdoor tags.
        scene = next((k for k in SCENE_TYPE_PROMPTS if k not in ("室内", "室外", "街道", "道路") and k in text), "")
        if not scene and s.scene_type != "unknown":
            scene = s.scene_type
        action = next((k for k in ACTION_PROMPTS if k in text and k not in ("移动", "静止观赏")), "")
        change = any(k in text for k in ("进入", "离开", "穿过", "驶入", "驶出", "走出", "转向", "转弯",
                                          "入口", "出口", "切换", "打开", "展开", "跳起", "落下", "升起", "亮起"))
        change |= "穿行" in text and sum(k in s.summary for k in SCENE_TYPE_PROMPTS) >= 2
        # Subtitles mentioning a phone do not imply that its screen is visible.
        risk = 0.65 if any(k in text for k in _SCREEN_OR_DATA) else 0.0
        if any(k in text for k in ("包裹", "快递站", "电子设备", "显示器")):
            risk = max(risk, 0.25)
        adjustment = 0.13 * change + 0.07 * bool(action) + 0.08 * s.is_favorite
        if any(k in text for k in ("反复", "翻找", "机械重复", "杂物", "长时间静止", "近纯色", "暗场")):
            adjustment -= 0.20
        if s.duplicate_group_id and not s.is_duplicate_recommended:
            adjustment -= 0.12
        hints.setdefault(s.asset_id, []).append(_ShotHint(s, scene, action, change, risk, adjustment))

    counts = Counter(h.scene for group in hints.values() for h in group)
    for group in hints.values():
        for hint in group:
            if hint.scene and hint.scene not in ("室内", "室外", "夜景"):
                hint.adjustment += 0.10 / math.sqrt(counts[hint.scene])
    # Majority voting can hide a brief close-up of a screen in a longer shot.
    for frame in store.list_frames():
        text = " ".join([frame.caption, *frame.objects, *frame.actions]).lower()
        if any(k in text for k in _SCREEN_OR_DATA):
            sensitive_frames.setdefault(frame.asset_id, []).append(frame.timestamp)
    return hints, sensitive_frames


def _choose_diverse(candidates: List[_Highlight], limit: int) -> List[_Highlight]:
    """Greedy selection with hard overlap suppression, soft time, source and visual diversity."""
    if not candidates:
        return []
    scores = np.array([c.score for c in candidates])
    preferred = np.array([c.preferred for c in candidates])
    starts = np.array([c.start for c in candidates])
    lengths = np.array([c.length for c in candidates])
    looks = np.stack([c.appearance for c in candidates])
    source_ids = np.array([c.asset.id for c in candidates])
    scenes = np.array([c.scene for c in candidates])
    actions = np.array([c.action for c in candidates])
    duplicates = np.array([c.duplicate for c in candidates])
    penalty = np.zeros(len(scores))
    chosen = []
    for _ in range(limit):
        ranked = scores - penalty
        if np.any(preferred & np.isfinite(scores)):
            ranked[~preferred] = -np.inf
        i = int(np.argmax(ranked))
        if not np.isfinite(scores[i]):
            break
        pick = candidates[i]
        chosen.append(pick)
        same = source_ids == source_ids[i]
        distances = np.abs(starts - pick.start)
        scores[same & (starts < pick.start + pick.length - 1e-6) &
               (starts + lengths > pick.start + 1e-6)] = -np.inf
        near = np.maximum(0, 1 - distances / max(pick.length * 2, pick.asset.duration - pick.length))
        similar = np.maximum(0, 1 - np.mean(np.abs(looks - looks[i]), axis=1) / 0.18)
        repeat = same * (0.10 + 0.16 * near) + similar * 0.12
        if pick.scene:
            repeat += 0.16 * (scenes == pick.scene)
        if pick.action:
            repeat += 0.07 * (actions == pick.action)
        if pick.duplicate:
            repeat += 0.25 * (duplicates == pick.duplicate)
        penalty = np.maximum(penalty, repeat)
    return chosen


def analyze_highlight_shots(
    project: ProjectState,
    max_shots: int = 6,
    clip_len_sec: float = 4.0,
) -> Dict:
    """Scan the entire recording, then refine only a bounded number of promising windows."""
    speech: Dict[str, List[Tuple[float, float]]] = {}
    for sub in project.subtitles:
        if not sub.is_silence and not sub.deleted:
            speech.setdefault(sub.asset_id, []).append((sub.source_start, sub.source_end))

    hints, sensitive_frames = _inspection_hints(project)

    def candidate(asset: MediaAsset, start: float, length: float, frames: List[_FrameQuality],
                  preferred: bool = False) -> Optional[_Highlight]:
        if length <= 0 or start + length > asset.duration + 1e-6:
            return None
        middle = frames[len(frames) // 2]
        score = sum(f.score for f in frames) / len(frames)
        reason = middle.reason
        if any(s < start + length and e > start for s, e in speech.get(asset.id, ())):
            score += 0.14
            reason += " · 含口播内容"
        if asset.tag == "highlight":
            score += 0.22
            reason += " · 已标高光"
        shot = _Highlight(asset, start, length, score, reason, middle.appearance, preferred)
        end = start + length
        overlaps = [h for h in hints.get(asset.id, ())
                    if h.segment.source_start < end - 1e-6 and h.segment.source_end > start + 1e-6]
        if any(h.segment.review_status == "REJECT" for h in overlaps):
            return None
        if not preferred and any(h.segment.review_status == "KEEP" for h in overlaps):
            return None  # Explicit KEEP candidates below honor trims and short segments.
        if overlaps:
            hint = max(overlaps, key=lambda h: min(end, h.segment.source_end) - max(start, h.segment.source_start))
            s = hint.segment
            shot.scene, shot.action, shot.duplicate = hint.scene, hint.action, s.duplicate_group_id or ""
            if s.score.overall > 0:
                shot.score = 0.60 * shot.score + 0.40 * s.score.overall / 100
            shot.score += hint.adjustment
            labels = [x for x in (hint.scene, hint.action, "场景变化" if hint.change else "") if x]
            if labels:
                shot.reason = " · ".join(labels + [reason])
        risk = max((h.risk for h in overlaps), default=0.0)
        if any(start - 3 <= t < end + 3 for t in sensitive_frames.get(asset.id, ())):
            risk = max(risk, 0.65)
        panels = sum(f.screen_like for f in frames)
        if panels:
            # A single bright sign occasionally resembles a display. Repeated
            # detections, or the sole sample in a coarse seed, matter more.
            risk = max(risk, 0.55 if panels >= 2 or len(frames) == 1 else 0.15)
        if risk:
            shot.score -= risk
            shot.reason = "疑似屏幕或个人信息，请复核" if panels or risk > 0.5 else "含设备或包裹，请复核"
        if preferred:
            shot.reason = "已标保留 · " + shot.reason
        return shot

    def kept_candidates(asset: MediaAsset, lo: float, hi: float, frames: List[_FrameQuality]) -> Iterator[_Highlight]:
        # Explicit anchors prevent missing a short KEEP between two coarse samples.
        for hint in hints.get(asset.id, ()):
            if hint.segment.review_status != "KEEP":
                continue
            start, length = hint.kept_window(clip_len_sec)
            if start < lo - 1e-6 or start + length > hi + 1e-6 or not frames:
                continue
            span = [f for f in frames if start <= f.time < start + length]
            if not span:
                span = [min(frames, key=lambda f: abs(f.time - start - length / 2))]
            item = candidate(asset, start, length, span, preferred=True)
            if item:
                yield item

    def local_windows(asset: MediaAsset, lo: float, hi: float) -> List[_Highlight]:
        frames = _measure_window(sources[asset.id], lo, hi, False, asset.media_type == "image")
        if not frames:
            return []
        windows = list(kept_candidates(asset, lo, hi, frames))
        if asset.media_type == "image" or asset.duration <= clip_len_sec:
            item = candidate(asset, 0.0, min(asset.duration, clip_len_sec), frames)
            return windows + ([item] if item else [])
        last = max(lo, hi - clip_len_sec)
        for start in [*np.arange(lo, last, 0.5), last]:
            span = [f for f in frames if start <= f.time < start + clip_len_sec]
            if span:
                item = candidate(asset, float(start), clip_len_sec, span)
                if item:
                    windows.append(item)
        return windows

    assets = [a for a in project.assets if a.tag != "reject" and a.duration > 0 and Path(a.source_path).is_file()]
    sources = {a.id: _source_key(a) for a in assets}
    long_takes = [a for a in assets if a.duration > 60 and a.media_type == "video"]
    candidates = [c for a in assets if a.duration <= 60 or a.media_type == "image"
                  for c in local_windows(a, 0.0, a.duration)]
    seeds = []
    if long_takes:
        # Two independent readers keep CPU and memory use bounded on 4K originals.
        with ThreadPoolExecutor(max_workers=2) as pool:
            scans = pool.map(lambda a: _measure_window(sources[a.id], 0.0, a.duration, True), long_takes)
            for asset, frames in zip(long_takes, scans):
                seeds.extend(kept_candidates(asset, 0.0, asset.duration, frames))
                for f in frames:
                    start = max(0.0, min(f.time - clip_len_sec / 2, asset.duration - clip_len_sec))
                    item = candidate(asset, start, clip_len_sec, [f])
                    if item:
                        seeds.append(item)

    # Budget applies across the whole project, so requesting six clips costs at
    # most twelve fine scans, regardless of total material duration.
    for seed in _choose_diverse(seeds, max_shots * 2):
        margin = min(4.0, seed.length)
        lo = max(0.0, seed.start - margin)
        hi = min(seed.asset.duration, seed.start + seed.length + margin)
        candidates.extend(local_windows(seed.asset, lo, hi))

    picks = _choose_diverse(candidates, max_shots)
    return {"highlights": [
        {
            "asset_id": c.asset.id, "asset_name": c.asset.name,
            "source_start": round(c.start, 6), "source_end": min(c.asset.duration, round(c.start + c.length, 6)),
            "score": round(max(0.0, min(0.99, c.score)), 3), "reason": c.reason,
            "thumbnail_url": c.asset.thumbnail_url,
        }
        for c in sorted(picks, key=lambda p: (not p.preferred, -p.score))
    ]}


def render_privacy_blur_video(
    project_id: str,
    src_asset: MediaAsset,
    clip: TimelineClip,
    init_x: float = 0.5,
    init_y: float = 0.35,
    radius: float = 0.14,
    strength: int = 24,
    track_motion: bool = True,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Path:
    """
    Local offline tracked regional privacy blur / mosaic (passerby face or license plate).
    Uses local NCC tracker when track_motion=True, then applies a feathered circular blur only inside the region.
    """
    import re
    from datetime import datetime
    from services.media import _build_pwl_expr

    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:24]
    out_mp4 = media_dir / f"Blur_{safe_stem}_{ts}.mp4"

    s = max(0.0, clip.source_start)
    dur = max(0.2, clip.source_end - clip.source_start)

    if track_motion:
        if progress_cb:
            progress_cb(15, f"正在追踪打码目标 ({src_asset.name})...")
        sample_fps = 3.0 if dur <= 30.0 else 1.5
        frames = _extract_sampled_frames(src_asset.source_path, s, dur, sample_fps, 320, 180)
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")
        pts = _track_patch_ncc(frames, init_x, init_y) if frames else [(init_x, init_y)]
        n = len(pts)
        step = max(1, n // 18)
        idxs = sorted(set(list(range(0, n, step)) + [n - 1]))
        x_pts = [(round((i / max(1, n - 1)) * dur, 3), max(0.05, min(0.95, pts[i][0]))) for i in idxs]
        y_pts = [(round((i / max(1, n - 1)) * dur, 3), max(0.05, min(0.95, pts[i][1]))) for i in idxs]
    else:
        x_pts = [(0.0, max(0.05, min(0.95, init_x)))]
        y_pts = [(0.0, max(0.05, min(0.95, init_y)))]

    if progress_cb:
        progress_cb(48, "正在渲染局部跟踪隐私打码...")

    w, h = src_asset.width, src_asset.height
    rad_px = max(24, int(round(min(w, h) * max(0.04, min(0.4, radius)))))
    box_w = min(w, (rad_px * 2) // 2 * 2)
    box_h = min(h, (rad_px * 2) // 2 * 2)
    blur_r = max(6, min(30, int(strength // 2)))

    cx_expr = _build_pwl_expr([(t, px * w - box_w / 2.0) for t, px in x_pts])
    cy_expr = _build_pwl_expr([(t, py * h - box_h / 2.0) for t, py in y_pts])

    # Build circular-feathered regional blur overlay on top of clean original video
    fc = (
        f"[0:v]split=2[orig][blur_src];"
        f"[blur_src]boxblur={blur_r}:2,format=rgba,"
        f"crop={box_w}:{box_h}:x='max(0,min(iw-{box_w},{cx_expr}))':y='max(0,min(ih-{box_h},{cy_expr}))'[patch];"
        f"[orig][patch]overlay=x='max(0,min(W-{box_w},{cx_expr}))':y='max(0,min(H-{box_h},{cy_expr}))'[vout]"
    )

    nvenc = check_nvenc_support()
    if nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "18", "-pix_fmt", "yuv420p"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]

    cmd = [
        FFMPEG_BIN, "-y",
        "-ss", f"{s:.4f}", "-t", f"{dur:.4f}", "-i", src_asset.source_path,
        "-filter_complex", fc, "-map", "[vout]", "-map", "0:a?",
        *v_enc, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
        str(out_mp4),
    ]
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    if proc_cb:
        proc_cb(proc)
    _, err = proc.communicate()
    if cancel_check and cancel_check():
        if out_mp4.exists():
            try:
                out_mp4.unlink()
            except Exception:
                pass
        raise RuntimeError("任务已取消")
    if proc.returncode != 0:
        raise RuntimeError(f"隐私打码渲染失败: {err.decode('utf-8', errors='replace')[-400:]}")
    if progress_cb:
        progress_cb(90, "局部跟踪打码完成，正在生成代理与波形...")
    return out_mp4


def _inpaint_coons_patch(frame: np.ndarray, x0: int, y0: int, bw: int, bh: int) -> None:
    """
    Fast vectorized 4-edge Coons bilinear boundary interpolation with smooth outer feathering.
    In-place inpaints frame[y0:y0+bh, x0:x0+bw] using the 1-2px ring surrounding the box.
    """
    H, W = frame.shape[:2]
    x0 = max(2, min(W - 6, int(x0)))
    y0 = max(2, min(H - 6, int(y0)))
    x1 = min(W - 2, x0 + max(4, int(bw)))
    y1 = min(H - 2, y0 + max(4, int(bh)))
    pw = x1 - x0
    ph = y1 - y0
    if pw < 2 or ph < 2:
        return

    # Sample slightly averaged 2-pixel border strips to suppress sensor noise
    top = 0.5 * (frame[y0 - 1, x0:x1].astype(np.float32) + frame[y0 - 2, x0:x1].astype(np.float32))
    bot = 0.5 * (frame[y1, x0:x1].astype(np.float32) + frame[min(H - 1, y1 + 1), x0:x1].astype(np.float32))
    left = 0.5 * (frame[y0:y1, x0 - 1].astype(np.float32) + frame[y0:y1, x0 - 2].astype(np.float32))
    right = 0.5 * (frame[y0:y1, x1].astype(np.float32) + frame[y0:y1, min(W - 1, x1 + 1)].astype(np.float32))

    tl = 0.5 * (top[0] + left[0])
    tr = 0.5 * (top[-1] + right[0])
    bl = 0.5 * (bot[0] + left[-1])
    br = 0.5 * (bot[-1] + right[-1])

    u = np.linspace(0.0, 1.0, pw, dtype=np.float32)[None, :, None]
    v = np.linspace(0.0, 1.0, ph, dtype=np.float32)[:, None, None]

    horiz = (1.0 - u) * left[:, None, :] + u * right[:, None, :]
    vert = (1.0 - v) * top[None, :, :] + v * bot[None, :, :]
    corner = (
        (1.0 - u) * (1.0 - v) * tl
        + u * (1.0 - v) * tr
        + (1.0 - u) * v * bl
        + u * v * br
    )
    fill = np.clip(horiz + vert - corner, 0.0, 255.0)

    # Smooth 2px border blend so the patch merges seamlessly with surrounding pixels
    fe = min(3, max(1, min(pw, ph) // 6))
    wx = np.ones(pw, dtype=np.float32)
    wy = np.ones(ph, dtype=np.float32)
    if fe > 0:
        ramp = np.linspace(0.25, 1.0, fe, dtype=np.float32)
        wx[:fe] = ramp
        wx[-fe:] = ramp[::-1]
        wy[:fe] = ramp
        wy[-fe:] = ramp[::-1]
    alpha = (wy[:, None] * wx[None, :])[:, :, None]

    orig = frame[y0:y1, x0:x1].astype(np.float32)
    blended = orig * (1.0 - alpha) + fill * alpha
    frame[y0:y1, x0:x1] = np.clip(blended, 0.0, 255.0).astype(np.uint8)


def render_object_removal_video(
    project_id: str,
    src_asset: MediaAsset,
    clip: TimelineClip,
    x: float = 0.76,
    y: float = 0.05,
    w_norm: float = 0.18,
    h_norm: float = 0.08,
    mode: str = "delogo",
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Path:
    """
    100% local offline video/image watermark & object removal (消除笔 / 去水印):
      - mode="delogo": Native FFmpeg `delogo` boundary-interpolated removal (ideal for static watermarks/timestamps/blemishes).
      - mode="tracked_patch": Local NCC motion tracking + per-frame Coons boundary interpolation (ideal for moving objects).
    """
    import re
    from datetime import datetime

    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:24]

    W, H = max(16, int(src_asset.width)), max(16, int(src_asset.height))
    bw = max(8, min(W - 6, int(round(max(0.02, min(0.7, w_norm)) * W))))
    bh = max(8, min(H - 6, int(round(max(0.02, min(0.7, h_norm)) * H))))
    bx = max(2, min(W - bw - 2, int(round(max(0.0, min(0.96, x)) * W))))
    by = max(2, min(H - bh - 2, int(round(max(0.0, min(0.96, y)) * H))))

    # Handle static images directly as crisp lossless PNG!
    if getattr(src_asset, "media_type", "video") == "image":
        if progress_cb:
            progress_cb(30, f"正在对图片执行局部消除修复 ({src_asset.name})...")
        out_png = media_dir / f"Clean_{safe_stem}_{ts}.png"
        im = Image.open(src_asset.source_path).convert("RGB")
        arr = np.array(im, dtype=np.uint8)
        _inpaint_coons_patch(arr, bx, by, bw, bh)
        Image.fromarray(arr).save(str(out_png), format="PNG")
        if progress_cb:
            progress_cb(90, "图片局部消除修复完成")
        return out_png

    out_mp4 = media_dir / f"Clean_{safe_stem}_{ts}.mp4"
    s = max(0.0, clip.source_start)
    dur = max(0.2, clip.source_end - clip.source_start)
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

    nvenc = check_nvenc_support()
    if nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "18", "-pix_fmt", "yuv420p"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]

    if mode != "tracked_patch":
        if progress_cb:
            progress_cb(35, f"正在执行本地 Delogo 区域消除 ({bx},{by} {bw}x{bh})...")
        vf = f"delogo=x={bx}:y={by}:w={bw}:h={bh}:show=0"
        cmd = [
            FFMPEG_BIN, "-y",
            "-ss", f"{s:.4f}", "-t", f"{dur:.4f}", "-i", src_asset.source_path,
            "-vf", vf,
            *v_enc, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
            str(out_mp4),
        ]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
        if proc_cb:
            proc_cb(proc)
        _, err = proc.communicate()
        if cancel_check and cancel_check():
            if out_mp4.exists():
                try:
                    out_mp4.unlink()
                except Exception:
                    pass
            raise RuntimeError("任务已取消")
        if proc.returncode != 0:
            raise RuntimeError(f"区域消除渲染失败: {err.decode('utf-8', errors='replace')[-400:]}")
        if progress_cb:
            progress_cb(90, "区域消除完成，正在生成代理与波形...")
        return out_mp4

    # Tracked moving-object removal: NCC track -> stream RGB24 frames -> Coons inpaint -> encode with original audio
    if progress_cb:
        progress_cb(12, f"正在追踪动态消除目标 ({src_asset.name})...")
    cx0 = (bx + bw * 0.5) / float(W)
    cy0 = (by + bh * 0.5) / float(H)
    sample_fps = 4.0 if dur <= 30.0 else 2.0
    frames_small = _extract_sampled_frames(src_asset.source_path, s, dur, sample_fps, 320, 180)
    if cancel_check and cancel_check():
        raise RuntimeError("任务已取消")
    pts = _track_patch_ncc(frames_small, cx0, cy0) if frames_small else [(cx0, cy0)]
    n_pts = len(pts)

    fps = max(12.0, min(60.0, float(src_asset.fps or 30.0)))
    # Cap tracked frame processing width to 1920 to keep memory & speed snappy
    proc_w, proc_h = W, H
    if max(W, H) > 1920:
        scale_r = 1920.0 / max(W, H)
        proc_w = max(16, int(round(W * scale_r)) // 2 * 2)
        proc_h = max(16, int(round(H * scale_r)) // 2 * 2)
    scale_x = proc_w / float(W)
    scale_y = proc_h / float(H)
    pbw = max(8, int(round(bw * scale_x)))
    pbh = max(8, int(round(bh * scale_y)))

    if progress_cb:
        progress_cb(30, "正在逐帧修复动态消除区域...")

    dec_cmd = [
        FFMPEG_BIN, "-loglevel", "error",
        "-ss", f"{s:.4f}", "-t", f"{dur:.4f}", "-i", src_asset.source_path,
        "-vf", f"scale={proc_w}:{proc_h},fps={fps:.4f}",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]
    enc_cmd = [
        FFMPEG_BIN, "-y", "-loglevel", "error",
        "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{proc_w}x{proc_h}", "-r", f"{fps:.4f}", "-i", "-",
        "-ss", f"{s:.4f}", "-t", f"{dur:.4f}", "-i", src_asset.source_path,
        "-map", "0:v:0", "-map", "1:a?",
        *v_enc, "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart",
        str(out_mp4),
    ]
    dec = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    if proc_cb:
        proc_cb(enc)

    frame_bytes = proc_w * proc_h * 3
    total_est = max(1, int(round(dur * fps)))
    f_idx = 0
    try:
        while True:
            if cancel_check and cancel_check():
                raise RuntimeError("任务已取消")
            raw = dec.stdout.read(frame_bytes) if dec.stdout else b""
            if len(raw) < frame_bytes:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((proc_h, proc_w, 3)).copy()
            frac = min(1.0, f_idx / float(max(1, total_est - 1)))
            pos_f = frac * max(0, n_pts - 1)
            i0 = int(pos_f)
            i1 = min(n_pts - 1, i0 + 1)
            t_interp = pos_f - i0
            cx = pts[i0][0] * (1.0 - t_interp) + pts[i1][0] * t_interp
            cy = pts[i0][1] * (1.0 - t_interp) + pts[i1][1] * t_interp
            px0 = int(round(cx * proc_w - pbw * 0.5))
            py0 = int(round(cy * proc_h - pbh * 0.5))
            _inpaint_coons_patch(frame, px0, py0, pbw, pbh)
            if enc.stdin:
                enc.stdin.write(frame.tobytes())
            f_idx += 1
            if progress_cb and f_idx % 15 == 0:
                pct = 30.0 + min(58.0, (f_idx / float(total_est)) * 58.0)
                progress_cb(pct, f"动态消除修复中 ({f_idx}/{total_est} 帧)...")
    except Exception:
        for p in (dec, enc):
            try:
                p.kill()
            except Exception:
                pass
        if out_mp4.exists():
            try:
                out_mp4.unlink()
            except Exception:
                pass
        raise
    finally:
        if enc.stdin:
            try:
                enc.stdin.close()
            except Exception:
                pass
        dec.wait()
        _, enc_err = enc.communicate()

    if enc.returncode != 0:
        raise RuntimeError(f"动态区域消除编码失败: {enc_err.decode('utf-8', errors='replace')[-400:]}")
    if progress_cb:
        progress_cb(90, "动态消除修复完成，正在生成代理与波形...")
    return out_mp4
