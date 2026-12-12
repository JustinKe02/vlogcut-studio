"""Inspect the same sequence, tracks and files used by direct rendering. No writes."""
import os
import re
import shutil
from datetime import datetime
from pathlib import Path

from services.publish_check import estimate_bytes, invalid_stream
from services.export_settings import AUDIO_FORMATS, VISUAL_FORMATS, VIDEO_FORMATS, container, dimensions, settings_errors, video_codec
from models import ExportMp4Request, ProjectState
from services.storage import (
    clip_effective_duration, expand_compound_clips, map_subtitles_to_timeline, non_video_duration,
    project_dir, recompute_v1_timeline,
)


def audible(p: ProjectState, key: str) -> bool:
    return not (p.track_muted.get(key) or p.track_hidden.get(key) or
                (any(p.track_solo.values()) and not p.track_solo.get(key)))


def render_tracks(p: ProjectState) -> ProjectState:
    """Exclude hidden content before any media is opened. Never change the saved timeline."""
    hidden = {k for k, v in p.track_hidden.items() if v}
    hidden.update(k for k, v in p.track_muted.items() if v and re.fullmatch(r"T\d*", k))
    if p.track_muted.get("V2"):
        hidden.add("V2")
    if p.track_muted.get("OV"):
        hidden.add("OV")
    updates = {
        "clips": [c for c in p.clips if c.track not in hidden],
        "bgm_clips": [b for b in p.bgm_clips if audible(p, f"A{b.track_index+1}")],
        "voiceover_clips": [b for b in p.voiceover_clips if audible(p, f"A{b.track_index+1}")],
        "subtitles": [s for s in p.subtitles if "T" not in hidden and f"T{s.track_index+1}" not in hidden],
    }
    for track, field in (("ADJ", "adjustment_clips"), ("FX", "effect_clips"),
                         ("STK", "sticker_clips"), ("OV", "text_overlays")):
        if track in hidden:
            updates[field] = []
    return p.model_copy(update=updates, deep=True)


def extra_duration(p: ProjectState, req: ExportMp4Request = None) -> float:
    return non_video_duration(
        p,
        audio_only=bool(req and req.export_format in AUDIO_FORMATS),
        subtitles=(not req or req.burn_subtitles) and p.subtitle_style.enabled and not p.track_muted.get("T"),
    )


def output_path(p: ProjectState, req: ExportMp4Request) -> Path:
    folder = Path(req.output_dir.strip()) if (req.output_dir or "").strip() else project_dir(p.id) / "exports"
    name = req.filename or f"{p.name}_{datetime.now():%Y%m%d_%H%M%S}"
    stem = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", re.sub(r"\.(mp4|mov|mxf|mp3|wav|flac|m4a|gif)$", "", name, flags=re.I))
    stem = stem.strip(" .") or "Vlog"
    if re.match(r"^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\.|$)", stem, re.I):
        stem = "_" + stem
    ext = container(req)
    return folder / f"{stem}.{ext}"


def available_path(path: Path) -> Path:
    result = path
    version = 2
    while result.exists() or result.is_symlink():
        result = path.with_name(f"{path.stem} ({version}){path.suffix}")
        version += 1
    return result


def batch_targets(project: ProjectState, options: ExportMp4Request, sequence_ids=None):
    """Resolve the same output labels, order and filenames for preflight and rendering."""
    names = {seq.id: seq.name for seq in project.sequences}
    names[project.active_sequence_id] = project.active_sequence_name or project.name
    for sid in dict.fromkeys(sequence_ids or names):
        if sid not in names:
            raise ValueError(f"找不到指定时间线 {sid}")
        prefix = options.filename or project.name
        stem = re.sub(r"\.(mp4|mov|mxf|mp3|wav|flac|m4a|gif)$", "", prefix, flags=re.I)
        yield sid, names[sid], options.model_copy(update={
            "sequence_id": sid, "filename": f"{stem}_{names[sid]}",
        })


def inspect_export(project: ProjectState, req: ExportMp4Request) -> dict:
    # Only the resolved timeline is needed by the renderer. Avoid copying all
    # other versions for every row of a multi-version preflight.
    p = render_tracks(project.for_sequence(req.sequence_id).model_copy(update={"sequences": []}))
    errors, warnings = [], []
    target = output_path(p, req)
    free = None
    try:
        parent = target.parent
        while not parent.exists() and parent.parent != parent:
            parent = parent.parent
        if not parent.is_dir() or not os.access(parent, os.W_OK):
            errors.append("输出目录不可写，请另选目录")
        else:
            free = shutil.disk_usage(parent).free
        if target.exists():
            warnings.append(f"已保留同名文件，新成片将另存为 {available_path(target).name}")
        if req.export_srt and target.with_suffix(".srt").exists():
            warnings.append("同名 SRT 将保留，新字幕自动改名")
    except OSError:
        errors.append("无法读取输出磁盘，请检查路径和权限")
    clips = expand_compound_clips(p.clips)
    recompute_v1_timeline(clips, p.magnet_enabled)
    assets = {a.id: a for a in p.assets}
    tracks = set()
    video_end = 0.0
    for c in clips:
        if c.disabled:
            continue
        if c.mask.type in ("pen", "text") and req.export_format in VISUAL_FORMATS:
            from services.pen_mask import text_glyph, validate_pen
            try:
                if c.mask.type == "text":
                    text_glyph(c.mask.text, c.mask.text_font, c.mask.text_bold)
                else:
                    validate_pen(c.mask)
            except ValueError as exc:
                errors.append(f"{c.track} {exc}")
        tracks.add(c.track)
        video_end = max(video_end, c.timeline_start + clip_effective_duration(c))
        a = assets.get(c.asset_id)
        if not a or not Path(a.source_path).is_file():
            errors.append(f"{c.track} 原片缺失，请重连 {a.name if a else c.asset_id}")
        elif a.media_type == "video" and invalid_stream(a.source_path, "video"):
            warnings.append(f"{c.track} 无法读取视频头，请先检查原片 {a.name}")
        elif c.audio.mode != "original" and a.has_audio and audible(p, "V1_AUDIO" if c.track == "V1" else c.track):
            if not all(v and Path(v).is_file() for v in (a.vocals_wav_path, a.background_wav_path)):
                warnings.append(f"{a.name} 缺少分离音轨，将使用原声")
    for b in (*p.bgm_clips, *p.voiceover_clips):
        if not b.disabled:
            tracks.add(f"A{b.track_index+1}")
            if not Path(b.file_path).is_file():
                errors.append(f"音频缺失 {b.name}")
            elif invalid_stream(b.file_path, "audio"):
                warnings.append(f"未识别到音频流，请检查 {b.name}")
    for st in p.sticker_clips:
        if not st.disabled and st.kind == "image" and not Path(st.file_path or "").is_file():
            errors.append(f"贴纸文件缺失 {st.name}")
    for key, items in (("标题", p.text_overlays), ("贴纸", p.sticker_clips), ("特效", p.effect_clips),
                       ("调节", p.adjustment_clips)):
        if any(not getattr(x, "disabled", False) for x in items):
            tracks.add(key)
    sub_count = 0
    if req.export_srt or (req.burn_subtitles and p.subtitle_style.enabled and req.export_format in VISUAL_FORMATS):
        for sub in map_subtitles_to_timeline(p):
            if req.range_start is not None and sub["end"] <= req.range_start:
                continue
            if req.range_end is not None and sub["start"] >= req.range_end:
                continue
            sub_count += 1
            tracks.add(f"T{sub['track_index'] + 1}")
    length = total = max(video_end, extra_duration(p, req))
    if (req.range_start is None) != (req.range_end is None):
        errors.append("区间导出必须同时指定入点和出点")
    if length <= 0:
        errors.append("没有可输出的视频或声音，请检查轨道开关")
    if length > video_end + 0.04 and req.export_format in VISUAL_FORMATS:
        warnings.append(f"尾部有 {length-video_end:.2f} 秒没有视频，将补黑底保留声音或包装")
    if req.range_start is not None and req.range_end is not None:
        if req.range_start < 0 or req.range_start >= length or req.range_end <= req.range_start:
            errors.append("入出点不在可导出时段内")
        if req.range_end > length + .04:
            warnings.append("出点超过当前序列，将截到有效末尾")
        length = max(0.0, min(length, req.range_end) - req.range_start)
    width, height = dimensions(p.aspect_ratio, req.resolution, p)
    errors.extend(settings_errors(req, width, height))
    if free is not None and free < 64 * 1024 * 1024:
        errors.append("输出磁盘可用空间不足 64 MB")
    estimated, temp = estimate_bytes(p, req, length, total, sub_count, clips)
    scratch = project_dir(p.id)
    same_volume = target.absolute().anchor.lower() == scratch.absolute().anchor.lower()
    if free is not None and free < estimated + (temp if same_volume else 0) + 64*1024**2:
        if req.export_format == "wav" and free <= estimated:
            errors.append("磁盘不足以保存预计的 WAV 文件，请更换导出目录")
        else:
            warnings.append("预计剩余空间偏紧，建议腾出空间或切换输出目录")
    if temp and not same_volume:
        try:
            if shutil.disk_usage(scratch).free < temp + 64*1024**2:
                warnings.append("工程盘空间偏紧，渲染临时文件仍会写入工程目录")
        except OSError:
            warnings.append("无法读取工程盘可用空间")
    if req.export_format in VISUAL_FORMATS:
        from services.font_check import font_warnings
        warnings.extend(font_warnings(p, burn_subtitles=req.burn_subtitles, range_start=req.range_start, range_end=req.range_end))
    for label, state in (("隐藏", p.track_hidden), ("静音", p.track_muted), ("独听", p.track_solo)):
        keys = [k for k, v in state.items() if v]
        if keys:
            warnings.append(f"{label} {'、'.join(keys)}，导出沿用该设置")
    return {"sequence": p.active_sequence_name, "aspect": p.aspect_ratio, "tracks": sorted(tracks),
            "dimensions": f"{width}×{height}" if req.export_format in VIDEO_FORMATS else None,
            "video_codec": video_codec(req) if req.export_format in VIDEO_FORMATS else None,
            "format": container(req),
            "estimated_bytes": estimated, "temp_bytes": temp, "available_bytes": free,
            "duration": round(length, 3), "free_gb": None if free is None else round(free / 1e9, 2),
            "errors": list(dict.fromkeys(errors)), "warnings": list(dict.fromkeys(warnings))}
