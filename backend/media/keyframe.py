"""
Adaptive keyframe extraction & 64-bit DCT perceptual hashing (pHash).

- `compute_dct_phash`: 32x32 grayscale -> 2D DCT (scipy.fft.dct) -> top-left 8x8
  excluding DC -> compare vs AC median -> 16-char lowercase hex string.
- `extract_adaptive_keyframes`: extracts 1..5 representative JPEG keyframes
  (max width 640px, quality=85) per SceneSegment under
  `projects/<pid>/inspection/keyframes/<segment_id>_f<idx>.jpg` and updates
  `seg.keyframe_paths` and `seg.keyframe_urls`.
"""
from __future__ import annotations

import io
import os
import subprocess
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np
from PIL import Image, ImageOps
from scipy.fft import dct

from config import FFMPEG_BIN
from inspection_schemas import FrameAnalysis, SceneSegment, sec_to_us, us_to_sec
from models import MediaAsset
from services.storage import project_dir
from services.tasks import TaskCancelledError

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
    - Longer shots (> 10s): 3-5 frames depending on duration and motion intensity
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

    if dur <= 16.0:
        n_frames = 3
    elif dur <= 22.0:
        n_frames = 4
    else:
        n_frames = 5

    if seg.motion_intensity >= 0.30:
        n_frames = min(5, n_frames + 1)

    return [round(float(x), 4) for x in np.linspace(0.12, 0.88, n_frames)]


def _resize_for_keyframe(img: Image.Image) -> Image.Image:
    rgb = img.convert("RGB")
    w, h = rgb.size
    if w > KEYFRAME_MAX_WIDTH and w > 0 and h > 0:
        new_h = max(2, int(round(h * (KEYFRAME_MAX_WIDTH / float(w)))))
        rgb = rgb.resize((KEYFRAME_MAX_WIDTH, new_h), _RESAMPLE_LANCZOS)
    return rgb


def _extract_video_frame_pil(src_path: str, timestamp_sec: float) -> Optional[Image.Image]:
    """Extract a single frame at `timestamp_sec` via FFmpeg into a PIL Image."""
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    ts = max(0.0, float(timestamp_sec))

    # Fast input seek first; fall back to accurate seek or slight rewind near EOF
    attempts = [
        [
            FFMPEG_BIN,
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            f"{ts:.3f}",
            "-i",
            src_path,
            "-frames:v",
            "1",
            "-vf",
            f"scale='min({KEYFRAME_MAX_WIDTH},iw)':-2",
            "-f",
            "image2pipe",
            "-vcodec",
            "bmp",
            "-",
        ],
        [
            FFMPEG_BIN,
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            src_path,
            "-ss",
            f"{max(0.0, ts - 0.15):.3f}",
            "-frames:v",
            "1",
            "-vf",
            f"scale='min({KEYFRAME_MAX_WIDTH},iw)':-2",
            "-f",
            "image2pipe",
            "-vcodec",
            "bmp",
            "-",
        ],
    ]
    for cmd in attempts:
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

    result: Dict[str, List[FrameAnalysis]] = {}
    total = max(1, len(segments))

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
                ts_us = sec_to_us(ts_sec)
                pil_img = _extract_video_frame_pil(str(src_path), ts_sec) if src_path.is_file() else None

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
