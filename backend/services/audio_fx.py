"""
100% Local Offline Audio Intelligence & Built-in Royalty-Free SFX Synthesizer (`audio_fx.py`):
  1. Beat Detection (`detect_audio_beats`): Pure NumPy spectral-flux onset detector on 22kHz PCM
     -> detects drum beats / rhythmic accents for Jianying-style "自动踩点" yellow beat dots!
  2. Built-in Royalty-Free Vlog SFX Library (`ensure_builtin_sfx_library`):
     Synthesizes 8 crisp stereo 44.1kHz WAV sound effects stored locally in F:\\vlogcut-studio\\sfx\\
     (Whoosh, Camera Shutter, Ding, Pop, Typewriter, Soft Sweep, Impact Boom, Riser).
"""
import math
import os
import subprocess
import wave
from pathlib import Path
from typing import Dict, List

import numpy as np

from config import BASE_DIR, FFMPEG_BIN

SFX_DIR = BASE_DIR / "sfx"
SFX_DIR.mkdir(parents=True, exist_ok=True)

BUILTIN_SFX_CATALOG: List[Dict[str, str]] = [
    {"id": "whoosh", "name": "转场呼啸 Whoosh", "category": "转场", "filename": "sfx_whoosh.wav"},
    {"id": "shutter", "name": "相机快门咔嚓", "category": "拍摄", "filename": "sfx_shutter.wav"},
    {"id": "ding", "name": "清脆叮咚提示", "category": "提示", "filename": "sfx_ding.wav"},
    {"id": "pop", "name": "波普气泡 Pop", "category": "字幕", "filename": "sfx_pop.wav"},
    {"id": "typewriter", "name": "机械打字机按键", "category": "字幕", "filename": "sfx_typewriter.wav"},
    {"id": "sweep", "name": "轻柔空气扫频", "category": "转场", "filename": "sfx_sweep.wav"},
    {"id": "boom", "name": "重低音电影冲击", "category": "卡点", "filename": "sfx_boom.wav"},
    {"id": "riser", "name": "卡点反转吸气 Riser", "category": "卡点", "filename": "sfx_riser.wav"},
]


def _write_stereo_wav(path: Path, samples: np.ndarray, sr: int = 44100) -> None:
    arr = np.clip(samples, -0.98, 0.98)
    pcm = (arr * 32767.0).astype(np.int16)
    stereo = np.stack([pcm, pcm], axis=1).reshape(-1)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())


def _synth_sfx(sfx_id: str, sr: int = 44100) -> np.ndarray:
    rng = np.random.default_rng(42 + len(sfx_id))
    if sfx_id == "whoosh":
        dur = 0.65
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        noise = rng.normal(0, 1, len(t))
        # Moving lowpass-like resonant sweep via envelope + low-freq modulation
        env = np.sin(np.pi * t / dur) ** 1.6
        # Smooth noise with rolling average for rich air-whoosh character
        k = np.hanning(31)
        k /= k.sum()
        filt = np.convolve(noise, k, mode="same")
        tone = 0.25 * np.sin(2 * np.pi * (140 + 420 * np.sin(np.pi * t / dur)) * t)
        return (filt * 1.4 + tone) * env * 0.78

    if sfx_id == "shutter":
        dur = 0.28
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        out = np.zeros_like(t)
        # Double mechanical click (mirror up + shutter close)
        for offset, amp in [(0.01, 0.95), (0.095, 0.75)]:
            mask = t >= offset
            dt = t[mask] - offset
            click = (
                rng.normal(0, 0.8, len(dt)) * np.exp(-dt * 95.0)
                + 0.6 * np.sin(2 * np.pi * 2400 * dt) * np.exp(-dt * 120.0)
                + 0.4 * np.sin(2 * np.pi * 680 * dt) * np.exp(-dt * 70.0)
            )
            out[mask] += click * amp
        return np.clip(out, -0.95, 0.95)

    if sfx_id == "ding":
        dur = 0.9
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        sig = (
            0.65 * np.sin(2 * np.pi * 1046.5 * t) * np.exp(-t * 4.5)
            + 0.35 * np.sin(2 * np.pi * 2093.0 * t) * np.exp(-t * 6.5)
            + 0.2 * np.sin(2 * np.pi * 3136.0 * t) * np.exp(-t * 9.0)
        )
        attack = np.minimum(1.0, t / 0.006)
        return sig * attack * 0.8

    if sfx_id == "pop":
        dur = 0.16
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        freq = 260.0 + 780.0 * np.exp(-t * 28.0)
        phase = 2 * np.pi * np.cumsum(freq) / sr
        env = np.sin(np.minimum(1.0, t / 0.008) * np.pi / 2) * np.exp(-t * 32.0)
        return np.sin(phase) * env * 0.88

    if sfx_id == "typewriter":
        dur = 0.6
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        out = np.zeros_like(t)
        for offset in [0.02, 0.14, 0.25, 0.39, 0.49]:
            mask = t >= offset
            dt = t[mask] - offset
            tap = (rng.normal(0, 0.7, len(dt)) + 0.5 * np.sin(2 * np.pi * 1900 * dt)) * np.exp(-dt * 140.0)
            out[mask] += tap * 0.85
        return np.clip(out, -0.95, 0.95)

    if sfx_id == "sweep":
        dur = 0.85
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        noise = rng.normal(0, 1, len(t))
        k = np.hanning(55)
        k /= k.sum()
        soft = np.convolve(noise, k, mode="same")
        env = (t / dur) ** 1.3 * np.exp(-((t - dur * 0.75) ** 2) / 0.05)
        return soft * env * 2.2

    if sfx_id == "boom":
        dur = 1.15
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        freq = 130.0 * np.exp(-t * 3.8) + 38.0
        phase = 2 * np.pi * np.cumsum(freq) / sr
        sub = np.sin(phase) * np.exp(-t * 3.0)
        punch = rng.normal(0, 0.45, len(t)) * np.exp(-t * 25.0)
        attack = np.minimum(1.0, t / 0.005)
        return np.tanh((sub * 1.1 + punch) * attack * 1.3) * 0.85

    # riser
    dur = 1.1
    t = np.linspace(0, dur, int(sr * dur), endpoint=False)
    noise = rng.normal(0, 1, len(t))
    k = np.hanning(25)
    k /= k.sum()
    air = np.convolve(noise, k, mode="same")
    freq = 160.0 + 950.0 * (t / dur) ** 2.4
    phase = 2 * np.pi * np.cumsum(freq) / sr
    env = (t / dur) ** 2.1 * np.where(t > dur - 0.04, (dur - t) / 0.04, 1.0)
    return (air * 0.9 + 0.35 * np.sin(phase)) * env * 0.85


def ensure_builtin_sfx_library() -> List[Dict]:
    """Generate missing built-in SFX WAVs locally on F: drive and return catalog metadata."""
    SFX_DIR.mkdir(parents=True, exist_ok=True)
    items: List[Dict] = []
    for meta in BUILTIN_SFX_CATALOG:
        p = SFX_DIR / meta["filename"]
        if not p.exists():
            samples = _synth_sfx(meta["id"])
            _write_stereo_wav(p, samples, 44100)
        with wave.open(str(p), "rb") as wf:
            dur = round(wf.getnframes() / float(wf.getframerate() or 44100), 2)
        items.append(
            {
                "id": meta["id"],
                "name": meta["name"],
                "category": meta["category"],
                "duration": dur,
                "audio_url": f"/api/sfx/{meta['id']}/file",
                "file_path": str(p),
            }
        )
    return items


def detect_audio_beats(audio_path: Path, sensitivity: float = 0.55, limit_seconds: int = 0) -> List[float]:
    """
    100% offline NumPy onset/beat detector for Jianying-style '自动踩点'.
    Decodes audio via FFmpeg to 22.05kHz mono PCM, computes spectral flux over 512-sample frames,
    and picks rhythmic onset peaks with adaptive local thresholding & minimum inter-beat spacing.
    """
    if not audio_path.exists():
        raise FileNotFoundError(f"音频文件不存在: {audio_path}")

    sr = 22050
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.run(
        [
            FFMPEG_BIN,
            "-loglevel",
            "error",
            "-i",
            str(audio_path),
            *(["-t", str(limit_seconds)] if limit_seconds > 0 else []),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(sr),
            "-f",
            "s16le",
            "-",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
    )
    raw = proc.stdout
    if len(raw) < sr:
        return []
    y = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0

    # Short-time energy + bass-weighted spectral flux onset curve
    win = 1024
    hop = 512
    n_frames = max(0, (len(y) - win) // hop)
    if n_frames < 8:
        return []

    hann = np.hanning(win).astype(np.float32)
    flux = np.zeros(n_frames, dtype=np.float32)
    prev_mag = None
    # Emphasize kick/snare/percussion band (0..3500Hz)
    max_bin = min(win // 2, int(3500 * win / sr))

    for i in range(n_frames):
        seg = y[i * hop : i * hop + win] * hann
        mag = np.abs(np.fft.rfft(seg))[:max_bin]
        # Log-compressed magnitude makes drum hits pop cleanly across loud & quiet sections
        log_mag = np.log1p(mag * 12.0)
        if prev_mag is not None:
            diff = np.maximum(0.0, log_mag - prev_mag)
            flux[i] = float(np.mean(diff))
        prev_mag = log_mag

    # Normalize flux
    f_max = float(np.max(flux)) + 1e-6
    flux /= f_max

    # Adaptive local moving average threshold
    win_frames = max(7, int(0.8 * sr / hop))
    kernel = np.ones(win_frames, dtype=np.float32) / win_frames
    local_mean = np.convolve(flux, kernel, mode="same")
    # Higher sensitivity -> lower threshold & shorter min spacing
    s_clamped = max(0.1, min(0.95, float(sensitivity)))
    delta = 0.03 + (1.0 - s_clamped) * 0.22
    min_gap_sec = 0.24 + (1.0 - s_clamped) * 0.22
    min_gap_frames = max(3, int(min_gap_sec * sr / hop))

    beats: List[float] = []
    last_i = -min_gap_frames
    for i in range(2, n_frames - 2):
        if i - last_i < min_gap_frames:
            continue
        v = flux[i]
        if v > local_mean[i] + delta and v >= flux[i - 1] and v >= flux[i + 1] and v >= 0.14:
            t_sec = round((i * hop) / float(sr), 3)
            beats.append(t_sec)
            last_i = i

    return beats
