"""
Adaptive keyframe extraction & 64-bit DCT perceptual hashing (pHash).

- `compute_dct_phash`: 32x32 grayscale -> 2D DCT (scipy.fft.dct) -> top-left 8x8
  excluding DC -> compare vs AC median -> 16-char lowercase hex string.
- `extract_adaptive_keyframes`: extracts 1..8 representative JPEG keyframes
  (max width 640px, quality=85) per SceneSegment under
  `projects/<pid>/inspection/keyframes/<segment_id>_f<idx>.jpg` and updates
  `seg.keyframe_paths` and `seg.keyframe_urls`.
"""
from __future__ import annotations

import io
import math
import os
import subprocess
from contextlib import ExitStack
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageOps
from scipy.fft import dct

from config import FFMPEG_BIN
from inspection_schemas import FrameAnalysis, SceneSegment, sec_to_us, us_to_sec
from models import MediaAsset
from services.storage import project_dir
from services.tasks import TaskCancelledError

from .analysis_source import resolve_analysis_source

KEYFRAME_MAX_WIDTH = 640
KEYFRAME_JPEG_QUALITY = 85

try:
    _RESAMPLE_LANCZOS = Image.Resampling.LANCZOS
except AttributeError:  # pragma: no cover - Pillow < 9.1 fallback
    _RESAMPLE_LANCZOS = Image.LANCZOS  # type: ignore[attr-defined]


def compute_dct_phash(img: Image.Image) -> str:
    """
    Compute standard 64-bit DCT perceptual hash as a 16-char lowercase hex string:
      1. Convert to 32x32 grayscale.
      2. Compute 2D Type-II DCT using `scipy.fft.dct`.
      3. Extract top-left 8x8 low-frequency block and compute median excluding DC (0, 0).
      4. Compare coefficients against median (DC bit pinned to 0) -> 64-bit hex.
    """
    gray = img.convert("L").resize((32, 32), _RESAMPLE_LANCZOS)
    arr = np.asarray(gray, dtype=np.float64)
    dct_rows = dct(arr, type=2, axis=0, norm="ortho")
    dct_2d = dct(dct_rows, type=2, axis=1, norm="ortho")

    low_freq = dct_2d[:8, :8].reshape(-1)
    ac_vals = low_freq[1:]
    median_val = float(np.median(ac_vals))

    bits = low_freq > median_val
    bits[0] = False  # Exclude DC term from hash bits

    val = 0
    for bit in bits:
        val = (val << 1) | int(bool(bit))
    return f"{val:016x}"


def phash_hamming_distance(hash_a: str, hash_b: str) -> int:
    """Return Hamming distance in [0, 64] between two 16-char hex pHashes."""
    if not hash_a or not hash_b:
        return 64
    try:
        xor_val = int(hash_a, 16) ^ int(hash_b, 16)
        return xor_val.bit_count()
    except ValueError:
        return 64


def phash_similarity(hash_a: str, hash_b: str) -> float:
    """Return normalized similarity in [0.0, 1.0] between two 64-bit pHashes."""
    dist = phash_hamming_distance(hash_a, hash_b)
    return round(max(0.0, min(1.0, 1.0 - dist / 64.0)), 4)


def _select_sample_fractions(seg: SceneSegment) -> List[float]:
    """
    Adaptive keyframe placement inside a segment:
    - Images or shots <= 3.5s: 1 frame (midpoint 50%)
    - Shots <= 10s: 2 frames (25%, 75%), or 3 frames if high motion & >= 5s
    - Longer shots (> 10s): cover each 3-4s interval, up to the vision loader's
      eight-frame budget. Use bin centres so both ends of a long take are sampled.
    """
    if seg.media_type == "image":
        return [0.0]

    dur = max(0.0, (seg.source_end_us - seg.source_start_us) / 1_000_000.0)
    if dur <= 3.5:
        return [0.5]
    if dur <= 10.0:
        if seg.motion_intensity >= 0.35 and dur >= 5.0:
            return [0.20, 0.50, 0.80]
        return [0.25, 0.75]

    stride = 3.0 if seg.motion_intensity >= 0.30 else 4.0
    n_frames = min(8, math.ceil(dur / stride))
    return [(i + 0.5) / n_frames for i in range(n_frames)]


def _resize_for_keyframe(img: Image.Image) -> Image.Image:
    rgb = img.convert("RGB")
    w, h = rgb.size
    if w > KEYFRAME_MAX_WIDTH and w > 0 and h > 0:
        new_h = max(2, int(round(h * (KEYFRAME_MAX_WIDTH / float(w)))))
        rgb = rgb.resize((KEYFRAME_MAX_WIDTH, new_h), _RESAMPLE_LANCZOS)
    return rgb


class _VideoSampler:
    """Reuse a single PyAV decoder and seek by presentation time, not frame number."""

    def __init__(self, stack: ExitStack, source: str) -> None:
        import av

        self.container = stack.enter_context(av.open(source))
        self.stream = next(
            s for s in self.container.streams.video if not (s.disposition & s.disposition.attached_pic)
        )
        self.stream.thread_count = 2
        self.origin = self.stream.start_time or 0
        self.time_base = float(self.stream.time_base)
        if self.time_base <= 0:
            raise ValueError("Missing video time base")

    def sample(self, timestamp: float, end: float) -> Optional[Tuple[Image.Image, float]]:
        pts = self.origin + math.floor(timestamp / self.time_base)
        self.container.seek(pts, stream=self.stream)
        for frame in self.container.decode(self.stream):
            if frame.pts is None:
                continue
            actual = (frame.pts - self.origin) * self.time_base
            if actual < timestamp - 1e-6:
                continue
            if actual >= end or actual > timestamp + 0.25:
                return None
            # PyAV exposes the display matrix but does not apply it on decode.
            # FFmpeg fallback handles old PyAV releases and unusual rotations.
            rotation = frame.rotation % 360
            if rotation % 90:
                return None
            display_width = frame.height if rotation % 180 else frame.width
            ratio = min(1.0, KEYFRAME_MAX_WIDTH / display_width)
            resized = frame.reformat(
                width=max(1, round(frame.width * ratio)),
                height=max(1, round(frame.height * ratio)),
                format="rgb24",
            )
            img = resized.to_image()
            if rotation:
                img = img.rotate(rotation, expand=True)
            return img, actual
        return None


def _extract_video_frame_pil(src_path: str, timestamp_sec: float) -> Optional[Image.Image]:
    """Extract a single frame at `timestamp_sec` via FFmpeg into a PIL Image."""
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    ts = max(0.0, float(timestamp_sec))

    # Keep both seeks before the input: decoding a long clip from frame zero
    # for a near-EOF retry can exceed the timeout even for a healthy source.
    for seek in (ts, max(0.0, ts - 0.15)):
        cmd = [
            FFMPEG_BIN, "-hide_banner", "-loglevel", "error",
            "-ss", f"{seek:.3f}", "-i", src_path, "-map", "0:V:0",
            "-frames:v", "1", "-vf", f"scale='min({KEYFRAME_MAX_WIDTH},iw)':-2",
            "-f", "image2pipe", "-vcodec", "bmp", "-",
        ]
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=creationflags,
                timeout=30,
            )
            if proc.returncode == 0 and proc.stdout:
                with Image.open(io.BytesIO(proc.stdout)) as im:
                    return im.convert("RGB").copy()
        except Exception:
            continue
    return None


def _save_jpeg(img: Image.Image, out_path: Path) -> None:
    resized = _resize_for_keyframe(img)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    resized.save(out_path, format="JPEG", quality=KEYFRAME_JPEG_QUALITY, optimize=True)


def extract_adaptive_keyframes(
    project_id: str,
    asset: MediaAsset,
    segments: List[SceneSegment],
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, List[FrameAnalysis]]:
    """
    Extract adaptive keyframes for all `segments` of `asset`, save JPEGs under
    `projects/<pid>/inspection/keyframes/<segment_id>_f<idx>.jpg`, compute
    64-bit DCT pHash, update `seg.keyframe_paths` and `seg.keyframe_urls`,
    and return `{segment_id: [FrameAnalysis, ...]}`.
    """
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    kf_dir = project_dir(project_id) / "inspection" / "keyframes"
    kf_dir.mkdir(parents=True, exist_ok=True)
    src_path = Path(asset.source_path)

    # Pre-load image asset once if applicable
    cached_image: Optional[Image.Image] = None
    is_image_asset = asset.media_type == "image" or (
        segments and all(s.media_type == "image" for s in segments)
    )
    if is_image_asset and src_path.is_file():
        try:
            with Image.open(src_path) as raw_im:
                cached_image = ImageOps.exif_transpose(raw_im).convert("RGB").copy()
        except Exception:
            cached_image = None

    with ExitStack() as stack:
        sampler = None
        if not is_image_asset and src_path.is_file() and segments:
            try:
                sampler = _VideoSampler(stack, resolve_analysis_source(asset))
            except (ImportError, OSError, ValueError, StopIteration, AttributeError, TypeError):
                pass  # Fall back to FFmpeg with the original file.
        return _collect_keyframes(
            project_id, asset, segments, kf_dir, cached_image, sampler, progress_cb, cancel_check,
        )


def _collect_keyframes(
    project_id: str,
    asset: MediaAsset,
    segments: List[SceneSegment],
    kf_dir: Path,
    cached_image: Optional[Image.Image],
    sampler: Optional[_VideoSampler],
    progress_cb: Optional[Callable[[float, str], None]],
    cancel_check: Optional[Callable[[], bool]],
) -> Dict[str, List[FrameAnalysis]]:
    src_path = Path(asset.source_path)
    result: Dict[str, List[FrameAnalysis]] = {}
    total = max(1, len(segments))
    for seg_idx, seg in enumerate(segments):
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")

        fractions = _select_sample_fractions(seg)
        seg_frames: List[FrameAnalysis] = []
        seg_paths: List[str] = []
        seg_urls: List[str] = []

        start_sec = seg.source_start_us / 1_000_000.0
        end_sec = seg.source_end_us / 1_000_000.0
        dur_sec = max(0.0, end_sec - start_sec)

        for idx, frac in enumerate(fractions):
            if cancel_check and cancel_check():
                raise TaskCancelledError("任务已取消")

            if seg.media_type == "image":
                ts_sec = 0.0
                ts_us = 0
                pil_img = cached_image
                if pil_img is None and src_path.is_file():
                    try:
                        with Image.open(src_path) as raw_im:
                            pil_img = ImageOps.exif_transpose(raw_im).convert("RGB").copy()
                    except Exception:
                        pil_img = None
            else:
                # Keep timestamp safely inside segment & away from exact EOF
                raw_ts = start_sec + dur_sec * frac
                if dur_sec > 0.08:
                    raw_ts = min(raw_ts, max(start_sec, end_sec - 0.04))
                ts_sec = max(0.0, raw_ts)
                pil_img = None
                if sampler is not None:
                    try:
                        sample = sampler.sample(ts_sec, end_sec)
                        if sample is not None:
                            pil_img, ts_sec = sample
                    except (OSError, ValueError, AttributeError, RuntimeError):
                        sampler = None
                if pil_img is None and src_path.is_file():
                    pil_img = _extract_video_frame_pil(str(src_path), ts_sec)
                ts_us = sec_to_us(ts_sec)

            if pil_img is None:
                continue

            filename = f"{seg.segment_id}_f{idx}.jpg"
            out_path = kf_dir / filename
            _save_jpeg(pil_img, out_path)
            phash = compute_dct_phash(pil_img)
            img_url = f"/api/projects/{project_id}/inspection/keyframes/{filename}"

            frame_analysis = FrameAnalysis(
                frame_id=f"{seg.segment_id}_f{idx}",
                segment_id=seg.segment_id,
                asset_id=asset.id,
                timestamp_us=ts_us,
                timestamp=us_to_sec(ts_us),
                image_path=str(out_path),
                image_url=img_url,
                phash=phash,
            )
            seg_frames.append(frame_analysis)
            seg_paths.append(str(out_path))
            seg_urls.append(img_url)

        seg.keyframe_paths = seg_paths
        seg.keyframe_urls = seg_urls
        result[seg.segment_id] = seg_frames

        if progress_cb:
            pct = round(((seg_idx + 1) / float(total)) * 100.0, 1)
            progress_cb(pct, f"提取关键帧 ({seg_idx + 1}/{len(segments)})")

    return result
