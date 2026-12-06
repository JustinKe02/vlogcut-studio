"""
Extended media probing & deterministic file hashing for VlogCut Studio inspection.

- `compute_file_hash`: full SHA-256 for files <= 32 MB, else SHA-256 over
  file size + first / middle / last 1 MB chunks.
- `probe_asset_extended`: rich ffprobe/PIL metadata extraction (VFR detection,
  time_base, start_pts, rotation-aware orientation, capture_time fallbacks).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Optional, Tuple, Union

from config import FFPROBE_BIN
from inspection_schemas import MediaAssetInspectionMeta, OrientationType, sec_to_us
from models import MediaAsset

FULL_HASH_LIMIT_BYTES = 32 * 1024 * 1024  # 32 MB
PARTIAL_CHUNK_BYTES = 1 * 1024 * 1024     # 1 MB
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".heic"}

_EXIF_ORIENTATION_ROTATION = {
    1: 0,
    2: 0,
    3: 180,
    4: 180,
    5: 90,
    6: 90,
    7: 270,
    8: 270,
}


def compute_file_hash(path: Union[Path, str]) -> str:
    """
    Compute deterministic SHA-256 hex digest for a media file:
    - Full file content if size <= 32 MB.
    - Size header + first / middle / last 1 MB chunks if size > 32 MB.
    Returns "" if the file does not exist or cannot be read.
    """
    p = Path(path)
    if not p.is_file():
        return ""
    try:
        size = p.stat().st_size
        hasher = hashlib.sha256()
        with p.open("rb") as f:
            if size <= FULL_HASH_LIMIT_BYTES:
                while True:
                    chunk = f.read(PARTIAL_CHUNK_BYTES)
                    if not chunk:
                        break
                    hasher.update(chunk)
            else:
                hasher.update(f"size:{size}:".encode("utf-8"))
                # First 1 MB
                f.seek(0)
                hasher.update(f.read(PARTIAL_CHUNK_BYTES))
                # Middle 1 MB
                mid_offset = max(0, (size // 2) - (PARTIAL_CHUNK_BYTES // 2))
                f.seek(mid_offset)
                hasher.update(f.read(PARTIAL_CHUNK_BYTES))
                # Last 1 MB
                tail_offset = max(0, size - PARTIAL_CHUNK_BYTES)
                f.seek(tail_offset)
                hasher.update(f.read(PARTIAL_CHUNK_BYTES))
        return hasher.hexdigest()
    except OSError:
        return ""


def _parse_rational(val: Optional[str]) -> Optional[float]:
    if not val:
        return None
    s = str(val).strip()
    if not s or s == "0/0":
        return None
    if "/" in s:
        parts = s.split("/", 1)
        try:
            num = float(parts[0])
            den = float(parts[1])
            if den == 0.0:
                return None
            return num / den
        except (ValueError, TypeError):
            return None
    try:
        return float(s)
    except (ValueError, TypeError):
        return None


def _parse_duration_tag(raw: Optional[str]) -> Optional[float]:
    """Parse float seconds or HH:MM:SS.mmm duration tags."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s.upper() == "N/A":
        return None
    try:
        val = float(s)
        return val if val >= 0.0 else None
    except ValueError:
        pass
    m = re.match(r"^(\d+):(\d+):(\d+(?:\.\d+)?)$", s)
    if m:
        try:
            h, mn, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
            return h * 3600.0 + mn * 60.0 + sec
        except ValueError:
            return None
    return None


def _compute_orientation(width: int, height: int) -> OrientationType:
    if width <= 0 or height <= 0:
        return "landscape"
    if abs(width - height) / float(max(width, height)) <= 0.05:
        return "square"
    return "landscape" if width > height else "portrait"


def _file_mtime_iso(path: Path) -> str:
    try:
        if path.exists():
            return datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds")
    except OSError:
        pass
    return ""


def _normalize_exif_datetime(raw: Any) -> str:
    if not raw:
        return ""
    s = str(raw).strip()
    # EXIF format: "YYYY:MM:DD HH:MM:SS"
    m = re.match(r"^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}:\d{2}:\d{2})", s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}T{m.group(4)}"
    return s


def _extract_rotation_from_stream(v_stream: Dict[str, Any]) -> int:
    rot_val: Optional[float] = None
    for sd in v_stream.get("side_data_list") or []:
        if isinstance(sd, dict) and "rotation" in sd and sd["rotation"] is not None:
            try:
                rot_val = float(sd["rotation"])
                break
            except (ValueError, TypeError):
                pass
    if rot_val is None:
        tags = v_stream.get("tags") or {}
        if isinstance(tags, dict):
            for k in ("rotate", "ROTATE", "Rotation"):
                if k in tags and tags[k] is not None:
                    try:
                        rot_val = float(tags[k])
                        break
                    except (ValueError, TypeError):
                        pass
    if rot_val is None:
        return 0
    return int(round(rot_val)) % 360


def _pick_capture_time(
    fmt_tags: Dict[str, Any],
    v_tags: Dict[str, Any],
    asset: MediaAsset,
    path: Path,
) -> str:
    for tag_dict in (fmt_tags, v_tags):
        if not isinstance(tag_dict, dict):
            continue
        lower_map = {str(k).lower(): v for k, v in tag_dict.items() if v}
        for key in (
            "com.apple.quicktime.creationdate",
            "creation_time",
            "date",
            "date_recorded",
        ):
            val = lower_map.get(key)
            if val:
                return str(val).strip()
    if asset.creation_time:
        return str(asset.creation_time).strip()
    return _file_mtime_iso(path)


def _compute_start_pts(v_stream: Dict[str, Any], time_base: str) -> int:
    raw_pts = v_stream.get("start_pts")
    if raw_pts is not None:
        try:
            return int(raw_pts)
        except (ValueError, TypeError):
            pass
    raw_start_time = v_stream.get("start_time")
    if raw_start_time is not None:
        try:
            st = float(raw_start_time)
            tb = _parse_rational(time_base)
            if tb and tb > 0:
                return int(round(st / tb))
            return sec_to_us(st)
        except (ValueError, TypeError):
            pass
    return 0


def _probe_image_extended(
    project_id: str,
    asset: MediaAsset,
    path: Path,
    file_hash: str,
) -> MediaAssetInspectionMeta:
    from PIL import Image, ImageOps

    width = int(asset.width or 1920)
    height = int(asset.height or 1080)
    rotation = 0
    codec = path.suffix.lower().lstrip(".") or "image"
    capture_time = ""
    meta_extra: Dict[str, Any] = {}

    if path.is_file():
        try:
            meta_extra["file_size"] = path.stat().st_size
        except OSError:
            pass
        try:
            with Image.open(path) as raw_im:
                codec = (raw_im.format or codec).lower()
                meta_extra["format"] = raw_im.format or ""
                meta_extra["mode"] = raw_im.mode or ""
                meta_extra["raw_width"] = raw_im.size[0]
                meta_extra["raw_height"] = raw_im.size[1]
                try:
                    exif = raw_im.getexif()
                    if exif:
                        orient_tag = exif.get(274)
                        if orient_tag in _EXIF_ORIENTATION_ROTATION:
                            rotation = _EXIF_ORIENTATION_ROTATION[int(orient_tag)]
                        for dt_tag in (36867, 36868, 306):
                            dt_val = exif.get(dt_tag)
                            if dt_val:
                                capture_time = _normalize_exif_datetime(dt_val)
                                break
                        # Keep compact safe EXIF subset
                        exif_safe: Dict[str, Any] = {}
                        for k, label in ((271, "make"), (272, "model"), (274, "orientation"), (306, "datetime")):
                            if k in exif:
                                exif_safe[label] = str(exif[k])
                        if exif_safe:
                            meta_extra["exif"] = exif_safe
                except Exception:
                    pass
                im = ImageOps.exif_transpose(raw_im)
                width, height = int(im.size[0]), int(im.size[1])
        except Exception as exc:
            meta_extra["probe_error"] = str(exc)

    if not capture_time:
        capture_time = str(asset.creation_time or "").strip() or _file_mtime_iso(path)

    orientation = _compute_orientation(width, height)
    default_dur = 4.0

    return MediaAssetInspectionMeta(
        asset_id=asset.id,
        project_id=project_id,
        source_path=str(path),
        file_hash=file_hash,
        media_type="image",
        duration_us=sec_to_us(default_dur),
        duration=default_dur,
        width=width,
        height=height,
        fps=30.0,
        r_frame_rate="30/1",
        avg_frame_rate="30/1",
        is_vfr=False,
        time_base="1/1000000",
        start_pts=0,
        video_codec=codec,
        audio_codec="",
        capture_time=capture_time,
        orientation=orientation,
        rotation=rotation,
        metadata_json=meta_extra,
    )


def _select_video_stream(streams: list[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    v_streams = [s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"]
    if not v_streams:
        return None
    for s in v_streams:
        disp = s.get("disposition") or {}
        if not disp.get("attached_pic"):
            return s
    return v_streams[0]


def _probe_video_ffprobe(path: Path) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    cmd = [
        FFPROBE_BIN,
        "-v",
        "quiet",
        "-show_format",
        "-show_streams",
        "-of",
        "json",
        str(path),
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
            timeout=60,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None, (proc.stderr.strip() or f"ffprobe exit {proc.returncode}")
        return json.loads(proc.stdout), None
    except Exception as exc:
        return None, str(exc)


def probe_asset_extended(project_id: str, asset: MediaAsset) -> MediaAssetInspectionMeta:
    """
    Probe a video or image MediaAsset for full inspection metadata.
    Never fails on missing optional tags or absent optional metadata fields.
    """
    path = Path(asset.source_path)
    file_hash = compute_file_hash(path)

    is_image = (asset.media_type == "image") or (path.suffix.lower() in IMAGE_EXTS)
    if is_image:
        return _probe_image_extended(project_id, asset, path, file_hash)

    info, probe_err = _probe_video_ffprobe(path) if path.is_file() else (None, "source file not found")
    if not info:
        width = int(asset.width or 1920)
        height = int(asset.height or 1080)
        dur = max(0.0, float(asset.duration or 0.0))
        fps = float(asset.fps or 30.0)
        fps_str = f"{fps:.3f}".rstrip("0").rstrip(".") + "/1"
        return MediaAssetInspectionMeta(
            asset_id=asset.id,
            project_id=project_id,
            source_path=str(path),
            file_hash=file_hash,
            media_type="video",
            duration_us=sec_to_us(dur),
            duration=round(dur, 4),
            width=width,
            height=height,
            fps=round(fps, 3),
            r_frame_rate=fps_str,
            avg_frame_rate=fps_str,
            is_vfr=False,
            time_base="1/1000000",
            start_pts=0,
            video_codec=str(asset.codec or "h264"),
            audio_codec="",
            capture_time=str(asset.creation_time or "").strip() or _file_mtime_iso(path),
            orientation=_compute_orientation(width, height),
            rotation=0,
            metadata_json={"probe_error": probe_err or "unknown"},
        )

    streams = info.get("streams") or []
    fmt = info.get("format") or {}
    v_stream = _select_video_stream(streams) or {}
    a_stream = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"), None)

    raw_w = int(v_stream.get("width") or asset.width or 1920)
    raw_h = int(v_stream.get("height") or asset.height or 1080)
    rotation = _extract_rotation_from_stream(v_stream)
    if rotation in (90, 270):
        width, height = raw_h, raw_w
    else:
        width, height = raw_w, raw_h
    orientation = _compute_orientation(width, height)

    r_frame_rate = str(v_stream.get("r_frame_rate") or "30/1")
    avg_frame_rate = str(v_stream.get("avg_frame_rate") or r_frame_rate or "30/1")
    r_fps = _parse_rational(r_frame_rate)
    avg_fps = _parse_rational(avg_frame_rate)

    is_vfr = False
    if r_fps and avg_fps and r_fps > 0.1 and avg_fps > 0.1:
        rel_diff = abs(r_fps - avg_fps) / max(r_fps, avg_fps)
        is_vfr = rel_diff > 0.03

    if avg_fps and 0.1 < avg_fps <= 240.0:
        fps = round(avg_fps, 3)
    elif r_fps and 0.1 < r_fps <= 240.0:
        fps = round(r_fps, 3)
    elif avg_fps and avg_fps > 0.1:
        fps = round(avg_fps, 3)
    else:
        fps = round(float(asset.fps or 30.0), 3)

    time_base = str(v_stream.get("time_base") or "1/1000000")
    start_pts = _compute_start_pts(v_stream, time_base)

    v_tags = v_stream.get("tags") if isinstance(v_stream.get("tags"), dict) else {}
    fmt_tags = fmt.get("tags") if isinstance(fmt.get("tags"), dict) else {}

    dur_sec = (
        _parse_duration_tag(fmt.get("duration"))
        or _parse_duration_tag(v_stream.get("duration"))
        or _parse_duration_tag(v_tags.get("DURATION"))
        or _parse_duration_tag(v_tags.get("duration"))
        or max(0.0, float(asset.duration or 0.0))
    )
    duration_us = sec_to_us(dur_sec)
    duration = round(dur_sec, 4)

    video_codec = str(v_stream.get("codec_name") or asset.codec or "h264")
    audio_codec = str(a_stream.get("codec_name") or "") if isinstance(a_stream, dict) else ""
    capture_time = _pick_capture_time(fmt_tags, v_tags, asset, path)

    metadata_json: Dict[str, Any] = {
        "format_name": str(fmt.get("format_name") or ""),
        "size": int(fmt.get("size") or 0) if str(fmt.get("size") or "").isdigit() else 0,
        "bit_rate": int(fmt.get("bit_rate") or 0) if str(fmt.get("bit_rate") or "").isdigit() else 0,
        "nb_streams": len(streams),
        "raw_width": raw_w,
        "raw_height": raw_h,
        "pix_fmt": str(v_stream.get("pix_fmt") or ""),
        "profile": str(v_stream.get("profile") or ""),
        "color_space": str(v_stream.get("color_space") or ""),
        "color_transfer": str(v_stream.get("color_transfer") or ""),
        "color_primaries": str(v_stream.get("color_primaries") or ""),
        "has_audio": a_stream is not None,
        "audio_sample_rate": int(a_stream.get("sample_rate") or 0)
        if isinstance(a_stream, dict) and str(a_stream.get("sample_rate") or "").isdigit()
        else 0,
        "audio_channels": int(a_stream.get("channels") or 0) if isinstance(a_stream, dict) else 0,
        "format_tags": {str(k): str(v) for k, v in fmt_tags.items()},
        "video_tags": {str(k): str(v) for k, v in v_tags.items()},
    }

    return MediaAssetInspectionMeta(
        asset_id=asset.id,
        project_id=project_id,
        source_path=str(path),
        file_hash=file_hash,
        media_type="video",
        duration_us=duration_us,
        duration=duration,
        width=width,
        height=height,
        fps=fps,
        r_frame_rate=r_frame_rate,
        avg_frame_rate=avg_frame_rate,
        is_vfr=is_vfr,
        time_base=time_base,
        start_pts=start_pts,
        video_codec=video_codec,
        audio_codec=audio_codec,
        capture_time=capture_time,
        orientation=orientation,
        rotation=rotation,
        metadata_json=metadata_json,
    )
