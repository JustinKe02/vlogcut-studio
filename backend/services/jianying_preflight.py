"""Check the exact visible sequence before submitting a Jianying draft job."""
from pathlib import Path

from models import ExportJianyingRequest, ProjectState
from services.export_check import render_tracks
from services.jianying_export import draft_compatibility
from services.storage import expand_compound_clips, map_subtitles_to_timeline


def check_draft(project: ProjectState, options: ExportJianyingRequest) -> dict:
    visible = render_tracks(project)
    clips = [c for c in expand_compound_clips(visible.clips) if not c.disabled]
    sounds = [a for a in (*visible.bgm_clips, *visible.voiceover_clips) if not a.disabled]
    errors = []
    if not clips:
        errors.append("当前序列没有可用的画面，请添加视频或图片并检查轨道可见性。")
    assets = {asset.id: asset for asset in visible.assets}
    # Recheck sources even when the UI is holding an older offline flag.
    for asset_id in dict.fromkeys(c.asset_id for c in clips):
        asset = assets.get(asset_id)
        if asset:
            asset.source_missing = not Path(asset.source_path).is_file()
        if not asset or asset.source_missing:
            errors.append(f"原片缺失，请重新链接 {asset.name if asset else asset_id}")
    for item in sounds:
        if not Path(item.file_path).is_file():
            errors.append(f"A{item.track_index + 1} 音频缺失，请重新链接 {item.name}")
    if not options.include_subtitles:
        visible.subtitles = []
    warnings = draft_compatibility(visible, options.log_mode == "lut_baked")
    return {
        "clip_count": len(clips), "audio_count": len(sounds),
        "subtitle_count": len(map_subtitles_to_timeline(visible)) if visible.subtitles else 0,
        "warnings": warnings, "errors": list(dict.fromkeys(errors)),
    }
