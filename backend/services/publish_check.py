"""Capacity guidance before rendering and local stream checks before publishing."""
from functools import lru_cache
from fractions import Fraction
import json
import math
import os
from pathlib import Path
import subprocess

from config import FFPROBE_BIN


@lru_cache(maxsize=1024)
def _stream_header(path, size, modified_ns, kind):
    if size == 0:
        return False
    import av
    with av.open(path, options={"protocol_whitelist":"file,pipe", "probesize":"2097152"}) as container:
        return any(s.type == kind and (s.type != "video" or s.width and s.height) for s in container.streams)


def invalid_stream(path, kind):
    """Check cached headers. Don't reject media where FFmpeg has a different decoder."""
    try:
        st = Path(path).stat()
        return not _stream_header(str(path), st.st_size, st.st_mtime_ns, kind)
    except (ValueError, RuntimeError, OSError, AttributeError):
        return True


def estimate_bytes(p, req, seconds, total_seconds, subtitle_count, clips):
    """Order-of-magnitude guidance for variable-rate outputs, not a hard quota."""
    if req.export_format == 'wav':
        return math.ceil(seconds * 192000) + 1024, 0
    if req.export_format == 'mp3':
        return math.ceil(seconds * 40000) + 4096, 0
    scale = {'720p': 4/9, '1080p': 1, '4k': 4}[req.resolution]
    scale *= .75 if p.aspect_ratio == '4:3' else 1
    if req.export_format == 'gif':
        size = 640 * 360 * (256/81 if p.aspect_ratio == '9:16' else 1) * 15 * .62 * seconds
    else:
        if req.codec == 'prores':
            mbps = 220 * scale * req.fps / 30
        else:
            crf = req.custom_crf or {'high':17, 'medium':21, 'low':26}[req.quality]
            hevc = req.codec == 'hevc' or (req.codec == 'auto' and req.bit_depth == 10)
            mbps = 16 * scale * (req.fps/30)**.72 * 2**((21-crf)/6) * (.72 if hevc else 1)
        size = (mbps + int(req.audio_bitrate[:-1])/1000) * 125000 * seconds
    # Subtitle alpha stream, vector path masks and overlay PNGs are generated locally.
    temp = 2 * 1024**2 + 250000 * (len(p.text_overlays) + len(p.sticker_clips))
    if req.burn_subtitles and p.subtitle_style.enabled:
        temp += min(seconds * req.fps, subtitle_count * 12) * 90000 * scale
    for c in clips:
        if c.mask.type == 'pen' and not c.disabled:
            end = max((k.time for k in c.mask.keyframes), default=0) if len(c.mask.keyframes) > 1 else 0
            temp += (1 + min(end, total_seconds) * req.fps) * scale * 80000
    return math.ceil(size*1.03), math.ceil(temp)


def verify_file(path: Path, req, expected, width, height):
    """Reject invalid/missing streams before moving a private render to its final name."""
    # Some Windows ffprobe runs return success with stdout cut off at 512 bytes.
    # Keep the report small and retry the read once, never the render itself.
    for attempt in range(2):
        proc = subprocess.run(
            [FFPROBE_BIN, '-v', 'error', '-show_entries',
             'format=duration,size:stream=codec_type,codec_name,width,height,pix_fmt,duration,avg_frame_rate',
             '-of', 'json=compact=1', str(path)], capture_output=True, encoding='utf-8', errors='replace',
            timeout=45, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
        if proc.returncode:
            raise ValueError('成片无法读取，请检查编码设置和磁盘空间')
        try:
            info = json.loads(proc.stdout)
            break
        except json.JSONDecodeError as exc:
            if attempt:
                raise ValueError('无法读取完整的成片校验信息，请重试导出') from exc
    tracks = {s['codec_type']: s for s in info.get('streams', [])}
    video, audio = tracks.get('video'), tracks.get('audio')
    if req.export_format in ('mp4', 'gif') and not video:
        raise ValueError('成片没有有效视频流，请检查导出设置')
    if req.export_format != 'gif' and not audio:
        raise ValueError('成片缺少音轨，请检查音频设置')
    if req.export_format == 'mp4' and (video.get('width'), video.get('height')) != (width, height):
        raise ValueError('实际输出尺寸与目标画幅不符，请检查素材和导出设置')

    def length(data):
        try:
            value = float((data or {}).get('duration', 0))
            return value if math.isfinite(value) and value > 0 else 0
        except (ValueError, TypeError):
            return 0

    vd, ad = length(video), length(audio)
    actual = length(info.get('format')) or max(vd, ad)
    if actual <= 0 or not path.stat().st_size:
        raise ValueError('成片时长无效，请检查入出点和原片')
    try:
        fps = round(float(Fraction(video['avg_frame_rate'])), 3) if video else None
    except (ZeroDivisionError, KeyError, ValueError):
        fps = None
    warnings = []
    if abs(actual - expected) > max(.12, 2/req.fps):
        warnings.append(f'实际时长 {actual:.2f} 秒，预计 {expected:.2f} 秒，请核对成片首尾')
    if vd and ad and abs(vd-ad) > max(.10, 2/req.fps):
        warnings.append(f'音视频流时长相差 {abs(vd-ad):.2f} 秒，请复核结尾声音与画面')
    if req.export_format == 'mp4' and fps and abs(fps - req.fps) > .5:
        warnings.append(f'平均帧率 {fps:g}，与目标 {req.fps} 不一致，请检查变速与转场')
    return {
        'duration': round(actual, 3), 'size_bytes': path.stat().st_size, 'fps': fps,
        'resolution': f"{video['width']}×{video['height']}" if video else None,
        'video': video.get('codec_name') if video else None,
        'pixel_format': video.get('pix_fmt') if video else None,
        'audio': audio.get('codec_name') if audio else None,
        'video_seconds': vd, 'audio_seconds': ad,
    }, warnings
