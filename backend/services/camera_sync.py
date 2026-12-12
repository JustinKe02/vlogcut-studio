"""Synchronise local cameras. Secondary time = rate * master time + offset."""
from collections import OrderedDict
from pathlib import Path
import subprocess
from threading import Lock

import numpy as np
from scipy.signal import correlate

from config import FFMPEG_BIN

_SAMPLE_RATE = 2000
_SEARCH = 120
_LIMIT = 3600

# Keep timing coefficients only. Reopening the sound panel or adding one
# angle should not require decoding every hour-long recording again.
_fits: OrderedDict[tuple, dict] = OrderedDict()
_fit_lock = Lock()


def _identity(path: Path) -> tuple:
    stat = path.stat()
    return (path.resolve(), stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def _decode(path: Path) -> np.ndarray:
    # Only a 2 kHz mono analysis track is kept. No user recording leaves the process.
    result = subprocess.run(
        [FFMPEG_BIN, "-v", "error", "-nostdin", "-i", str(path), "-t", str(_LIMIT),
         "-map", "0:a:0", "-vn", "-af", "highpass=f=110,lowpass=f=850",
         "-ac", "1", "-ar", str(_SAMPLE_RATE), "-f", "f32le", "-"],
        capture_output=True, timeout=180, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise ValueError("无法读取同步音轨，请确认两个视频都含声音且原片可读")
    return np.frombuffer(result.stdout, dtype="<f4")


def _find_anchor(master: np.ndarray, template: np.ndarray, start: int, sr: int):
    """Pick a unique absolute correlation peak, ignoring locally adjacent maxima."""
    n = len(template)
    lo, hi = max(0, start - sr * _SEARCH), min(len(master), start + n + sr * _SEARCH)
    if hi - lo <= n:
        return None
    template = template - template.mean()
    norm = float(np.linalg.norm(template))
    if norm < 1e-5 * np.sqrt(n):
        return None
    region = master[lo:hi]
    energy = np.concatenate(([0.0], np.cumsum(region * region, dtype=np.float64)))
    window = energy[n:] - energy[:-n]
    values = np.abs(correlate(region, template, mode="valid", method="fft"))
    values = values / (norm * np.sqrt(np.maximum(1e-10 * n, window)))
    peak = int(np.argmax(values))
    best = float(values[peak])
    values[max(0, peak - sr // 20):peak + sr // 20 + 1] = 0
    if best < 0.16 or best < 1.16 * float(np.max(values)):
        return None
    return ((lo + peak + n / 2) / sr, (start + n / 2) / sr, min(1.0, best))


def estimate_alignment(master: np.ndarray, secondary: np.ndarray, sr: int = _SAMPLE_RATE) -> dict:
    """Robust line fit to multiple, separately matched waveform windows."""
    shortest = min(len(master), len(secondary))
    if shortest < sr * 2:
        raise ValueError("每段录音至少需要 2 秒")
    width = min(2 * sr, shortest // 4)
    last = min(len(secondary), len(master) + sr * _SEARCH) - width
    # Dense samples early on cover cases where the second camera ran longer.
    starts = np.unique(np.r_[np.linspace(0, last, 13, dtype=int),
                             np.linspace(0, shortest - width, 7, dtype=int)])
    points = []
    for start in starts:
        match = _find_anchor(master, secondary[start:start + width], int(start), sr)
        if match:
            points.append(match)
    failure = "未找到可靠共同声音。请检查环境声、重复节拍或超过 120 秒的起点差，未更改时间线。"
    if len(points) < 2:
        raise ValueError(failure)
    x, y, score = np.array(points).T
    best = np.zeros(len(x), dtype=bool)
    for i in range(len(x)):
        for j in range(i + 1, len(x)):
            if abs(x[j] - x[i]) < width * 0.8 / sr:
                continue
            ratio = (y[j] - y[i]) / (x[j] - x[i])
            if abs(ratio - 1) > 0.003:
                continue
            inliers = np.abs((y - y[i]) - ratio * (x - x[i])) < 0.010
            if inliers.sum() > best.sum():
                best = inliers
    if best.sum() < 2 or best.sum() * 2 < len(points):
        raise ValueError(failure)
    x, y = x[best], y[best]
    if np.ptp(x) < 15:
        # Estimating ppm from short clips amplifies subframe jitter.
        ratio, offset = 1.0, np.median(y - x)
    else:
        ratio, offset = np.polyfit(x, y, 1)
    residual = float(np.max(np.abs(y - ratio * x - offset)))
    if (not np.all(np.isfinite([ratio, offset, residual])) or abs(ratio - 1) > 0.003
            or abs(offset) > _SEARCH or residual > 0.015):
        raise ValueError(failure)
    first = max(0.0, -offset / ratio)
    last = min(len(master) / sr, (len(secondary) / sr - offset) / ratio)
    if last - first < 0.5 or (last - first > 30 and (len(x) < 3 or np.ptp(x) < (last - first) * 0.35)):
        raise ValueError(failure)
    return {
        "offset": round(float(offset), 6),
        "rate": round(float(ratio), 9),
        "first": round(float(first), 6), "last": round(float(last), 6),
        "anchors": int(best.sum()),
        "residual_ms": round(residual * 1000, 2),
        "correlation": round(float(np.median(score[best])), 3),
    }


def sync_cameras(master: Path, secondary: Path) -> dict:
    return estimate_alignment(_decode(master), _decode(secondary))


def align_camera_group(master: Path, cameras: list[tuple[str, Path | None]], *, reuse: bool = False):
    """One reference decode, one secondary at a time. Yield partial successes."""
    try:
        master_key = _identity(master)
    except OSError:
        yield {"fatal": "无法访问主机位，请检查原文件"}
        return
    reference = None
    for asset_id, path in cameras:
        if path is None:
            yield {"id": asset_id, "error": "录像缺失、无声、重复或超过 60 分钟"}
            continue
        try:
            key = master_key, _identity(path)
            with _fit_lock:
                cached = _fits.get(key) if reuse else None
                if cached is not None:
                    _fits.move_to_end(key)
                else:
                    _fits.pop(key, None)
            if _identity(master) != master_key:
                yield {"fatal": "主机位文件已变化，请重新分析"}
                return
            if cached is not None:
                yield {"id": asset_id, "sync": cached.copy(), "cached": True}
                continue
            if reference is None:
                try:
                    reference = _decode(master)
                except (ValueError, OSError, subprocess.TimeoutExpired):
                    yield {"fatal": "主机位声音读取失败或超时，请检查原文件"}
                    return
            alignment = estimate_alignment(reference, _decode(path))
            if key != (_identity(master), _identity(path)):
                raise ValueError("分析期间录像已变化，请重新分析")
        except ValueError as exc:
            yield {"id": asset_id, "error": str(exc)}
        except (OSError, subprocess.TimeoutExpired):
            yield {"id": asset_id, "error": "无法读取此路声音或解码超时"}
        else:
            with _fit_lock:
                _fits[key] = alignment.copy()
                if len(_fits) > 128:
                    _fits.popitem(last=False)
            yield {"id": asset_id, "sync": alignment}
