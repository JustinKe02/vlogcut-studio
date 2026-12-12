"""Refine a selected clip's timing using a bounded, CPU-only proxy scan.

The measurements describe local visual change and technical quality. They
provide no evidence about object identity, dialogue or the meaning of an event.
"""
from __future__ import annotations

import math
import os
import subprocess
from functools import lru_cache
from pathlib import Path

import numpy as np

from config import FFMPEG_BIN
from inspection_schemas import SceneSegment
from media.analysis_source import resolve_analysis_source
from models import MediaAsset

_FPS = 6
_W, _H = 192, 108
_MAX_SECONDS = 30.0
_GRID_H, _GRID_W = 18, 24


def _blocks(x: np.ndarray) -> np.ndarray:
    return x.reshape(-1, _GRID_H, _H // _GRID_H, _GRID_W, _W // _GRID_W).mean(axis=(2, 4))


def _local_ratio(x: np.ndarray) -> np.ndarray:
    # Compare each patch with its neighbours. Camera motion and flashes typically
    # move the entire neighbourhood together. The noise floor limits flat areas.
    padded = np.pad(x, ((0, 0), (1, 1), (1, 1)), mode="edge")
    surrounding = sum(
        padded[:, i:i + _GRID_H, j:j + _GRID_W] for i in range(3) for j in range(3)
    ) / 9.0
    return x / (surrounding + 2.0)


def _measure(frames: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """One local event score and one visibility/sharpness score per sample."""
    y = frames.astype(np.float32)
    delta = _blocks(np.abs(np.diff(y, axis=0, prepend=y[:1])))
    delta[0] = delta[1]
    texture = np.sqrt(np.maximum(0, _blocks(y * y) - _blocks(y) ** 2))
    row, col = np.mgrid[:_GRID_H, :_GRID_W]
    dist2 = ((row + 0.5) / _GRID_H - 0.5) ** 2 + ((col + 0.5) / _GRID_W - 0.5) ** 2
    # A central subject tends to be intentional, but retain side activity too.
    spatial = 0.2 + 0.8 * np.exp(-0.5 * dist2 / 0.18**2)
    salience = np.sqrt(_local_ratio(texture) * _local_ratio(delta)) * spatial
    # Global exposure jumps and abrupt turns can also produce local edges.
    global_change = delta.mean(axis=(1, 2))
    local = salience.max(axis=(1, 2)) * np.clip((55.0 - global_change) / 20.0, 0, 1)
    visible = 1.0 - ((y < 9) | (y > 246)).mean(axis=(1, 2))
    lap = (4 * y[:, 1:-1, 1:-1] - y[:, 2:, 1:-1] - y[:, :-2, 1:-1]
           - y[:, 1:-1, 2:] - y[:, 1:-1, :-2])
    detail = np.minimum(1.0, np.abs(lap).mean(axis=(1, 2)) / 9.0)
    calm = np.clip((35.0 - global_change) / 15.0, 0, 1)
    quality = 0.5 * visible + 0.3 * detail + 0.2 * calm
    # Suppress isolated flicker while preserving a sub-second peak inside a
    # longer action. Use only the excess above this shot's normal activity.

    def smooth(n: int) -> np.ndarray:
        return np.convolve(local, np.ones(n) / n, mode="same")

    activity = (0.85 * smooth(11) + 0.15 * smooth(5)) * np.sqrt(visible)
    return np.maximum(0.0, activity - np.median(activity)), quality


@lru_cache(maxsize=192)
def _scan(path: str, mtime_ns: int, size: int, start: float, span: float) -> tuple[np.ndarray, np.ndarray]:
    """Cache only the compact scores, invalidating on proxy replacement."""
    count = math.ceil(span * _FPS)
    cmd = [
        FFMPEG_BIN, "-nostdin", "-v", "error", "-ss", f"{start:.6f}", "-t", f"{span:.6f}",
        "-threads", "8", "-skip_loop_filter", "all", "-filter_threads", "1",
        "-i", path, "-map", "0:V:0", "-an", "-sn", "-dn",
        "-vf", f"fps={_FPS},scale={_W}:{_H}:flags=bilinear,format=gray",
        "-frames:v", str(count), "-f", "rawvideo", "-",
    ]
    data = subprocess.check_output(
        cmd, timeout=4.0, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    frames = np.frombuffer(data, dtype=np.uint8).reshape(-1, _H, _W)
    if len(frames) < max(11, count - 2):
        raise ValueError("Incomplete proxy samples")
    return _measure(frames)


def pick_moment(
    asset: MediaAsset,
    segment: SceneSegment,
    start: float,
    end: float,
    *,
    query: str = "",
) -> tuple[float, float, str]:
    """Return an equal-length window inside this shot, or the untouched proposal.

    The optional prompt can request a calmer composition. It does not trigger
    object recognition. Only scan the already selected shots, never a full asset.
    """
    original = start, end, ""
    if (asset.media_type != "video" or segment.media_type != "video" or asset.source_missing
            or asset.id != segment.asset_id or segment.has_speech or segment.transcript_snippet.strip()
            or any(x is not None for x in (
                segment.trim_start_us, segment.trim_end_us, segment.trim_start, segment.trim_end,
            ))):
        return original
    lo, hi = segment.source_start_us / 1e6, segment.source_end_us / 1e6
    duration = end - start
    if not (0 <= lo <= start < end <= hi and duration >= 0.5
            and 2.0 <= hi - lo <= _MAX_SECONDS and hi - lo - duration >= 0.4):
        return original
    try:
        proxy = Path(resolve_analysis_source(asset))
        if proxy == Path(asset.source_path):
            return original
        stat = proxy.stat()
        activity, quality = _scan(str(proxy), stat.st_mtime_ns, stat.st_size, lo, hi - lo)
    except (OSError, subprocess.SubprocessError, ValueError):
        return original

    times = lo + (np.arange(len(activity)) + 0.5) / _FPS
    grid = np.arange(lo, hi - duration, 1.0 / _FPS)
    candidates = np.append([start, hi - duration], grid)
    # Snap starts to a source-frame boundary, not necessarily a proxy frame.
    fps = float(asset.fps)
    if math.isfinite(fps) and fps > 0:
        candidates[1:] = np.clip(np.rint(candidates[1:] * fps) / fps, lo, hi - duration)
    pos = (times[None, :] - candidates[:, None]) / duration
    inside = (pos >= 0) & (pos < 1)
    mean_quality = (inside * quality).sum(axis=1) / np.maximum(1, inside.sum(axis=1))
    # Keep headroom before the peak and a little more time for the action to finish.
    events = np.maximum(0, 1 - ((pos - 0.43) / 0.43) ** 2) * activity
    calm = any(word in query.lower() for word in ("静谧", "静态", "平稳", "慢节奏", "安静", "calm", "static"))
    scores = events.max(axis=1) * (0.2 if calm else 1.0) + 0.55 * mean_quality
    best = int(np.argmax(scores))
    if scores[best] - scores[0] < 0.045 or mean_quality[best] + 0.18 < mean_quality[0]:
        return original
    new_start = round(float(candidates[best]), 6)
    new_end = round(new_start + duration, 6)
    peak = int(np.argmax(events[best]))
    if events[best, peak] >= 0.1:
        reason = f"原片 {times[peak]:.1f} 秒附近局部变化明显，保留前后画面"
    else:
        reason = "按清晰度、曝光和画面稳定程度调整入出点"
    return new_start, new_end, reason
