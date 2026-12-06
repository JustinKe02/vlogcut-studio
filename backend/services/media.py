import json
import math
import os
import re
import subprocess
import wave
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from config import FFMPEG_BIN, FFPROBE_BIN
from models import (
    AudioClipSettings,
    ColorSettings,
    ExportMp4Request,
    MediaAsset,
    ProjectState,
    SubtitleStyle,
    TimelineClip,
)
from services.lut_manager import get_lut_path
from services.storage import (
    clip_effective_duration,
    clip_has_speed_curve,
    evaluate_speed_curve_at,
    map_subtitles_to_timeline,
    project_dir,
    recompute_v1_timeline,
)

_nvenc_support_cache: Optional[Dict[str, bool]] = None
_ass_filter_cache: Optional[bool] = None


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


def _resolve_windows_cjk_font(font_family: str = "Microsoft YaHei") -> Optional[Path]:
    fam = (font_family or "").lower()
    preferred: List[Path] = []
    if "hei" in fam or "黑" in fam:
        preferred.append(Path("C:/Windows/Fonts/simhei.ttf"))
    elif "kai" in fam or "楷" in fam:
        preferred.append(Path("C:/Windows/Fonts/simkai.ttf"))
    elif "song" in fam or "宋" in fam:
        preferred.append(Path("C:/Windows/Fonts/simsun.ttc"))
    candidates = preferred + [
        Path("C:/Windows/Fonts/msyhbd.ttc"),
        Path("C:/Windows/Fonts/msyh.ttc"),
        Path("C:/Windows/Fonts/simhei.ttf"),
        Path("C:/Windows/Fonts/arial.ttf"),
    ]
    for p in candidates:
        if p.exists():
            return p
    return None


def _build_pwl_expr(pts: List[Tuple[float, float]]) -> str:
    """Build safe FFmpeg piecewise-linear expression over time variable `t`."""
    if not pts:
        return "0"
    ordered = sorted(pts, key=lambda p: p[0])
    if len(ordered) == 1:
        return f"{ordered[0][1]:.4f}"
    # Build from last segment backwards: if(lt(t, t_{i+1}), interp, rest)
    expr = f"{ordered[-1][1]:.4f}"
    for i in range(len(ordered) - 2, -1, -1):
        t0, v0 = ordered[i]
        t1, v1 = ordered[i + 1]
        dt = max(0.001, t1 - t0)
        slope = (v1 - v0) / dt
        if abs(slope) < 1e-4:
            seg = f"{v0:.4f}"
        else:
            seg = f"({v0:.4f}+({slope:.5f})*(t-{t0:.4f}))"
        expr = f"if(lt(t,{t1:.4f}),{seg},{expr})"
    return f"if(lt(t,{ordered[0][0]:.4f}),{ordered[0][1]:.4f},{expr})"


def _build_drawtext_subtitles(
    in_label: str,
    out_label: str,
    mapped_subs: List[Dict],
    style: SubtitleStyle,
    w: int,
    h: int,
    tmp_dir: Path,
) -> Tuple[str, List[Path]]:
    """Burn styled UTF-8 (Chinese/English) subtitles via FFmpeg drawtext when libass is absent."""
    font_path = _resolve_windows_cjk_font(style.font_family)
    font_arg = f"fontfile='{ff_filter_path(font_path)}':" if font_path else ""
    scaled_size = max(18, int(style.font_size * (h / 1080.0)))
    font_color = style.color.lstrip("#")
    if len(font_color) != 6:
        font_color = "FFFFFF"
    border_color = style.outline_color.lstrip("#")
    if len(border_color) != 6:
        border_color = "000000"
    border_w = max(0, int(round(style.outline_width)))
    y_px = max(24, min(h - scaled_size - 16, int(h * style.pos_y - scaled_size * 0.5)))

    shadow_args = "shadowx=2:shadowy=2:shadowcolor=0x000000@0.75:" if getattr(style, "shadow_enabled", True) else ""
    box_args = "box=1:boxcolor=0x000000@0.62:boxborderw=10:" if style.bg_enabled else ""
    tmp_files: List[Path] = []
    chain: List[str] = []

    for idx, sub in enumerate(mapped_subs):
        txt_file = tmp_dir / f".sub_{idx:04d}.txt"
        txt_file.write_text(sub["text"], encoding="utf-8")
        tmp_files.append(txt_file)
        t_esc = ff_filter_path(txt_file)
        t_idx = int(sub.get("track_index", 0) or 0)
        sub_y_px = max(24, min(h - scaled_size - 16, y_px - t_idx * int(scaled_size * 1.48)))
        chain.append(
            f"drawtext={font_arg}textfile='{t_esc}':reload=0:"
            f"fontsize={scaled_size}:fontcolor=0x{font_color}:"
            f"borderw={border_w}:bordercolor=0x{border_color}:{shadow_args}{box_args}"
            f"x=(w-text_w)/2:y={sub_y_px}:"
            f"enable='between(t,{sub['start']:.3f},{sub['end']:.3f})'"
        )

    return f"{in_label}{','.join(chain)}[{out_label}]", tmp_files


def _run_cmd(cmd: List[str], check: bool = True) -> subprocess.CompletedProcess:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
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


def check_nvenc_support() -> Dict[str, bool]:
    global _nvenc_support_cache
    if _nvenc_support_cache is not None:
        return _nvenc_support_cache
    res = {"h264_nvenc": False, "hevc_nvenc": False}
    try:
        out = _run_cmd([FFMPEG_BIN, "-hide_banner", "-encoders"], check=False).stdout
        for enc in ("h264_nvenc", "hevc_nvenc"):
            if enc in out:
                # Verify NVENC actually initializes on the GPU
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
        if bit_depth >= 10 or "dlog" in name_low or "d-log" in name_low or "log" in name_low:
            return "dji_action5_log", "Action 5 Pro · 10-bit D-Log M"
        return "dji_action5_log", "DJI Action · 建议检查 LUT"

    # Phone Log (Apple Log / Android Log / 10-bit Log)
    if (
        "apple" in tags_str
        or "iphone" in tags_str
        or "apple_log" in name_low
        or "slog" in name_low
        or "log" in name_low
        or color_trc in ("arib-std-b67", "smpte2084")
        or (bit_depth >= 10 and (name_low.startswith("img_") or name_low.startswith("pxl_") or name_low.startswith("vid_")))
    ):
        return "phone_log", f"手机 {bit_depth}-bit Log"

    if bit_depth >= 10:
        return "dji_action5_log", f"{bit_depth}-bit Log 素材"

    return "standard", "标准 8-bit 视频"


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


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
    # Handle rotation metadata (common in phone videos)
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
    """Compute normalized [0..1] amplitude peaks for fast Canvas waveform rendering."""
    if not wav_path.exists():
        return []
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if sampwidth == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        return []

    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)

    step = max(1, int(sr / points_per_sec))
    n_bins = max(1, int(math.ceil(len(data) / step)))
    padded = np.pad(data, (0, n_bins * step - len(data)))
    blocks = np.abs(padded.reshape(n_bins, step))
    peaks = blocks.max(axis=1)
    # Slight compression so quiet speech stays clearly visible
    peaks = np.power(np.clip(peaks, 0.0, 1.0), 0.72)
    return [round(float(x), 3) for x in peaks]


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


def compute_audio_waveform_json(audio_path: Path, out_json: Path, dur: float, points_per_sec: int = 20) -> bool:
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
        "duration": round(max(dur, len(data) / float(sr)), 3),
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
    if e - s < 0.05:
        raise ValueError("片段时长过短，无法分离音频")

    uid = datetime.now().strftime("%H%M%S") + "_" + clip.id[-5:]
    out_wav = audio_dir / f"ext_{kind}_{uid}.wav"
    out_wf = audio_dir / f"ext_{kind}_{uid}_wf.json"
    spd = max(0.25, min(8.0, clip.speed))
    atempo = _atempo_chain(spd)
    af = f"atrim=start={s:.4f}:end={e:.4f},asetpts=PTS-STARTPTS" + (f",{atempo}" if atempo != "anull" else "")
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-i",
            str(src_file),
            "-vn",
            "-af",
            af,
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(out_wav),
        ]
    )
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
        cl = max(0.0, min(0.45, float(left)))
        cr = max(0.0, min(0.45, float(right)))
        ct = max(0.0, min(0.45, float(top)))
        cb = max(0.0, min(0.45, float(bottom)))
        x0 = int(round(w * cl))
        y0 = int(round(h * ct))
        x1 = max(x0 + 16, int(round(w * (1.0 - cr))))
        y1 = max(y0 + 16, int(round(h * (1.0 - cb))))
        im = im.crop((x0, y0, min(w, x1), min(h, y1)))
        if flip_horizontal:
            im = ImageOps.mirror(im)
        rot = float(rotation or 0.0) % 360.0
        if abs(rot) > 0.2 and abs(rot - 360.0) > 0.2:
            # PIL rotates counter-clockwise, CSS/FFmpeg clockwise -> negate angle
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
            # Generate crisp EXIF-oriented thumbnail from preview image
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
            )
            asset.image_url = f"/api/projects/{project_id}/assets/{asset.id}/image"

        # Also create clean TV-range yuv420p proxy MP4 as secondary fallback
        src_for_proxy = ensure_image_preview_file(project_id, asset) if src.exists() else src
        _run_cmd(
            [
                FFMPEG_BIN,
                "-y",
                "-loop",
                "1",
                "-i",
                str(src_for_proxy),
                "-t",
                "12",
                "-r",
                "15",
                "-vf",
                "scale='if(gte(iw,ih),min(1280,iw),-2)':'if(gte(iw,ih),-2,min(1280,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,scale=in_range=full:out_range=tv,format=yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "20",
                "-g",
                "15",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(proxy_path),
            ],
            check=False,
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

    # 1. Cover thumbnail
    seek_t = min(1.0, max(0.0, asset.duration * 0.15))
    frame_count = 16
    thumb_vf = "crop=iw:ih/2:0:0,scale=320:-2" if getattr(asset, "alpha_packed", False) else "scale=320:-2"
    strip_vf = (
        f"fps={frame_count / max(asset.duration, 0.5):.4f},crop=iw:ih/2:0:0,scale=120:68:force_original_aspect_ratio=increase,crop=120:68,tile={frame_count}x1"
        if getattr(asset, "alpha_packed", False)
        else f"fps={frame_count / max(asset.duration, 0.5):.4f},scale=120:68:force_original_aspect_ratio=increase,crop=120:68,tile={frame_count}x1"
    )
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-ss",
            f"{seek_t:.2f}",
            "-i",
            str(src),
            "-vframes",
            "1",
            "-vf",
            thumb_vf,
            "-q:v",
            "4",
            str(thumb_path),
        ],
        check=False,
    )

    # 2. Horizontal filmstrip (16 frames) for CapCut-style timeline preview
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-i",
            str(src),
            "-vf",
            strip_vf,
            "-frames:v",
            "1",
            "-q:v",
            "5",
            str(strip_path),
        ],
        check=False,
    )

    # 3. Extract 44.1kHz stereo WAV audio + waveform peaks
    if asset.has_audio:
        if progress_cb:
            progress_cb(30, f"正在提取 {asset.name} 高质量音轨与波形...")
        _run_cmd(
            [
                FFMPEG_BIN,
                "-y",
                "-i",
                str(src),
                "-vn",
                "-acodec",
                "pcm_s16le",
                "-ar",
                "44100",
                "-ac",
                "2",
                str(audio_wav),
            ]
        )
        save_waveform_json(waveform_path, asset.duration, original_wav=audio_wav)
        asset.audio_wav_path = str(audio_wav)
        asset.audio_url = f"/api/projects/{project_id}/files/audio/{audio_wav.name}"
        asset.waveform_url = f"/api/projects/{project_id}/files/audio/{waveform_path.name}"

    # 4. Generate smooth low-latency proxy (720p H.264, short GOP -g 15 for instant scrubbing)
    if progress_cb:
        progress_cb(55, f"正在转码 {asset.name} 流畅预览代理 (Proxy)...")

    nvenc = check_nvenc_support()
    # Keep aspect ratio capped at 1280px max dimension, even dims (for alpha_packed keep exact half-even dims!)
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

    cmd = [
        FFMPEG_BIN,
        "-y",
        "-i",
        str(src),
        "-vf",
        scale_expr,
        *v_enc,
        "-movflags",
        "+faststart",
    ]
    if asset.has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd.append(str(proxy_path))
    _run_cmd(cmd)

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
    """Build valid FFmpeg atempo chain for any speed in [0.25, 8.0]."""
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


def _build_audio_vol_filter(base_vol: float, kfs) -> str:
    if kfs and len(kfs) >= 2:
        pts = sorted([(max(0.0, float(k.time)), max(0.0, min(2.0, float(k.volume)))) for k in kfs], key=lambda x: x[0])
        expr = _build_pwl_expr(pts)
        return f"volume='{expr}':eval=frame"
    if kfs and len(kfs) == 1:
        return f"volume={max(0.0, min(2.0, float(kfs[0].volume))):.3f}"
    return f"volume={max(0.0, min(2.0, float(base_vol))):.3f}"


def _render_emoji_sticker_png(text: str, out_path: Path, size: int = 256) -> Path:
    """Render an emoji or badge text sticker onto a transparent RGBA PNG using Pillow."""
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
) -> str:
    """Build 10-bit accurate LUT + basic color grading filter graph."""
    lut_path = get_lut_path(color.lut_id) if (color.lut_enabled and color.lut_id) else None
    parts: List[str] = []
    cur = in_label

    if lut_path:
        esc = ff_filter_path(lut_path)
        intensity = max(0.0, min(1.0, float(color.lut_intensity)))
        if intensity >= 0.995:
            nxt = f"{out_label}_lut"
            parts.append(f"{cur}format=gbrp10le,lut3d=file='{esc}'[{nxt}]")
            cur = f"[{nxt}]"
        elif intensity > 0.005:
            a_lbl = f"{out_label}_luta"
            b_lbl = f"{out_label}_lutb"
            c_lbl = f"{out_label}_lutc"
            m_lbl = f"{out_label}_lutm"
            parts.append(f"{cur}format=gbrp10le,split=2[{a_lbl}][{b_lbl}]")
            parts.append(f"[{a_lbl}]lut3d=file='{esc}'[{c_lbl}]")
            parts.append(
                f"[{c_lbl}][{b_lbl}]blend=all_expr='A*{intensity:.3f}+B*{1.0 - intensity:.3f}'[{m_lbl}]"
            )
            cur = f"[{m_lbl}]"

    # Basic grading (eq + temperature + highlights/shadows + presets + quality enhance + vignette)
    eq_args: List[str] = []
    if abs(color.brightness) > 0.001:
        eq_args.append(f"brightness={color.brightness:.3f}")
    eff_contrast = color.contrast + (0.06 if color.enhance_quality else 0.0)
    if abs(eff_contrast - 1.0) > 0.001:
        eq_args.append(f"contrast={eff_contrast:.3f}")
    eff_sat = color.saturation
    if color.filter_preset == "bw_doc":
        eff_sat = 0.0
    elif color.filter_preset == "jp_fresh":
        eff_sat *= 0.92
    elif color.filter_preset == "fuji_film":
        eff_sat *= 1.14
    elif color.filter_preset == "black_gold":
        eff_sat *= 0.85
    if abs(eff_sat - 1.0) > 0.001:
        eq_args.append(f"saturation={eff_sat:.3f}")

    grade_chain: List[str] = []
    if eq_args:
        grade_chain.append("eq=" + ":".join(eq_args))

    if abs(color.temperature) > 0.01:
        rs = max(-0.4, min(0.4, color.temperature * 0.25))
        bs = max(-0.4, min(0.4, -color.temperature * 0.25))
        grade_chain.append(f"colorbalance=rm={rs:.3f}:bm={bs:.3f}")

    # SVIP Filter Presets color balance
    preset_cb = {
        "teal_orange": "colorbalance=rs=-0.08:bs=0.12:rh=0.14:bh=-0.10",
        "jp_fresh": "colorbalance=bs=0.06:gs=0.04:bm=0.05",
        "fuji_film": "colorbalance=gs=0.06:bs=0.04:rh=0.08:gh=0.03",
        "black_gold": "colorbalance=rs=-0.04:bs=-0.06:rh=0.18:gh=0.08:bh=-0.16",
        "warm_retro": "colorbalance=rs=0.06:rm=0.10:bm=-0.10:rh=0.12",
    }.get(color.filter_preset)
    if preset_cb:
        grade_chain.append(preset_cb)

    # 3-Way Color Wheels (Shadows / Midtones / Highlights RGB colorbalance)
    ws_r = float(getattr(color, "wheel_shadows_r", 0.0) or 0.0)
    ws_g = float(getattr(color, "wheel_shadows_g", 0.0) or 0.0)
    ws_b = float(getattr(color, "wheel_shadows_b", 0.0) or 0.0)
    wm_r = float(getattr(color, "wheel_mids_r", 0.0) or 0.0)
    wm_g = float(getattr(color, "wheel_mids_g", 0.0) or 0.0)
    wm_b = float(getattr(color, "wheel_mids_b", 0.0) or 0.0)
    wh_r = float(getattr(color, "wheel_highs_r", 0.0) or 0.0)
    wh_g = float(getattr(color, "wheel_highs_g", 0.0) or 0.0)
    wh_b = float(getattr(color, "wheel_highs_b", 0.0) or 0.0)
    if any(abs(v) > 0.005 for v in (ws_r, ws_g, ws_b, wm_r, wm_g, wm_b, wh_r, wh_g, wh_b)):
        grade_chain.append(
            f"colorbalance=rs={ws_r:.3f}:gs={ws_g:.3f}:bs={ws_b:.3f}:"
            f"rm={wm_r:.3f}:gm={wm_g:.3f}:bm={wm_b:.3f}:"
            f"rh={wh_r:.3f}:gh={wh_g:.3f}:bh={wh_b:.3f}"
        )

    # Highlights / Shadows tonal curve + Custom Tone Curve (curves=all='...')
    t_curve = getattr(color, "tone_curve", None) or []
    if len(t_curve) >= 2:
        pts_sorted = sorted(t_curve, key=lambda p: p.x)
        # Ensure distinct monotonically increasing X points
        cleaned_pts: List[Tuple[float, float]] = []
        for pt in pts_sorted:
            cx = max(0.0, min(1.0, float(pt.x)))
            cy = max(0.0, min(1.0, float(pt.y)))
            if not cleaned_pts or cx - cleaned_pts[-1][0] >= 0.02:
                cleaned_pts.append((cx, cy))
        if len(cleaned_pts) >= 2 and any(abs(x - y) > 0.015 for x, y in cleaned_pts):
            if cleaned_pts[0][0] > 0.01:
                cleaned_pts.insert(0, (0.0, cleaned_pts[0][1]))
            if cleaned_pts[-1][0] < 0.99:
                cleaned_pts.append((1.0, cleaned_pts[-1][1]))
            c_str = " ".join(f"{x:.3f}/{y:.3f}" for x, y in cleaned_pts)
            grade_chain.append(f"curves=all='{c_str}'")
    elif abs(color.highlights) > 0.02 or abs(color.shadows) > 0.02:
        sh = max(0.05, min(0.45, 0.25 + color.shadows * 0.14))
        hi = max(0.55, min(0.95, 0.75 + color.highlights * 0.14))
        grade_chain.append(f"curves=all='0/0 0.25/{sh:.3f} 0.75/{hi:.3f} 1/1'")

    # Honest Video Denoise (hqdn3d) & Edge Sharpness (unsharp) — distinct from AI super-resolution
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

    # Skin-region masked Portrait Beauty (restricts bilateral/brightening/rosy to YCbCr skin tones so background stays crisp!)
    b_smooth = getattr(color, "beauty_smooth", 0.0) or 0.0
    b_whiten = getattr(color, "beauty_whiten", 0.0) or 0.0
    b_rosy = getattr(color, "beauty_rosy", 0.0) or 0.0
    has_beauty = (b_smooth > 0.02) or (b_whiten > 0.02) or (b_rosy > 0.02)

    if not has_beauty:
        grade_chain.append(f"format={target_pix_fmt}")
        parts.append(f"{cur}{','.join(grade_chain)}[{out_label}]")
        return ";".join(parts)

    # First apply base color grade into intermediate yuv420p stream
    base_lbl = f"{out_label}_bbase"
    grade_chain.append("format=yuv420p")
    parts.append(f"{cur}{','.join(grade_chain)}[{base_lbl}]")

    bo = f"{out_label}_bo"
    bp = f"{out_label}_bp"
    bm = f"{out_label}_bm"
    bsm = f"{out_label}_bsm"
    bms = f"{out_label}_bms"
    bmk = f"{out_label}_bmk"
    bo2 = f"{out_label}_bo2"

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
    beauty_ops.append("format=yuv420p")

    parts.append(f"[{base_lbl}]split=3[{bo}][{bp}][{bm}]")
    parts.append(f"[{bp}]{','.join(beauty_ops)}[{bsm}]")
    # Build feathered YCbCr skin-tone mask at 1/4 res (16x faster & smooth edges), then match ref dims
    parts.append(
        f"[{bm}]scale=max(32\\,iw/4):max(32\\,ih/4),"
        f"geq=lum='if(between(cb(X,Y),80,126)*between(cr(X,Y),132,174),225,0)':cb=128:cr=128,"
        f"boxblur=2:1[{bms}]"
    )
    parts.append(f"[{bms}][{bo}]scale2ref=flags=bilinear[{bmk}][{bo2}]")
    parts.append(f"[{bo2}][{bsm}][{bmk}]maskedmerge,format={target_pix_fmt}[{out_label}]")
    return ";".join(parts)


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
) -> str:
    rot_ops: List[str] = []
    if crop is not None:
        cl = max(0.0, min(0.45, float(getattr(crop, "left", 0.0) or 0.0)))
        cr = max(0.0, min(0.45, float(getattr(crop, "right", 0.0) or 0.0)))
        ct = max(0.0, min(0.45, float(getattr(crop, "top", 0.0) or 0.0)))
        cb = max(0.0, min(0.45, float(getattr(crop, "bottom", 0.0) or 0.0)))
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

    if fit_mode == "cover":
        return (
            f"{in_label}{rot_prefix}"
            f"scale={w}:{h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{h},setsar=1[{out_label}]"
        )
    if fit_mode == "blur_bg":
        bg = f"{out_label}_bg"
        fg = f"{out_label}_fg"
        bg2 = f"{out_label}_bg2"
        fg2 = f"{out_label}_fg2"
        return (
            f"{in_label}{rot_prefix}split=2[{bg}][{fg}];"
            f"[{bg}]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},boxblur=20:5,setsar=1[{bg2}];"
            f"[{fg}]scale={w}:{h}:force_original_aspect_ratio=decrease,setsar=1[{fg2}];"
            f"[{bg2}][{fg2}]overlay=(W-w)/2:(H-h)/2[{out_label}]"
        )
    # contain (default)
    return (
        f"{in_label}{rot_prefix}"
        f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[{out_label}]"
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


def write_srt_file(mapped_subs: List[Dict], srt_path: Path) -> Path:
    lines: List[str] = []
    for idx, sub in enumerate(mapped_subs, start=1):
        lines.append(str(idx))
        lines.append(f"{_sec_to_srt_ts(sub['start'])} --> {_sec_to_srt_ts(sub['end'])}")
        lines.append(sub["text"])
        lines.append("")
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

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {w}
PlayResY: {h}
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{style.font_family},{scaled_font},{primary},{primary},{outline},{back},1,0,0,0,100,100,0,0,{border_style},{style.outline_width:.1f},1,2,48,48,{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    events: List[str] = []
    for sub in mapped_subs:
        txt = sub["text"].replace("\n", "\\N")
        events.append(
            f"Dialogue: 0,{_sec_to_ass_ts(sub['start'])},{_sec_to_ass_ts(sub['end'])},Default,,0,0,0,,{txt}"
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

    # 10-bit gbrp10le LUT filter -> yuv420p10le (for HEVC) or yuv420p
    if nvenc.get("hevc_nvenc"):
        target_fmt = "p010le"
        v_enc = [
            "-c:v",
            "hevc_nvenc",
            "-profile:v",
            "main10",
            "-preset",
            "p4",
            "-cq",
            "18",
        ]
    else:
        target_fmt = "yuv420p10le"
        v_enc = ["-c:v", "libx265", "-crf", "18", "-preset", "medium"]

    vf = _build_color_filter("[0:v]", "vout", color, target_pix_fmt=target_fmt)
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-ss",
        f"{source_start:.4f}",
        "-t",
        f"{dur:.4f}",
        "-i",
        str(src_path),
        "-filter_complex",
        vf,
        "-map",
        "[vout]",
        "-map",
        "0:a?",
        *v_enc,
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        str(out_path),
    ]
    _run_cmd(cmd)
    return out_path


def create_freeze_frame_video(
    project_id: str,
    src_asset: MediaAsset,
    source_time: float,
    duration: float = 3.0,
) -> Path:
    """Extract an exact frame from source video and turn it into a freeze-frame MP4 clip."""
    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:32]
    png_path = media_dir / f".tmp_freeze_{ts}.png"
    out_mp4 = media_dir / f"Freeze_{safe_stem}_{source_time:.1f}s_{ts}.mp4"

    t = max(0.0, min(source_time, max(0.0, src_asset.duration - 0.05)))
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-ss",
            f"{t:.4f}",
            "-i",
            src_asset.source_path,
            "-vframes",
            "1",
            str(png_path),
        ]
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
            FFMPEG_BIN,
            "-y",
            "-loop",
            "1",
            "-i",
            str(png_path),
            "-t",
            f"{duration:.2f}",
            "-r",
            str(fps),
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
            *v_enc,
            "-movflags",
            "+faststart",
            str(out_mp4),
        ]
    )
    try:
        png_path.unlink()
    except Exception:
        pass
    return out_mp4


def convert_voiceover_to_wav(src_path: Path, dst_wav: Path) -> float:
    """Convert uploaded browser WebM/Opus/WAV voiceover into clean 44.1kHz stereo WAV."""
    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-i",
            str(src_path),
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(dst_wav),
        ]
    )
    return probe_audio_duration(dst_wav)


def _build_text_overlays_filter(
    in_label: str,
    out_label: str,
    overlays,
    w: int,
    h: int,
    tmp_dir: Path,
) -> Tuple[str, List[Path]]:
    font_path = _resolve_windows_cjk_font()
    font_arg = f"fontfile='{ff_filter_path(font_path)}':" if font_path else ""
    tmp_files: List[Path] = []
    chain: List[str] = []

    for idx, ov in enumerate(overlays):
        if not ov.text.strip():
            continue
        txt_file = tmp_dir / f".ov_{idx:04d}.txt"
        raw_txt = ov.text.strip() + (f"\n{ov.subtext.strip()}" if ov.subtext.strip() else "")
        if getattr(ov, "vertical", False):
            raw_txt = "\n".join(ch for ch in raw_txt.replace("\n", " "))
        txt_file.write_text(raw_txt, encoding="utf-8")
        tmp_files.append(txt_file)
        t_esc = ff_filter_path(txt_file)
        ov_scale = max(0.3, min(3.0, float(getattr(ov, "scale", 1.0) or 1.0)))
        scaled_size = max(18, int(ov.font_size * ov_scale * (h / 1080.0)))
        col = ov.color.lstrip("#")
        if len(col) != 6:
            col = "FFFFFF"
        preset = getattr(ov, "font_preset", "default") or "default"
        border_col = "000000"
        border_w = 2
        if preset == "neon":
            col = "00F5FF"
            border_col = "FF2A85"
            border_w = 3
        elif preset == "gold":
            col = "FFD75E"
            border_col = "5A3300"
            border_w = 3
        elif preset == "variety":
            col = "FFE600"
            border_col = "D91E18"
            border_w = 4
        elif preset == "bubble":
            col = "FFFFFF"
            border_col = "FF6FA5"
            border_w = 4
        elif preset == "minimal":
            border_w = 1

        t_s = max(0.0, ov.timeline_start)
        t_e = t_s + max(0.2, ov.duration)
        tkfs = getattr(ov, "track_keyframes", None) or []

        if len(tkfs) >= 2:
            x_pts = [(t_s + kf.time, max(0.0, min(w - 40.0, kf.pos_x * w - scaled_size))) for kf in tkfs]
            y_pts = [(t_s + kf.time, max(0.0, min(h - 40.0, kf.pos_y * h - scaled_size * 0.5))) for kf in tkfs]
            x_expr = f"'{_build_pwl_expr(x_pts)}'"
            y_expr = f"'{_build_pwl_expr(y_pts)}'"
            box_args = "box=1:boxcolor=0x000000@0.65:boxborderw=12:"
        elif ov.style in ("chapter_title", "center_big"):
            x_expr = f"{int(w * ov.pos_x)}" if abs(ov.pos_x - 0.06) > 0.01 else "(w-text_w)/2"
            y_expr = f"{int(h * ov.pos_y)}" if abs(ov.pos_y - 0.08) > 0.01 else "(h-text_h)/2"
            box_args = "" if preset == "minimal" else "box=1:boxcolor=0x000000@0.48:boxborderw=18:"
        elif ov.style == "lower_third":
            x_expr = f"{int(w * ov.pos_x)}" if abs(ov.pos_x - 0.06) > 0.01 else f"{int(w * 0.06)}"
            y_expr = f"{int(h * ov.pos_y)}" if abs(ov.pos_y - 0.08) > 0.01 else f"{int(h * 0.78)}"
            box_args = "" if preset == "minimal" else "box=1:boxcolor=0x000000@0.65:boxborderw=14:"
        else:
            # location_badge
            x_expr = f"{int(w * ov.pos_x)}"
            y_expr = f"{int(h * ov.pos_y)}"
            box_args = "" if preset == "minimal" else "box=1:boxcolor=0x000000@0.62:boxborderw=12:"

        chain.append(
            f"drawtext={font_arg}textfile='{t_esc}':reload=0:"
            f"fontsize={scaled_size}:fontcolor=0x{col}:borderw={border_w}:bordercolor=0x{border_col}:"
            f"{box_args}x={x_expr}:y={y_expr}:enable='between(t,{t_s:.3f},{t_e:.3f})'"
        )

    if not chain:
        return "", []
    return f"{in_label}{','.join(chain)}[{out_label}]", tmp_files


def render_export_mp4(
    project: ProjectState,
    req: ExportMp4Request,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict:
    pdir = project_dir(project.id)
    exports_dir = pdir / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)

    magnet_enabled = getattr(project, "magnet_enabled", True)
    recompute_v1_timeline(project.clips, magnet_enabled)
    active_v1 = [c for c in project.clips if c.track == "V1" and not c.disabled]
    if not magnet_enabled:
        active_v1.sort(key=lambda c: c.timeline_start)
    if not active_v1:
        raise ValueError("时间轴上没有可导出的有效视频片段")

    assets_by_id = {a.id: a for a in project.assets}
    w, h = _target_dimensions(project.aspect_ratio, req.resolution)
    target_fps = float(req.fps or project.fps or 30.0)
    export_fmt = getattr(req, "export_format", "mp4") or "mp4"
    ts_str = datetime.now().strftime("%Y%m%d_%H%M%S")
    safe_name = re.sub(r'[\\/:*?"<>|]+', "_", req.filename or f"{project.name}_{ts_str}")
    base_stem = re.sub(r"\.(mp4|mp3|wav|gif)$", "", safe_name, flags=re.IGNORECASE)
    out_mp4 = exports_dir / f"{base_stem}.{export_fmt}"

    # Export SRT / ASS subtitles (only for video/gif formats)
    mapped_subs = map_subtitles_to_timeline(project)
    srt_path: Optional[Path] = None
    ass_path: Optional[Path] = None
    if export_fmt == "mp4":
        if req.export_srt and mapped_subs:
            srt_path = write_srt_file(mapped_subs, out_mp4.with_suffix(".srt"))
        if req.burn_subtitles and project.subtitle_style.enabled and mapped_subs:
            ass_path = write_ass_file(
                mapped_subs, project.subtitle_style, w, h, exports_dir / f".tmp_{ts_str}.ass"
            )

    if progress_cb:
        progress_cb(12, "正在构建多轨音视频与 10-bit LUT 渲染管线...")

    # Register unique input files (videos, images with -loop 1, audio) to minimize FFmpeg handles
    input_specs: List[Tuple[str, bool]] = []
    input_idx: Dict[Tuple[str, bool], int] = {}

    def add_input(p: str, is_image: bool = False) -> int:
        key = (p, is_image)
        if key not in input_idx:
            input_idx[key] = len(input_specs)
            input_specs.append(key)
        return input_idx[key]

    nvenc = check_nvenc_support() if req.use_hw_accel else {}
    use_10bit = req.bit_depth == 10 and export_fmt == "mp4"
    clip_pix_fmt = "yuv420p10le" if use_10bit else "yuv420p"

    filters: List[str] = []
    v1_segs: List[Tuple[str, str, float, str, float]] = []  # (v_lbl, a_lbl, dur, trans_type, trans_dur)
    total_v1_dur = 0.0
    v1_cursor = 0.0

    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset:
            continue
        is_img = getattr(asset, "media_type", "video") == "image" or Path(asset.source_path).suffix.lower() in IMAGE_EXTS
        src_i = add_input(asset.source_path, is_image=is_img)
        s = max(0.0, clip.source_start)
        e = min(asset.duration, clip.source_end) if asset.duration > 0 else clip.source_end
        if e - s < 0.04:
            continue
        # Non-magnetic V1 intentional gap -> black video + silent audio segment
        if not magnet_enabled and clip.timeline_start > v1_cursor + 0.04:
            gap_d = clip.timeline_start - v1_cursor
            vg = f"vgap_{idx}"
            ag = f"agap_{idx}"
            filters.append(
                f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={gap_d:.4f},format={clip_pix_fmt}[{vg}]"
            )
            filters.append(
                f"anullsrc=r=44100:cl=stereo,atrim=0:{gap_d:.4f},asetpts=PTS-STARTPTS[{ag}]"
            )
            v1_segs.append((vg, ag, gap_d, "none", 0.0))
            total_v1_dur += gap_d
            v1_cursor += gap_d

        has_curve = clip_has_speed_curve(clip)
        spd = max(0.25, min(8.0, clip.speed))
        src_dur = e - s
        if has_curve:
            seg_n = min(10, max(4, int(round(src_dur * 2.0))))
            curve_segs: List[Tuple[float, float, float]] = []
            clip_out_dur = 0.0
            for k in range(seg_n):
                u0 = k / seg_n
                u1 = (k + 1) / seg_n
                t0 = s + u0 * src_dur
                t1 = s + u1 * src_dur
                sp_k = max(0.25, min(6.0, evaluate_speed_curve_at(clip.speed_curve, (u0 + u1) * 0.5)))
                curve_segs.append((t0, t1, sp_k))
                clip_out_dur += (t1 - t0) / sp_k
            avg_spd = src_dur / max(0.05, clip_out_dur)
        else:
            curve_segs = []
            clip_out_dur = src_dur / spd
            avg_spd = spd
        total_v1_dur += clip_out_dur
        v1_cursor += clip_out_dur

        # --- Video branch (supports Speed Curve + Optical Flow Slow-Mo + Free Crop + Animations) ---
        v_trim = f"vt{idx}"
        v_fit = f"vf{idx}"
        v_col = f"vc{idx}"
        if getattr(clip, "optical_flow", False) and (avg_spd < 0.99 or any(x[2] < 0.95 for x in curve_segs)):
            fps_op = f"minterpolate=fps={target_fps:.3f}:mi_mode=mci:mc_mode=aobmc"
        else:
            fps_op = f"fps={target_fps:.3f}"
        if has_curve:
            sub_v_labels = []
            for k, (t0, t1, sp_k) in enumerate(curve_segs):
                lbl = f"vsc{idx}_{k}"
                filters.append(
                    f"[{src_i}:v]trim=start={t0:.4f}:end={t1:.4f},setpts=(PTS-STARTPTS)/{sp_k:.5f}[{lbl}]"
                )
                sub_v_labels.append(f"[{lbl}]")
            filters.append(f"{''.join(sub_v_labels)}concat=n={len(sub_v_labels)}:v=1:a=0,{fps_op}[{v_trim}]")
        else:
            pts_expr = f"setpts=(PTS-STARTPTS)/{spd:.5f}" if abs(spd - 1.0) > 0.001 else "setpts=PTS-STARTPTS"
            filters.append(f"[{src_i}:v]trim=start={s:.4f}:end={e:.4f},{pts_expr},{fps_op}[{v_trim}]")
        filters.append(
            _build_fit_filter(
                f"[{v_trim}]",
                v_fit,
                w,
                h,
                clip.transform.fit_mode,
                clip.transform.rotation,
                clip.transform.scale,
                clip.transform.flip_horizontal,
                crop=getattr(clip.transform, "crop", None),
            )
        )
        # Apply Keyframe Animation (Zoom / Pan / 9:16 Auto-Reframe) or Clip In/Out Zoom Animation
        v_kf_in = f"[{v_fit}]"
        kfs = getattr(clip, "keyframes", None) or []
        anim = getattr(clip, "animation", None)
        if len(kfs) >= 2:
            # Check if pan/zoom actually varies
            scales = [max(0.4, min(3.0, kf.scale)) for kf in kfs]
            xs = [kf.pos_x for kf in kfs]
            ys = [kf.pos_y for kf in kfs]
            if (max(scales) - min(scales) > 0.01) or (max(xs) - min(xs) > 0.01) or (max(ys) - min(ys) > 0.01):
                s_expr = _build_pwl_expr([(kf.time, max(0.4, min(3.0, kf.scale))) for kf in kfs])
                px_expr = _build_pwl_expr([(kf.time, kf.pos_x) for kf in kfs])
                py_expr = _build_pwl_expr([(kf.time, kf.pos_y) for kf in kfs])
                v_bg = f"vkb{idx}"
                v_sc = f"vks{idx}"
                v_kf = f"vkf{idx}"
                filters.append(
                    f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_out_dur + 0.2:.3f}[{v_bg}]"
                )
                filters.append(
                    f"[{v_fit}]scale=w='max(32,trunc(iw*({s_expr})/2)*2)':h='max(32,trunc(ih*({s_expr})/2)*2)':eval=frame[{v_sc}]"
                )
                filters.append(
                    f"[{v_bg}][{v_sc}]overlay=x='(W-w)/2+({px_expr})*{w / 2:.1f}':y='(H-h)/2+({py_expr})*{h / 2:.1f}':shortest=1[{v_kf}]"
                )
                v_kf_in = f"[{v_kf}]"
        elif anim and (anim.in_type == "zoom_in" or anim.out_type == "zoom_out"):
            pts_s: List[Tuple[float, float]] = [(0.0, 0.84 if anim.in_type == "zoom_in" else 1.0)]
            if anim.in_type == "zoom_in":
                pts_s.append((min(anim.in_duration, clip_out_dur * 0.45), 1.0))
            if anim.out_type == "zoom_out":
                pts_s.append((max(0.05, clip_out_dur - min(anim.out_duration, clip_out_dur * 0.45)), 1.0))
                pts_s.append((clip_out_dur, 0.84))
            else:
                pts_s.append((clip_out_dur, 1.0))
            s_expr = _build_pwl_expr(pts_s)
            v_bg, v_sc, v_kf = f"vkb{idx}", f"vks{idx}", f"vkf{idx}"
            filters.append(f"color=c=black:s={w}x{h}:r={target_fps:.3f}:d={clip_out_dur + 0.2:.3f}[{v_bg}]")
            filters.append(
                f"[{v_fit}]scale=w='max(32,trunc(iw*({s_expr})/2)*2)':h='max(32,trunc(ih*({s_expr})/2)*2)':eval=frame[{v_sc}]"
            )
            filters.append(f"[{v_bg}][{v_sc}]overlay=x='(W-w)/2':y='(H-h)/2':shortest=1[{v_kf}]")
            v_kf_in = f"[{v_kf}]"

        filters.append(_build_color_filter(v_kf_in, v_col, clip.color, target_pix_fmt=clip_pix_fmt))
        # V1 Fade / Blur-In animations
        if anim and (anim.in_type in ("fade", "blur_in") or anim.out_type == "fade"):
            anim_ops: List[str] = []
            if anim.in_type == "blur_in":
                bd = min(anim.in_duration, clip_out_dur * 0.45)
                anim_ops.append(f"gblur=sigma=8:enable='lt(t,{bd:.3f})'")
                anim_ops.append(f"fade=t=in:st=0:d={bd:.3f}")
            elif anim.in_type == "fade":
                anim_ops.append(f"fade=t=in:st=0:d={min(anim.in_duration, clip_out_dur * 0.45):.3f}")
            if anim.out_type == "fade":
                fd = min(anim.out_duration, clip_out_dur * 0.45)
                anim_ops.append(f"fade=t=out:st={max(0.0, clip_out_dur - fd):.3f}:d={fd:.3f}")
            if anim_ops:
                v_an = f"va{idx}"
                filters.append(f"[{v_col}]{','.join(anim_ops)}[{v_an}]")
                v_col = v_an

        # --- Audio branch (supports Speed Curve + independent vocals/bg mix + SVIP denoise/enhance!) ---
        a_out = f"ac{idx}"
        mute_speed = clip.audio.mute_on_speedup and (avg_spd >= 1.5)
        has_stems = bool(
            asset.vocals_wav_path
            and asset.background_wav_path
            and Path(asset.vocals_wav_path).exists()
            and Path(asset.background_wav_path).exists()
        )
        atempo_str = _atempo_chain(spd)
        fade_ops: List[str] = []
        if clip.audio.denoise_enabled:
            nr_db = 10.0 + clip.audio.denoise_strength * 18.0
            fade_ops.append(f"highpass=f=85,afftdn=nr={nr_db:.1f}:nf=-25")
        if clip.audio.voice_enhance:
            fade_ops.append(
                "equalizer=f=180:t=q:w=1.2:g=2.5,equalizer=f=3200:t=q:w=1.4:g=3.0,"
                "acompressor=threshold=-18dB:ratio=3:attack=15:release=180:makeup=2"
            )
        if clip.audio.fade_in > 0.01:
            fade_ops.append(f"afade=t=in:st=0:d={min(clip.audio.fade_in, clip_out_dur * 0.45):.3f}")
        if clip.audio.fade_out > 0.01:
            fo_d = min(clip.audio.fade_out, clip_out_dur * 0.45)
            fade_ops.append(f"afade=t=out:st={max(0.0, clip_out_dur - fo_d):.3f}:d={fo_d:.3f}")
        fade_suffix = ("," + ",".join(fade_ops)) if fade_ops else ""

        def _append_audio_stream(stream_ref: str, vol: float, dst_lbl: str, extra_suffix: str = "") -> None:
            if has_curve:
                a_sub_lbls = []
                for k, (t0, t1, sp_k) in enumerate(curve_segs):
                    al = f"{dst_lbl}_s{k}"
                    filters.append(
                        f"{stream_ref}atrim=start={t0:.4f}:end={t1:.4f},asetpts=PTS-STARTPTS,{_atempo_chain(sp_k)}[{al}]"
                    )
                    a_sub_lbls.append(f"[{al}]")
                filters.append(
                    f"{''.join(a_sub_lbls)}concat=n={len(a_sub_lbls)}:v=0:a=1,volume={vol:.3f}{extra_suffix}[{dst_lbl}]"
                )
            else:
                filters.append(
                    f"{stream_ref}atrim=start={s:.4f}:end={e:.4f},asetpts=PTS-STARTPTS,{atempo_str},volume={vol:.3f}{extra_suffix}[{dst_lbl}]"
                )

        if not asset.has_audio or mute_speed:
            filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{clip_out_dur:.4f},asetpts=PTS-STARTPTS[{a_out}]")
        elif has_stems and clip.audio.mode != "original":
            v_vol = clip.audio.vocals_volume
            b_vol = clip.audio.background_volume
            if clip.audio.mode == "vocals_only":
                b_vol = 0.0
            elif clip.audio.mode == "background_only":
                v_vol = 0.0

            voc_i = add_input(asset.vocals_wav_path)  # type: ignore[arg-type]
            bg_i = add_input(asset.background_wav_path)  # type: ignore[arg-type]
            _append_audio_stream(f"[{voc_i}:a]", v_vol, f"av{idx}")
            _append_audio_stream(f"[{bg_i}:a]", b_vol, f"ab{idx}")
            filters.append(
                f"[av{idx}][ab{idx}]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,"
                f"aformat=sample_rates=44100:channel_layouts=stereo{fade_suffix}[{a_out}]"
            )
        else:
            # Original audio track
            orig_vol = clip.audio.vocals_volume if clip.audio.mode == "original" else 1.0
            if asset.audio_wav_path and Path(asset.audio_wav_path).exists():
                ai = add_input(asset.audio_wav_path)
                a_stream_ref = f"[{ai}:a]"
            else:
                a_stream_ref = f"[{src_i}:a]"
            _append_audio_stream(
                a_stream_ref,
                orig_vol,
                a_out,
                extra_suffix=f",aformat=sample_rates=44100:channel_layouts=stereo{fade_suffix}",
            )

        tr_type = clip.transition_in.type if clip.transition_in else "none"
        tr_dur = clip.transition_in.duration if clip.transition_in else 0.0
        v1_segs.append((v_col, a_out, clip_out_dur, tr_type, tr_dur))

    if not v1_segs:
        raise ValueError("没有足够长度的有效片段可导出")

    has_transitions = any(seg[3] != "none" for seg in v1_segs[1:])
    if not has_transitions or len(v1_segs) == 1:
        pairs = "".join(f"[{v}][{a}]" for v, a, _, _, _ in v1_segs)
        filters.append(f"{pairs}concat=n={len(v1_segs)}:v=1:a=1[v_main][a_main]")
        v_cur = "[v_main]"
        a_cur = "[a_main]"
    else:
        # Chain V1 segments with smooth FFmpeg xfade + acrossfade transitions!
        v_prev, a_prev, acc_dur, _, _ = v1_segs[0]
        v_prev = f"[{v_prev}]"
        a_prev = f"[{a_prev}]"
        for i in range(1, len(v1_segs)):
            v_nxt, a_nxt, cur_dur, tr_type, tr_dur = v1_segs[i]
            out_v = "v_main" if i == len(v1_segs) - 1 else f"vx_{i}"
            out_a = "a_main" if i == len(v1_segs) - 1 else f"ax_{i}"
            if tr_type != "none":
                d = max(0.1, min(tr_dur, acc_dur * 0.45, cur_dur * 0.45))
                offset = max(0.0, acc_dur - d)
                VALID_XFADES = {
                    "fade",
                    "fadeblack",
                    "fadewhite",
                    "wipeleft",
                    "wiperight",
                    "slideright",
                    "slideleft",
                    "circleopen",
                    "zoomin",
                    "dissolve",
                    "smoothleft",
                    "pixelize",
                }
                xf_name = tr_type if tr_type in VALID_XFADES else "fade"
                vp_tb = f"xfa_{i}"
                vn_tb = f"xfb_{i}"
                filters.append(f"{v_prev}settb=AVTB,fps={target_fps:.3f}[{vp_tb}]")
                filters.append(f"[{v_nxt}]settb=AVTB,fps={target_fps:.3f}[{vn_tb}]")
                filters.append(
                    f"[{vp_tb}][{vn_tb}]xfade=transition={xf_name}:duration={d:.3f}:offset={offset:.3f}[{out_v}]"
                )
                filters.append(
                    f"{a_prev}[{a_nxt}]acrossfade=d={d:.3f}:c1=tri:c2=tri[{out_a}]"
                )
                acc_dur = acc_dur + cur_dur - d
            else:
                filters.append(f"{v_prev}[{v_nxt}]concat=n=2:v=1:a=0[{out_v}]")
                filters.append(f"{a_prev}[{a_nxt}]concat=n=2:v=0:a=1[{out_a}]")
                acc_dur = acc_dur + cur_dur
            v_prev = f"[{out_v}]"
            a_prev = f"[{out_a}]"
        total_v1_dur = acc_dur
        v_cur = "[v_main]"
        a_cur = "[a_main]"

    # Multi-track Video Overlays V2..V8 (composited strictly bottom-to-top by track rank!)
    def _v_track_rank(tr: str) -> int:
        m = re.match(r"^V(\d+)$", tr or "")
        return int(m.group(1)) if m else 2

    active_overlays_v = sorted(
        [c for c in project.clips if c.track != "V1" and not c.disabled],
        key=lambda c: (_v_track_rank(c.track), c.timeline_start),
    )
    ov_audio_labels: List[str] = []
    for b_idx, bclip in enumerate(active_overlays_v):
        b_asset = assets_by_id.get(bclip.asset_id)
        if not b_asset:
            continue
        b_is_img = (
            getattr(b_asset, "media_type", "video") == "image"
            or Path(b_asset.source_path).suffix.lower() in IMAGE_EXTS
        )
        bi = add_input(b_asset.source_path, is_image=b_is_img)
        bs = max(0.0, bclip.source_start)
        be = min(b_asset.duration, bclip.source_end) if b_asset.duration > 0 else bclip.source_end
        if be - bs < 0.05:
            continue
        bspd = max(0.25, min(8.0, bclip.speed))
        tl_s = max(0.0, bclip.timeline_start)
        tl_dur = (be - bs) / bspd
        tl_e = tl_s + tl_dur
        bw = max(64, int(w * bclip.transform.scale) // 2 * 2)
        bh = max(64, int(h * bclip.transform.scale) // 2 * 2)
        b_trim = f"bvt{b_idx}"
        b_col = f"bvc{b_idx}"
        b_out = f"v_ov_{b_idx}"
        crop_op = ""
        bcrop = getattr(bclip.transform, "crop", None)
        if bcrop is not None:
            cl = max(0.0, min(0.45, float(getattr(bcrop, "left", 0.0) or 0.0)))
            cr = max(0.0, min(0.45, float(getattr(bcrop, "right", 0.0) or 0.0)))
            ct = max(0.0, min(0.45, float(getattr(bcrop, "top", 0.0) or 0.0)))
            cb = max(0.0, min(0.45, float(getattr(bcrop, "bottom", 0.0) or 0.0)))
            if cl > 0.001 or cr > 0.001 or ct > 0.001 or cb > 0.001:
                cw = max(0.1, 1.0 - cl - cr)
                ch = max(0.1, 1.0 - ct - cb)
                crop_op = (
                    f"crop=max(16\\,trunc(iw*{cw:.4f}/2)*2):max(16\\,trunc(ih*{ch:.4f}/2)*2):"
                    f"trunc(iw*{cl:.4f}):trunc(ih*{ct:.4f}),"
                )
        hflip_op = "hflip," if bclip.transform.flip_horizontal else ""
        if getattr(b_asset, "alpha_packed", False):
            # Top-Bottom Alpha-Packed AI Portrait Cutout -> True soft RGBA alphamerge overlay!
            filters.append(
                f"[{bi}:v]trim=start={bs:.4f}:end={be:.4f},setpts=(PTS-STARTPTS)/{bspd:.5f}+{tl_s:.4f}/TB,"
                f"fps={target_fps:.3f},{hflip_op}split=2[btop{b_idx}][bbot{b_idx}]"
            )
            filters.append(
                f"[btop{b_idx}]crop=iw:ih/2:0:0,{crop_op}scale={bw}:{bh}:force_original_aspect_ratio=decrease[{b_trim}]"
            )
            filters.append(
                f"[bbot{b_idx}]crop=iw:ih/2:0:ih/2,{crop_op}scale={bw}:{bh}:force_original_aspect_ratio=decrease,format=gray[bmask{b_idx}]"
            )
            filters.append(_build_color_filter(f"[{b_trim}]", b_col, bclip.color, target_pix_fmt="yuv420p"))
            filters.append(f"[{b_col}]format=rgba[brgb{b_idx}]")
            filters.append(f"[brgb{b_idx}][bmask{b_idx}]alphamerge[bap{b_idx}]")
            b_src_lbl = f"[bap{b_idx}]"
        else:
            filters.append(
                f"[{bi}:v]trim=start={bs:.4f}:end={be:.4f},setpts=(PTS-STARTPTS)/{bspd:.5f}+{tl_s:.4f}/TB,"
                f"fps={target_fps:.3f},{crop_op}{hflip_op}scale={bw}:{bh}:force_original_aspect_ratio=decrease[{b_trim}]"
            )
            filters.append(_build_color_filter(f"[{b_trim}]", b_col, bclip.color, target_pix_fmt=clip_pix_fmt))
            b_src_lbl = f"[{b_col}]"
        if getattr(bclip, "chroma_key", None) and bclip.chroma_key.enabled and not getattr(b_asset, "alpha_packed", False):
            ck_hex = bclip.chroma_key.color.lstrip("#")
            if len(ck_hex) != 6:
                ck_hex = "00B140"
            b_ck = f"bvck{b_idx}"
            filters.append(
                f"{b_src_lbl}chromakey=0x{ck_hex}:{bclip.chroma_key.similarity:.2f}:{bclip.chroma_key.smoothness:.2f}[{b_ck}]"
            )
            b_src_lbl = f"[{b_ck}]"
        # Real-time Mask export parity (linear / circle / rect / mirror with feather & invert!)
        b_mask = getattr(bclip, "mask", None)
        if b_mask and b_mask.type != "none":
            cx, cy, msz = b_mask.center_x, b_mask.center_y, b_mask.size
            if b_mask.type == "circle":
                cond = f"lte(hypot(X/W-{cx:.3f},Y/H-{cy:.3f}),{msz * 0.5:.3f})"
            elif b_mask.type == "rect":
                cond = f"lte(max(abs(X/W-{cx:.3f}),abs(Y/H-{cy:.3f})),{msz * 0.5:.3f})"
            elif b_mask.type == "linear":
                cond = f"gte(Y/H-{cy:.3f}+{msz - 0.5:.3f},0)"
            else:
                cond = f"lte(abs(Y/H-{cy:.3f}),{msz * 0.45:.3f})"
            val_expr = f"if({cond},0,255)" if b_mask.invert else f"if({cond},255,0)"
            blur_rad = max(1, int(round(b_mask.feather * 24)))
            bm_rgb, bm_src, bm_sm, bm_full, bm_r2, bm_out = (
                f"bmr{b_idx}",
                f"bms{b_idx}",
                f"bmsm{b_idx}",
                f"bmf{b_idx}",
                f"bmr2_{b_idx}",
                f"bmo{b_idx}",
            )
            filters.append(f"{b_src_lbl}format=rgba,split=2[{bm_rgb}][{bm_src}]")
            filters.append(
                f"[{bm_src}]scale=max(32\\,iw/4):max(32\\,ih/4),format=gray,"
                f"geq=lum='{val_expr}',boxblur={blur_rad}:1[{bm_sm}]"
            )
            filters.append(f"[{bm_sm}][{bm_rgb}]scale2ref=flags=bilinear[{bm_full}][{bm_r2}]")
            filters.append(f"[{bm_r2}][{bm_full}]alphamerge[{bm_out}]")
            b_src_lbl = f"[{bm_out}]"
        # Arbitrary Rotation on V2..V8 overlays (transparent background!)
        brot = float(getattr(bclip.transform, "rotation", 0.0) or 0.0) % 360.0
        if abs(brot) > 0.5 and abs(brot - 360.0) > 0.5:
            rad = brot * math.pi / 180.0
            b_rot_lbl = f"bvrot{b_idx}"
            filters.append(
                f"{b_src_lbl}format=rgba,rotate={rad:.5f}:c=none:ow=rotw({rad:.5f}):oh=roth({rad:.5f})[{b_rot_lbl}]"
            )
            b_src_lbl = f"[{b_rot_lbl}]"
        # V2..V8 In/Out Fade / Blur-In Animation
        banim = getattr(bclip, "animation", None)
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
        if bmode == "normal" and bclip.transform.opacity < 0.99:
            b_op = f"bvop{b_idx}"
            filters.append(
                f"{b_src_lbl}format=rgba,colorchannelmixer=aa={bclip.transform.opacity:.3f}[{b_op}]"
            )
            b_src_lbl = f"[{b_op}]"

        base_ox = f"(W-w)/2+{int(bclip.transform.pos_x * w / 2)}"
        base_oy = f"(H-h)/2+{int(bclip.transform.pos_y * h / 2)}"
        ox = base_ox
        oy = base_oy
        if banim and banim.in_type in ("slide_left", "slide_right", "slide_up", "slide_down"):
            sd = max(0.1, min(banim.in_duration, tl_dur * 0.45))
            prog = f"min(1\\,max(0\\,(t-{tl_s:.3f})/{sd:.3f}))"
            if banim.in_type == "slide_left":
                ox = f"'{base_ox}+(1-{prog})*{w}'"
            elif banim.in_type == "slide_right":
                ox = f"'{base_ox}-(1-{prog})*{w}'"
            elif banim.in_type == "slide_up":
                oy = f"'{base_oy}+(1-{prog})*{h}'"
            elif banim.in_type == "slide_down":
                oy = f"'{base_oy}-(1-{prog})*{h}'"

        if bmode != "normal" and bmode in ("screen", "overlay", "multiply", "lighten", "darken"):
            # Mathematically exact neutral canvas color in RGB space so area outside PiP stays untouched!
            neutral_col = {
                "screen": "black",
                "lighten": "black",
                "multiply": "white",
                "darken": "white",
                "overlay": "0x808080",
            }[bmode]
            v_bg1, v_bg2, b_canv, b_placed, b_bl = (
                f"vbg1_{b_idx}",
                f"vbg2_{b_idx}",
                f"bcnv_{b_idx}",
                f"bplc_{b_idx}",
                f"bbl_{b_idx}",
            )
            filters.append(f"{v_cur}split=2[{v_bg1}][{v_bg2}]")
            filters.append(
                f"color=c={neutral_col}:s={w}x{h}:r={target_fps:.3f}:d={max(tl_e + 0.2, total_v1_dur + 0.2):.3f}[{b_canv}]"
            )
            filters.append(
                f"[{b_canv}]{b_src_lbl}overlay=x={ox}:y={oy}:eof_action=pass,format=gbrp[{b_placed}]"
            )
            filters.append(
                f"[{v_bg2}]format=gbrp[{v_bg2}rgb];"
                f"[{v_bg2}rgb][{b_placed}]blend=all_mode={bmode}:all_opacity={bclip.transform.opacity:.3f}:shortest=1,"
                f"format={clip_pix_fmt}[{b_bl}]"
            )
            filters.append(
                f"[{v_bg1}][{b_bl}]overlay=x=0:y=0:enable='between(t,{tl_s:.3f},{tl_e:.3f})':eof_action=pass[{b_out}]"
            )
        else:
            filters.append(
                f"{v_cur}{b_src_lbl}overlay=x={ox}:y={oy}:enable='between(t,{tl_s:.3f},{tl_e:.3f})':eof_action=pass[{b_out}]"
            )
        v_cur = f"[{b_out}]"

        # V2..V8 Embedded Audio Mixing (when overlay_audio_enabled & source has audio)
        if (
            getattr(bclip, "overlay_audio_enabled", True)
            and b_asset.has_audio
            and not b_is_img
            and bclip.audio.vocals_volume > 0.01
        ):
            if b_asset.audio_wav_path and Path(b_asset.audio_wav_path).exists():
                ba_i = add_input(b_asset.audio_wav_path)
                ba_ref = f"[{ba_i}:a]"
            else:
                ba_ref = f"[{bi}:a]"
            ba_lbl = f"ova_{b_idx}"
            ba_delay = int(tl_s * 1000)
            filters.append(
                f"{ba_ref}atrim=start={bs:.4f}:end={be:.4f},asetpts=PTS-STARTPTS,"
                f"{_atempo_chain(bspd)},volume={bclip.audio.vocals_volume:.3f},"
                f"adelay={ba_delay}|{ba_delay},aformat=sample_rates=44100:channel_layouts=stereo[{ba_lbl}]"
            )
            ov_audio_labels.append(f"[{ba_lbl}]")

    if ov_audio_labels:
        filters.append(
            f"{a_cur}{''.join(ov_audio_labels)}amix=inputs={1 + len(ov_audio_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_ov]"
        )
        a_cur = "[a_with_ov]"

    # Adjustment Layers (调节层): apply LUT/grading/tone curve to ALL video underneath in [tl_s, tl_e]
    for adj_idx, adj in enumerate(getattr(project, "adjustment_clips", None) or []):
        if getattr(adj, "disabled", False):
            continue
        as_t = max(0.0, float(adj.timeline_start))
        ae_t = as_t + max(0.1, float(adj.duration))
        a_base, a_branch, a_graded, a_out = (
            f"adjb_{adj_idx}",
            f"adjc_{adj_idx}",
            f"adjg_{adj_idx}",
            f"v_adj_{adj_idx}",
        )
        filters.append(f"{v_cur}split=2[{a_base}][{a_branch}]")
        filters.append(_build_color_filter(f"[{a_branch}]", a_graded, adj.color, target_pix_fmt=clip_pix_fmt))
        filters.append(
            f"[{a_base}][{a_graded}]overlay=x=0:y=0:enable='between(t,{as_t:.3f},{ae_t:.3f})':eof_action=pass[{a_out}]"
        )
        v_cur = f"[{a_out}]"

    # Dedicated Effects Track (特效轨): cinema_bars / blur / shake / film_grain / rgb_split / flash / retro_vignette
    for ef_idx, ef in enumerate(getattr(project, "effect_clips", None) or []):
        if getattr(ef, "disabled", False):
            continue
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
                filters.append(
                    f"[{ec}]format=gbrp,rgbashift=rh={sh}:bh=-{sh},format={clip_pix_fmt}[{eff}]"
                )
            elif ef.effect_type == "flash":
                br = round(0.15 + inten * 0.35, 3)
                filters.append(f"[{ec}]eq=brightness='{br}*abs(sin(t*12))':eval=frame[{eff}]")
            else:
                # retro_vignette
                ang = round(0.4 + inten * 0.8, 2)
                filters.append(
                    f"[{ec}]vignette=angle={ang},colorbalance=rs=0.06:bs=-0.06[{eff}]"
                )
            filters.append(
                f"[{eb}][{eff}]overlay=x=0:y=0:enable='between(t,{es:.3f},{ee:.3f})':eof_action=pass[{ef_out}]"
            )
        v_cur = f"[{ef_out}]"

    # Burn styled subtitles + Stickers + Vlog Title/Location Overlays
    tmp_sub_files: List[Path] = []
    for stk_idx, stk in enumerate(getattr(project, "sticker_clips", None) or []):
        if getattr(stk, "disabled", False):
            continue
        ss = max(0.0, float(stk.timeline_start))
        se = ss + max(0.15, float(stk.duration))
        stk_path: Optional[Path] = None
        if stk.kind == "image" and stk.file_path and Path(stk.file_path).exists():
            stk_path = Path(stk.file_path)
        else:
            stk_png = exports_dir / f".tmp_stk_{ts_str}_{stk_idx}.png"
            _render_emoji_sticker_png(stk.content, stk_png, size=256)
            tmp_sub_files.append(stk_png)
            stk_path = stk_png
        si = add_input(str(stk_path), is_image=True)
        sw = max(32, int(w * 0.14 * float(stk.scale)) // 2 * 2)
        s_ops: List[str] = [
            f"trim=0:{se + 0.15:.3f}",
            "setpts=PTS-STARTPTS",
            f"scale={sw}:-2",
            "format=rgba",
        ]
        srot = float(getattr(stk, "rotation", 0.0) or 0.0) % 360.0
        if abs(srot) > 0.5 and abs(srot - 360.0) > 0.5:
            srad = srot * math.pi / 180.0
            s_ops.append(f"rotate={srad:.5f}:c=none:ow=rotw({srad:.5f}):oh=roth({srad:.5f})")
        if float(stk.opacity) < 0.99:
            s_ops.append(f"colorchannelmixer=aa={float(stk.opacity):.3f}")
        s_lbl = f"stk_{stk_idx}"
        s_out = f"v_stk_{stk_idx}"
        filters.append(f"[{si}:v]{','.join(s_ops)}[{s_lbl}]")
        sx = f"{int(stk.pos_x * w)}-w/2"
        sy = f"{int(stk.pos_y * h)}-h/2"
        filters.append(
            f"{v_cur}[{s_lbl}]overlay=x={sx}:y={sy}:enable='between(t,{ss:.3f},{se:.3f})':eof_action=pass[{s_out}]"
        )
        v_cur = f"[{s_out}]"
    if project.text_overlays:
        ov_filter, ov_tmp = _build_text_overlays_filter(
            v_cur, "v_txtov", project.text_overlays, w, h, exports_dir
        )
        if ov_filter:
            filters.append(ov_filter)
            tmp_sub_files.extend(ov_tmp)
            v_cur = "[v_txtov]"

    if req.burn_subtitles and project.subtitle_style.enabled and mapped_subs:
        if check_ass_filter() and ass_path and ass_path.exists():
            esc_ass = ff_filter_path(ass_path)
            filters.append(f"{v_cur}ass='{esc_ass}'[v_sub]")
            v_cur = "[v_sub]"
        else:
            dt_filter, dt_tmp = _build_drawtext_subtitles(
                v_cur, "v_sub", mapped_subs, project.subtitle_style, w, h, exports_dir
            )
            filters.append(dt_filter)
            tmp_sub_files.extend(dt_tmp)
            v_cur = "[v_sub]"

    # Mix optional J-Cut / L-Cut audio overhang extensions (audio_lead_in & audio_trail_out)
    jl_labels: List[str] = []
    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset or not asset.has_audio:
            continue
        lead_in = float(getattr(clip.audio, "audio_lead_in", 0.0) or 0.0)
        trail_out = float(getattr(clip.audio, "audio_trail_out", 0.0) or 0.0)
        if lead_in <= 0.02 and trail_out <= 0.02:
            continue
        if asset.audio_wav_path and Path(asset.audio_wav_path).exists():
            ai = add_input(asset.audio_wav_path)
            a_ref = f"[{ai}:a]"
        else:
            ai = add_input(asset.source_path)
            a_ref = f"[{ai}:a]"
        vol = max(0.0, min(2.0, clip.audio.vocals_volume))
        # J-Cut: audio enters before clip.timeline_start using pre-roll source audio
        if lead_in > 0.02 and clip.timeline_start > 0.05 and clip.source_start > 0.05:
            actual_lead = min(lead_in, clip.timeline_start, clip.source_start)
            j_s = clip.source_start - actual_lead
            j_e = clip.source_start
            j_delay_ms = int(max(0.0, clip.timeline_start - actual_lead) * 1000)
            jl = f"jcut_{idx}"
            filters.append(
                f"{a_ref}atrim=start={j_s:.4f}:end={j_e:.4f},asetpts=PTS-STARTPTS,"
                f"volume={vol:.3f},afade=t=in:st=0:d={min(0.25, actual_lead * 0.5):.3f},"
                f"adelay={j_delay_ms}|{j_delay_ms},aformat=sample_rates=44100:channel_layouts=stereo[{jl}]"
            )
            jl_labels.append(f"[{jl}]")
        # L-Cut: audio trails past clip end into the next shot
        if trail_out > 0.02 and asset.duration > clip.source_end + 0.05:
            actual_trail = min(trail_out, asset.duration - clip.source_end)
            l_s = clip.source_end
            l_e = clip.source_end + actual_trail
            l_delay_ms = int(max(0.0, clip.timeline_start + clip_effective_duration(clip)) * 1000)
            ll = f"lcut_{idx}"
            filters.append(
                f"{a_ref}atrim=start={l_s:.4f}:end={l_e:.4f},asetpts=PTS-STARTPTS,"
                f"volume={vol:.3f},afade=t=out:st={max(0.0, actual_trail - 0.3):.3f}:d={min(0.3, actual_trail * 0.5):.3f},"
                f"adelay={l_delay_ms}|{l_delay_ms},aformat=sample_rates=44100:channel_layouts=stereo[{ll}]"
            )
            jl_labels.append(f"[{ll}]")
    if jl_labels:
        filters.append(
            f"{a_cur}{''.join(jl_labels)}amix=inputs={1 + len(jl_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_jl]"
        )
        a_cur = "[a_with_jl]"

    # Mix optional Voiceover recordings (independent multi-track audio with speed / EQ / volume keyframes!)
    if project.voiceover_clips:
        vo_labels: List[str] = []
        for vo_idx, vo in enumerate(project.voiceover_clips):
            if getattr(vo, "disabled", False) or not Path(vo.file_path).exists():
                continue
            vi = add_input(vo.file_path)
            delay_ms = int(max(0.0, vo.timeline_start) * 1000)
            v_lbl = f"vo_{vo_idx}"
            vo_s = max(0.0, float(getattr(vo, "source_start", 0.0) or 0.0))
            vo_e = float(getattr(vo, "source_end", 0.0) or 0.0)
            vo_spd = max(0.5, min(3.0, float(getattr(vo, "speed", 1.0) or 1.0)))
            src_vdur = max(0.1, (vo_e - vo_s) if vo_e > vo_s + 0.05 else vo.duration)
            vdur = max(0.1, src_vdur / vo_spd)
            trim_op = f"atrim=start={vo_s:.3f}:end={vo_e:.3f},asetpts=PTS-STARTPTS," if vo_e > vo_s + 0.05 else ""
            spd_op = f"{_atempo_chain(vo_spd)}," if abs(vo_spd - 1.0) > 0.01 else ""
            eq_op = _build_audio_eq_filter(getattr(vo, "eq_preset", "none"))
            eq_str = f",{eq_op}" if eq_op else ""
            vol_op = _build_audio_vol_filter(vo.volume, getattr(vo, "volume_keyframes", None))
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
                f"[{vi}:a]{trim_op}{spd_op}{vol_op}{eq_str}{vf_str},adelay={delay_ms}|{delay_ms},"
                f"aformat=sample_rates=44100:channel_layouts=stereo[{v_lbl}]"
            )
            vo_labels.append(f"[{v_lbl}]")
        if vo_labels:
            all_in = a_cur + "".join(vo_labels)
            filters.append(
                f"{all_in}amix=inputs={1 + len(vo_labels)}:duration=first:dropout_transition=0:normalize=0[a_with_vo]"
            )
            a_cur = "[a_with_vo]"

    # Mix optional BGM / SFX / Extracted audio tracks (speed / EQ / volume keyframes / ducking!)
    if project.bgm_clips:
        bgm_labels: List[str] = []
        active_bgms = [b for b in project.bgm_clips if not getattr(b, "disabled", False) and Path(b.file_path).exists()]
        for m_idx, bgm in enumerate(active_bgms):
            mi = add_input(bgm.file_path)
            ms = max(0.0, bgm.source_start)
            me = bgm.source_end if bgm.source_end > ms else bgm.duration
            m_spd = max(0.5, min(3.0, float(getattr(bgm, "speed", 1.0) or 1.0)))
            mdur = max(0.1, (me - ms) / m_spd)
            delay_ms = int(max(0.0, bgm.timeline_start) * 1000)
            m_lbl = f"bgm_{m_idx}"
            spd_op = f"{_atempo_chain(m_spd)}," if abs(m_spd - 1.0) > 0.01 else ""
            eq_op = _build_audio_eq_filter(getattr(bgm, "eq_preset", "none"))
            eq_str = f",{eq_op}" if eq_op else ""
            vol_op = _build_audio_vol_filter(bgm.volume, getattr(bgm, "volume_keyframes", None))
            fade_m = []
            if bgm.fade_in > 0.01:
                fade_m.append(f"afade=t=in:st=0:d={min(bgm.fade_in, mdur * 0.4):.2f}")
            if bgm.fade_out > 0.01:
                fo = min(bgm.fade_out, mdur * 0.4)
                fade_m.append(f"afade=t=out:st={max(0.0, mdur - fo):.2f}:d={fo:.2f}")
            fstr = ("," + ",".join(fade_m)) if fade_m else ""
            filters.append(
                f"[{mi}:a]atrim=start={ms:.3f}:end={me:.3f},asetpts=PTS-STARTPTS,"
                f"{spd_op}{vol_op}{eq_str}{fstr},adelay={delay_ms}|{delay_ms},"
                f"aformat=sample_rates=44100:channel_layouts=stereo[{m_lbl}]"
            )
            bgm_labels.append(f"[{m_lbl}]")

        if bgm_labels:
            if len(bgm_labels) > 1:
                filters.append(
                    f"{''.join(bgm_labels)}amix=inputs={len(bgm_labels)}:duration=longest:normalize=0[bgm_sum]"
                )
                bgm_ref = "[bgm_sum]"
            else:
                bgm_ref = bgm_labels[0]

            any_duck = any(b.ducking_enabled for b in active_bgms)
            if any_duck:
                filters.append(f"{a_cur}asplit=2[a_main_dry][a_main_sc]")
                filters.append(
                    f"{bgm_ref}[a_main_sc]sidechaincompress=threshold=0.03:ratio=6:attack=40:release=400[bgm_ducked]"
                )
                filters.append(
                    "[a_main_dry][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a_mixed]"
                )
            else:
                filters.append(
                    f"{a_cur}{bgm_ref}amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a_mixed]"
                )
            a_cur = "[a_mixed]"

    # Loudness normalization (-14 LUFS)
    if project.normalize_loudness:
        filters.append(f"{a_cur}loudnorm=I=-14:TP=-1.5:LRA=11[a_norm]")
        a_cur = "[a_norm]"

    # Optional I/O Range Trim (导出 I/O 选区)
    rng_s = getattr(req, "range_start", None)
    rng_e = getattr(req, "range_end", None)
    if rng_s is not None and rng_e is not None and rng_e > rng_s + 0.05:
        rs = max(0.0, float(rng_s))
        re_t = float(rng_e)
        filters.append(f"{v_cur}trim=start={rs:.3f}:end={re_t:.3f},setpts=PTS-STARTPTS[v_rng]")
        filters.append(f"{a_cur}atrim=start={rs:.3f}:end={re_t:.3f},asetpts=PTS-STARTPTS[a_rng]")
        v_cur = "[v_rng]"
        a_cur = "[a_rng]"
        total_v1_dur = max(0.1, re_t - rs)

    cmd: List[str] = [FFMPEG_BIN, "-y"]
    for inf, is_img in input_specs:
        if is_img:
            cmd += ["-loop", "1", "-framerate", f"{target_fps:.3f}", "-i", inf]
        else:
            cmd += ["-i", inf]

    if export_fmt in ("mp3", "wav"):
        filters.append(f"{v_cur}nullsink")
        a_codec = (
            ["-c:a", "libmp3lame", "-b:a", "320k"]
            if export_fmt == "mp3"
            else ["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2"]
        )
        cmd += ["-filter_complex", ";".join(filters), "-map", a_cur, "-vn", *a_codec, str(out_mp4)]
    elif export_fmt == "gif":
        filters.append(f"{a_cur}anullsink")
        filters.append(
            f"{v_cur}fps=15,scale=min(640\\,iw):-1:flags=lanczos,split[gs0][gs1];"
            f"[gs0]palettegen=stats_mode=diff[gp];[gs1][gp]paletteuse=dither=bayer:bayer_scale=3[v_gif]"
        )
        cmd += ["-filter_complex", ";".join(filters), "-map", "[v_gif]", "-an", str(out_mp4)]
    else:
        # Encoder selection with SVIP quality tier (high / medium / low) & 24/30/60fps
        cq_val = {"high": "17", "medium": "21", "low": "26"}.get(req.quality, "19")
        if use_10bit:
            if nvenc.get("hevc_nvenc"):
                v_enc = ["-c:v", "hevc_nvenc", "-profile:v", "main10", "-preset", "p4", "-cq", cq_val, "-pix_fmt", "p010le"]
            else:
                v_enc = ["-c:v", "libx265", "-crf", cq_val, "-preset", "medium", "-pix_fmt", "yuv420p10le"]
        else:
            if nvenc.get("h264_nvenc"):
                v_enc = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", cq_val, "-pix_fmt", "yuv420p"]
            else:
                v_enc = ["-c:v", "libx264", "-crf", cq_val, "-preset", "medium", "-pix_fmt", "yuv420p"]
        cmd += [
            "-filter_complex",
            ";".join(filters),
            "-map",
            v_cur,
            "-map",
            a_cur,
            *v_enc,
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-colorspace",
            "bt709",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            str(out_mp4),
        ]

    if progress_cb:
        progress_cb(28, f"FFmpeg 正在渲染导出 {out_mp4.name} ({w}x{h})...")

    # Stream stderr to parse real-time FFmpeg progress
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
    stderr_lines: List[str] = []
    time_pat = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")
    assert proc.stderr is not None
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

    proc.wait()
    if ass_path and ass_path.exists():
        try:
            ass_path.unlink()
        except Exception:
            pass
    for tf in tmp_sub_files:
        try:
            tf.unlink()
        except Exception:
            pass

    if cancel_check and cancel_check():
        if out_mp4.exists():
            try:
                out_mp4.unlink()
            except Exception:
                pass
        raise RuntimeError("任务已取消")

    if proc.returncode != 0:
        raise RuntimeError("FFmpeg 渲染失败:\n" + "".join(stderr_lines[-30:]))

    if progress_cb:
        progress_cb(100, f"导出完成: {out_mp4.name}")

    return {
        "mp4_path": str(out_mp4),
        "mp4_url": f"/api/projects/{project.id}/files/exports/{out_mp4.name}",
        "srt_path": str(srt_path) if srt_path else None,
        "srt_url": f"/api/projects/{project.id}/files/exports/{srt_path.name}" if srt_path else None,
        "duration": round(total_v1_dur, 2),
        "resolution": f"{w}x{h}",
    }
