"""Choose a time-aligned, display-oriented video proxy for read-only analysis.

Only the original supplies the edit time base, audio and final render. A camera
sidecar may use half the frame rate, so callers must seek in seconds.
"""
from __future__ import annotations

from functools import lru_cache
import json
import math
from pathlib import Path
import re
import subprocess

from config import FFPROBE_BIN, PROJECTS_DIR
from models import MediaAsset


@lru_cache(maxsize=256)
def _video_info(path: str, size: int, mtime_ns: int):
    # size and mtime invalidate both source and proxy entries after a relink.
    raw = subprocess.check_output([
        FFPROBE_BIN, "-v", "error", "-select_streams", "V:0",
        "-show_entries", "stream=width,height,codec_name,duration,start_time:stream_side_data=rotation:format_tags=creation_time,encoder",
        "-of", "json", path,
    ], stderr=subprocess.DEVNULL, timeout=12)
    info = json.loads(raw)
    video = info["streams"][0]
    tags = info.get("format", {}).get("tags", {})
    w, h = int(video["width"]), int(video["height"])
    if any(round(float(s.get("rotation", 0))) % 180 == 90 for s in video.get("side_data_list", [])):
        w, h = h, w
    return (w / h, float(video["duration"]), float(video.get("start_time", 0)),
            tags.get("creation_time"), str(tags.get("encoder", "")), video.get("codec_name"))


def _probe(path: Path):
    st = path.stat()
    return _video_info(str(path), st.st_size, st.st_mtime_ns)


def _compatible(source: Path, candidate: Path, camera: bool) -> bool:
    try:
        if not candidate.is_file():
            return False
        a, b = _probe(source), _probe(candidate)
        if not (b[1] > 0 and math.isclose(a[0], b[0], rel_tol=0.015)
                and abs(a[1] - b[1]) <= 0.12 and abs(a[2] - b[2]) <= 0.12):
            return False
        if camera:
            return bool(a[3] and a[3] == b[3] and a[4].lower().startswith("dji")
                        and a[4] == b[4] and b[5] == "h264")
        return candidate.stat().st_mtime_ns >= source.stat().st_mtime_ns
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError, TypeError, ZeroDivisionError):
        return False


def resolve_analysis_source(asset: MediaAsset) -> str:
    """Never interpret arbitrary URLs or paths from a project as local proxies."""
    src = Path(asset.source_path)
    if getattr(asset, "media_type", "video") != "video" or getattr(asset, "alpha_packed", False):
        return asset.source_path
    url = getattr(asset, "proxy_url", None) or ""
    match = re.fullmatch(r"/api/projects/([\w-]+)/files/proxies/([\w-]+_proxy\.mp4)", url)
    if match and match[2] == f"{asset.id}_proxy.mp4" and asset.proxy_status == "done":
        proxy = PROJECTS_DIR / match[1] / "proxies" / match[2]
        if _compatible(src, proxy, camera=False):
            return str(proxy)
    if src.suffix.lower() in (".mp4", ".mov"):
        for suffix in (".LRF", ".lrf"):
            sidecar = src.with_suffix(suffix)
            if _compatible(src, sidecar, camera=True):
                return str(sidecar)
    return asset.source_path
