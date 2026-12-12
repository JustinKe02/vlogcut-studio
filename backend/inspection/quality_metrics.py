"""
Technical Quality Metrics Engine (`inspection/quality_metrics.py`).
Pure NumPy + SciPy + PIL + FFmpeg pipe + soundfile (zero OpenCV dependency):
  - Sharpness via scale-normalized 2D discrete Laplacian variance -> calibrated `blur_score` (0-100)
  - Exposure via Rec.709 luminance histogram -> `overexposed_ratio`, `underexposed_ratio`, `exposure_score` (0-100)
  - Sensor/compression noise via high-pass 3x3 Immerkaer residual MAD on flat regions -> `noise_score` (0-100)
  - Camera shake vs intentional pan via 2D FFT phase correlation across lightweight 160x90@4fps strip:
      * Coherent monotonic (dx, dy) -> smooth `pan_speed` (NOT falsely penalized as shaky!)
      * High-frequency reversals / 2nd-derivative acceleration variance -> `shake_intensity` & `stability_score`
  - Audio quality via `soundfile` range read on `asset.audio_wav_path` -> RMS dB, noise-floor SNR dB,
    clipping ratio, speech/event ratio, and `ambient_score`
  - Emits concrete `issues`: `blur`, `overexposed`, `underexposed`, `shaky`, `noisy_audio`
  - Updates per-frame `blur_score`, `exposure_score`, `motion_score` on `frames`.
"""
from __future__ import annotations

import math
import os
import subprocess
from pathlib import Path
from typing import List, Optional, Tuple

import numpy as np
from PIL import Image

from config import FFMPEG_BIN
from media.analysis_source import resolve_analysis_source
from inspection_schemas import FrameAnalysis, QualityMetrics, SceneSegment
from models import MediaAsset

_INSPECT_LONG_EDGE = 480
_MOTION_W = 160
_MOTION_H = 90
_MOTION_FPS = 4.0
_MOTION_MAX_WINDOW_SEC = 8.0


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def _sigmoid(x: float) -> float:
    if x >= 40.0:
        return 1.0
    if x <= -40.0:
        return 0.0
    return 1.0 / (1.0 + math.exp(-x))


def _load_rgb_canonical(path: str, long_edge: int = _INSPECT_LONG_EDGE) -> Optional[np.ndarray]:
    p = Path(path)
    if not path or not p.exists():
        return None
    try:
        with Image.open(p) as im:
            rgb = im.convert("RGB")
            w, h = rgb.size
            if w <= 0 or h <= 0:
                return None
            max_side = max(w, h)
            if max_side > long_edge:
                scale = long_edge / float(max_side)
                nw = max(16, int(round(w * scale)))
                nh = max(16, int(round(h * scale)))
                rgb = rgb.resize((nw, nh), Image.Resampling.BILINEAR)
            return np.asarray(rgb, dtype=np.float32) / 255.0
    except Exception:
        return None


def _compute_luma(rgb: np.ndarray) -> np.ndarray:
    return (0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]).astype(np.float32)


def _compute_blur_score(luma: np.ndarray) -> float:
    """Calibrated sharpness score (0-100) from 2D discrete Laplacian variance."""
    if luma.shape[0] < 4 or luma.shape[1] < 4:
        return 60.0
    lap = (
        -4.0 * luma[1:-1, 1:-1]
        + luma[:-2, 1:-1]
        + luma[2:, 1:-1]
        + luma[1:-1, :-2]
        + luma[1:-1, 2:]
    )
    lap_var = float(np.var(lap))
    # Also incorporate 95th percentile edge response so clean low-texture skies don't drop too harshly
    gx = np.abs(luma[1:-1, 2:] - luma[1:-1, :-2]) * 0.5
    gy = np.abs(luma[2:, 1:-1] - luma[:-2, 1:-1]) * 0.5
    edge_p95 = float(np.percentile(gx + gy, 95))

    log_var = math.log10(max(lap_var, 1e-7))
    # Center around -2.75 (~0.0018 variance on 480px normalized frame)
    var_score = 100.0 * _sigmoid((log_var - (-2.75)) / 0.62)
    edge_score = 100.0 * _sigmoid((edge_p95 - 0.11) / 0.055)
    blended = 0.78 * var_score + 0.22 * edge_score
    return round(_clamp(blended, 5.0, 97.0), 2)


def _compute_exposure_metrics(luma: np.ndarray) -> Tuple[float, float, float]:
    """Return `(exposure_score, overexposed_ratio, underexposed_ratio)` from luminance histogram."""
    if luma.size == 0:
        return 75.0, 0.0, 0.0
    over = float(np.mean(luma > 0.96))
    under = float(np.mean(luma < 0.04))
    mean_y = float(np.mean(luma))
    std_y = float(np.std(luma))
    midtone_ratio = float(np.mean((luma >= 0.15) & (luma <= 0.85)))

    # Clipping penalties (smooth, nonlinear so small specular highlights don't kill score)
    over_pen = 52.0 * (1.0 - math.exp(-max(0.0, over - 0.025) / 0.14))
    under_pen = 48.0 * (1.0 - math.exp(-max(0.0, under - 0.04) / 0.18))

    # Mean brightness deviation from healthy [0.24, 0.74] band
    mean_pen = 0.0
    if mean_y < 0.24:
        mean_pen = ((0.24 - mean_y) / 0.24) * 32.0
    elif mean_y > 0.74:
        mean_pen = ((mean_y - 0.74) / 0.26) * 34.0

    # Dynamic range / midtone spread bonus/penalty
    spread_bonus = 8.0 * _clamp((midtone_ratio - 0.50) / 0.35, -1.0, 1.0)
    flat_pen = 14.0 * _clamp((0.09 - std_y) / 0.09, 0.0, 1.0)

    raw = 88.0 - over_pen - under_pen - mean_pen - flat_pen + spread_bonus
    score = round(_clamp(raw, 8.0, 96.0), 2)
    return score, round(over, 4), round(under, 4)


def _compute_noise_score(luma: np.ndarray) -> float:
    """
    Estimate sensor/compression noise via high-pass 3x3 Immerkaer residual MAD
    evaluated on low-gradient flat regions (avoids falsely penalizing crisp foliage/detail).
    """
    if luma.shape[0] < 6 or luma.shape[1] < 6:
        return 80.0
    # 3x3 high-pass residual kernel: [[1, -2, 1], [-2, 4, -2], [1, -2, 1]] (L2 norm = 6.0)
    res = (
        luma[:-2, :-2]
        - 2.0 * luma[:-2, 1:-1]
        + luma[:-2, 2:]
        - 2.0 * luma[1:-1, :-2]
        + 4.0 * luma[1:-1, 1:-1]
        - 2.0 * luma[1:-1, 2:]
        + luma[2:, :-2]
        - 2.0 * luma[2:, 1:-1]
        + luma[2:, 2:]
    )
    gx = np.abs(luma[1:-1, 2:] - luma[1:-1, :-2])
    gy = np.abs(luma[2:, 1:-1] - luma[:-2, 1:-1])
    grad = gx + gy
    flat_thresh = float(np.percentile(grad, 45))
    flat_mask = grad <= max(flat_thresh, 1e-4)
    flat_res = np.abs(res[flat_mask]) if np.any(flat_mask) else np.abs(res.reshape(-1))
    mad = float(np.median(flat_res))
    sigma_est = (mad * 1.4826) / 6.0

    # Clean video: sigma_est ~ 0.002..0.012 -> 82..95; noisy low-light: 0.03..0.07 -> 25..55
    score = 100.0 * _sigmoid((0.026 - sigma_est) / 0.010)
    return round(_clamp(score, 10.0, 96.0), 2)


def _decode_gray_motion_strip(
    source_path: str,
    start_sec: float,
    end_sec: float,
    w: int = _MOTION_W,
    h: int = _MOTION_H,
    sample_fps: float = _MOTION_FPS,
    max_window_sec: float = _MOTION_MAX_WINDOW_SEC,
) -> List[np.ndarray]:
    """Decode lightweight grayscale strip (160x90 @ 4fps up to 8s) via FFmpeg pipe."""
    p = Path(source_path)
    if not source_path or not p.exists():
        return []
    seg_dur = max(0.0, float(end_sec) - float(start_sec))
    if seg_dur < 0.20:
        return []

    win_dur = min(seg_dur, max_window_sec)
    # Center the sampling window inside long segments to skip head/tail cut transients
    win_start = max(0.0, float(start_sec) + max(0.0, (seg_dur - win_dur) * 0.5))

    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    cmd = [
        FFMPEG_BIN,
        "-loglevel",
        "error",
        "-ss",
        f"{win_start:.3f}",
        "-t",
        f"{win_dur:.3f}",
        "-i",
        source_path,
        "-vf",
        f"fps={sample_fps:.3f},scale={w}:{h}:flags=bilinear",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-",
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            creationflags=creationflags,
        )
    except Exception:
        return []

    raw = proc.stdout
    frame_bytes = w * h
    count = len(raw) // frame_bytes
    if count < 2:
        return []
    frames: List[np.ndarray] = []
    for i in range(count):
        arr = np.frombuffer(raw[i * frame_bytes : (i + 1) * frame_bytes], dtype=np.uint8).reshape((h, w))
        frames.append(arr.astype(np.float32) / 255.0)
    return frames


def _phase_correlate_pair(
    f1: np.ndarray,
    f2: np.ndarray,
    window: np.ndarray,
) -> Tuple[float, float, float]:
    """
    2D FFT phase correlation between consecutive grayscale frames.
    Returns `(dx_px, dy_px, peak_confidence)` with sub-pixel parabolic refinement.
    """
    h, w = f1.shape
    a = (f1 - float(np.mean(f1))) * window
    b = (f2 - float(np.mean(f2))) * window

    if float(np.std(a)) < 1e-4 or float(np.std(b)) < 1e-4:
        return 0.0, 0.0, 0.0

    fa = np.fft.rfft2(a)
    fb = np.fft.rfft2(b)
    cross = fa * np.conj(fb)
    mag = np.abs(cross)
    # Regularized cross-power spectrum avoids amplifying pure noise in flat frequencies
    eps = max(1e-7, float(np.mean(mag)) * 0.05)
    norm_cross = cross / (mag + eps)
    corr = np.fft.irfft2(norm_cross, s=(h, w))

    flat_idx = int(np.argmax(corr))
    py, px = divmod(flat_idx, w)
    peak_val = float(corr[py, px])
    corr_std = float(np.std(corr)) + 1e-8
    snr = peak_val / corr_std

    # Parabolic sub-pixel interpolation around peak
    def _subpix(v_m: float, v_0: float, v_p: float) -> float:
        denom = v_m - 2.0 * v_0 + v_p
        if abs(denom) < 1e-8:
            return 0.0
        return _clamp(0.5 * (v_m - v_p) / denom, -0.5, 0.5)

    sx = _subpix(float(corr[py, (px - 1) % w]), peak_val, float(corr[py, (px + 1) % w]))
    sy = _subpix(float(corr[(py - 1) % h, px]), peak_val, float(corr[(py + 1) % h, px]))

    dx = float(px if px <= w // 2 else px - w) + sx
    dy = float(py if py <= h // 2 else py - h) + sy

    # Confidence in [0, 1] based on correlation peak prominence
    conf = _clamp((snr - 2.8) / 8.0, 0.0, 1.0)
    return dx, dy, conf


def _analyze_motion_phase_correlation(
    gray_frames: List[np.ndarray],
) -> Tuple[float, float, float, List[float]]:
    """
    Distinguish intentional smooth pan from high-frequency camera shake using 2D FFT phase correlation.
    Returns `(stability_score, shake_intensity, pan_speed, pair_motion_magnitudes)`.
    - Steady monotonic `(dx, dy)` -> elevated `pan_speed`, low `shake_intensity`, HIGH `stability_score`!
    - Alternating reversals / high 2nd-derivative acceleration -> high `shake_intensity`, lower `stability_score`.
    """
    if len(gray_frames) < 2:
        return 86.0, 0.0, 0.0, []

    h, w = gray_frames[0].shape
    window = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)

    vx_list: List[float] = []
    vy_list: List[float] = []
    confs: List[float] = []
    pair_mags: List[float] = []

    for i in range(len(gray_frames) - 1):
        dx, dy, conf = _phase_correlate_pair(gray_frames[i], gray_frames[i + 1], window)
        # Normalize displacement relative to frame dimensions
        vx = dx / max(1.0, float(w))
        vy = dy / max(1.0, float(h))
        # Clamp extreme outliers (e.g. flash/cut transition) and attenuate low-confidence pairs
        vx = _clamp(vx, -0.35, 0.35) * (0.25 + 0.75 * conf)
        vy = _clamp(vy, -0.35, 0.35) * (0.25 + 0.75 * conf)
        vx_list.append(vx)
        vy_list.append(vy)
        confs.append(conf)
        pair_mags.append(math.hypot(vx, vy))

    valid_pairs = [i for i, c in enumerate(confs) if c >= 0.15]
    if not valid_pairs:
        return 82.0, 0.05, 0.0, pair_mags

    vx_arr = np.array([vx_list[i] for i in valid_pairs], dtype=np.float64)
    vy_arr = np.array([vy_list[i] for i in valid_pairs], dtype=np.float64)
    speeds = np.hypot(vx_arr, vy_arr)
    mean_speed = float(np.mean(speeds))

    # Mean coherent velocity vector (intentional pan / tilt)
    mean_vx = float(np.mean(vx_arr))
    mean_vy = float(np.mean(vy_arr))
    coherent_speed = math.hypot(mean_vx, mean_vy)
    coherence = coherent_speed / (mean_speed + 1e-6)  # ~1.0 for steady pan, ~0.0 for random shake

    # Smooth low-frequency pan speed in [0, 1] (~0.06 frame-width/step at 4fps = ~24% frame/sec)
    pan_speed = _clamp((coherent_speed * (0.4 + 0.6 * coherence)) / 0.065, 0.0, 1.0)

    if len(vx_arr) >= 2:
        # 2nd-derivative frame-to-frame acceleration (zero for constant-velocity pan!)
        # Use robust 70th-percentile magnitude instead of unclipped RMS so a single
        # foreground subject pass or turn transient doesn't peg normal handheld clips to 1.0.
        ax = np.diff(vx_arr)
        ay = np.diff(vy_arr)
        accel_mags = np.hypot(ax, ay)
        accel_robust = float(np.percentile(accel_mags, 70)) if len(accel_mags) >= 4 else float(np.mean(accel_mags))

        # Sign-reversal rate on dominant motion axis (high for jitter/shake, 0 for monotonic pan)
        rev_x = float(np.mean((vx_arr[:-1] * vx_arr[1:]) < -2e-4))
        rev_y = float(np.mean((vy_arr[:-1] * vy_arr[1:]) < -2e-4))
        rev_rate = max(rev_x, rev_y)

        # Residual jitter around moving average (3-tap smooth velocity)
        if len(vx_arr) >= 3:
            kernel = np.array([0.25, 0.5, 0.25], dtype=np.float64)
            sm_x = np.convolve(np.pad(vx_arr, (1, 1), mode="edge"), kernel, mode="valid")
            sm_y = np.convolve(np.pad(vy_arr, (1, 1), mode="edge"), kernel, mode="valid")
            res_mags = np.hypot(vx_arr - sm_x, vy_arr - sm_y)
            res_robust = float(np.percentile(res_mags, 70)) if len(res_mags) >= 4 else float(np.mean(res_mags))
        else:
            res_robust = accel_robust * 0.5

        # Combine acceleration + high-freq residual, attenuated when motion is highly coherent pan
        pan_attenuation = 1.0 - 0.55 * max(0.0, coherence - 0.65) / 0.35
        raw_jitter = (0.62 * accel_robust + 0.38 * res_robust) * (1.0 + 0.55 * rev_rate) * pan_attenuation
        shake_intensity = _clamp(raw_jitter / 0.080, 0.0, 1.0)
    else:
        shake_intensity = _clamp(mean_speed * (1.0 - coherence) / 0.06, 0.0, 0.5)

    # Smooth stability score (0-100): smooth pans stay ~84-94; moderate handheld ~65-78; severe shake <48
    stab_from_shake = 95.0 - 78.0 * (1.0 - math.exp(-shake_intensity / 0.42))
    # Only a tiny deduction for ultra-fast whip pans (>0.75)
    whip_pen = max(0.0, pan_speed - 0.75) * 18.0
    stability_score = round(_clamp(stab_from_shake - whip_pen, 12.0, 96.0), 2)

    return stability_score, round(shake_intensity, 4), round(pan_speed, 4), pair_mags


def _analyze_audio_segment(
    wav_path: Optional[str],
    start_sec: float,
    end_sec: float,
    media_type: str,
) -> Tuple[float, float, float, float, float, bool]:
    """
    Read `[start_sec, end_sec]` slice from `asset.audio_wav_path` with `soundfile`.
    Returns `(audio_snr_db, audio_rms_db, clipping_ratio, speech_ratio, ambient_score, has_real_audio)`.
    """
    if media_type == "image":
        return 20.0, -60.0, 0.0, 0.0, 50.0, False
    if not wav_path or not Path(wav_path).exists():
        return 20.0, -24.0, 0.0, 0.0, 55.0, False

    dur = max(0.0, float(end_sec) - float(start_sec))
    if dur < 0.05:
        return 20.0, -30.0, 0.0, 0.0, 55.0, False

    try:
        import soundfile as sf

        with sf.SoundFile(wav_path, "r") as f:
            sr = int(f.samplerate)
            total_frames = int(len(f))
            if sr <= 0 or total_frames <= 0:
                return 20.0, -24.0, 0.0, 0.0, 55.0, False
            s_frame = max(0, min(total_frames - 1, int(round(start_sec * sr))))
            n_frames = max(1, min(total_frames - s_frame, int(round(dur * sr))))
            f.seek(s_frame)
            data = f.read(n_frames, dtype="float32", always_2d=True)
    except Exception:
        return 20.0, -24.0, 0.0, 0.0, 55.0, False

    if data.size == 0:
        return 20.0, -60.0, 0.0, 0.0, 50.0, False

    mono = np.mean(data, axis=1).astype(np.float32)
    rms_all = float(np.sqrt(np.mean(mono * mono)))
    rms_db = _clamp(20.0 * math.log10(max(rms_all, 1e-7)), -70.0, 0.0)
    clipping = float(np.mean(np.abs(mono) >= 0.985))

    # 50ms frame energy envelope for noise-floor SNR & speech/active-event ratio
    hop = max(160, int(round(sr * 0.05)))
    n_hops = len(mono) // hop
    if n_hops >= 3:
        trimmed = mono[: n_hops * hop].reshape((n_hops, hop))
        hop_rms = np.sqrt(np.mean(trimmed * trimmed, axis=1))
        noise_floor = float(np.percentile(hop_rms, 15))
        signal_level = float(np.percentile(hop_rms, 85))
        snr_db = _clamp(20.0 * math.log10((signal_level + 1e-7) / (noise_floor + 1e-7)), 0.0, 45.0)

        # Active speech-like frames: clearly above noise floor & moderate zero-crossing rate (not pure hiss)
        zcr = np.mean(np.abs(np.diff(np.signbit(trimmed), axis=1)), axis=1)
        active_thresh = max(noise_floor * 2.2, 0.012)
        speech_mask = (hop_rms > active_thresh) & (zcr >= 0.01) & (zcr <= 0.38)
        speech_ratio = float(np.mean(speech_mask))

        # Ambient fullness: natural non-silent bed without clipping or harsh noise
        env_dynamics = float(np.std(hop_rms) / (float(np.mean(hop_rms)) + 1e-6))
    else:
        snr_db = 18.0 if rms_db > -50.0 else 8.0
        speech_ratio = 0.0
        env_dynamics = 0.25

    # Compute ambient_score (0-100): healthy natural sound (-40..-14 dB, clean, low clipping) scores 68-90
    if rms_db <= -58.0:
        amb_base = 35.0
    elif rms_db <= -44.0:
        amb_base = 52.0 + ((rms_db + 58.0) / 14.0) * 18.0
    elif rms_db <= -14.0:
        amb_base = 76.0 + min(12.0, snr_db * 0.45)
    else:
        # Very hot / loud audio
        amb_base = 76.0 - min(22.0, (rms_db + 14.0) * 1.8)

    clip_pen = min(40.0, clipping * 800.0)
    hiss_pen = 16.0 if (rms_db > -38.0 and snr_db < 5.0 and env_dynamics < 0.12) else 0.0
    ambient_score = round(_clamp(amb_base - clip_pen - hiss_pen, 15.0, 94.0), 2)

    return (
        round(snr_db, 2),
        round(rms_db, 2),
        round(clipping, 4),
        round(_clamp(speech_ratio, 0.0, 1.0), 4),
        ambient_score,
        True,
    )


def analyze_segment_quality(
    asset: MediaAsset,
    seg: SceneSegment,
    frames: List[FrameAnalysis],
) -> QualityMetrics:
    """
    Analyze technical visual & audio quality for a SceneSegment using pure NumPy/SciPy.
    Updates per-frame `blur_score`, `exposure_score`, `motion_score` on `frames` in place,
    updates `seg.motion_intensity`, and returns a populated `QualityMetrics`.
    """
    # 1. Load frames for sharpness / exposure / noise
    frame_blurs: List[float] = []
    frame_exps: List[float] = []
    frame_overs: List[float] = []
    frame_unders: List[float] = []
    frame_noises: List[float] = []
    keyframe_grays_small: List[np.ndarray] = []

    if frames:
        for fa in frames:
            rgb = _load_rgb_canonical(fa.image_path)
            if rgb is None:
                continue
            luma = _compute_luma(rgb)
            b_sc = _compute_blur_score(luma)
            e_sc, ov, un = _compute_exposure_metrics(luma)
            n_sc = _compute_noise_score(luma)

            fa.blur_score = b_sc
            fa.exposure_score = e_sc

            frame_blurs.append(b_sc)
            frame_exps.append(e_sc)
            frame_overs.append(ov)
            frame_unders.append(un)
            frame_noises.append(n_sc)

            # Save small grayscale copy as fallback if FFmpeg strip fails
            try:
                small = np.asarray(
                    Image.fromarray((np.clip(luma, 0.0, 1.0) * 255.0).astype(np.uint8)).resize(
                        (_MOTION_W, _MOTION_H), Image.Resampling.BILINEAR
                    ),
                    dtype=np.float32,
                ) / 255.0
                keyframe_grays_small.append(small)
            except Exception:
                pass

    # Fallback: read seg.keyframe_paths or image asset.source_path directly if frames list empty
    if not frame_blurs:
        fallback_paths = list(seg.keyframe_paths or [])
        if not fallback_paths and seg.media_type == "image" and asset.source_path:
            fallback_paths = [asset.source_path]
        for raw_p in fallback_paths[:5]:
            rgb = _load_rgb_canonical(raw_p)
            if rgb is None:
                continue
            luma = _compute_luma(rgb)
            b_sc = _compute_blur_score(luma)
            e_sc, ov, un = _compute_exposure_metrics(luma)
            n_sc = _compute_noise_score(luma)
            frame_blurs.append(b_sc)
            frame_exps.append(e_sc)
            frame_overs.append(ov)
            frame_unders.append(un)
            frame_noises.append(n_sc)

    blur_score = round(float(np.median(frame_blurs)), 2) if frame_blurs else 72.0
    exposure_score = round(float(np.mean(frame_exps)), 2) if frame_exps else 78.0
    over_ratio = round(float(np.mean(frame_overs)), 4) if frame_overs else 0.0
    under_ratio = round(float(np.mean(frame_unders)), 4) if frame_unders else 0.0
    noise_score = round(float(np.median(frame_noises)), 2) if frame_noises else 78.0

    # 2. Motion & shake vs intentional pan via 2D FFT phase correlation
    if seg.media_type == "image":
        stability_score = 95.0
        shake_intensity = 0.0
        pan_speed = 0.0
        pair_mags: List[float] = []
    else:
        strip = _decode_gray_motion_strip(
            resolve_analysis_source(asset),
            seg.source_start,
            seg.source_end,
            w=_MOTION_W,
            h=_MOTION_H,
            sample_fps=_MOTION_FPS,
            max_window_sec=_MOTION_MAX_WINDOW_SEC,
        )
        if len(strip) >= 2:
            stability_score, shake_intensity, pan_speed, pair_mags = _analyze_motion_phase_correlation(strip)
        elif len(keyframe_grays_small) >= 2:
            stability_score, shake_intensity, pan_speed, pair_mags = _analyze_motion_phase_correlation(
                keyframe_grays_small
            )
        else:
            stability_score, shake_intensity, pan_speed, pair_mags = 82.0, 0.0, 0.0, []

    # Update per-frame motion_score (0-100: moderate pleasant motion ~55-80, static ~30, extreme shake -> lower)
    motion_norm = _clamp(max(pan_speed, shake_intensity), 0.0, 1.0)
    seg.motion_intensity = round(motion_norm, 4)
    for fi, fa in enumerate(frames):
        if seg.media_type == "image":
            fa.motion_score = 0.0
        elif pair_mags:
            idx = int(round((fi / max(1, len(frames) - 1)) * (len(pair_mags) - 1))) if len(frames) > 1 else 0
            local_mag = pair_mags[max(0, min(len(pair_mags) - 1, idx))]
            fa.motion_score = round(_clamp(local_mag / 0.06 * 100.0, 0.0, 100.0), 2)
        else:
            fa.motion_score = round(motion_norm * 100.0, 2)

    # 3. Audio quality via soundfile
    audio_snr_db, audio_rms_db, clip_ratio, speech_ratio, ambient_score, has_real_audio = _analyze_audio_segment(
        asset.audio_wav_path,
        seg.source_start,
        seg.source_end,
        seg.media_type,
    )

    # 4. Concrete explainable technical issues
    issues: List[str] = []
    if blur_score < 42.0:
        issues.append("blur")
    if over_ratio > 0.15 or (exposure_score < 48.0 and over_ratio > under_ratio and over_ratio > 0.06):
        issues.append("overexposed")
    if under_ratio > 0.22 or (exposure_score < 48.0 and under_ratio >= over_ratio and under_ratio > 0.08):
        issues.append("underexposed")
    if seg.media_type == "video" and (stability_score < 52.0 or shake_intensity > 0.38):
        issues.append("shaky")
    if has_real_audio and (clip_ratio > 0.02 or (audio_rms_db > -45.0 and audio_snr_db < 6.5)):
        issues.append("noisy_audio")

    return QualityMetrics(
        blur_score=blur_score,
        exposure_score=exposure_score,
        overexposed_ratio=over_ratio,
        underexposed_ratio=under_ratio,
        noise_score=noise_score,
        stability_score=stability_score,
        shake_intensity=shake_intensity,
        pan_speed=pan_speed,
        audio_snr_db=audio_snr_db,
        audio_rms_db=audio_rms_db,
        audio_clipping_ratio=clip_ratio,
        speech_ratio=speech_ratio,
        ambient_score=ambient_score,
        issues=issues,
        algorithm="numpy_scipy_phase_corr_v1",
    )
