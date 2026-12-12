"""One set of delivery settings for preflight, FFmpeg and post-render checks."""
from fractions import Fraction
from typing import get_args

from models import CanvasAspect

VIDEO_FORMATS = ("mp4", "mov", "mxf")
VISUAL_FORMATS = (*VIDEO_FORMATS, "gif")
AUDIO_FORMATS = ("mp3", "wav", "flac", "m4a")
RESOLUTIONS = {"480p": 480, "720p": 720, "1080p": 1080, "2k": 1440, "4k": 2160}
ASPECTS = {name: float(a)/float(b) for name in get_args(CanvasAspect) for a,b in [name.split(":")]}


def frame_rate(value):
    for n in (30000, 60000):
        if abs(value - n / 1001) < .001:
            return Fraction(n, 1001)
    return Fraction(value).limit_denominator(1001)


def dimensions(aspect, resolution, project=None):
    """Follow the canvas ratio. Original follows the first visible source's short side, capped at UHD."""
    short = RESOLUTIONS.get(resolution, 1080)
    max_long = 2 * round(short * 8 / 9)
    if resolution == "original" and project is not None:
        from services.storage import expand_compound_clips
        assets = {a.id: a for a in project.assets}
        clips = sorted(expand_compound_clips(project.clips),
                       key=lambda c: (c.track != "V1", c.timeline_start, c.track))
        for clip in clips:
            asset = assets.get(clip.asset_id)
            if not clip.disabled and asset and asset.height and asset.width:
                height = asset.height // 2 if asset.alpha_packed else asset.height
                short = max(16, min(2160, min(asset.width, height) // 2 * 2))
                max_long = min(3840, max(asset.width, height) // 2 * 2)
                break
    ratio = ASPECTS.get(aspect, 16/9)
    stretch = max(ratio, 1/ratio)
    long = max(16, min(max_long, 2*round(short*stretch/2)))
    short = max(16, min(short, 2*round(long/stretch/2)))
    return (short, long) if ratio < 1 else (long, short)


def container(req):
    # Accept the legacy MP4 + ProRes request without ever writing ProRes into MP4.
    return "mov" if req.export_format == "mp4" and req.codec == "prores" else req.export_format


def video_codec(req):
    if req.export_format == "mxf":
        return "dnxhr"
    if req.codec == "auto":
        return "hevc" if req.bit_depth == 10 else "h264"
    return req.codec


def settings_errors(req, width, height):
    if req.export_format not in VIDEO_FORMATS:
        return []
    errors = []
    codec = video_codec(req)
    if codec == "h264" and req.bit_depth == 10:
        errors.append("H.264 导出仅支持 8-bit，10-bit 请选 HEVC、AV1 或 ProRes")
    if codec == "dnxhr":
        if req.export_format != "mxf" or req.codec not in ("dnxhr", "auto"):
            errors.append("MXF 需要选择 DNxHR 编码，其他格式请选择相应的视频编码")
        if req.fps > 60:
            errors.append("MXF 导出请选择不高于 60 fps 的帧率")
        if width < 256 or height < 120:
            errors.append("原始画幅过小，MXF 请至少选择 480P")
    if codec == "av1":
        if min(width, height) < 64:
            errors.append("AV1 输出短边需要至少 64 像素")
        if req.bitrate_mode == "cbr":
            errors.append("AV1 请选择画质模式或可变码率")
        if container(req) != "mp4":
            errors.append("AV1 请选择 MP4 格式")
    if req.audio_codec == "pcm" and container(req) == "mp4":
        errors.append("PCM 无损音频请搭配 MOV 或 MXF")
    if req.bitrate_mode != "quality":
        if codec in ("prores", "dnxhr"):
            errors.append("中间编码的码率由编码规格决定，请取消自定义码率")
        if not req.video_bitrate_kbps:
            errors.append("请填写目标视频码率（100 到 250000 kbps）")
        if req.custom_crf is not None:
            errors.append("固定质量与目标码率不能同时启用")
    return errors


def audio_args(req):
    fmt = req.export_format
    rate = 48000 if fmt == "mxf" else req.audio_sample_rate
    if fmt == "wav" or fmt == "mxf" or (fmt in VIDEO_FORMATS and req.audio_codec == "pcm"):
        args = ["-c:a", "pcm_s16le"]
    elif fmt == "flac":
        args = ["-c:a", "flac", "-compression_level", "5"]
    else:
        args = ["-c:a", "libmp3lame" if fmt == "mp3" else "aac", "-b:a", req.audio_bitrate]
    return [*args, "-ar", str(rate), "-ac", "2"]


def video_args(req, nvenc):
    codec = video_codec(req)
    if codec == "prores":
        return ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le"]
    if codec == "dnxhr":
        ten = req.bit_depth == 10
        return ["-c:v", "dnxhd", "-profile:v", "dnxhr_hqx" if ten else "dnxhr_hq",
                "-pix_fmt", "yuv422p10le" if ten else "yuv422p", "-threads:v", "4"]
    hardware = req.use_hw_accel and nvenc.get(codec + "_nvenc", False) and codec != "av1"
    depth = req.bit_depth == 10
    pix = ("p010le" if hardware else "yuv420p10le") if depth else "yuv420p"
    if hardware:
        args = ["-c:v", codec + "_nvenc", "-preset", "p4"]
        if depth:
            args += ["-profile:v", "main10"]
    elif codec == "av1":
        args = ["-c:v", "libsvtav1", "-preset", "9", "-svtav1-params", "lp=4"]
    else:
        args = ["-c:v", "libx265" if codec == "hevc" else "libx264", "-preset", "medium"]
    args += ["-pix_fmt", pix]
    if codec == "hevc":
        args += ["-tag:v", "hvc1"]

    if req.bitrate_mode == "quality":
        presets = {"high": 17, "medium": 21, "low": 26}
        quality = req.custom_crf or (presets[req.quality] + (8 if codec == "av1" else 0))
        if hardware:
            return args + ["-rc", "vbr", "-b:v", "0", "-cq", str(quality)]
        return args + ["-crf", str(quality)]

    kbps = req.video_bitrate_kbps
    cbr = req.bitrate_mode == "cbr"
    if hardware:
        args += ["-rc", "cbr" if cbr else "vbr"]
    args += ["-b:v", f"{kbps}k"]
    if codec == "av1":
        return args
    args += ["-maxrate", f"{kbps if cbr else 2 * kbps}k", "-bufsize", f"{2 * kbps}k"]
    if cbr:
        args += ["-minrate", f"{kbps}k"]
        if not hardware:
            args += (["-x264-params", "nal-hrd=cbr:force-cfr=1"] if codec == "h264"
                     else ["-x265-params", "strict-cbr=1:hrd=1"])
    return args
