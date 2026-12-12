import json
import math
import os
import re
import subprocess
import uuid
import wave
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from config import FFMPEG_BIN, FFPROBE_BIN, MODELS_DIR
from models import (
    AudioClipSettings,
    ColorSettings,
    ExportMp4Request,
    MediaAsset,
    ProjectState,
    SubtitleStyle,
    TimelineClip,
)
from services.color_lut_baker import bake_color_settings_to_cube, needs_baked_color_lut
from services.voice_review import measure_loudness
from services.overlay_renderer import render_text_overlay_png
from services.subtitle_stream import write_subtitle_stream
from services.export_check import audible, available_path, extra_duration, inspect_export, output_path, render_tracks
from services.storage import (
    audio_source_end,
    clip_effective_duration,
    compute_transition_overlap,
    expand_compound_clips,
    map_subtitles_to_timeline,
    project_dir,
    recompute_v1_timeline,
    speed_curve_segments,
)

_nvenc_support_cache: Optional[Dict[str, bool]] = None
_ass_filter_cache: Optional[bool] = None
_arnndn_filter_cache: Optional[bool] = None


def check_arnndn_filter() -> bool:
    """Detect whether the local FFmpeg build includes the RNNoise (arnndn) filter."""
    global _arnndn_filter_cache
    if _arnndn_filter_cache is not None:
        return _arnndn_filter_cache
    try:
        proc = subprocess.run([FFMPEG_BIN, "-hide_banner", "-filters"], capture_output=True, text=True, check=False)
        _arnndn_filter_cache = " arnndn " in proc.stdout or "\tarnndn" in proc.stdout
    except Exception:
        _arnndn_filter_cache = False
    return _arnndn_filter_cache


def find_local_rnnoise_model() -> Optional[Path]:
    """Locate an offline RNNoise (.rnnn) model inside MODELS_DIR/rnnoise."""
    rn_dir = MODELS_DIR / "rnnoise"
    if not rn_dir.exists():
        return None
    for cand in sorted(rn_dir.glob("*.rnnn")):
        if cand.is_file() and cand.stat().st_size > 10_000:
            return cand
    return None


def resolve_audio_denoise_filter(denoise_strength: float, algorithm: str = "auto") -> Tuple[str, str]:
    """
    Build audio denoise filter and honestly report the active algorithm:
    - Uses FFmpeg RNNoise (`arnndn`) if a local `.rnnn` model is present and requested/auto.
    - Otherwise uses FFmpeg spectral subtraction (`afftdn`) and reports `spectral_afftdn`.
    """
    strength = max(0.0, min(1.0, float(denoise_strength)))
    if algorithm in ("auto", "rnnoise") and check_arnndn_filter():
        model_path = find_local_rnnoise_model()
        if model_path is not None:
            mix = max(0.15, min(1.0, strength))
            return f"highpass=f=80,arnndn=m='{ff_filter_path(model_path)}':mix={mix:.2f}", "rnnoise_arnndn"
    nr_db = 10.0 + strength * 18.0
    return f"highpass=f=85,afftdn=nr={nr_db:.1f}:nf=-25", "spectral_afftdn"


def build_voice_enhance_filter(strength: float = 0.7) -> str:
    """Configurable local voice enhancement chain: highpass, de-mud, warmth/presence EQ, compressor & safety limiter."""
    s = max(0.1, min(1.0, float(strength)))
    warm_g = round(2.2 * s, 2)
    demud_g = round(-1.8 * s, 2)
    pres_g = round(3.2 * s, 2)
    ratio = round(2.0 + 2.0 * s, 2)
    makeup = round(1.5 + 1.5 * s, 2)
    return (
        f"highpass=f=85,"
        f"equalizer=f=180:t=q:w=1.2:g={warm_g},"
        f"equalizer=f=380:t=q:w=1.4:g={demud_g},"
        f"equalizer=f=3200:t=q:w=1.4:g={pres_g},"
        f"acompressor=threshold=-18dB:ratio={ratio}:attack=12:release=160:makeup={makeup},"
        f"alimiter=limit=0.95:attack=5:release=50"
    )


def build_voice_fx_filter(voice_fx: str = "none", max_dur: Optional[float] = None) -> str:
    """
    100% local FFmpeg voice changer & audio FX filter matching frontend VoiceFxProcessor 1:1.
    Always normalizes to 44100Hz before `asetrate` + compensating `atempo` so duration stays exact;
    optionally trims echo tails to `max_dur` so multi-clip V1 concat never drifts A/V sync!
    """
    fx = (voice_fx or "none").strip().lower()
    tail_clamp = f",atrim=0:{max(0.05, float(max_dur)):.4f},asetpts=PTS-STARTPTS" if (max_dur and max_dur > 0.05) else ""
    if fx == "uncle":
        return "aresample=44100,asetrate=33957,aresample=44100,atempo=1.2987,equalizer=f=140:t=q:w=1.2:g=4.5,lowpass=f=5200" + tail_clamp
    if fx == "loli":
        return "aresample=44100,asetrate=59976,aresample=44100,atempo=0.7353,highpass=f=180,equalizer=f=3200:t=q:w=1.2:g=3.5" + tail_clamp
    if fx == "chipmunk":
        return "aresample=44100,asetrate=72765,aresample=44100,atempo=0.6061,highpass=f=240,equalizer=f=3600:t=q:w=1.2:g=2.5" + tail_clamp
    if fx == "robot":
        return "highpass=f=220,lowpass=f=3800,equalizer=f=1400:t=q:w=1.2:g=4.0,aecho=0.8:0.85:14|28:0.55|0.35,acompressor=threshold=-16dB:ratio=4" + tail_clamp
    if fx == "echo_valley":
        return "aecho=0.8:0.85:260|520:0.42|0.24" + tail_clamp
    if fx == "radio":
        return "highpass=f=320,lowpass=f=3400,equalizer=f=1800:t=q:w=1.2:g=5.0,acompressor=threshold=-18dB:ratio=4"
    if fx == "telephone":
        return "highpass=f=420,lowpass=f=2700,equalizer=f=1500:t=q:w=1.2:g=4.5,acompressor=threshold=-20dB:ratio=5"
    if fx == "megaphone":
        return "highpass=f=500,lowpass=f=3200,equalizer=f=1800:t=q:w=1.4:g=7.0,acompressor=threshold=-16dB:ratio=6"
    if fx == "vinyl":
        return "highpass=f=90,lowpass=f=5500,equalizer=f=280:t=q:w=1.0:g=3.0"
    return ""

def voice_processing_filters(audio: AudioClipSettings, duration: Optional[float] = None) -> List[str]:
    """Shared signal chain for matched monitoring, the main track, overlays and J/L cuts."""
    ops = []
    wind = audio.wind_reduction
    if wind > 0:
        # Attenuate sub-bass rumble, progressively cutting into the lower speech band.
        ops.append(f"highpass=f={65 + wind * 115:.1f}:p=2,equalizer=f=220:t=q:w=1.1:g={-4 * wind:.2f}")
    if audio.denoise_enabled:
        ops.append(resolve_audio_denoise_filter(audio.denoise_strength, audio.denoise_algorithm)[0])
    if audio.voice_enhance:
        ops.append(build_voice_enhance_filter(audio.voice_enhance_strength))
    if audio.deess_strength:
        # Keep the detector at a fixed sample rate. In FFmpeg's deesser,
        # m=1 bypasses attenuation; lower values allow a deeper reduction.
        floor = 1 - 0.45 * audio.deess_strength
        ops.append(f"aresample=44100,deesser=i=0.45:f=0.72:m={floor:.5f}")
    if audio.pitch_semitones:
        # Compensate the *rounded* sample rate. Give atempo enough input to
        # flush the last analysis window even on very short edits.
        shifted = round(44100 * 2 ** (audio.pitch_semitones / 12))
        pad = "apad=pad_dur=0.08," if duration else ""
        ops.append(f"aresample=44100,asetrate={shifted},aresample=44100,{pad}atempo={44100 / shifted:.10f}")
    fx = build_voice_fx_filter(audio.voice_fx, max_dur=duration)
    if fx:
        ops.append(fx)
    if audio.pitch_semitones and duration:
        samples = max(1, round(duration * 44100))
        ops.append(f"apad=whole_len={samples},atrim=end_sample={samples},asetpts=N/SR/TB")
    return ops


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def check_ass_filter() -> bool:
    global _ass_filter_cache
    if _ass_filter_cache is not None:
        return _ass_filter_cache
    try:
        out = _run_cmd([FFMPEG_BIN, "-hide_banner", "-filters"], check=False).stdout
        _ass_filter_cache = bool(re.search(r"\bass\b", out))
    except Exception:
        _ass_filter_cache = False
    return _ass_filter_cache


def _eval_easing(raw_t: float, easing: str) -> float:
    t = max(0.0, min(1.0, raw_t))
    if easing == "linear":
        return t
    if easing == "ease_in":
        return t * t
    if easing == "ease_out":
        return 1.0 - (1.0 - t) * (1.0 - t)
    # ease_in_out (quadratic, matching frontend timeline.ts)
    return 2.0 * t * t if t < 0.5 else 1.0 - ((-2.0 * t + 2.0) ** 2) / 2.0


def _sample_eased_kfs(
    kfs,
    getter: Callable[[object], float],
    time_offset: float = 0.0,
    steps_per_seg: int = 5,
) -> List[Tuple[float, float]]:
    """Sample keyframe segments with their easing curves into compact piecewise-linear points for FFmpeg."""
    ordered = sorted(kfs, key=lambda k: k.time)
    if not ordered:
        return []
    if len(ordered) == 1:
        return [(time_offset + float(ordered[0].time), float(getter(ordered[0])))]
    pts: List[Tuple[float, float]] = [(time_offset + float(ordered[0].time), float(getter(ordered[0])))]
    for i in range(len(ordered) - 1):
        a, b = ordered[i], ordered[i + 1]
        ta, tb = float(a.time), float(b.time)
        va, vb = float(getter(a)), float(getter(b))
        easing = getattr(a, "easing", "ease_in_out") or "ease_in_out"
        if easing == "linear" or abs(vb - va) < 1e-4 or tb - ta < 0.02:
            pts.append((time_offset + tb, vb))
        else:
            for s in range(1, steps_per_seg + 1):
                u = s / float(steps_per_seg)
                eu = _eval_easing(u, easing)
                pts.append((time_offset + ta + (tb - ta) * u, va + (vb - va) * eu))
    return pts


def _build_pwl_expr(pts: List[Tuple[float, float]], var: str = "t") -> str:
    """Build safe FFmpeg piecewise-linear expression over time variable `var` (`t` or `T` for geq)."""
    if not pts:
        return "0"
    ordered = sorted(pts, key=lambda p: p[0])
    if len(ordered) == 1:
        return f"{ordered[0][1]:.4f}"
    expr = f"{ordered[-1][1]:.4f}"
    for i in range(len(ordered) - 2, -1, -1):
        t0, v0 = ordered[i]
        t1, v1 = ordered[i + 1]
        dt = max(0.001, t1 - t0)
        slope = (v1 - v0) / dt
        if abs(slope) < 1e-4:
            seg = f"{v0:.4f}"
        else:
            seg = f"({v0:.4f}+({slope:.5f})*({var}-{t0:.4f}))"
        expr = f"if(lt({var},{t1:.4f}),{seg},{expr})"
    return f"if(lt({var},{ordered[0][0]:.4f}),{ordered[0][1]:.4f},{expr})"


def _run_cmd(
    cmd: List[str],
    check: bool = True,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> subprocess.CompletedProcess:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    if proc_cb is None and cancel_check is None:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
        )
        if check and proc.returncode != 0:
            raise RuntimeError(f"命令执行失败 ({proc.returncode}): {' '.join(cmd[:6])}\n{proc.stderr[-1200:]}")
        return proc

    p = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=creationflags,
    )
    if proc_cb:
        proc_cb(p)
    out, err = p.communicate()
    if cancel_check and cancel_check():
        raise RuntimeError("任务已取消")
    res = subprocess.CompletedProcess(cmd, p.returncode, out, err)
    if check and res.returncode != 0:
        raise RuntimeError(f"命令执行失败 ({res.returncode}): {' '.join(cmd[:6])}\n{err[-1200:]}")
    return res


def check_nvenc_support() -> Dict[str, bool]:
    global _nvenc_support_cache
    if _nvenc_support_cache is not None:
        return _nvenc_support_cache
    res = {"h264_nvenc": False, "hevc_nvenc": False}
    try:
        out = _run_cmd([FFMPEG_BIN, "-hide_banner", "-encoders"], check=False).stdout
        for enc in ("h264_nvenc", "hevc_nvenc"):
            if enc in out:
                test = _run_cmd(
                    [
                        FFMPEG_BIN,
                        "-y",
                        "-f",
                        "lavfi",
                        "-i",
                        "color=c=black:s=256x256:d=0.2",
                        "-c:v",
                        enc,
                        "-f",
                        "null",
                        "-",
                    ],
                    check=False,
                )
                res[enc] = test.returncode == 0
    except Exception:
        pass
    _nvenc_support_cache = res
    return res


def ff_filter_path(path: Path) -> str:
    """Escape file path for FFmpeg filter arguments on Windows (e.g. F\\:/dir/file.cube)."""
    s = str(path.resolve()).replace("\\", "/")
    s = s.replace(":", r"\:")
    s = s.replace("'", r"\'")
    return s


def _parse_fps(rate_str: str) -> float:
    if not rate_str or rate_str == "0/0":
        return 30.0
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        try:
            d = float(den)
            return round(float(num) / d, 3) if d > 0 else 30.0
        except Exception:
            return 30.0
    try:
        return round(float(rate_str), 3)
    except Exception:
        return 30.0


def _detect_device_and_log(
    path: Path, fmt_tags: Dict, v_stream: Dict, bit_depth: int
) -> Tuple[str, str]:
    name_low = path.name.lower()
    tags_str = json.dumps(fmt_tags, ensure_ascii=False).lower() + " " + json.dumps(
        v_stream.get("tags", {}), ensure_ascii=False
    ).lower()
    color_trc = str(v_stream.get("color_transfer", "")).lower()

    # DJI Osmo Action 5 Pro / DJI D-Log M heuristics
    if (
        name_low.startswith("dji_")
        or "dji" in tags_str
        or "action 5" in tags_str
        or "osmo" in tags_str
        or "dlog" in name_low
        or "d-log" in name_low
    ):
        # The same DJI filename and BT.709 tags occur in both normal and
        # D-Log M captures. Avoid applying a conversion twice on normal footage.
        if any(token in name_low or token in tags_str for token in ("dlog", "d-log", "d_log")):
            return "dji_action5_log", f"DJI · {bit_depth}-bit D-Log"
        device_name = "DJI Action 5 Pro" if re.search(r"action\s*5\s*pro", tags_str, re.I) else "DJI"
        return "standard", f"{device_name} · {bit_depth}-bit（色彩模式待确认）"

    # Explicit HDR (HLG / PQ) phone videos: do NOT misclassify as Log requiring a Log LUT!
    if color_trc == "arib-std-b67" and "log" not in name_low:
        return "standard", f"手机 {bit_depth}-bit HLG HDR"
    if color_trc == "smpte2084" and "log" not in name_low:
        return "standard", f"手机 {bit_depth}-bit PQ HDR"

    # Phone Log (Apple Log / Android Log / S-Log)
    if (
        "apple_log" in name_low
        or "applelog" in name_low
        or "slog" in name_low
        or "flog" in name_low
        or "log" in name_low
        or (
            bit_depth >= 10
            and color_trc not in ("bt709", "iec61966-2-1")
            and (
                "apple" in tags_str
                or "iphone" in tags_str
                or name_low.startswith(("img_", "pxl_", "vid_"))
            )
        )
    ):
        return "phone_log", f"手机 {bit_depth}-bit Log"

    # Re-imported 10-bit Rec.709 exports should NOT be misclassified as DJI Log
    if bit_depth >= 10:
        if color_trc in ("bt709", "iec61966-2-1"):
            return "standard", f"{bit_depth}-bit Rec.709 视频"
        return "dji_action5_log", f"{bit_depth}-bit Log 素材"

    return "standard", "标准 8-bit 视频"


def probe_media(path: Path) -> Dict:
    if path.suffix.lower() in IMAGE_EXTS:
        from PIL import Image, ImageOps

        with Image.open(path) as raw_im:
            im = ImageOps.exif_transpose(raw_im)
            width, height = im.size
        creation_time = datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds")
        return {
            "duration": 60.0,
            "width": int(width),
            "height": int(height),
            "fps": 30.0,
            "codec": path.suffix.lower().lstrip("."),
            "pix_fmt": "rgb24",
            "bit_depth": 8,
            "has_audio": False,
            "creation_time": creation_time,
            "device_type": "standard",
            "device_label": "静态图片",
            "media_type": "image",
            "hdr_tone_map": "none",
        }

    proc = _run_cmd(
        [
            FFPROBE_BIN,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ]
    )
    info = json.loads(proc.stdout)
    streams = info.get("streams", [])
    fmt = info.get("format", {})
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not v_stream:
        raise ValueError(f"文件不包含视频轨: {path.name}")

    width = int(v_stream.get("width", 1920))
    height = int(v_stream.get("height", 1080))
    rot = 0
    for sd in v_stream.get("side_data_list", []):
        if "rotation" in sd:
            rot = int(sd["rotation"])
    if "rotate" in v_stream.get("tags", {}):
        try:
            rot = int(v_stream["tags"]["rotate"])
        except Exception:
            pass
    if abs(rot) in (90, 270):
        width, height = height, width

    fps = _parse_fps(v_stream.get("r_frame_rate") or v_stream.get("avg_frame_rate") or "30/1")
    duration = float(fmt.get("duration") or v_stream.get("duration") or 0.0)
    codec = str(v_stream.get("codec_name", "h264"))
    pix_fmt = str(v_stream.get("pix_fmt", "yuv420p"))
    bit_depth = 10 if any(tok in pix_fmt for tok in ("10le", "10be", "p010", "12le")) else 8
    fmt_tags = fmt.get("tags", {}) or {}
    creation_time = str(
        fmt_tags.get("creation_time")
        or v_stream.get("tags", {}).get("creation_time")
        or datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds")
    )
    device_type, device_label = _detect_device_and_log(path, fmt_tags, v_stream, bit_depth)
    color_trc = str(v_stream.get("color_transfer", "")).lower()
    hdr_tone_map = "none"
    if color_trc == "arib-std-b67":
        hdr_tone_map = "hlg_to_709"
    elif color_trc == "smpte2084":
        hdr_tone_map = "pq_to_709"

    return {
        "duration": round(duration, 4),
        "width": width,
        "height": height,
        "fps": fps,
        "codec": codec,
        "pix_fmt": pix_fmt,
        "bit_depth": bit_depth,
        "has_audio": a_stream is not None,
        "creation_time": creation_time,
        "device_type": device_type,
        "device_label": device_label,
        "media_type": "video",
        "hdr_tone_map": hdr_tone_map,
    }


def probe_audio_duration(path: Path) -> float:
    proc = _run_cmd(
        [
            FFPROBE_BIN,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            str(path),
        ]
    )
    info = json.loads(proc.stdout)
    return round(float(info.get("format", {}).get("duration", 0.0)), 4)


def compute_wav_peaks(wav_path: Path, points_per_sec: int = 20) -> List[float]:
    """Streaming O(1)-RAM normalized [0..1] amplitude peaks for fast Canvas waveform rendering."""
    if not wav_path.exists():
        return []
    peaks_out: List[float] = []
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        if sampwidth not in (2, 4) or sr <= 0:
            return []
        step = max(1, int(sr / points_per_sec))
        # Read 20 seconds of frames aligned to `step` (~3.5MB RAM even for 2-hour stereo WAVs)
        chunk_bins = max(1, points_per_sec * 20)
        chunk_frames = chunk_bins * step
        while True:
            raw = wf.readframes(chunk_frames)
            if not raw:
                break
            if sampwidth == 2:
                data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            else:
                data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
            if channels > 1:
                usable = (len(data) // channels) * channels
                data = data[:usable].reshape(-1, channels).mean(axis=1)
            if len(data) == 0:
                break
            n_bins = max(1, int(math.ceil(len(data) / step)))
            rem = n_bins * step - len(data)
            if rem > 0:
                data = np.pad(data, (0, rem))
            blocks = np.abs(data.reshape(n_bins, step))
            p = np.power(np.clip(blocks.max(axis=1), 0.0, 1.0), 0.72)
            peaks_out.extend(round(float(x), 3) for x in p)
    return peaks_out


def save_waveform_json(
    waveform_path: Path,
    duration: float,
    original_wav: Optional[Path] = None,
    vocals_wav: Optional[Path] = None,
    background_wav: Optional[Path] = None,
) -> None:
    existing: Dict = {"duration": duration, "points_per_sec": 20, "original": [], "vocals": [], "background": []}
    if waveform_path.exists():
        try:
            existing.update(json.loads(waveform_path.read_text(encoding="utf-8")))
        except Exception:
            pass
    existing["duration"] = duration
    if original_wav and original_wav.exists():
        existing["original"] = compute_wav_peaks(original_wav, 20)
    if vocals_wav and vocals_wav.exists():
        existing["vocals"] = compute_wav_peaks(vocals_wav, 20)
    if background_wav and background_wav.exists():
        existing["background"] = compute_wav_peaks(background_wav, 20)
    waveform_path.write_text(json.dumps(existing), encoding="utf-8")


def compute_audio_waveform_json(
    audio_path: Path, out_json: Path, dur: float = 0.0, points_per_sec: int = 20
) -> bool:
    """Fast FFmpeg PCM decode to compact [0..1] waveform peaks JSON for any MP3/WAV/M4A/AAC file."""
    if not audio_path.exists():
        return False
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    sr = 8000
    cmd = [
        FFMPEG_BIN,
        "-loglevel",
        "error",
        "-i",
        str(audio_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(sr),
        "-f",
        "s16le",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    raw = proc.stdout
    if len(raw) < 4:
        return False
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    step = max(1, int(sr / points_per_sec))
    n_bins = max(1, int(math.ceil(len(data) / step)))
    padded = np.pad(data, (0, n_bins * step - len(data)))
    peaks = np.abs(padded.reshape(n_bins, step)).max(axis=1)
    peaks = np.power(np.clip(peaks, 0.0, 1.0), 0.72)
    payload = {
        "duration": round(max(float(dur or 0.0), len(data) / float(sr)), 3),
        "points_per_sec": points_per_sec,
        "original": [round(float(x), 3) for x in peaks],
        "vocals": [],
        "background": [],
    }
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(payload), encoding="utf-8")
    return True


def extract_clip_audio_to_wav(
    project_id: str,
    asset: MediaAsset,
    clip: TimelineClip,
    kind: str = "original",
) -> Tuple[Path, float, Optional[str]]:
    """Extract a clip's audio slice (original / vocals / background) into an independent editable WAV."""
    pdir = project_dir(project_id)
    audio_dir = pdir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    src_file: Optional[Path] = None
    if kind == "vocals" and asset.vocals_wav_path and Path(asset.vocals_wav_path).exists():
        src_file = Path(asset.vocals_wav_path)
    elif kind == "background" and asset.background_wav_path and Path(asset.background_wav_path).exists():
        src_file = Path(asset.background_wav_path)
    elif asset.audio_wav_path and Path(asset.audio_wav_path).exists():
        src_file = Path(asset.audio_wav_path)
    elif Path(asset.source_path).exists():
        src_file = Path(asset.source_path)

    if not src_file or not src_file.exists():
        raise FileNotFoundError("找不到该视频片段对应的音频源")

    s = max(0.0, clip.source_start)
    e = min(asset.duration, clip.source_end) if asset.duration > 0 else clip.source_end
    if e <= s:
        raise ValueError("片段时长过短，无法分离音频")

    uid = uuid.uuid4().hex[:12]
    out_wav = audio_dir / f"ext_{kind}_{uid}.wav"
    out_wf = audio_dir / f"ext_{kind}_{uid}_wf.json"

    audio_clip = clip.model_copy(update={"source_start": s, "source_end": e})
    fc = _clip_audio_filter("[0:a]", audio_clip, "extract") + "[aout]"
    _run_cmd([
        FFMPEG_BIN, "-y", "-i", str(src_file), "-vn",
        "-filter_complex", fc, "-map", "[aout]",
        "-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", str(out_wav),
    ])
    dur = probe_audio_duration(out_wav)
    wf_url = None
    if compute_audio_waveform_json(out_wav, out_wf, dur):
        wf_url = f"/api/projects/{project_id}/files/audio/{out_wf.name}"
    return out_wav, dur, wf_url


def ensure_image_preview_file(project_id: str, asset: MediaAsset) -> Path:
    """Create and cache a crisp EXIF-oriented max-2048px preview image for instant WebGL rendering."""
    from PIL import Image, ImageOps

    src = Path(asset.source_path)
    if not src.exists():
        raise FileNotFoundError(f"原图文件不存在: {src}")
    thumbs_dir = project_dir(project_id) / "thumbs"
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    is_alpha_ext = src.suffix.lower() in {".png", ".webp"}
    out_path = thumbs_dir / f"{asset.id}_preview{'.png' if is_alpha_ext else '.jpg'}"
    if out_path.exists() and out_path.stat().st_size > 100:
        return out_path
    with Image.open(src) as raw_im:
        im = ImageOps.exif_transpose(raw_im)
        max_dim = 2048
        if max(im.size) > max_dim:
            im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
        if is_alpha_ext and im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
            im.save(str(out_path), "PNG", optimize=True)
        else:
            out_path = thumbs_dir / f"{asset.id}_preview.jpg"
            if im.mode != "RGB":
                im = im.convert("RGB")
            im.save(str(out_path), "JPEG", quality=92, subsampling=0)
    return out_path


def save_cropped_image_file(
    project_id: str,
    asset: MediaAsset,
    top: float,
    bottom: float,
    left: float,
    right: float,
    rotation: float = 0.0,
    flip_horizontal: bool = False,
    ratio_label: str = "crop",
) -> Path:
    """Render a permanently cropped full-resolution image file into the project media/ folder."""
    from PIL import Image, ImageOps

    src = Path(asset.source_path)
    if not src.exists():
        raise FileNotFoundError(f"原图文件不存在: {src}")
    media_dir = project_dir(project_id) / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(asset.name).stem)[:32] or "photo"
    safe_ratio = re.sub(r"[^A-Za-z0-9_x-]+", "_", ratio_label or "crop")[:16]
    keep_png = src.suffix.lower() in {".png", ".webp"}
    out_path = media_dir / f"{safe_stem}_{safe_ratio}_{ts}{'.png' if keep_png else '.jpg'}"

    with Image.open(src) as raw_im:
        im = ImageOps.exif_transpose(raw_im)
        w, h = im.size
        cl = max(0.0, min(0.48, float(left)))
        cr = max(0.0, min(0.48, float(right)))
        ct = max(0.0, min(0.48, float(top)))
        cb = max(0.0, min(0.48, float(bottom)))
        x0 = int(round(w * cl))
        y0 = int(round(h * ct))
        x1 = max(x0 + 16, int(round(w * (1.0 - cr))))
        y1 = max(y0 + 16, int(round(h * (1.0 - cb))))
        im = im.crop((x0, y0, min(w, x1), min(h, y1)))
        if flip_horizontal:
            im = ImageOps.mirror(im)
        rot = float(rotation or 0.0) % 360.0
        if abs(rot) > 0.2 and abs(rot - 360.0) > 0.2:
            im = im.rotate(-rot, resample=Image.Resampling.BICUBIC, expand=True)
        if keep_png:
            im.save(str(out_path), "PNG")
        else:
            if im.mode != "RGB":
                im = im.convert("RGB")
            im.save(str(out_path), "JPEG", quality=95, subsampling=0)
    return out_path


def generate_proxy_and_assets(
    project_id: str,
    asset: MediaAsset,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> MediaAsset:
    pdir = project_dir(project_id)
    src = Path(asset.source_path)
    proxy_path = pdir / "proxies" / f"{asset.id}_proxy.mp4"
    thumb_path = pdir / "thumbs" / f"{asset.id}_thumb.jpg"
    strip_path = pdir / "thumbs" / f"{asset.id}_strip.jpg"
    audio_wav = pdir / "audio" / f"{asset.id}_orig.wav"
    waveform_path = pdir / "audio" / f"{asset.id}_waveform.json"

    for d in (proxy_path.parent, thumb_path.parent, audio_wav.parent):
        d.mkdir(parents=True, exist_ok=True)

    # Fast path for static photo/image assets (.jpg/.png/.webp)
    if getattr(asset, "media_type", "video") == "image" or src.suffix.lower() in IMAGE_EXTS:
        asset.media_type = "image"
        asset.has_audio = False
        if progress_cb:
            progress_cb(25, f"正在为图片 {asset.name} 生成高清预览与缩略图...")
        try:
            prev_img = ensure_image_preview_file(project_id, asset)
            asset.image_url = f"/api/projects/{project_id}/assets/{asset.id}/image"
            from PIL import Image

            with Image.open(prev_img) as im:
                th = im.copy()
                th.thumbnail((360, 360), Image.Resampling.LANCZOS)
                if th.mode != "RGB":
                    th = th.convert("RGB")
                th.save(str(thumb_path), "JPEG", quality=88)
        except Exception:
            _run_cmd(
                [FFMPEG_BIN, "-y", "-i", str(src), "-vf", "scale=320:-2", "-q:v", "4", str(thumb_path)],
                check=False,
                proc_cb=proc_cb,
                cancel_check=cancel_check,
            )
            asset.image_url = f"/api/projects/{project_id}/assets/{asset.id}/image"

        src_for_proxy = ensure_image_preview_file(project_id, asset) if src.exists() else src
        _run_cmd(
            [
                FFMPEG_BIN, "-y", "-loop", "1", "-i", str(src_for_proxy),
                "-t", "12", "-r", "15",
                "-vf", "scale='if(gte(iw,ih),min(1280,iw),-2)':'if(gte(iw,ih),-2,min(1280,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,scale=in_range=full:out_range=tv,format=yuv420p",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "15",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(proxy_path),
            ],
            check=False,
            proc_cb=proc_cb,
            cancel_check=cancel_check,
        )
        if proxy_path.exists():
            asset.proxy_url = f"/api/projects/{project_id}/files/proxies/{proxy_path.name}"
        if thumb_path.exists():
            asset.thumbnail_url = f"/api/projects/{project_id}/files/thumbs/{thumb_path.name}"
            asset.filmstrip_url = asset.thumbnail_url
        asset.proxy_status = "done"
        if progress_cb:
            progress_cb(100, f"图片 {asset.name} 预处理完成")
        return asset

    if progress_cb:
        progress_cb(10, f"正在生成 {asset.name} 缩略图与轨道帧条...")

    seek_t = min(1.0, max(0.0, asset.duration * 0.15))
    frame_count = 16
    thumb_vf = "crop=iw:ih/2:0:0,scale=320:-2" if getattr(asset, "alpha_packed", False) else "scale=320:-2"
    strip_vf = (
        f"fps={frame_count / max(asset.duration, 0.5):.4f},crop=iw:ih/2:0:0,scale=120:68:force_original_aspect_ratio=increase,crop=120:68,tile={frame_count}x1"
        if getattr(asset, "alpha_packed", False)
        else f"fps={frame_count / max(asset.duration, 0.5):.4f},scale=120:68:force_original_aspect_ratio=increase,crop=120:68,tile={frame_count}x1"
    )
    _run_cmd(
        [FFMPEG_BIN, "-y", "-ss", f"{seek_t:.2f}", "-i", str(src), "-vframes", "1", "-vf", thumb_vf, "-q:v", "4", str(thumb_path)],
        check=False,
        proc_cb=proc_cb,
        cancel_check=cancel_check,
    )
    _run_cmd(
        [FFMPEG_BIN, "-y", "-i", str(src), "-vf", strip_vf, "-frames:v", "1", "-q:v", "5", str(strip_path)],
        check=False,
        proc_cb=proc_cb,
        cancel_check=cancel_check,
    )

    if asset.has_audio:
        if progress_cb:
            progress_cb(30, f"正在提取 {asset.name} 高质量音轨与波形...")
        _run_cmd(
            [FFMPEG_BIN, "-y", "-i", str(src), "-vn", "-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", str(audio_wav)],
            proc_cb=proc_cb,
            cancel_check=cancel_check,
        )
        save_waveform_json(waveform_path, asset.duration, original_wav=audio_wav)
        asset.audio_wav_path = str(audio_wav)
        asset.audio_url = f"/api/projects/{project_id}/files/audio/{audio_wav.name}"
        asset.waveform_url = f"/api/projects/{project_id}/files/audio/{waveform_path.name}"

    if progress_cb:
        progress_cb(55, f"正在转码 {asset.name} 流畅 CFR 预览代理 (Proxy)...")

    nvenc = check_nvenc_support()
    if getattr(asset, "alpha_packed", False):
        pw = min(960, max(64, (asset.width // 2) * 2))
        ph_half = max(32, int(round(asset.height * (pw / max(1, asset.width)))) // 2 * 2)
        scale_expr = f"scale={pw}:{ph_half * 2},format=yuv420p"
    else:
        scale_expr = "scale='if(gte(iw,ih),min(1280,iw),-2)':'if(gte(iw,ih),-2,min(1280,ih))',format=yuv420p"
    if nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p3", "-cq", "24", "-g", "15"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "15"]

    # Normalize VFR phone clips to smooth CFR in proxy for zero-drift scrubbing
    proxy_fps = min(60.0, max(24.0, round(float(asset.fps or 30.0))))
    cmd = [
        FFMPEG_BIN, "-y", "-i", str(src),
        "-vf", scale_expr,
        "-fps_mode", "cfr", "-r", f"{proxy_fps:.2f}",
        *v_enc, "-movflags", "+faststart",
    ]
    if asset.has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd.append(str(proxy_path))
    _run_cmd(cmd, proc_cb=proc_cb, cancel_check=cancel_check)

    asset.proxy_url = f"/api/projects/{project_id}/files/proxies/{proxy_path.name}"
    if thumb_path.exists():
        asset.thumbnail_url = f"/api/projects/{project_id}/files/thumbs/{thumb_path.name}"
    if strip_path.exists():
        asset.filmstrip_url = f"/api/projects/{project_id}/files/thumbs/{strip_path.name}"
    asset.proxy_status = "done"

    if progress_cb:
        progress_cb(100, f"{asset.name} 预处理完成")
    return asset


def _atempo_chain(speed: float) -> str:
    """Build valid FFmpeg atempo chain for any speed in [0.1, 8.0]."""
    if abs(speed - 1.0) < 0.001:
        return "anull"
    parts: List[str] = []
    rem = speed
    while rem > 2.0:
        parts.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        parts.append("atempo=0.5")
        rem /= 0.5
    parts.append(f"atempo={rem:.4f}")
    return ",".join(parts)


def _clip_audio_filter(stream: str, clip: TimelineClip, prefix: str) -> str:
    """Render the same source interval for extraction, primary and overlay audio."""
    segments = speed_curve_segments(clip) or [(clip.source_start, clip.source_end, clip.speed)]
    parts, labels = [], []
    # atempo needs a window of samples. Combine short adjacent bins without
    # changing the sum of their playback durations.
    start, duration = clip.source_start, 0.0
    for i, (s, end, speed) in enumerate(segments):
        duration += (end - s) / speed
        if end < clip.source_end - 1e-6 and (end - start < .12 or clip.source_end - end < .12):
            continue
        tempo = _atempo_chain((end - start) / duration)
        segment = (
            f"{stream}atrim=start={start:.6f}:end={end:.6f},asetpts=PTS-STARTPTS,{tempo},"
            f"apad=whole_dur={duration:.6f},atrim=duration={duration:.6f},asetpts=N/SR/TB"
        )
        if len(segments) == 1:
            return segment
        label = f"[{prefix}_tempo{i}]"
        parts.append(segment + label)
        labels.append(label)
        start, duration = end, 0.0
    return ";".join(parts + [f"{''.join(labels)}concat=n={len(labels)}:v=0:a=1"])


def _frame_at(time: float, fps: float) -> int:
    return math.floor(time * fps + .5)


def _clip_video_filter(clip: TimelineClip, asset: MediaAsset, seek: float, fps: float, overlay: bool) -> str:
    """Retime once per source frame. Splitting the video into bins loses short shots."""
    duration = clip_effective_duration(clip)
    first = _frame_at(clip.timeline_start, fps)
    count = max(1, _frame_at(clip.timeline_start + duration, fps) - first)
    start = max(0.0, clip.source_start - seek)
    end = max(start + 1 / (asset.fps or fps), clip.source_end - seek)
    curve = speed_curve_segments(clip)
    if curve:
        # Integrate the same piecewise-constant rates used to seek in the editor.
        terms = [f"clip((PTS-STARTPTS)*TB-{s-clip.source_start:.9f},0,{e-s:.9f})/{speed:.9f}"
                 for s, e, speed in curve]
        pts = f"({' + '.join(terms)})/TB"
    else:
        pts = f"(PTS-STARTPTS)/{clip.speed:.9f}"
    rate = f"fps={fps:.3f}:eof_action=pass"
    if clip.optical_flow and count >= 4 and (clip.speed < .99 or any(v < .95 for _, _, v in curve)):
        rate = f"minterpolate=fps={fps:.3f}:mi_mode=mci:mc_mode=aobmc"
    return (
        f"trim=start={start:.6f}:end={end:.6f},settb=AVTB,setpts='{pts}',{rate},"
        f"tpad=stop_mode=clone:stop={count},trim=end_frame={count},setpts=N+{first if overlay else 0}"
    )


def _target_dimensions(aspect_ratio: str, resolution: str) -> Tuple[int, int]:
    if resolution == "4k":
        mapping = {"16:9": (3840, 2160), "9:16": (2160, 3840), "4:3": (2880, 2160)}
    elif resolution == "720p":
        mapping = {"16:9": (1280, 720), "9:16": (720, 1280), "4:3": (960, 720)}
    else:
        mapping = {"16:9": (1920, 1080), "9:16": (1080, 1920), "4:3": (1440, 1080)}
    return mapping.get(aspect_ratio, (1920, 1080))


def _build_audio_eq_filter(preset: str) -> str:
    return {
        "telephone": "highpass=f=300,lowpass=f=3000",
        "echo": "aecho=0.8:0.88:60:0.4",
        "bass_boost": "equalizer=f=90:t=q:w=1.2:g=7",
        "radio": "highpass=f=400,lowpass=f=2600,acompressor=threshold=-16dB:ratio=4",
        "bright": "equalizer=f=4500:t=q:w=1.5:g=5",
    }.get(preset or "none", "")


def _build_audio_pan_filter(pan: float) -> str:
    p = max(-1.0, min(1.0, float(pan or 0.0)))
    if abs(p) < 0.02:
        return ""
    # Equal-power stereo balance
    lg = min(1.0, 1.0 - max(0.0, p))
    rg = min(1.0, 1.0 + min(0.0, p))
    return f"pan=stereo|c0={lg:.3f}*c0|c1={rg:.3f}*c1"


def _build_audio_vol_filter(base_vol: float, kfs, gain_mult: float = 1.0) -> str:
    m = max(0.0, float(gain_mult))
    if kfs and len(kfs) >= 2:
        pts = sorted([(max(0.0, float(k.time)), max(0.0, min(3.0, float(k.volume) * m))) for k in kfs], key=lambda x: x[0])
        expr = _build_pwl_expr(pts)
        return f"volume='{expr}':eval=frame"
    if kfs and len(kfs) == 1:
        return f"volume={max(0.0, min(3.0, float(kfs[0].volume) * m)):.3f}"
    return f"volume={max(0.0, min(3.0, float(base_vol) * m)):.3f}"


def _render_emoji_sticker_png(text: str, out_path: Path, size: int = 256) -> Path:
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    font = None
    for fpath in (
        "C:/Windows/Fonts/seguiemj.ttf",
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/arial.ttf",
    ):
        if Path(fpath).exists():
            try:
                font = ImageFont.truetype(fpath, int(size * 0.56))
                break
            except Exception:
                continue
    if font is None:
        font = ImageFont.load_default()
    label = (text or "✨").strip()[:10]
    try:
        bbox = draw.textbbox((0, 0), label, font=font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        tx = (size - tw) / 2 - bbox[0]
        ty = (size - th) / 2 - bbox[1]
    except Exception:
        tx, ty = size * 0.2, size * 0.2
    try:
        draw.text((tx, ty), label, font=font, fill=(255, 255, 255, 255), embedded_color=True)
    except TypeError:
        draw.text((tx, ty), label, font=font, fill=(255, 255, 255, 255))
    img.save(str(out_path), "PNG")
    return out_path


def _build_color_filter(
    in_label: str,
    out_label: str,
    color: ColorSettings,
    target_pix_fmt: str = "yuv420p",
    tmp_dir: Optional[Path] = None,
    tmp_files: Optional[List[Path]] = None,
) -> str:
    """
    Build true 10-bit accurate color grading filter graph:
      - All point-wise grading (LUT + HDR tone map + highlights/shadows + Master & RGB Tone Curves
        + brightness/contrast/sat/temp/tint + 6-channel HSL + 3-way wheels + filter presets)
        is baked into ONE 33x33x33 3D LUT and executed in `gbrp10le` via `lut3d=interp=tetrahedral`!
      - Spatial filters (hqdn3d, unsharp, vignette, skin-masked beauty) run afterwards while preserving target_pix_fmt.
    """
    parts: List[str] = []
    cur = in_label

    if needs_baked_color_lut(color):
        lut_dir = tmp_dir or (Path.cwd() / ".tmp_luts")
        lut_dir.mkdir(parents=True, exist_ok=True)
        cube_file = lut_dir / f".baked_lut_{out_label}_{uuid.uuid4().hex[:6]}.cube"
        bake_color_settings_to_cube(color, cube_file)
        if tmp_files is not None:
            tmp_files.append(cube_file)
        esc = ff_filter_path(cube_file)
        nxt = f"{out_label}_lut"
        parts.append(f"{cur}format=gbrp10le,lut3d=file='{esc}':interp=tetrahedral[{nxt}]")
        cur = f"[{nxt}]"

    grade_chain: List[str] = []

    # Video Denoise (hqdn3d) & Edge Sharpness (unsharp)
    v_denoise = getattr(color, "video_denoise", 0.0) or 0.0
    if v_denoise > 0.02 or color.enhance_quality:
        lvl = max(v_denoise, 0.45 if color.enhance_quality else 0.0)
        l_s = 1.2 + lvl * 4.5
        c_s = 0.9 + lvl * 3.5
        l_t = 2.0 + lvl * 5.0
        c_t = 1.5 + lvl * 4.0
        grade_chain.append(f"hqdn3d={l_s:.2f}:{c_s:.2f}:{l_t:.2f}:{c_t:.2f}")

    sharp_amt = max(color.sharpness * 1.4, 0.75 if color.enhance_quality else 0.0)
    if sharp_amt > 0.05:
        grade_chain.append(f"unsharp=5:5:{sharp_amt:.2f}:5:5:0.0")

    if color.vignette > 0.02:
        ang = max(0.15, min(1.3, color.vignette * 1.15))
        grade_chain.append(f"vignette=angle={ang:.2f}")

    b_smooth = getattr(color, "beauty_smooth", 0.0) or 0.0
    b_whiten = getattr(color, "beauty_whiten", 0.0) or 0.0
    b_rosy = getattr(color, "beauty_rosy", 0.0) or 0.0
    has_beauty = (b_smooth > 0.02) or (b_whiten > 0.02) or (b_rosy > 0.02)

    if not has_beauty:
        grade_chain.append(f"format={target_pix_fmt}")
        parts.append(f"{cur}{','.join(grade_chain)}[{out_label}]")
        return ";".join(parts)

    # Skin-region masked Portrait Beauty (keeps 10-bit when target_pix_fmt is 10-bit!)
    base_lbl = f"{out_label}_bbase"
    work_fmt = "yuv420p"  # maskedmerge + geq YCbCr 8-bit thresholds operate cleanly on 8-bit mask
    grade_chain.append(f"format={work_fmt}")
    parts.append(f"{cur}{','.join(grade_chain)}[{base_lbl}]")

    bo, bp, bm, bsm, bms, bmk, bo2 = (
        f"{out_label}_bo",
        f"{out_label}_bp",
        f"{out_label}_bm",
        f"{out_label}_bsm",
        f"{out_label}_bms",
        f"{out_label}_bmk",
        f"{out_label}_bo2",
    )

    beauty_ops: List[str] = []
    if b_smooth > 0.02:
        sig_s = 1.6 + b_smooth * 4.5
        sig_r = 0.04 + b_smooth * 0.14
        beauty_ops.append(f"bilateral=sigmaS={sig_s:.2f}:sigmaR={sig_r:.3f}")
    if b_whiten > 0.02:
        w_mid = min(0.62, 0.5 + b_whiten * 0.09)
        beauty_ops.append(f"curves=all='0/0 0.5/{w_mid:.3f} 1/1'")
    if b_rosy > 0.02:
        rm = min(0.18, b_rosy * 0.12)
        bm_v = -min(0.12, b_rosy * 0.06)
        beauty_ops.append(f"colorbalance=rm={rm:.3f}:bm={bm_v:.3f}")
    beauty_ops.append(f"format={work_fmt}")

    parts.append(f"[{base_lbl}]split=3[{bo}][{bp}][{bm}]")
    parts.append(f"[{bp}]{','.join(beauty_ops)}[{bsm}]")
    parts.append(
        f"[{bm}]scale=max(32\\,iw/4):max(32\\,ih/4),"
        f"geq=lum='if(between(cb(X,Y),80,126)*between(cr(X,Y),132,174),225,0)':cb=128:cr=128,"
        f"boxblur=2:1[{bms}]"
    )
    parts.append(f"[{bms}][{bo}]scale2ref=flags=bilinear[{bmk}][{bo2}]")
    parts.append(f"[{bo2}][{bsm}][{bmk}]maskedmerge,format={target_pix_fmt}[{out_label}]")
    return ";".join(parts)


def _build_mask_and_chromakey_filter(
    in_label: str,
    prefix: str,
    mask,
    chroma_key,
    alpha_packed: bool,
    aspect_ratio_val: float,
    filters: List[str],
) -> Tuple[str, bool]:
    """
    Shared ChromaKey + Parametric Mask (linear/circle/rect/mirror with true angle rotation
    & aspect-ratio-corrected circle!) usable on BOTH V1 and V2..V8.
    Returns (new_label, has_alpha).
    """
    cur = in_label
    has_alpha = alpha_packed

    if chroma_key and chroma_key.enabled and not alpha_packed:
        ck_hex = chroma_key.color.lstrip("#")
        if len(ck_hex) != 6:
            ck_hex = "00B140"
        ck_lbl = f"{prefix}_ck"
        filters.append(
            f"{cur}chromakey=0x{ck_hex}:{chroma_key.similarity:.2f}:{chroma_key.smoothness:.2f}[{ck_lbl}]"
        )
        cur = f"[{ck_lbl}]"
        has_alpha = True

    if mask and mask.type not in ("none", "pen"):
        ar = max(0.3, min(3.0, float(aspect_ratio_val)))
        kfs = sorted(list(getattr(mask, "keyframes", None) or []), key=lambda k: k.time)
        has_kfs = len(kfs) >= 2
        if has_kfs:
            cx_expr = _build_pwl_expr([(float(k.time), float(k.center_x)) for k in kfs], var="T")
            cy_expr = _build_pwl_expr([(float(k.time), float(k.center_y)) for k in kfs], var="T")
            sz_expr = _build_pwl_expr([(float(k.time), float(k.size)) for k in kfs], var="T")
            any_rot = any(abs(float(k.angle)) > 0.2 for k in kfs)
            px = f"((X/W-({cx_expr}))*{ar:.4f})" if ar >= 1.0 else f"(X/W-({cx_expr}))"
            py = f"(Y/H-({cy_expr}))" if ar >= 1.0 else f"((Y/H-({cy_expr}))/{ar:.4f})"
            if any_rot:
                ca_expr = _build_pwl_expr([(float(k.time), math.cos(math.radians(float(k.angle)))) for k in kfs], var="T")
                sa_expr = _build_pwl_expr([(float(k.time), math.sin(math.radians(float(k.angle)))) for k in kfs], var="T")
                rx = f"({px}*({ca_expr})-{py}*({sa_expr}))"
                ry = f"({px}*({sa_expr})+{py}*({ca_expr}))"
            else:
                rx, ry = px, py
            avg_feather = sum(float(k.feather) for k in kfs) / float(len(kfs))
            blur_rad = max(1, int(round(avg_feather * 24)))
        else:
            src_m = kfs[0] if len(kfs) == 1 else mask
            cx = float(src_m.center_x)
            cy = float(src_m.center_y)
            sz_expr = f"{float(src_m.size):.4f}"
            rad = math.radians(float(getattr(src_m, "angle", 0.0) or 0.0))
            ca = math.cos(rad)
            sa = math.sin(rad)
            px = f"((X/W-{cx:.4f})*{ar:.4f})" if ar >= 1.0 else f"(X/W-{cx:.4f})"
            py = f"(Y/H-{cy:.4f})" if ar >= 1.0 else f"((Y/H-{cy:.4f})/{ar:.4f})"
            if abs(rad) > 1e-3:
                rx = f"({px}*{ca:.5f}-{py}*{sa:.5f})"
                ry = f"({px}*{sa:.5f}+{py}*{ca:.5f})"
            else:
                rx, ry = px, py
            blur_rad = max(1, int(round(float(src_m.feather) * 24)))

        if mask.type == "circle":
            cond = f"lte(hypot({rx},{ry}),({sz_expr})*0.5)"
        elif mask.type == "rect":
            cond = f"lte(max(abs({rx}),abs({ry})),({sz_expr})*0.5)"
        elif mask.type == "linear":
            cond = f"gte({ry}+(({sz_expr})-0.5),0)"
        else:
            cond = f"lte(abs({ry}),({sz_expr})*0.45)"

        val_expr = f"if({cond},0,255)" if mask.invert else f"if({cond},255,0)"
        m_rgb, m_src, m_sm, m_full, m_r2, m_out = (
            f"{prefix}_mr",
            f"{prefix}_ms",
            f"{prefix}_msm",
            f"{prefix}_mf",
            f"{prefix}_mr2",
            f"{prefix}_mo",
        )
        filters.append(f"{cur}format=rgba,split=2[{m_rgb}][{m_src}]")
        filters.append(
            f"[{m_src}]setpts=PTS-STARTPTS,scale=max(32\\,iw/4):max(32\\,ih/4),format=gray,"
            f"geq=lum='{val_expr}',boxblur={blur_rad}:1[{m_sm}]"
        )
        filters.append(f"[{m_sm}][{m_rgb}]scale2ref=flags=bilinear[{m_full}][{m_r2}]")
        filters.append(f"[{m_r2}][{m_full}]alphamerge[{m_out}]")
        cur = f"[{m_out}]"
        has_alpha = True

    return cur, has_alpha


def _build_fit_filter(
    in_label: str,
    out_label: str,
    w: int,
    h: int,
    fit_mode: str,
    rotation: float = 0.0,
    scale_mult: float = 1.0,
    flip_horizontal: bool = False,
    crop=None,
    pos_x: float = 0.0,
    pos_y: float = 0.0,
    apply_static_transform: bool = False,
    target_fps: float = 30.0,
    clip_dur: float = 10.0,
    use_10bit: bool = False,
) -> str:
    rot_ops: List[str] = []
    if crop is not None:
        cl = max(0.0, min(0.48, float(getattr(crop, "left", 0.0) or 0.0)))
        cr = max(0.0, min(0.48, float(getattr(crop, "right", 0.0) or 0.0)))
        ct = max(0.0, min(0.48, float(getattr(crop, "top", 0.0) or 0.0)))
        cb = max(0.0, min(0.48, float(getattr(crop, "bottom", 0.0) or 0.0)))
        if cl > 0.001 or cr > 0.001 or ct > 0.001 or cb > 0.001:
            cw = max(0.1, 1.0 - cl - cr)
            ch = max(0.1, 1.0 - ct - cb)
            rot_ops.append(
                f"crop=max(16\\,trunc(iw*{cw:.4f}/2)*2):max(16\\,trunc(ih*{ch:.4f}/2)*2):"
                f"trunc(iw*{cl:.4f}):trunc(ih*{ct:.4f})"
            )
    if flip_horizontal:
        rot_ops.append("hflip")
    rot = float(rotation or 0.0) % 360.0
    if abs(rot - 90.0) < 0.5:
        rot_ops.append("transpose=1")
    elif abs(rot - 180.0) < 0.5:
        rot_ops.append("transpose=1,transpose=1")
    elif abs(rot - 270.0) < 0.5:
        rot_ops.append("transpose=2")
    elif abs(rot) > 0.5 and abs(rot - 360.0) > 0.5:
        rad = rot * math.pi / 180.0
        rot_ops.append(f"rotate={rad:.5f}:fillcolor=black:ow=rotw({rad:.5f}):oh=roth({rad:.5f})")
    rot_prefix = (",".join(rot_ops) + ",") if rot_ops else ""
    ov_fmt = ":format=yuv420p10" if use_10bit else ""

    needs_static = apply_static_transform and (
        abs(scale_mult - 1.0) > 0.005 or abs(pos_x) > 0.003 or abs(pos_y) > 0.003
    )
    fit_lbl = f"{out_label}_fit" if needs_static else out_label

    if fit_mode == "cover":
        base_str = (
            f"{in_label}{rot_prefix}"
            f"scale={w}:{h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{h},setsar=1[{fit_lbl}]"
        )
    elif fit_mode == "blur_bg":
        bg, fg, bg2, fg2 = f"{fit_lbl}_bg", f"{fit_lbl}_fg", f"{fit_lbl}_bg2", f"{fit_lbl}_fg2"
        base_str = (
            f"{in_label}{rot_prefix}split=2[{bg}][{fg}];"
            f"[{bg}]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},boxblur=20:5,setsar=1[{bg2}];"
            f"[{fg}]scale={w}:{h}:force_original_aspect_ratio=decrease,setsar=1[{fg2}];"
            f"[{bg2}][{fg2}]overlay=(W-w)/2:(H-h)/2{ov_fmt}[{fit_lbl}]"
        )
    else:
        base_str = (
            f"{in_label}{rot_prefix}"
            f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[{fit_lbl}]"
        )

    if not needs_static:
        return base_str

    sw = max(32, int(round(w * max(0.2, min(4.0, scale_mult)))) // 2 * 2)
    sh = max(32, int(round(h * max(0.2, min(4.0, scale_mult)))) // 2 * 2)
    ox = int(round(pos_x * w * 0.5))
    oy = int(round(pos_y * h * 0.5))
    bg_l = f"{out_label}_sbg"
    sc_l = f"{out_label}_ssc"
    pix = "yuv420p10le" if use_10bit else "yuv420p"
    return (
        f"{base_str};"
        f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_dur + 0.25:.3f},format={pix}[{bg_l}];"
        f"[{fit_lbl}]scale={sw}:{sh}:flags=lanczos[{sc_l}];"
        f"[{bg_l}][{sc_l}]overlay=x='(W-w)/2+{ox}':y='(H-h)/2+{oy}':shortest=1{ov_fmt}[{out_label}]"
    )


def _sec_to_srt_ts(sec: float) -> str:
    sec = max(0.0, sec)
    ms = int(round((sec - int(sec)) * 1000))
    total = int(sec)
    if ms >= 1000:
        total += 1
        ms -= 1000
    hh = total // 3600
    mm = (total % 3600) // 60
    ss = total % 60
    return f"{hh:02d}:{mm:02d}:{ss:02d},{ms:03d}"


def _sec_to_ass_ts(sec: float) -> str:
    sec = max(0.0, sec)
    cs = int(round((sec - int(sec)) * 100))
    total = int(sec)
    if cs >= 100:
        total += 1
        cs -= 100
    hh = total // 3600
    mm = (total % 3600) // 60
    ss = total % 60
    return f"{hh:d}:{mm:02d}:{ss:02d}.{cs:02d}"


def _hex_to_ass_color(hex_color: str, alpha: int = 0) -> str:
    h = hex_color.lstrip("#")
    if len(h) != 6:
        h = "FFFFFF"
    r, g, b = h[0:2], h[2:4], h[4:6]
    return f"&H{alpha:02X}{b}{g}{r}"


def write_srt_file(
    mapped_subs: List[Dict],
    srt_path: Path,
    range_start: Optional[float] = None,
    range_end: Optional[float] = None,
) -> Path:
    lines: List[str] = []
    idx = 1
    for sub in mapped_subs:
        s = float(sub["start"])
        e = float(sub["end"])
        if range_start is not None and range_end is not None and range_end > range_start:
            if e <= range_start or s >= range_end:
                continue
            s = max(0.0, s - range_start)
            e = min(range_end - range_start, e - range_start)
            if e <= s:
                continue
        lines.append(str(idx))
        lines.append(f"{_sec_to_srt_ts(s)} --> {_sec_to_srt_ts(e)}")
        lines.append(sub["text"])
        lines.append("")
        idx += 1
    srt_path.write_text("\n".join(lines), encoding="utf-8-sig")
    return srt_path


def write_ass_file(
    mapped_subs: List[Dict], style: SubtitleStyle, w: int, h: int, ass_path: Path
) -> Path:
    primary = _hex_to_ass_color(style.color, 0)
    outline = _hex_to_ass_color(style.outline_color, 0)
    back = "&H70000000" if style.bg_enabled else "&H90000000"
    border_style = 3 if style.bg_enabled else 1
    scaled_font = max(18, int(style.font_size * (h / 1080.0)))
    margin_v = max(20, int((1.0 - style.pos_y) * h))
    shadow_val = 1 if getattr(style, "shadow_enabled", True) else 0
    bold_val = 1 if getattr(style, "bold", True) else 0
    italic_val = 1 if getattr(style, "italic", False) else 0

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {w}
PlayResY: {h}
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{style.font_family},{scaled_font},{primary},{primary},{outline},{back},{bold_val},{italic_val},0,0,100,100,{getattr(style, 'letter_spacing', 0)},0,{border_style},{style.outline_width:.1f},{shadow_val},2,48,48,{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    events: List[str] = []
    for sub in mapped_subs:
        txt = sub["text"].replace("\n", "\\N")
        ti = int(sub.get("track_index", 0) or 0)
        mv = margin_v + ti * int(scaled_font * 1.4)
        events.append(
            f"Dialogue: 0,{_sec_to_ass_ts(sub['start'])},{_sec_to_ass_ts(sub['end'])},Default,,0,0,{mv},,{txt}"
        )
    ass_path.write_text(header + "\n".join(events) + "\n", encoding="utf-8-sig")
    return ass_path


def render_lut_baked_segment(
    src_path: Path,
    out_path: Path,
    source_start: float,
    source_end: float,
    color: ColorSettings,
    use_hw_accel: bool = True,
) -> Path:
    """Render ONLY one kept clip segment through 10-bit LUT pipeline for Jianying 'lut_baked' export."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    dur = max(0.05, source_end - source_start)
    nvenc = check_nvenc_support() if use_hw_accel else {}

    if nvenc.get("hevc_nvenc"):
        target_fmt = "p010le"
        v_enc = ["-c:v", "hevc_nvenc", "-profile:v", "main10", "-preset", "p4", "-cq", "18"]
    else:
        target_fmt = "yuv420p10le"
        v_enc = ["-c:v", "libx265", "-crf", "18", "-preset", "medium"]

    tmp_files: List[Path] = []
    vf = _build_color_filter(
        "[0:v]", "vout", color, target_pix_fmt=target_fmt, tmp_dir=out_path.parent, tmp_files=tmp_files
    )
    is_img = src_path.suffix.lower() in IMAGE_EXTS
    cmd = [FFMPEG_BIN, "-y"]
    if is_img:
        cmd += ["-loop", "1", "-framerate", "30", "-t", f"{dur:.4f}", "-i", str(src_path)]
    else:
        cmd += ["-ss", f"{source_start:.4f}", "-t", f"{dur:.4f}", "-i", str(src_path)]
    cmd += [
        "-filter_complex", vf,
        "-map", "[vout]",
        "-map", "0:a?",
        *v_enc,
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out_path),
    ]
    try:
        _run_cmd(cmd)
    finally:
        for tf in tmp_files:
            try:
                tf.unlink()
            except Exception:
                pass
    return out_path


def create_freeze_frame_video(
    project_id: str,
    src_asset: MediaAsset,
    source_time: float,
    duration: float = 3.0,
) -> Path:
    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = uuid.uuid4().hex[:12]
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:32]
    png_path = media_dir / f".tmp_freeze_{ts}.png"
    out_mp4 = media_dir / f"Freeze_{safe_stem}_{source_time:.1f}s_{ts}.mp4"

    t = max(0.0, min(source_time, src_asset.duration - 1.0 / (src_asset.fps or 30)))
    if src_asset.media_type == "image":
        t = 0
    _run_cmd(
        [FFMPEG_BIN, "-y", "-ss", f"{t:.4f}", "-i", src_asset.source_path, "-vframes", "1", str(png_path)]
    )
    fps = int(round(src_asset.fps or 30))
    nvenc = check_nvenc_support()
    v_enc = (
        ["-c:v", "h264_nvenc", "-preset", "p3", "-cq", "18"]
        if nvenc.get("h264_nvenc")
        else ["-c:v", "libx264", "-preset", "fast", "-crf", "18"]
    )
    _run_cmd(
        [
            FFMPEG_BIN, "-y", "-loop", "1", "-i", str(png_path),
            "-t", f"{duration:.2f}", "-r", str(fps),
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
            *v_enc, "-movflags", "+faststart", str(out_mp4),
        ]
    )
    try:
        png_path.unlink()
    except Exception:
        pass
    return out_mp4


def convert_voiceover_to_wav(src_path: Path, dst_wav: Path) -> float:
    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    _run_cmd(
        [FFMPEG_BIN, "-y", "-i", str(src_path), "-vn", "-acodec", "pcm_s16le", "-ar", "44100", "-ac", "2", str(dst_wav)]
    )
    return probe_audio_duration(dst_wav)


def _resolve_project_sequence(project: ProjectState, sequence_id: Optional[str]) -> ProjectState:
    return project.for_sequence(sequence_id)


def render_export_mp4(
    project: ProjectState,
    req: ExportMp4Request,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict:
    import tempfile
    folder = project_dir(project.id) / "exports"
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tmp_render_", dir=folder, ignore_cleanup_errors=True) as tmp:
        return _render_to_file(project, req, progress_cb, proc_cb, cancel_check, Path(tmp))


def _render_to_file(project, req, progress_cb, proc_cb, cancel_check, work_tmp_dir):
    check = inspect_export(project, req)
    if check["errors"]:
        raise ValueError("；".join(check["errors"]))
    project = render_tracks(_resolve_project_sequence(project, req.sequence_id))
    pdir = project_dir(project.id)
    requested = output_path(project, req)
    requested.parent.mkdir(parents=True, exist_ok=True)
    out_mp4 = available_path(requested)

    magnet_enabled = getattr(project, "magnet_enabled", True)
    expanded_clips = expand_compound_clips(project.clips)
    recompute_v1_timeline(expanded_clips, magnet_enabled)
    active_v1 = [c for c in expanded_clips if c.track == "V1" and not c.disabled]
    if not magnet_enabled:
        active_v1.sort(key=lambda c: c.timeline_start)
    assets_by_id = {a.id: a for a in project.assets}
    w, h = _target_dimensions(project.aspect_ratio, req.resolution)
    ar_val = float(w) / max(1.0, float(h))
    target_fps = float(req.fps or project.fps or 30.0)
    export_fmt = getattr(req, "export_format", "mp4") or "mp4"
    is_audio_only = export_fmt in ("mp3", "wav")
    req_codec = getattr(req, "codec", "auto") or "auto"
    rng_s = getattr(req, "range_start", None)
    rng_e = getattr(req, "range_end", None)
    has_range = rng_s is not None and rng_e is not None and rng_e > rng_s

    mapped_subs = map_subtitles_to_timeline(project)
    srt_path: Optional[Path] = None
    if progress_cb:
        msg = (
            "正在构建纯音频多轨混音管线..."
            if is_audio_only
            else "正在构建多轨音视频与真 10-bit LUT 渲染管线..."
        )
        progress_cb(12, msg)

    # Input registry: supports optional fast input seeking (-ss/-t) for large long-Vlog sources!
    # Spec tuple: (path, is_image, ss_opt, t_opt, use_hwaccel)
    input_specs: List[Tuple[str, bool, Optional[float], Optional[float], bool]] = []
    shared_input_idx: Dict[Tuple[str, bool], int] = {}

    def add_shared_input(p: str, is_image: bool = False) -> int:
        key = (p, is_image)
        if key not in shared_input_idx:
            shared_input_idx[key] = len(input_specs)
            input_specs.append((p, is_image, None, None, False))
        return shared_input_idx[key]

    def pen_merge(mask, prefix, foreground, background, duration, start=0.0):
        # Compose the path in project space after crop, zoom, keying and placement.
        from services.pen_mask import write_pen
        path = work_tmp_dir / f"{prefix}.nut"
        if progress_cb:
            progress_cb(10, "正在绘制钢笔蒙版…")
        write_pen(path, mask, w, h, int(target_fps), duration, cancel_check)
        source = add_shared_input(str(path))
        fmt = "gbrp10le" if use_10bit else "gbrp"
        if not background:
            filters.append(f"{foreground}format={fmt},split=2[{prefix}fg][{prefix}dup]")
            filters.append(f"[{prefix}dup]lutrgb=r=0:g=0:b=0[{prefix}bg]")
        else:
            filters.append(f"{foreground}format={fmt}[{prefix}fg]")
            filters.append(f"{background}format={fmt}[{prefix}bg]")
        pad = f",tpad=start_duration={start:.6f}:start_mode=clone" if start else ""
        filters.append(f"[{source}:v]format={fmt}{pad}[{prefix}alpha]")
        filters.append(f"[{prefix}bg][{prefix}fg][{prefix}alpha]maskedmerge,format={clip_pix_fmt}[{prefix}out]")
        return f"{prefix}out"

    def add_fast_video_input(p: str, is_image: bool, s: float, e: float, asset_dur: float) -> Tuple[int, float]:
        """Use input-level -ss seeking when slicing far into a long source video (keeps <= 40 inputs)."""
        if not is_image and s > 8.0 and asset_dur > 45.0 and len(input_specs) < 40:
            seek_base = max(0.0, s - 0.15)
            read_dur = (e - seek_base) + 0.35
            idx = len(input_specs)
            input_specs.append((p, False, seek_base, read_dur, False))
            return idx, seek_base
        return add_shared_input(p, is_image=is_image), 0.0

    nvenc = check_nvenc_support() if req.use_hw_accel else {}
    use_10bit = (req.bit_depth == 10 or req_codec == "prores") and export_fmt == "mp4"
    clip_pix_fmt = "yuv420p10le" if use_10bit else "yuv420p"
    ov_fmt = ":format=yuv420p10" if use_10bit else ""

    track_vols = getattr(project, "track_volumes", None) or {}
    track_pans = getattr(project, "track_pans", None) or {}
    track_muted = getattr(project, "track_muted", None) or {}
    master_vol = max(0.0, min(2.0, project.master_volume))

    def _track_gain(key: str) -> float:
        if not audible(project, key):
            return 0.0
        return max(0.0, min(2.0, float(track_vols.get(key, 1.0))))

    filters: List[str] = []
    tmp_files: List[Path] = []
    # (v_lbl, a_lbl, voc_lbl, dur, tr_type, tr_dur, had_gap_before)
    v1_segs: List[Tuple[str, str, str, float, str, float, bool]] = []
    total_v1_dur = 0.0
    v1_cursor = 0.0

    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset:
            continue
        is_img = getattr(asset, "media_type", "video") == "image" or Path(asset.source_path).suffix.lower() in IMAGE_EXTS
        s = max(0.0, clip.source_start)
        e = clip.source_end if is_img or asset.duration <= 0 else min(asset.duration, clip.source_end)
        if e <= s:
            continue
        if s != clip.source_start or e != clip.source_end:
            clip = clip.model_copy(update={"source_start": s, "source_end": e})

        had_gap_before = False
        if not magnet_enabled and clip.timeline_start > v1_cursor + 0.002:
            gap_d = clip.timeline_start - v1_cursor
            gap_frames = _frame_at(clip.timeline_start, target_fps) - _frame_at(v1_cursor, target_fps)
            vg = f"vgap_{idx}"
            ag = f"agap_{idx}"
            avg = f"avgap_{idx}"
            if not is_audio_only:
                filters.append(
                    f"color=c=black:s={w}x{h}:r={target_fps:.3f},trim=end_frame={gap_frames},format={clip_pix_fmt}[{vg}]"
                )
            filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{gap_d:.4f},asetpts=PTS-STARTPTS[{ag}]")
            filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{gap_d:.4f},asetpts=PTS-STARTPTS[{avg}]")
            v1_segs.append((vg, ag, avg, gap_d, "none", 0.0, False))
            total_v1_dur += gap_d
            had_gap_before = True

        clip_out_dur = clip_effective_duration(clip)
        avg_spd = (e - s) / clip_out_dur
        total_v1_dur += clip_out_dur
        # A transition has already moved this clip's start back on the timeline.
        # Measuring the next gap from a sum of durations would erase that overlap.
        v1_cursor = clip.timeline_start + clip_out_dur

        v_col = f"vc{idx}"
        if not is_audio_only:
            src_i, seek_base = add_fast_video_input(asset.source_path, is_img, s, e, asset.duration)
            v_trim = f"vt{idx}"
            v_fit = f"vf{idx}"
            video_filter = _clip_video_filter(clip, asset, seek_base, target_fps, overlay=False)
            filters.append(f"[{src_i}:v]{video_filter}[{v_trim}]")

            kfs = getattr(clip, "keyframes", None) or []
            anim = getattr(clip, "animation", None)
            has_kfs = len(kfs) >= 2
            filters.append(
                _build_fit_filter(
                    f"[{v_trim}]",
                    v_fit,
                    w,
                    h,
                    clip.transform.fit_mode,
                    clip.transform.rotation if not has_kfs else 0.0,
                    clip.transform.scale,
                    clip.transform.flip_horizontal,
                    crop=getattr(clip.transform, "crop", None),
                    pos_x=clip.transform.pos_x,
                    pos_y=clip.transform.pos_y,
                    apply_static_transform=not has_kfs,
                    target_fps=target_fps,
                    clip_dur=clip_out_dur,
                    use_10bit=use_10bit,
                )
            )

            # V1 Keyframes (scale, pos_x, pos_y, rotation, opacity with easing!)
            v_kf_in = f"[{v_fit}]"
            if has_kfs:
                scales = [max(0.25, min(4.0, kf.scale)) for kf in kfs]
                xs = [kf.pos_x for kf in kfs]
                ys = [kf.pos_y for kf in kfs]
                rots = [float(kf.rotation) for kf in kfs]
                opas = [max(0.0, min(1.0, float(kf.opacity))) for kf in kfs]
                any_motion = (
                    (max(scales) - min(scales) > 0.005)
                    or (max(xs) - min(xs) > 0.005)
                    or (max(ys) - min(ys) > 0.005)
                    or (max(rots) - min(rots) > 0.2)
                    or (max(opas) - min(opas) > 0.01)
                    or any(abs(v - 1.0) > 0.01 for v in scales)
                    or any(abs(v) > 0.005 for v in xs + ys + rots)
                )
                if any_motion:
                    s_expr = _build_pwl_expr(_sample_eased_kfs(kfs, lambda k: max(0.25, min(4.0, k.scale))))
                    px_expr = _build_pwl_expr(_sample_eased_kfs(kfs, lambda k: k.pos_x))
                    py_expr = _build_pwl_expr(_sample_eased_kfs(kfs, lambda k: k.pos_y))
                    v_bg, v_sc, v_kf = f"vkb{idx}", f"vks{idx}", f"vkf{idx}"
                    filters.append(
                        f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_out_dur + 0.25:.3f},format={clip_pix_fmt}[{v_bg}]"
                    )
                    kf_chain = [
                        f"scale=w='max(32,trunc(iw*({s_expr})/2)*2)':h='max(32,trunc(ih*({s_expr})/2)*2)':eval=frame"
                    ]
                    if max(abs(r) for r in rots) > 0.2:
                        rot_expr = _build_pwl_expr(_sample_eased_kfs(kfs, lambda k: float(k.rotation) * math.pi / 180.0))
                        kf_chain.append(f"format=rgba,rotate='{rot_expr}':c=none:ow=hypot(iw\\,ih):oh=hypot(iw\\,ih)")
                    if min(opas) < 0.99:
                        op_expr = _build_pwl_expr(_sample_eased_kfs(kfs, lambda k: max(0.0, min(1.0, float(k.opacity)))))
                        kf_chain.append(f"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*({op_expr})'")
                    filters.append(f"[{v_fit}]{','.join(kf_chain)}[{v_sc}]")
                    filters.append(
                        f"[{v_bg}][{v_sc}]overlay=x='(W-w)/2+({px_expr})*{w / 2:.1f}':y='(H-h)/2+({py_expr})*{h / 2:.1f}':shortest=1{ov_fmt}[{v_kf}]"
                    )
                    v_kf_in = f"[{v_kf}]"
            elif anim and (
                anim.in_type in ("zoom_in", "slide_left", "slide_right", "slide_up", "slide_down")
                or anim.out_type in ("zoom_out", "slide_left", "slide_right", "slide_up", "slide_down")
            ):
                # V1 Zoom + Slide IN/OUT animations
                v_bg, v_sc, v_kf = f"vkb{idx}", f"vks{idx}", f"vkf{idx}"
                filters.append(
                    f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_out_dur + 0.25:.3f},format={clip_pix_fmt}[{v_bg}]"
                )
                if anim.in_type == "zoom_in" or anim.out_type == "zoom_out":
                    pts_s: List[Tuple[float, float]] = [(0.0, 0.84 if anim.in_type == "zoom_in" else 1.0)]
                    if anim.in_type == "zoom_in":
                        pts_s.append((min(anim.in_duration, clip_out_dur * 0.45), 1.0))
                    if anim.out_type == "zoom_out":
                        pts_s.append((max(0.05, clip_out_dur - min(anim.out_duration, clip_out_dur * 0.45)), 1.0))
                        pts_s.append((clip_out_dur, 0.84))
                    else:
                        pts_s.append((clip_out_dur, 1.0))
                    s_expr = _build_pwl_expr(pts_s)
                    filters.append(
                        f"[{v_fit}]scale=w='max(32,trunc(iw*({s_expr})/2)*2)':h='max(32,trunc(ih*({s_expr})/2)*2)':eval=frame[{v_sc}]"
                    )
                else:
                    filters.append(f"[{v_fit}]null[{v_sc}]")

                ox_e = "(W-w)/2"
                oy_e = "(H-h)/2"
                if anim.in_type in ("slide_left", "slide_right", "slide_up", "slide_down"):
                    sd = max(0.1, min(anim.in_duration, clip_out_dur * 0.45))
                    prog = f"min(1,max(0,t/{sd:.3f}))"
                    if anim.in_type == "slide_left":
                        ox_e = f"{ox_e}+(1-{prog})*{w}"
                    elif anim.in_type == "slide_right":
                        ox_e = f"{ox_e}-(1-{prog})*{w}"
                    elif anim.in_type == "slide_up":
                        oy_e = f"{oy_e}+(1-{prog})*{h}"
                    elif anim.in_type == "slide_down":
                        oy_e = f"{oy_e}-(1-{prog})*{h}"
                if anim.out_type in ("slide_left", "slide_right", "slide_up", "slide_down"):
                    sd = max(0.1, min(anim.out_duration, clip_out_dur * 0.45))
                    ost = max(0.0, clip_out_dur - sd)
                    prog = f"min(1,max(0,(t-{ost:.3f})/{sd:.3f}))"
                    if anim.out_type == "slide_left":
                        ox_e = f"{ox_e}-{prog}*{w}"
                    elif anim.out_type == "slide_right":
                        ox_e = f"{ox_e}+{prog}*{w}"
                    elif anim.out_type == "slide_up":
                        oy_e = f"{oy_e}-{prog}*{h}"
                    elif anim.out_type == "slide_down":
                        oy_e = f"{oy_e}+{prog}*{h}"
                filters.append(f"[{v_bg}][{v_sc}]overlay=x='{ox_e}':y='{oy_e}':shortest=1{ov_fmt}[{v_kf}]")
                v_kf_in = f"[{v_kf}]"

            # True 10-bit Color Grade + HSL + Curves + Wheels + Beauty
            filters.append(
                _build_color_filter(
                    v_kf_in, v_col, clip.color,
                    target_pix_fmt=clip_pix_fmt, tmp_dir=work_tmp_dir, tmp_files=tmp_files,
                )
            )

            # V1 Mask & ChromaKey + Static Opacity (composited over black)
            v1_has_mask = bool(getattr(clip, "mask", None) and clip.mask.type not in ("none", "pen"))
            v1_has_ck = bool(getattr(clip, "chroma_key", None) and clip.chroma_key.enabled)
            v1_static_op = (not has_kfs) and (float(clip.transform.opacity) < 0.99)
            if v1_has_mask or v1_has_ck or v1_static_op:
                cur_m, _ = _build_mask_and_chromakey_filter(
                    f"[{v_col}]", f"v1m{idx}",
                    getattr(clip, "mask", None), getattr(clip, "chroma_key", None),
                    False, ar_val, filters,
                )
                if v1_static_op:
                    op_l = f"v1op{idx}"
                    filters.append(f"{cur_m}format=rgba,colorchannelmixer=aa={float(clip.transform.opacity):.3f}[{op_l}]")
                    cur_m = f"[{op_l}]"
                bg_m = f"v1mbg{idx}"
                out_m = f"v1mo{idx}"
                filters.append(
                    f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_out_dur + 0.25:.3f},format={clip_pix_fmt}[{bg_m}]"
                )
                filters.append(f"[{bg_m}]{cur_m}overlay=x=0:y=0:shortest=1{ov_fmt}[{out_m}]")
                v_col = out_m

            if clip.mask.type == "pen":
                v_col = pen_merge(clip.mask, f"penv{idx}", f"[{v_col}]", None, clip_out_dur)

            # V1 Fade / Blur-In animations (plus fade-in from black if preceded by non-magnetic gap with transition)
            anim_ops: List[str] = []
            if anim and anim.in_type == "blur_in":
                bd = min(anim.in_duration, clip_out_dur * 0.45)
                anim_ops.append(f"gblur=sigma=8:enable='lt(t,{bd:.3f})'")
                anim_ops.append(f"fade=t=in:st=0:d={bd:.3f}")
            elif anim and anim.in_type == "fade":
                anim_ops.append(f"fade=t=in:st=0:d={min(anim.in_duration, clip_out_dur * 0.45):.3f}")
            elif had_gap_before and clip.transition_in and clip.transition_in.type != "none":
                fd = min(clip.transition_in.duration, clip_out_dur * 0.45)
                col_fade = "white" if clip.transition_in.type == "fadewhite" else "black"
                anim_ops.append(f"fade=t=in:st=0:d={fd:.3f}:color={col_fade}")
            if anim and anim.out_type == "fade":
                fd = min(anim.out_duration, clip_out_dur * 0.45)
                anim_ops.append(f"fade=t=out:st={max(0.0, clip_out_dur - fd):.3f}:d={fd:.3f}")
            if anim_ops:
                v_an = f"va{idx}"
                filters.append(f"[{v_col}]{','.join(anim_ops)}[{v_an}]")
                v_col = v_an

        # --- Audio branch (dual stems + speech sidechain bus + denoise/enhance + track mixer!) ---
        a_out = f"ac{idx}"
        voc_sc_out = f"avsc{idx}"
        mute_speed = clip.audio.mute_on_speedup and (avg_spd >= 1.5)
        has_stems = bool(
            asset.vocals_wav_path
            and asset.background_wav_path
            and Path(asset.vocals_wav_path).exists()
            and Path(asset.background_wav_path).exists()
        )

        v1_track_gain = _track_gain("V1_AUDIO")
        v1_pan_op = _build_audio_pan_filter(track_pans.get("V1_AUDIO", 0.0))

        fade_ops = voice_processing_filters(clip.audio, clip_out_dur)
        if clip.audio.fade_in > 0.01:
            fade_ops.append(f"afade=t=in:st=0:d={min(clip.audio.fade_in, clip_out_dur * 0.45):.3f}")
        if clip.audio.fade_out > 0.01:
            fo_d = min(clip.audio.fade_out, clip_out_dur * 0.45)
            fade_ops.append(f"afade=t=out:st={max(0.0, clip_out_dur - fo_d):.3f}:d={fo_d:.3f}")
        if v1_pan_op:
            fade_ops.append(v1_pan_op)
        fade_suffix = ("," + ",".join(fade_ops)) if fade_ops else ""

        def _append_audio_stream(stream_ref: str, vol: float, dst_lbl: str, extra_suffix: str = "") -> None:
            eff_v = max(0.0, vol * v1_track_gain)
            source = _clip_audio_filter(stream_ref, clip, dst_lbl)
            filters.append(f"{source},volume={eff_v:.3f}{extra_suffix}[{dst_lbl}]")

        if not asset.has_audio or mute_speed or v1_track_gain <= 0.001:
            filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{clip_out_dur:.4f},asetpts=PTS-STARTPTS[{a_out}]")
            filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{clip_out_dur:.4f},asetpts=PTS-STARTPTS[{voc_sc_out}]")
        elif has_stems and (clip.audio.mode != "original" or track_muted.get("A1") or track_muted.get("A2")):
            v_vol = 0.0 if track_muted.get("A1") else clip.audio.vocals_volume
            b_vol = 0.0 if track_muted.get("A2") else clip.audio.background_volume
            if clip.audio.mode == "vocals_only":
                b_vol = 0.0
            elif clip.audio.mode == "background_only":
                v_vol = 0.0

            voc_i = add_shared_input(asset.vocals_wav_path)  # type: ignore[arg-type]
            bg_i = add_shared_input(asset.background_wav_path)  # type: ignore[arg-type]
            _append_audio_stream(f"[{voc_i}:a]", v_vol, f"av{idx}", extra_suffix=",aformat=sample_rates=44100:channel_layouts=stereo")
            _append_audio_stream(f"[{bg_i}:a]", b_vol, f"ab{idx}", extra_suffix=",aformat=sample_rates=44100:channel_layouts=stereo")
            # Split vocals so BGM sidechain is driven ONLY by vocals, not ambient noise!
            filters.append(f"[av{idx}]asplit=2[avm{idx}][{voc_sc_out}]")
            filters.append(
                f"[avm{idx}][ab{idx}]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,"
                f"aformat=sample_rates=44100:channel_layouts=stereo{fade_suffix}[{a_out}]"
            )
        else:
            orig_vol = clip.audio.vocals_volume if clip.audio.mode == "original" else 1.0
            if asset.audio_wav_path and Path(asset.audio_wav_path).exists():
                ai = add_shared_input(asset.audio_wav_path)
                a_stream_ref = f"[{ai}:a]"
            else:
                ai = add_shared_input(asset.source_path)
                a_stream_ref = f"[{ai}:a]"
            _append_audio_stream(
                a_stream_ref, orig_vol, f"ao{idx}",
                extra_suffix=f",aformat=sample_rates=44100:channel_layouts=stereo{fade_suffix}",
            )
            filters.append(f"[ao{idx}]asplit=2[{a_out}][{voc_sc_out}]")

        tr_type = clip.transition_in.type if (clip.transition_in and not had_gap_before) else "none"
        tr_dur = clip.transition_in.duration if (clip.transition_in and not had_gap_before) else 0.0
        v1_segs.append((v_col, a_out, voc_sc_out, clip_out_dur, tr_type, tr_dur, had_gap_before))

    # Compute max timeline end across V2..V8 overlays so V2..V8 extending past V1 (or empty V1) never get truncated!
    def _v_track_rank(tr: str) -> int:
        m = re.match(r"^V(\d+)$", tr or "")
        return int(m.group(1)) if m else 2

    active_overlays_v = sorted(
        [c for c in expanded_clips if c.track != "V1" and not c.disabled],
        key=lambda c: (_v_track_rank(c.track), c.timeline_start),
    )
    max_overlay_end = extra_duration(project, req)
    for bclip in active_overlays_v:
        max_overlay_end = max(max_overlay_end, max(0.0, bclip.timeline_start) + clip_effective_duration(bclip))

    if not v1_segs:
        if max_overlay_end <= 0:
            raise ValueError("没有足够长度的有效片段可导出")
        # Empty V1 with active V2..V8 tracks: synthesize black canvas + silence base track
        if not is_audio_only:
            base_frames = max(1, _frame_at(max_overlay_end, target_fps))
            filters.append(
                f"color=c=black:s={w}x{h}:r={target_fps:.3f},trim=end_frame={base_frames},format={clip_pix_fmt}[vbase_empty]"
            )
        filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{max_overlay_end:.4f},asetpts=PTS-STARTPTS[abase_empty]")
        filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{max_overlay_end:.4f},asetpts=PTS-STARTPTS[scbase_empty]")
        v1_segs.append(("vbase_empty", "abase_empty", "scbase_empty", max_overlay_end, "none", 0.0, False))
        total_v1_dur = max_overlay_end

    # Assemble V1 spine (synchronizing xfade overlap strictly with storage.compute_transition_overlap!)
    has_transitions = any(seg[4] != "none" for seg in v1_segs[1:])
    if not has_transitions or len(v1_segs) == 1:
        # A combined A/V concat advances to the longer stream at every cut,
        # accumulating frame rounding errors. Keep the two clocks independent.
        count = len(v1_segs)
        a_pairs = "".join(f"[{seg[1]}]" for seg in v1_segs)
        sc_pairs = "".join(f"[{seg[2]}]" for seg in v1_segs)
        filters.append(f"{a_pairs}concat=n={count}:v=0:a=1[a_main]")
        filters.append(f"{sc_pairs}concat=n={count}:v=0:a=1[a_voc_sc]")
        v_cur = ""
        if not is_audio_only:
            video_pairs = "".join(f"[{seg[0]}]" for seg in v1_segs)
            filters.append(f"{video_pairs}concat=n={count}:v=1:a=0[v_main]")
            v_cur = "[v_main]"
        a_cur = "[a_main]"
        sc_cur = "[a_voc_sc]"
    else:
        v_prev, a_prev, sc_prev, acc_dur, _, _, _ = v1_segs[0]
        prev_seg_dur = acc_dur
        v_prev = f"[{v_prev}]"
        a_prev = f"[{a_prev}]"
        sc_prev = f"[{sc_prev}]"
        VALID_XFADES = {
            "fade", "fadeblack", "fadewhite", "wipeleft", "wiperight",
            "slideright", "slideleft", "circleopen", "zoomin", "dissolve",
            "smoothleft", "pixelize",
        }
        for i in range(1, len(v1_segs)):
            v_nxt, a_nxt, sc_nxt, cur_dur, tr_type, tr_dur, _ = v1_segs[i]
            out_v = "v_main" if i == len(v1_segs) - 1 else f"vx_{i}"
            out_a = "a_main" if i == len(v1_segs) - 1 else f"ax_{i}"
            out_sc = "a_voc_sc" if i == len(v1_segs) - 1 else f"scx_{i}"
            d = compute_transition_overlap(tr_type, tr_dur, prev_seg_dur, cur_dur, acc_dur)
            if d > 0:
                offset = max(0.0, acc_dur - d)
                xf_name = tr_type if tr_type in VALID_XFADES else "fade"
                if not is_audio_only and _frame_at(offset, target_fps) < _frame_at(acc_dur, target_fps):
                    vp_tb, vn_tb = f"xfa_{i}", f"xfb_{i}"
                    filters.append(f"{v_prev}settb=1/{target_fps:.3f},setpts=N[{vp_tb}]")
                    filters.append(f"[{v_nxt}]settb=1/{target_fps:.3f},setpts=N[{vn_tb}]")
                    filters.append(
                        f"[{vp_tb}][{vn_tb}]xfade=transition={xf_name}:duration={d:.6f}:offset={offset:.6f}[{out_v}]"
                    )
                elif not is_audio_only:
                    filters.append(f"{v_prev}[{v_nxt}]concat=n=2:v=1:a=0[{out_v}]")
                filters.append(f"{a_prev}[{a_nxt}]acrossfade=d={d:.6f}:c1=tri:c2=tri[{out_a}]")
                filters.append(f"{sc_prev}[{sc_nxt}]acrossfade=d={d:.6f}:c1=tri:c2=tri[{out_sc}]")
                acc_dur = acc_dur + cur_dur - d
            else:
                if not is_audio_only:
                    filters.append(f"{v_prev}[{v_nxt}]concat=n=2:v=1:a=0[{out_v}]")
                filters.append(f"{a_prev}[{a_nxt}]concat=n=2:v=0:a=1[{out_a}]")
                filters.append(f"{sc_prev}[{sc_nxt}]concat=n=2:v=0:a=1[{out_sc}]")
                acc_dur = acc_dur + cur_dur
            v_prev = f"[{out_v}]"
            a_prev = f"[{out_a}]"
            sc_prev = f"[{out_sc}]"
            prev_seg_dur = cur_dur
        total_v1_dur = acc_dur
        v_cur = "[v_main]" if not is_audio_only else ""
        a_cur = "[a_main]"
        sc_cur = "[a_voc_sc]"

    # Extend base canvas & audio track with black/silence if V2..V8 clips extend past V1!
    if max_overlay_end > total_v1_dur + 0.0001:
        pad_d = max_overlay_end - total_v1_dur
        pad_frames = _frame_at(max_overlay_end, target_fps) - _frame_at(total_v1_dur, target_fps)
        if not is_audio_only and pad_frames > 0:
            filters.append(
                f"color=c=black:s={w}x{h}:r={target_fps:.3f},trim=end_frame={pad_frames},format={clip_pix_fmt}[vpad_tail]"
            )
            filters.append(f"{v_cur}[vpad_tail]concat=n=2:v=1:a=0[v_main_ext]")
            v_cur = "[v_main_ext]"
        filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{pad_d:.4f},asetpts=PTS-STARTPTS[apad_tail]")
        filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{pad_d:.4f},asetpts=PTS-STARTPTS[scpad_tail]")
        filters.append(f"{a_cur}[apad_tail]concat=n=2:v=0:a=1[a_main_ext]")
        filters.append(f"{sc_cur}[scpad_tail]concat=n=2:v=0:a=1[sc_main_ext]")
        a_cur = "[a_main_ext]"
        sc_cur = "[sc_main_ext]"
        total_v1_dur = max_overlay_end

    if not is_audio_only:
        # concat uses a microsecond time base. Restore the frame clock before
        # compositing so a one-frame overlay at a cut cannot disappear.
        filters.append(f"{v_cur}settb=1/{target_fps:.3f},setpts=N[v_clock]")
        v_cur = "[v_clock]"

    # Multi-track Video Overlays V2..V8 (composited bottom-to-top with FULL keyframes, speed curve, mask angle, animations & stems!)
    ov_audio_labels: List[str] = []
    for b_idx, bclip in enumerate(active_overlays_v):
        b_asset = assets_by_id.get(bclip.asset_id)
        if not b_asset:
            continue
        b_is_img = (
            getattr(b_asset, "media_type", "video") == "image"
            or Path(b_asset.source_path).suffix.lower() in IMAGE_EXTS
        )
        bs = max(0.0, bclip.source_start)
        be = bclip.source_end if b_is_img or b_asset.duration <= 0 else min(b_asset.duration, bclip.source_end)
        if be <= bs:
            continue
        if bs != bclip.source_start or be != bclip.source_end:
            bclip = bclip.model_copy(update={"source_start": bs, "source_end": be})

        tl_dur = clip_effective_duration(bclip)
        bspd = (be - bs) / tl_dur
        tl_s = max(0.0, bclip.timeline_start)
        tl_e = tl_s + tl_dur

        if not is_audio_only:
            first_frame = _frame_at(tl_s, target_fps)
            last_frame = max(first_frame, _frame_at(tl_e, target_fps) - 1)
            active_frames = f"between(n,{first_frame},{last_frame})"
            bi, b_seek = add_fast_video_input(b_asset.source_path, b_is_img, bs, be, b_asset.duration)
            bkfs = getattr(bclip, "keyframes", None) or []
            b_has_kfs = len(bkfs) >= 2
            banim = getattr(bclip, "animation", None)

            bw = max(64, int(w * (1.0 if b_has_kfs else bclip.transform.scale)) // 2 * 2)
            bh = max(64, int(h * (1.0 if b_has_kfs else bclip.transform.scale)) // 2 * 2)
            b_trim, b_col, b_out = f"bvt{b_idx}", f"bvc{b_idx}", f"v_ov_{b_idx}"

            crop_op = ""
            bcrop = getattr(bclip.transform, "crop", None)
            if bcrop is not None:
                cl = max(0.0, min(0.48, float(getattr(bcrop, "left", 0.0) or 0.0)))
                cr = max(0.0, min(0.48, float(getattr(bcrop, "right", 0.0) or 0.0)))
                ct = max(0.0, min(0.48, float(getattr(bcrop, "top", 0.0) or 0.0)))
                cb = max(0.0, min(0.48, float(getattr(bcrop, "bottom", 0.0) or 0.0)))
                if cl > 0.001 or cr > 0.001 or ct > 0.001 or cb > 0.001:
                    cw = max(0.1, 1.0 - cl - cr)
                    ch = max(0.1, 1.0 - ct - cb)
                    crop_op = (
                        f"crop=max(16\\,trunc(iw*{cw:.4f}/2)*2):max(16\\,trunc(ih*{ch:.4f}/2)*2):"
                        f"trunc(iw*{cl:.4f}):trunc(ih*{ct:.4f}),"
                    )
            hflip_op = "hflip," if bclip.transform.flip_horizontal else ""
            b_raw_lbl = f"braw{b_idx}"
            video_filter = _clip_video_filter(bclip, b_asset, b_seek, target_fps, overlay=True)
            filters.append(f"[{bi}:v]{video_filter}[{b_raw_lbl}]")

            if getattr(b_asset, "alpha_packed", False):
                filters.append(f"[{b_raw_lbl}]{hflip_op}split=2[btop{b_idx}][bbot{b_idx}]")
                filters.append(
                    f"[btop{b_idx}]crop=iw:ih/2:0:0,{crop_op}scale={bw}:{bh}:force_original_aspect_ratio=decrease[{b_trim}]"
                )
                filters.append(
                    f"[bbot{b_idx}]crop=iw:ih/2:0:ih/2,{crop_op}scale={bw}:{bh}:force_original_aspect_ratio=decrease,format=gray[bmask{b_idx}]"
                )
                filters.append(
                    _build_color_filter(
                        f"[{b_trim}]", b_col, bclip.color,
                        target_pix_fmt="yuv420p", tmp_dir=work_tmp_dir, tmp_files=tmp_files,
                    )
                )
                filters.append(f"[{b_col}]format=rgba[brgb{b_idx}]")
                filters.append(f"[brgb{b_idx}][bmask{b_idx}]alphamerge[bap{b_idx}]")
                b_src_lbl = f"[bap{b_idx}]"
            else:
                # A camera cut fills the canvas in the live preview, including across
                # different camera orientations. Crop before scaling to limit memory.
                b_fit = f"scale={bw}:{bh}:force_original_aspect_ratio=decrease"
                if bclip.sync_master_id and bclip.transform.fit_mode == "cover":
                    b_fit = (f"crop=w='min(iw,ih*{bw}/{bh})':h='min(ih,iw*{bh}/{bw})',"
                             f"scale={bw}:{bh},setsar=1")
                filters.append(
                    f"[{b_raw_lbl}]{crop_op}{hflip_op}{b_fit}[{b_trim}]"
                )
                filters.append(
                    _build_color_filter(
                        f"[{b_trim}]", b_col, bclip.color,
                        target_pix_fmt=clip_pix_fmt, tmp_dir=work_tmp_dir, tmp_files=tmp_files,
                    )
                )
                b_src_lbl = f"[{b_col}]"

            # Shared ChromaKey + Rotated Aspect-Correct Mask
            b_src_lbl, _ = _build_mask_and_chromakey_filter(
                b_src_lbl, f"b{b_idx}",
                getattr(bclip, "mask", None), getattr(bclip, "chroma_key", None),
                bool(getattr(b_asset, "alpha_packed", False)), ar_val, filters,
            )

            # V2..V8 Keyframes OR Static Rotation / Zoom Anim
            if b_has_kfs:
                bs_expr = _build_pwl_expr(_sample_eased_kfs(bkfs, lambda k: max(0.15, min(3.5, k.scale)), time_offset=tl_s))
                b_sc_lbl = f"bvkfs{b_idx}"
                kf_ops = [f"scale=w='max(32,trunc(iw*({bs_expr})/2)*2)':h='max(32,trunc(ih*({bs_expr})/2)*2)':eval=frame"]
                b_rots = [float(k.rotation) for k in bkfs]
                if max(abs(r) for r in b_rots) > 0.2:
                    br_expr = _build_pwl_expr(_sample_eased_kfs(bkfs, lambda k: float(k.rotation) * math.pi / 180.0, time_offset=tl_s))
                    kf_ops.append(f"format=rgba,rotate='{br_expr}':c=none:ow=hypot(iw\\,ih):oh=hypot(iw\\,ih)")
                b_opas = [max(0.0, min(1.0, float(k.opacity))) for k in bkfs]
                if min(b_opas) < 0.99:
                    bo_expr = _build_pwl_expr(_sample_eased_kfs(bkfs, lambda k: max(0.0, min(1.0, float(k.opacity))), time_offset=tl_s))
                    kf_ops.append(f"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*({bo_expr})'")
                filters.append(f"{b_src_lbl}{','.join(kf_ops)}[{b_sc_lbl}]")
                b_src_lbl = f"[{b_sc_lbl}]"
            else:
                if banim and (banim.in_type == "zoom_in" or banim.out_type == "zoom_out"):
                    pts_bs: List[Tuple[float, float]] = [(tl_s, 0.82 if banim.in_type == "zoom_in" else 1.0)]
                    if banim.in_type == "zoom_in":
                        pts_bs.append((tl_s + min(banim.in_duration, tl_dur * 0.45), 1.0))
                    if banim.out_type == "zoom_out":
                        pts_bs.append((max(tl_s + 0.05, tl_e - min(banim.out_duration, tl_dur * 0.45)), 1.0))
                        pts_bs.append((tl_e, 0.82))
                    else:
                        pts_bs.append((tl_e, 1.0))
                    z_expr = _build_pwl_expr(pts_bs)
                    bz_lbl = f"bvzm{b_idx}"
                    filters.append(
                        f"{b_src_lbl}scale=w='max(32,trunc(iw*({z_expr})/2)*2)':h='max(32,trunc(ih*({z_expr})/2)*2)':eval=frame[{bz_lbl}]"
                    )
                    b_src_lbl = f"[{bz_lbl}]"
                brot = float(getattr(bclip.transform, "rotation", 0.0) or 0.0) % 360.0
                if abs(brot) > 0.5 and abs(brot - 360.0) > 0.5:
                    rad = brot * math.pi / 180.0
                    b_rot_lbl = f"bvrot{b_idx}"
                    filters.append(
                        f"{b_src_lbl}format=rgba,rotate={rad:.5f}:c=none:ow=rotw({rad:.5f}):oh=roth({rad:.5f})[{b_rot_lbl}]"
                    )
                    b_src_lbl = f"[{b_rot_lbl}]"

            if banim and (banim.in_type in ("fade", "blur_in") or banim.out_type == "fade"):
                ba_ops: List[str] = ["format=rgba"]
                if banim.in_type in ("fade", "blur_in"):
                    bd = min(banim.in_duration, tl_dur * 0.45)
                    if banim.in_type == "blur_in":
                        ba_ops.append(f"gblur=sigma=6:enable='between(t,{tl_s:.3f},{tl_s + bd:.3f})'")
                    ba_ops.append(f"fade=t=in:st={tl_s:.3f}:d={bd:.3f}:alpha=1")
                if banim.out_type == "fade":
                    fd = min(banim.out_duration, tl_dur * 0.45)
                    ba_ops.append(f"fade=t=out:st={max(tl_s, tl_e - fd):.3f}:d={fd:.3f}:alpha=1")
                b_an_lbl = f"bvan{b_idx}"
                filters.append(f"{b_src_lbl}{','.join(ba_ops)}[{b_an_lbl}]")
                b_src_lbl = f"[{b_an_lbl}]"

            bmode = getattr(bclip.transform, "blend_mode", "normal") or "normal"
            if bmode == "normal" and not b_has_kfs and bclip.transform.opacity < 0.99:
                b_op = f"bvop{b_idx}"
                filters.append(
                    f"{b_src_lbl}format=rgba,colorchannelmixer=aa={bclip.transform.opacity:.3f}[{b_op}]"
                )
                b_src_lbl = f"[{b_op}]"

            if b_has_kfs:
                bpx_expr = _build_pwl_expr(_sample_eased_kfs(bkfs, lambda k: k.pos_x, time_offset=tl_s))
                bpy_expr = _build_pwl_expr(_sample_eased_kfs(bkfs, lambda k: k.pos_y, time_offset=tl_s))
                base_ox = f"(W-w)/2+({bpx_expr})*{w / 2:.1f}"
                base_oy = f"(H-h)/2+({bpy_expr})*{h / 2:.1f}"
            else:
                base_ox = f"(W-w)/2+{int(bclip.transform.pos_x * w / 2)}"
                base_oy = f"(H-h)/2+{int(bclip.transform.pos_y * h / 2)}"
            ox_inner, oy_inner = base_ox, base_oy
            if banim and banim.in_type in ("slide_left", "slide_right", "slide_up", "slide_down"):
                sd = max(0.1, min(banim.in_duration, tl_dur * 0.45))
                prog = f"min(1\\,max(0\\,(t-{tl_s:.3f})/{sd:.3f}))"
                if banim.in_type == "slide_left":
                    ox_inner = f"{ox_inner}+(1-{prog})*{w}"
                elif banim.in_type == "slide_right":
                    ox_inner = f"{ox_inner}-(1-{prog})*{w}"
                elif banim.in_type == "slide_up":
                    oy_inner = f"{oy_inner}+(1-{prog})*{h}"
                elif banim.in_type == "slide_down":
                    oy_inner = f"{oy_inner}-(1-{prog})*{h}"
            if banim and banim.out_type in ("slide_left", "slide_right", "slide_up", "slide_down"):
                sd = max(0.1, min(banim.out_duration, tl_dur * 0.45))
                ost = max(tl_s, tl_e - sd)
                prog = f"min(1\\,max(0\\,(t-{ost:.3f})/{sd:.3f}))"
                if banim.out_type == "slide_left":
                    ox_inner = f"{ox_inner}-{prog}*{w}"
                elif banim.out_type == "slide_right":
                    ox_inner = f"{ox_inner}+{prog}*{w}"
                elif banim.out_type == "slide_up":
                    oy_inner = f"{oy_inner}-{prog}*{h}"
                elif banim.out_type == "slide_down":
                    oy_inner = f"{oy_inner}+{prog}*{h}"
            ox = f"'{ox_inner}'"
            oy = f"'{oy_inner}'"

            if bclip.mask.type == "pen":
                filters.append(f"{v_cur}split=2[penbase{b_idx}][penlayer{b_idx}]")
                v_cur = f"[penlayer{b_idx}]"

            if bmode != "normal" and bmode in ("screen", "overlay", "multiply", "lighten", "darken"):
                neutral_col = {
                    "screen": "black",
                    "lighten": "black",
                    "multiply": "white",
                    "darken": "white",
                    "overlay": "0x808080",
                }[bmode]
                v_bg1, v_bg2, b_canv, b_placed, b_bl = (
                    f"vbg1_{b_idx}", f"vbg2_{b_idx}", f"bcnv_{b_idx}", f"bplc_{b_idx}", f"bbl_{b_idx}",
                )
                blend_pix = "gbrp10le" if use_10bit else "gbrp"
                filters.append(f"{v_cur}split=2[{v_bg1}][{v_bg2}]")
                filters.append(
                    f"color=c={neutral_col}:s={w}x{h}:r={target_fps:.3f}:d={max(tl_e + 0.2, total_v1_dur + 0.2):.3f}[{b_canv}]"
                )
                filters.append(
                    f"[{b_canv}]{b_src_lbl}overlay=x={ox}:y={oy}:eof_action=pass,format={blend_pix}[{b_placed}]"
                )
                filters.append(
                    f"[{v_bg2}]format={blend_pix}[{v_bg2}rgb];"
                    f"[{v_bg2}rgb][{b_placed}]blend=all_mode={bmode}:all_opacity={bclip.transform.opacity:.3f}:shortest=1,"
                    f"format={clip_pix_fmt}[{b_bl}]"
                )
                filters.append(
                    f"[{v_bg1}][{b_bl}]overlay=x=0:y=0:enable='{active_frames}':eof_action=pass{ov_fmt}[{b_out}]"
                )
            else:
                filters.append(
                    f"{v_cur}{b_src_lbl}overlay=x={ox}:y={oy}:enable='{active_frames}':eof_action=pass{ov_fmt}[{b_out}]"
                )
            if bclip.mask.type == "pen":
                b_out = pen_merge(bclip.mask, f"penb{b_idx}", f"[{b_out}]", f"[penbase{b_idx}]", tl_dur, tl_s)
            v_cur = f"[{b_out}]"

        # V2..V8 Embedded Audio Mixing (supports separated stems, fades, denoise, mute_on_speedup & track mixer!)
        ov_tr_gain = _track_gain(bclip.track)
        ov_mute_speed = bool(getattr(bclip.audio, "mute_on_speedup", True) and bspd >= 1.5)
        if (
            not bclip.sync_master_id
            and getattr(bclip, "overlay_audio_enabled", True)
            and b_asset.has_audio
            and not b_is_img
            and not ov_mute_speed
            and ov_tr_gain > 0.001
        ):
            b_has_stems = bool(
                b_asset.vocals_wav_path
                and b_asset.background_wav_path
                and Path(b_asset.vocals_wav_path).exists()
                and Path(b_asset.background_wav_path).exists()
            )
            ba_delay = int(tl_s * 1000)
            ba_ops = voice_processing_filters(bclip.audio, tl_dur)
            if bclip.audio.fade_in > 0.01:
                ba_ops.append(f"afade=t=in:st=0:d={min(bclip.audio.fade_in, tl_dur * 0.45):.3f}")
            if bclip.audio.fade_out > 0.01:
                fo = min(bclip.audio.fade_out, tl_dur * 0.45)
                ba_ops.append(f"afade=t=out:st={max(0.0, tl_dur - fo):.3f}:d={fo:.3f}")
            ba_extra = ("," + ",".join(ba_ops)) if ba_ops else ""
            ba_lbl = f"ova_{b_idx}"

            if b_has_stems and bclip.audio.mode != "original":
                vv = (0.0 if bclip.audio.mode == "background_only" else bclip.audio.vocals_volume) * ov_tr_gain
                bv = (0.0 if bclip.audio.mode == "vocals_only" else bclip.audio.background_volume) * ov_tr_gain
                vi_s = add_shared_input(b_asset.vocals_wav_path)  # type: ignore[arg-type]
                bi_s = add_shared_input(b_asset.background_wav_path)  # type: ignore[arg-type]
                vocals = _clip_audio_filter(f"[{vi_s}:a]", bclip, f"ovav{b_idx}")
                backing = _clip_audio_filter(f"[{bi_s}:a]", bclip, f"ovab{b_idx}")
                filters.append(f"{vocals},volume={vv:.3f}[ovav{b_idx}]")
                filters.append(f"{backing},volume={bv:.3f}[ovab{b_idx}]")
                filters.append(
                    f"[ovav{b_idx}][ovab{b_idx}]amix=inputs=2:duration=longest:normalize=0{ba_extra},"
                    f"adelay={ba_delay}|{ba_delay},aformat=sample_rates=44100:channel_layouts=stereo[{ba_lbl}]"
                )
                ov_audio_labels.append(f"[{ba_lbl}]")
            elif bclip.audio.vocals_volume * ov_tr_gain > 0.01:
                if b_asset.audio_wav_path and Path(b_asset.audio_wav_path).exists():
                    ba_i = add_shared_input(b_asset.audio_wav_path)
                    ba_ref = f"[{ba_i}:a]"
                else:
                    ba_i = add_shared_input(b_asset.source_path)
                    ba_ref = f"[{ba_i}:a]"
                source = _clip_audio_filter(ba_ref, bclip, ba_lbl)
                filters.append(
                    f"{source},volume={bclip.audio.vocals_volume * ov_tr_gain:.3f}{ba_extra},"
                    f"adelay={ba_delay}|{ba_delay},aformat=sample_rates=44100:channel_layouts=stereo[{ba_lbl}]"
                )
                ov_audio_labels.append(f"[{ba_lbl}]")

    if ov_audio_labels:
        filters.append(
            f"{a_cur}{''.join(ov_audio_labels)}amix=inputs={1 + len(ov_audio_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_ov]"
        )
        a_cur = "[a_with_ov]"

    # Video-only post passes (Adjustment Layers, Effects, Stickers, TextOverlays, Subtitles)
    if not is_audio_only:
        # Adjustment Layers sorted by track_index
        adjs = sorted(
            [a for a in (getattr(project, "adjustment_clips", None) or []) if not getattr(a, "disabled", False)],
            key=lambda x: (int(getattr(x, "track_index", 0) or 0), x.timeline_start),
        )
        for adj_idx, adj in enumerate(adjs):
            as_t = max(0.0, float(adj.timeline_start))
            ae_t = as_t + max(0.1, float(adj.duration))
            a_base, a_branch, a_graded, a_out_l = (
                f"adjb_{adj_idx}", f"adjc_{adj_idx}", f"adjg_{adj_idx}", f"v_adj_{adj_idx}",
            )
            filters.append(f"{v_cur}split=2[{a_base}][{a_branch}]")
            filters.append(
                _build_color_filter(
                    f"[{a_branch}]", a_graded, adj.color,
                    target_pix_fmt=clip_pix_fmt, tmp_dir=work_tmp_dir, tmp_files=tmp_files,
                )
            )
            filters.append(
                f"[{a_base}][{a_graded}]overlay=x=0:y=0:enable='between(t,{as_t:.3f},{ae_t:.3f})':eof_action=pass{ov_fmt}[{a_out_l}]"
            )
            v_cur = f"[{a_out_l}]"

        # Dedicated Effects Track sorted by track_index
        effs = sorted(
            [e for e in (getattr(project, "effect_clips", None) or []) if not getattr(e, "disabled", False)],
            key=lambda x: (int(getattr(x, "track_index", 0) or 0), x.timeline_start),
        )
        for ef_idx, ef in enumerate(effs):
            es = max(0.0, float(ef.timeline_start))
            ee = es + max(0.1, float(ef.duration))
            inten = max(0.05, min(1.0, float(ef.intensity)))
            ef_out = f"v_ef_{ef_idx}"
            if ef.effect_type == "cinema_bars":
                bar_h = max(8, int(h * 0.13 * inten))
                filters.append(
                    f"{v_cur}drawbox=x=0:y=0:w=iw:h={bar_h}:color=black:t=fill:enable='between(t,{es:.3f},{ee:.3f})',"
                    f"drawbox=x=0:y=ih-{bar_h}:w=iw:h={bar_h}:color=black:t=fill:enable='between(t,{es:.3f},{ee:.3f})'[{ef_out}]"
                )
            else:
                eb, ec, eff = f"efb_{ef_idx}", f"efc_{ef_idx}", f"eff_{ef_idx}"
                filters.append(f"{v_cur}split=2[{eb}][{ec}]")
                if ef.effect_type == "blur":
                    rad = max(2, int(round(inten * 18)))
                    filters.append(f"[{ec}]boxblur={rad}:2[{eff}]")
                elif ef.effect_type == "shake":
                    amp = max(4, int(round(inten * 24)))
                    filters.append(
                        f"[{ec}]scale={w + amp * 2}:{h + amp * 2},"
                        f"crop={w}:{h}:'{amp}+{amp}*sin(t*28)':'{amp}+{amp}*cos(t*23)'[{eff}]"
                    )
                elif ef.effect_type == "film_grain":
                    alls = max(6, int(round(inten * 35)))
                    filters.append(f"[{ec}]noise=alls={alls}:allf=t+u[{eff}]")
                elif ef.effect_type == "rgb_split":
                    sh = max(2, int(round(inten * 14)))
                    rgb_fmt = "gbrp10le" if use_10bit else "gbrp"
                    filters.append(f"[{ec}]format={rgb_fmt},rgbashift=rh={sh}:bh=-{sh},format={clip_pix_fmt}[{eff}]")
                elif ef.effect_type == "flash":
                    br = round(0.15 + inten * 0.35, 3)
                    filters.append(f"[{ec}]eq=brightness='{br}*abs(sin(t*12))':eval=frame,format={clip_pix_fmt}[{eff}]")
                else:
                    ang = round(0.4 + inten * 0.8, 2)
                    filters.append(f"[{ec}]vignette=angle={ang},colorbalance=rs=0.06:bs=-0.06,format={clip_pix_fmt}[{eff}]")
                filters.append(
                    f"[{eb}][{eff}]overlay=x=0:y=0:enable='between(t,{es:.3f},{ee:.3f})':eof_action=pass{ov_fmt}[{ef_out}]"
                )
            v_cur = f"[{ef_out}]"

        # Stickers
        for stk_idx, stk in enumerate(getattr(project, "sticker_clips", None) or []):
            if getattr(stk, "disabled", False):
                continue
            ss = max(0.0, float(stk.timeline_start))
            se = ss + max(0.15, float(stk.duration))
            if stk.kind == "image" and stk.file_path and Path(stk.file_path).exists():
                stk_path = Path(stk.file_path)
            else:
                stk_png = work_tmp_dir / f"stk_{stk_idx}.png"
                _render_emoji_sticker_png(stk.content, stk_png, size=256)
                tmp_files.append(stk_png)
                stk_path = stk_png
            is_gif_stk = stk_path.suffix.lower() == ".gif"
            if is_gif_stk:
                si = len(input_specs)
                input_specs.append((str(stk_path), False, None, None, False))
                s_ops = [f"setpts=PTS+{ss:.3f}/TB", f"scale={max(32, int(w * 0.14 * float(stk.scale)) // 2 * 2)}:-2", "format=rgba"]
            else:
                si = add_shared_input(str(stk_path), is_image=True)
                sw = max(32, int(w * 0.14 * float(stk.scale)) // 2 * 2)
                s_ops = [f"trim=0:{se + 0.15:.3f}", "setpts=PTS-STARTPTS", f"scale={sw}:-2", "format=rgba"]
            srot = float(getattr(stk, "rotation", 0.0) or 0.0) % 360.0
            if abs(srot) > 0.5 and abs(srot - 360.0) > 0.5:
                srad = srot * math.pi / 180.0
                s_ops.append(f"rotate={srad:.5f}:c=none:ow=rotw({srad:.5f}):oh=roth({srad:.5f})")
            if float(stk.opacity) < 0.99:
                s_ops.append(f"colorchannelmixer=aa={float(stk.opacity):.3f}")
            s_lbl, s_out = f"stk_{stk_idx}", f"v_stk_{stk_idx}"
            filters.append(f"[{si}:v]{','.join(s_ops)}[{s_lbl}]")
            sx, sy = f"{int(stk.pos_x * w)}-w/2", f"{int(stk.pos_y * h)}-h/2"
            filters.append(
                f"{v_cur}[{s_lbl}]overlay=x={sx}:y={sy}:enable='between(t,{ss:.3f},{se:.3f})':eof_action=pass{ov_fmt}[{s_out}]"
            )
            v_cur = f"[{s_out}]"

        # High-Fidelity Pillow RGBA Text Overlays (supports rotation, letter_spacing, custom bg_color, animations, tracking!)
        for ov_idx, ov in enumerate(project.text_overlays or []):
            if not (ov.text or "").strip():
                continue
            t_s = max(0.0, float(ov.timeline_start))
            t_dur = max(0.2, float(ov.duration))
            t_e = t_s + t_dur
            ov_png = work_tmp_dir / f"txtov_{ov_idx}.png"
            _, ow_px, oh_px = render_text_overlay_png(ov, w, h, ov_png)
            tmp_files.append(ov_png)
            oi = add_shared_input(str(ov_png), is_image=True)

            ov_ops = [f"trim=0:{t_e + 0.15:.3f}", "setpts=PTS-STARTPTS", "format=rgba"]
            oanim = getattr(ov, "animation", None)
            if oanim and (oanim.in_type in ("fade", "blur_in") or oanim.out_type == "fade"):
                if oanim.in_type in ("fade", "blur_in"):
                    bd = min(oanim.in_duration, t_dur * 0.45)
                    ov_ops.append(f"fade=t=in:st={t_s:.3f}:d={bd:.3f}:alpha=1")
                if oanim.out_type == "fade":
                    fd = min(oanim.out_duration, t_dur * 0.45)
                    ov_ops.append(f"fade=t=out:st={max(t_s, t_e - fd):.3f}:d={fd:.3f}:alpha=1")

            ov_lbl, ov_out = f"tov_{ov_idx}", f"v_tov_{ov_idx}"
            filters.append(f"[{oi}:v]{','.join(ov_ops)}[{ov_lbl}]")

            tkfs = getattr(ov, "track_keyframes", None) or []
            if len(tkfs) >= 2:
                x_pts = [(t_s + kf.time, max(0.0, min(w - ow_px, kf.pos_x * w - ow_px * 0.5))) for kf in tkfs]
                y_pts = [(t_s + kf.time, max(0.0, min(h - oh_px, kf.pos_y * h - oh_px * 0.5))) for kf in tkfs]
                ox_e = f"'{_build_pwl_expr(x_pts)}'"
                oy_e = f"'{_build_pwl_expr(y_pts)}'"
            elif ov.style in ("chapter_title", "center_big"):
                bx = f"{int(w * ov.pos_x)}" if abs(ov.pos_x - 0.06) > 0.01 else "(W-w)/2"
                by = f"{int(h * ov.pos_y)}" if abs(ov.pos_y - 0.08) > 0.01 else "(H-h)/2"
                ox_e, oy_e = bx, by
            elif ov.style == "lower_third":
                bx = f"{int(w * ov.pos_x)}" if abs(ov.pos_x - 0.06) > 0.01 else f"{int(w * 0.06)}"
                by = f"{int(h * ov.pos_y)}" if abs(ov.pos_y - 0.08) > 0.01 else f"{int(h * 0.78)}"
                ox_e, oy_e = bx, by
            else:
                ox_e, oy_e = f"{int(w * ov.pos_x)}", f"{int(h * ov.pos_y)}"

            if oanim and oanim.in_type in ("slide_left", "slide_right", "slide_up", "slide_down") and len(tkfs) < 2:
                sd = max(0.1, min(oanim.in_duration, t_dur * 0.45))
                prog = f"min(1,max(0,(t-{t_s:.3f})/{sd:.3f}))"
                if oanim.in_type == "slide_left":
                    ox_e = f"'{ox_e}+(1-{prog})*{w * 0.4:.0f}'"
                elif oanim.in_type == "slide_right":
                    ox_e = f"'{ox_e}-(1-{prog})*{w * 0.4:.0f}'"
                elif oanim.in_type == "slide_up":
                    oy_e = f"'{oy_e}+(1-{prog})*{h * 0.3:.0f}'"
                elif oanim.in_type == "slide_down":
                    oy_e = f"'{oy_e}-(1-{prog})*{h * 0.3:.0f}'"

            filters.append(
                f"{v_cur}[{ov_lbl}]overlay=x={ox_e}:y={oy_e}:enable='between(t,{t_s:.3f},{t_e:.3f})':eof_action=pass{ov_fmt}[{ov_out}]"
            )
            v_cur = f"[{ov_out}]"

        # One VFR alpha stream regardless of the number of captions or words.
        if req.burn_subtitles and project.subtitle_style.enabled and mapped_subs and not track_muted.get("T"):
            sub_path = work_tmp_dir / "subtitles.mov"
            try:
                offset = write_subtitle_stream(
                    sub_path, mapped_subs, project.subtitle_style, project.subtitle_track_styles,
                    w, h, int(target_fps), float(rng_s) if has_range else 0.0,
                    min(total_v1_dur, float(rng_e)) if has_range else total_v1_dur,
                    cancel_check, progress_cb,
                )
            except Exception:
                import shutil
                shutil.rmtree(work_tmp_dir, ignore_errors=True)
                raise
            if offset is not None:
                sub_input = add_shared_input(str(sub_path))
                x, y = offset
                filters.append(f"{v_cur}[{sub_input}:v]overlay=x={x}:y={y}:eof_action=pass{ov_fmt}[v_sub]")
                v_cur = "[v_sub]"

    # Mix Stem-Aware J-Cut / L-Cut audio overhang extensions (honors audio.mode, denoise, enhance & speed!)
    jl_labels: List[str] = []
    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset or not asset.has_audio or _track_gain("V1_AUDIO") <= 0.001:
            continue
        lead_in = float(getattr(clip.audio, "audio_lead_in", 0.0) or 0.0)
        trail_out = float(getattr(clip.audio, "audio_trail_out", 0.0) or 0.0)
        if lead_in <= 0.02 and trail_out <= 0.02:
            continue

        # Pick stem source honoring audio.mode
        if clip.audio.mode == "vocals_only" and asset.vocals_wav_path and Path(asset.vocals_wav_path).exists():
            ai = add_shared_input(asset.vocals_wav_path)
            vol = clip.audio.vocals_volume
        elif clip.audio.mode == "background_only" and asset.background_wav_path and Path(asset.background_wav_path).exists():
            ai = add_shared_input(asset.background_wav_path)
            vol = clip.audio.background_volume
        elif asset.audio_wav_path and Path(asset.audio_wav_path).exists():
            ai = add_shared_input(asset.audio_wav_path)
            vol = clip.audio.vocals_volume
        else:
            ai = add_shared_input(asset.source_path)
            vol = clip.audio.vocals_volume
        a_ref = f"[{ai}:a]"
        vol = max(0.0, min(2.0, vol * _track_gain("V1_AUDIO")))
        def jl_fx_str(duration):
            effects = voice_processing_filters(clip.audio, duration)
            return ("," + ",".join(effects)) if effects else ""

        if lead_in > 0.02 and clip.timeline_start > 0.05 and clip.source_start > 0.05:
            actual_lead = min(lead_in, clip.timeline_start, clip.source_start)
            j_s, j_e = clip.source_start - actual_lead, clip.source_start
            j_delay_ms = int(max(0.0, clip.timeline_start - actual_lead) * 1000)
            jl = f"jcut_{idx}"
            filters.append(
                f"{a_ref}atrim=start={j_s:.4f}:end={j_e:.4f},asetpts=PTS-STARTPTS,"
                f"volume={vol:.3f}{jl_fx_str(actual_lead)},afade=t=in:st=0:d={min(0.25, actual_lead * 0.5):.3f},"
                f"adelay={j_delay_ms}|{j_delay_ms},aformat=sample_rates=44100:channel_layouts=stereo[{jl}]"
            )
            jl_labels.append(f"[{jl}]")
        if trail_out > 0.02 and asset.duration > clip.source_end + 0.05:
            actual_trail = min(trail_out, asset.duration - clip.source_end)
            l_s, l_e = clip.source_end, clip.source_end + actual_trail
            l_delay_ms = int(max(0.0, clip.timeline_start + clip_effective_duration(clip)) * 1000)
            ll = f"lcut_{idx}"
            filters.append(
                f"{a_ref}atrim=start={l_s:.4f}:end={l_e:.4f},asetpts=PTS-STARTPTS,"
                f"volume={vol:.3f}{jl_fx_str(actual_trail)},afade=t=out:st={max(0.0, actual_trail - 0.3):.3f}:d={min(0.3, actual_trail * 0.5):.3f},"
                f"adelay={l_delay_ms}|{l_delay_ms},aformat=sample_rates=44100:channel_layouts=stereo[{ll}]"
            )
            jl_labels.append(f"[{ll}]")
    if jl_labels:
        filters.append(
            f"{a_cur}{''.join(jl_labels)}amix=inputs={1 + len(jl_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_jl]"
        )
        a_cur = "[a_with_jl]"

    # Mix Voiceover clips (also feed voiceovers into speech sidechain bus `sc_cur`!)
    vo_labels: List[str] = []
    vo_sc_labels: List[str] = []
    for vo_idx, vo in enumerate(project.voiceover_clips or []):
        if getattr(vo, "disabled", False) or not Path(vo.file_path).exists():
            continue
        tr_key = f"A{int(getattr(vo, 'track_index', 1) or 0) + 1}"
        tr_g = _track_gain(tr_key)
        if tr_g <= 0.001:
            continue
        vi = add_shared_input(vo.file_path)
        delay_ms = int(max(0.0, vo.timeline_start) * 1000)
        vo_s = max(0.0, float(getattr(vo, "source_start", 0.0) or 0.0))
        vo_e = audio_source_end(vo)
        vo_spd = vo.speed
        vdur = (vo_e - vo_s) / vo_spd
        if vdur <= 0:
            continue
        trim_op = f"atrim=start={vo_s:.6f}:end={vo_e:.6f},asetpts=PTS-STARTPTS,"
        spd_op = f"{_atempo_chain(vo_spd)}," if abs(vo_spd - 1.0) > 0.01 else ""
        eq_op = _build_audio_eq_filter(getattr(vo, "eq_preset", "none"))
        eq_str = f",{eq_op}" if eq_op else ""
        pan_op = _build_audio_pan_filter(track_pans.get(tr_key, 0.0))
        pan_str = f",{pan_op}" if pan_op else ""
        vol_op = _build_audio_vol_filter(vo.volume, getattr(vo, "volume_keyframes", None), gain_mult=tr_g)
        vfade = []
        v_fi = float(getattr(vo, "fade_in", 0.0) or 0.0)
        v_fo = float(getattr(vo, "fade_out", 0.0) or 0.0)
        if v_fi > 0.01:
            vfade.append(f"afade=t=in:st=0:d={min(v_fi, vdur * 0.4):.2f}")
        if v_fo > 0.01:
            fo = min(v_fo, vdur * 0.4)
            vfade.append(f"afade=t=out:st={max(0.0, vdur - fo):.2f}:d={fo:.2f}")
        vf_str = ("," + ",".join(vfade)) if vfade else ""
        filters.append(
            f"[{vi}:a]{trim_op}{spd_op}{vol_op}{eq_str}{vf_str}{pan_str},adelay={delay_ms}|{delay_ms},"
            f"aformat=sample_rates=44100:channel_layouts=stereo,asplit=2[vo_{vo_idx}][vosc_{vo_idx}]"
        )
        vo_labels.append(f"[vo_{vo_idx}]")
        vo_sc_labels.append(f"[vosc_{vo_idx}]")

    if vo_labels:
        filters.append(
            f"{a_cur}{''.join(vo_labels)}amix=inputs={1 + len(vo_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_vo]"
        )
        a_cur = "[a_with_vo]"
        filters.append(
            f"{sc_cur}{''.join(vo_sc_labels)}amix=inputs={1 + len(vo_sc_labels)}:duration=first:dropout_transition=0:normalize=0[sc_with_vo]"
        )
        sc_cur = "[sc_with_vo]"

    # Mix BGM / SFX / Extracted audio tracks with STRICT per-clip ducking isolation & loop support!
    ducked_bgm_labels: List[str] = []
    unducked_bgm_labels: List[str] = []
    ducking_ratios: List[float] = []

    active_bgms = [
        b for b in (project.bgm_clips or [])
        if not getattr(b, "disabled", False) and Path(b.file_path).exists()
    ]
    for m_idx, bgm in enumerate(active_bgms):
        tr_key = f"A{int(getattr(bgm, 'track_index', 0) or 0) + 1}"
        tr_g = _track_gain(tr_key)
        if tr_g <= 0.001:
            continue
        mi = add_shared_input(bgm.file_path)
        ms = max(0.0, bgm.source_start)
        me = audio_source_end(bgm)
        m_spd = bgm.speed
        mdur = (me - ms) / m_spd
        if mdur <= 0:
            continue
        delay_ms = int(max(0.0, bgm.timeline_start) * 1000)
        m_lbl = f"bgm_{m_idx}"

        spd_op = f"{_atempo_chain(m_spd)}," if abs(m_spd - 1.0) > 0.01 else ""
        eq_op = _build_audio_eq_filter(getattr(bgm, "eq_preset", "none"))
        eq_str = f",{eq_op}" if eq_op else ""
        pan_op = _build_audio_pan_filter(track_pans.get(tr_key, 0.0))
        pan_str = f",{pan_op}" if pan_op else ""
        vol_op = _build_audio_vol_filter(bgm.volume, getattr(bgm, "volume_keyframes", None), gain_mult=tr_g)

        # Optional BGM loop to cover full timeline duration
        loop_str = ""
        eff_mdur = mdur
        if getattr(bgm, "loop", False) and bgm.timeline_start + mdur < total_v1_dur:
            rem_dur = max(0.2, total_v1_dur - bgm.timeline_start)
            n_loops = min(30, int(math.ceil(rem_dur / max(0.2, mdur))))
            loop_str = f",aloop=loop={n_loops}:size=2147483647,atrim=0:{rem_dur:.3f},asetpts=PTS-STARTPTS"
            eff_mdur = rem_dur

        fade_m = []
        if bgm.fade_in > 0.01:
            fade_m.append(f"afade=t=in:st=0:d={min(bgm.fade_in, eff_mdur * 0.4):.2f}")
        if bgm.fade_out > 0.01:
            fo = min(bgm.fade_out, eff_mdur * 0.4)
            fade_m.append(f"afade=t=out:st={max(0.0, eff_mdur - fo):.2f}:d={fo:.2f}")
        fstr = ("," + ",".join(fade_m)) if fade_m else ""

        filters.append(
            f"[{mi}:a]atrim=start={ms:.3f}:end={me:.3f},asetpts=PTS-STARTPTS,"
            f"{spd_op}{vol_op}{eq_str}{loop_str}{fstr}{pan_str},adelay={delay_ms}|{delay_ms},"
            f"aformat=sample_rates=44100:channel_layouts=stereo[{m_lbl}]"
        )
        # Only duck BGM clips that explicitly opt in (NEVER duck SFX or extracted speech!)
        if bgm.ducking_enabled and getattr(bgm, "kind", "bgm") == "bgm":
            ducked_bgm_labels.append(f"[{m_lbl}]")
            # Calibrate sidechain compression ratio from bgm.ducking_volume vs bgm.volume
            ratio = max(2.0, min(14.0, (max(0.05, bgm.volume) / max(0.03, bgm.ducking_volume)) * 2.2))
            ducking_ratios.append(ratio)
        else:
            unducked_bgm_labels.append(f"[{m_lbl}]")

    final_audio_buses: List[str] = [a_cur]
    if ducked_bgm_labels:
        if len(ducked_bgm_labels) > 1:
            filters.append(
                f"{''.join(ducked_bgm_labels)}amix=inputs={len(ducked_bgm_labels)}:duration=longest:normalize=0[bgm_duck_sum]"
            )
            d_ref = "[bgm_duck_sum]"
        else:
            d_ref = ducked_bgm_labels[0]
        sc_ratio = round(sum(ducking_ratios) / max(1, len(ducking_ratios)), 2)
        filters.append(
            f"{d_ref}{sc_cur}sidechaincompress=threshold=0.025:ratio={sc_ratio}:attack=35:release=380[bgm_ducked]"
        )
        final_audio_buses.append("[bgm_ducked]")
    else:
        filters.append(f"{sc_cur}anullsink")

    if unducked_bgm_labels:
        final_audio_buses.extend(unducked_bgm_labels)

    if len(final_audio_buses) > 1:
        filters.append(
            f"{''.join(final_audio_buses)}amix=inputs={len(final_audio_buses)}:duration=first:dropout_transition=0:normalize=0[a_mixed]"
        )
        a_cur = "[a_mixed]"

    # Master Volume + Loudness Normalization (-14 LUFS) + True-Peak Limiter
    master_ops: List[str] = []
    if abs(master_vol - 1.0) > 0.005:
        master_ops.append(f"volume={master_vol:.3f}")
    if project.normalize_loudness:
        # On short silent montages loudnorm can return non-finite samples, which AAC rejects.
        master_ops.append("loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,"
                          "aeval=exprs='if(isnan(val(ch))+isinf(val(ch)),0,val(ch))':c=same")
    else:
        master_ops.append("alimiter=limit=0.95")
    if master_ops:
        filters.append(f"{a_cur}{','.join(master_ops)}[a_norm]")
        a_cur = "[a_norm]"

    # Optional I/O Range Trim
    if has_range:
        rs = max(0.0, float(rng_s))  # type: ignore[arg-type]
        re_t = min(total_v1_dur, float(rng_e))  # type: ignore[arg-type]
        if not is_audio_only:
            start_frame = _frame_at(rs, target_fps)
            end_frame = max(start_frame + 1, _frame_at(re_t, target_fps))
            filters.append(f"{v_cur}trim=start_frame={start_frame}:end_frame={end_frame},setpts=PTS-STARTPTS[v_rng]")
            v_cur = "[v_rng]"
        filters.append(f"{a_cur}atrim=start={rs:.6f}:end={re_t:.6f},asetpts=PTS-STARTPTS[a_rng]")
        a_cur = "[a_rng]"
        total_v1_dur = re_t - rs

    # Limiter and loudnorm may emit extra frames. Align the final sample count
    # with the edited duration before encoding (also covers an early-ending stream).
    filters.append(f"{a_cur}asetpts=N/SR/TB,apad=whole_dur={total_v1_dur:.6f},"
                   f"atrim=end={total_v1_dur:.6f}[a_delivery]")
    a_cur = "[a_delivery]"

    # Write filter_complex to script file -> eliminates Windows 32KB WinError 206 crash forever!
    fc_script_path = work_tmp_dir / "filter_complex.txt"
    if export_fmt == "gif":
        filters.append(f"{a_cur}anullsink")
        filters.append(
            f"{v_cur}fps=15,scale=min(640\\,iw):-1:flags=lanczos,split[gs0][gs1];"
            f"[gs0]palettegen=stats_mode=diff[gp];[gs1][gp]paletteuse=dither=bayer:bayer_scale=3[v_gif]"
        )

    fc_script_path.write_text(";\n".join(filters), encoding="utf-8")
    fc_flag = "-/filter_complex"

    cmd: List[str] = [FFMPEG_BIN, "-n"]
    for inf, is_img, ss_opt, t_opt, _ in input_specs:
        if is_img:
            cmd += ["-loop", "1", "-framerate", f"{target_fps:.3f}", "-i", inf]
        else:
            if ss_opt is not None:
                cmd += ["-ss", f"{ss_opt:.4f}"]
            if t_opt is not None:
                cmd += ["-t", f"{t_opt:.4f}"]
            cmd += ["-i", inf]

    a_bitrate = getattr(req, "audio_bitrate", "192k") or "192k"

    if export_fmt in ("mp3", "wav"):
        a_codec = (
            ["-c:a", "libmp3lame", "-b:a", "320k"]
            if export_fmt == "mp3"
            else ["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2"]
        )
        cmd += [fc_flag, str(fc_script_path), "-map", a_cur, "-vn", *a_codec, str(out_mp4)]
    elif export_fmt == "gif":
        cmd += [fc_flag, str(fc_script_path), "-map", "[v_gif]", "-an", str(out_mp4)]
    else:
        cq_default = {"high": "17", "medium": "21", "low": "26"}.get(req.quality, "19")
        cq_val = str(req.custom_crf) if getattr(req, "custom_crf", None) is not None else cq_default
        if req_codec == "prores":
            v_enc = ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le"]
        elif req_codec == "hevc" or (req_codec == "auto" and use_10bit):
            if use_10bit:
                v_enc = (
                    ["-c:v", "hevc_nvenc", "-profile:v", "main10", "-preset", "p4", "-cq", cq_val, "-pix_fmt", "p010le"]
                    if nvenc.get("hevc_nvenc")
                    else ["-c:v", "libx265", "-crf", cq_val, "-preset", "medium", "-pix_fmt", "yuv420p10le"]
                )
            else:
                v_enc = (
                    ["-c:v", "hevc_nvenc", "-preset", "p4", "-cq", cq_val, "-pix_fmt", "yuv420p"]
                    if nvenc.get("hevc_nvenc")
                    else ["-c:v", "libx265", "-crf", cq_val, "-preset", "medium", "-pix_fmt", "yuv420p"]
                )
        else:
            v_enc = (
                ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", cq_val, "-pix_fmt", "yuv420p"]
                if nvenc.get("h264_nvenc")
                else ["-c:v", "libx264", "-crf", cq_val, "-preset", "medium", "-pix_fmt", "yuv420p"]
            )
        cmd += [
            fc_flag, str(fc_script_path),
            "-map", v_cur, "-map", a_cur,
            *v_enc,
            "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
            "-c:a", "aac", "-b:a", a_bitrate,
            "-movflags", "+faststart",
            str(out_mp4),
        ]

    if progress_cb:
        progress_cb(28, f"FFmpeg 正在渲染导出 {out_mp4.name} ({w}x{h})...")

    # Render to a private file beside the destination. A cancellation must never unlink a user's file.
    pending = out_mp4.with_name(f".render-{uuid.uuid4().hex}{out_mp4.suffix}")
    cmd[-1] = str(pending)
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=creationflags,
    )
    if proc_cb:
        proc_cb(proc)
    from collections import deque
    stderr_lines = deque(maxlen=30)
    time_pat = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")
    assert proc.stderr is not None
    try:
        for line in proc.stderr:
            if cancel_check and cancel_check():
                try:
                    proc.terminate()
                except Exception:
                    pass
                break
            stderr_lines.append(line)
            m = time_pat.search(line)
            if m and total_v1_dur > 0 and progress_cb:
                cur_s = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                pct = 28.0 + min(68.0, (cur_s / total_v1_dur) * 68.0)
                progress_cb(pct, f"渲染中 {cur_s:.1f}s / {total_v1_dur:.1f}s")
    finally:
        proc.wait()
        proc.stderr.close()
        if proc.stdout:
            proc.stdout.close()
        import shutil

        shutil.rmtree(work_tmp_dir, ignore_errors=True)

    try:
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")
        if proc.returncode != 0:
            raise RuntimeError("FFmpeg 渲染失败:\n" + "".join(stderr_lines))
        from services.publish_check import verify_file
        if progress_cb:
            progress_cb(97, "正在核对编码、分辨率和音视频时长…")
        verified, stream_warnings = verify_file(pending, req, check["duration"], w, h)
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")
        while True:
            out_mp4 = available_path(requested)
            try:
                # Reserve our own destination exclusively, including concurrent batch exports.
                with out_mp4.open("xb"):
                    pass
                break
            except FileExistsError:
                continue
        try:
            pending.replace(out_mp4)
        except OSError:
            out_mp4.unlink(missing_ok=True)
            raise
    finally:
        pending.unlink(missing_ok=True)

    warnings = [w for w in check["warnings"] if not w.startswith(("已保留同名文件", "同名 SRT"))]
    warnings.extend(stream_warnings)
    if out_mp4 != requested:
        warnings.append(f"已保留同名文件，成片另存为 {out_mp4.name}")
    if req.export_srt and mapped_subs:
        sidecar = out_mp4.with_suffix(".srt")
        if sidecar.exists():
            sidecar = sidecar.with_name(f"{sidecar.stem}_{datetime.now():%Y%m%d_%H%M%S_%f}.srt")
            warnings.append(f"已保留同名字幕，新的字幕保存为 {sidecar.name}")
        srt_path = write_srt_file(
            mapped_subs,
            sidecar,
            range_start=rng_s if has_range else None,
            range_end=rng_e if has_range else None,
        )
    loudness = None
    if export_fmt != "gif":
        if progress_cb:
            progress_cb(98, "正在测量成片综合响度和真峰值…")
        try:
            loudness = measure_loudness(out_mp4, proc_cb=proc_cb)
        except (ValueError, OSError, KeyError, subprocess.TimeoutExpired):
            warnings.append("导出已完成，未能测得音轨响度。")
    if progress_cb:
        progress_cb(100, f"导出完成: {out_mp4.name}")

    if not is_audio_only and req.burn_subtitles and mapped_subs:
        if not project.subtitle_style.enabled:
            warnings.append("全局字幕已关闭，未烧录字幕。")
        elif track_muted.get("T"):
            warnings.append("字幕轨已静音，未烧录字幕。")
    return {
        "warnings": warnings,
        "loudness": loudness,
        "verified": verified,
        "mp4_path": str(out_mp4),
        "mp4_url": f"/api/projects/{project.id}/files/exports/{out_mp4.name}" if out_mp4.parent == (pdir / "exports") else None,
        "srt_path": str(srt_path) if srt_path else None,
        "srt_url": f"/api/projects/{project.id}/files/exports/{srt_path.name}" if (srt_path and srt_path.parent == (pdir / "exports")) else None,
        "duration": round(verified["duration"], 2),
        "resolution": f"{w}x{h}",
    }
