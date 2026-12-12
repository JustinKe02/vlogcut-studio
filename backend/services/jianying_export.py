import json
import re
import shutil
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, Optional, Tuple

import pyJianYingDraft as draft
from PIL import Image, ImageOps

from config import detect_jianying_draft_dir, get_jianying_root_meta_path
from models import ExportJianyingRequest, ProjectState, TimelineClip
from services.color_lut_baker import needs_baked_color_lut
from services.export_check import audible, render_tracks
from services.matting import convert_alpha_packed_to_prores4444
from services.media import render_lut_baked_segment, write_srt_file
from services.storage import (
    audio_source_end,
    clip_effective_duration,
    clip_has_speed_curve,
    expand_compound_clips,
    map_subtitles_to_timeline,
    project_dir,
    recompute_v1_timeline,
)


def _hex_to_rgb_unit(hex_color: str) -> Tuple[float, float, float]:
    h = hex_color.lstrip("#")
    if len(h) != 6:
        return (1.0, 1.0, 1.0)
    return (
        int(h[0:2], 16) / 255.0,
        int(h[2:4], 16) / 255.0,
        int(h[4:6], 16) / 255.0,
    )


def _aspect_to_canvas(aspect_ratio: str) -> Tuple[int, int]:
    if aspect_ratio == "9:16":
        return 1080, 1920
    if aspect_ratio == "4:3":
        return 1440, 1080
    return 1920, 1080


def _build_crop_tuple(clip: TimelineClip) -> Optional[Tuple[float, float, float, float]]:
    crop = getattr(clip.transform, "crop", None)
    if crop is None:
        return None
    l = round(max(0.0, min(0.48, float(getattr(crop, "left", 0.0) or 0.0))), 4)
    t = round(max(0.0, min(0.48, float(getattr(crop, "top", 0.0) or 0.0))), 4)
    r = round(max(0.0, min(0.48, float(getattr(crop, "right", 0.0) or 0.0))), 4)
    b = round(max(0.0, min(0.48, float(getattr(crop, "bottom", 0.0) or 0.0))), 4)
    if l < 0.001 and t < 0.001 and r < 0.001 and b < 0.001:
        return None
    if l + r >= 0.96 or t + b >= 0.96:
        return None
    return (l, t, r, b)


def _make_jy_crop_settings(crop_tuple: Optional[Tuple[float, float, float, float]]) -> Optional[draft.CropSettings]:
    if crop_tuple is None:
        return None
    l, t, r, b = crop_tuple
    return draft.CropSettings(
        upper_left_x=l,
        upper_left_y=t,
        upper_right_x=round(1.0 - r, 4),
        upper_right_y=t,
        lower_left_x=l,
        lower_left_y=round(1.0 - b, 4),
        lower_right_x=round(1.0 - r, 4),
        lower_right_y=round(1.0 - b, 4),
    )


def _build_transition_map() -> Dict[str, object]:
    candidates = {
        "fade": ("叠化",),
        "dissolve": ("叠化",),
        "fadeblack": ("闪黑", "黑场"),
        "fadewhite": ("闪白", "白场"),
        "wipeleft": ("向左擦除", "左擦除"),
        "wiperight": ("向右擦除", "右擦除"),
        "wipeup": ("向上擦除",),
        "wipedown": ("向下擦除",),
        "wipetl": ("向左上",),
        "wipetr": ("向右上",),
        "wipebl": ("向左下",),
        "wipebr": ("向右下",),
        "slideright": ("右移", "向右滑动", "横向滑动"),
        "slideleft": ("左移", "向左滑动", "横向滑动"),
        "slideup": ("上移", "向上"),
        "slidedown": ("下移", "向下"),
        "smoothleft": ("横向滑动", "向左擦除"),
        "smoothright": ("向右擦除",),
        "smoothup": ("向上擦除",),
        "smoothdown": ("向下擦除",),
        "circleopen": ("圆形遮罩", "圆形", "圆圈"),
        "circleclose": ("圆形遮罩_II",),
        "vertopen": ("横向拉幕", "开幕"),
        "horzopen": ("竖向拉幕",),
        "zoomin": ("推近", "拉近", "缩放", "叠化"),
        "pixelize": ("像素", "叠化"),
    }
    res: Dict[str, object] = {}
    for key, names in candidates.items():
        for name in names:
            val = getattr(draft.TransitionType, name, None)
            if val is not None and not getattr(val.value, "is_vip", False):
                res[key] = val
                break
    return res


def _generate_draft_cover(project: ProjectState, active_v1: list, assets_by_id: dict, draft_path: Path) -> Optional[Path]:
    """Create draft_cover.jpg inside exported Jianying draft folder from first active clip thumbnail or photo."""
    cover_out = draft_path / "draft_cover.jpg"
    pdir = project_dir(project.id)
    for clip in active_v1:
        asset = assets_by_id.get(clip.asset_id)
        if not asset:
            continue
        cands = [
            pdir / "thumbs" / f"{asset.id}_preview.jpg",
            pdir / "thumbs" / f"{asset.id}_thumb.jpg",
        ]
        if getattr(asset, "media_type", "video") == "image":
            cands.append(Path(asset.source_path))
        for c in cands:
            if c.exists():
                try:
                    with Image.open(c) as im:
                        im = ImageOps.exif_transpose(im).convert("RGB")
                        im.thumbnail((960, 540), Image.Resampling.LANCZOS)
                        im.save(cover_out, format="JPEG", quality=88)
                    return cover_out
                except Exception:
                    continue
    return None


def _sync_draft_meta_and_register(
    root_dir: Path,
    draft_path: Path,
    draft_name: str,
    duration_sec: float,
    cover_path: Optional[Path],
    register_in_jianying: bool,
) -> bool:
    """
    Update draft_meta_info.json inside the exported folder, and (ONLY when exporting into
    the user's real Jianying draft folder with register_in_jianying=True) safely prepend
    the draft into Jianying Pro's root_meta_info.json so it appears immediately in Jianying Home!
    """
    now_us = int(time.time() * 1_000_000)
    dur_us = int(max(0.0, duration_sec) * 1_000_000)
    root_fwd = str(root_dir).replace("\\", "/").rstrip("/")
    fold_fwd = f"{root_fwd}/{draft_name}"
    cover_str = f"{fold_fwd}\\draft_cover.jpg" if cover_path and cover_path.exists() else ""
    json_str = f"{fold_fwd}\\draft_content.json"

    draft_id = str(uuid.uuid4()).upper()
    meta_file = draft_path / "draft_meta_info.json"
    if meta_file.exists():
        try:
            dm = json.loads(meta_file.read_text(encoding="utf-8", errors="ignore"))
            if dm.get("draft_id"):
                draft_id = str(dm["draft_id"])
            else:
                dm["draft_id"] = draft_id
            dm["draft_name"] = draft_name
            dm["draft_fold_path"] = fold_fwd
            dm["draft_root_path"] = root_fwd
            dm["tm_duration"] = dur_us
            dm["tm_draft_create"] = now_us
            dm["tm_draft_modified"] = now_us
            if cover_str:
                dm["draft_cover"] = "draft_cover.jpg"
            meta_file.write_text(json.dumps(dm, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    if not register_in_jianying:
        return False

    # Double safety gate: NEVER mutate Jianying's global root_meta_info.json unless root_dir matches real Jianying draft dir!
    real_jy_dir = Path(detect_jianying_draft_dir()).resolve()
    try:
        if root_dir.resolve() != real_jy_dir:
            return False
    except Exception:
        return False

    root_meta_path = get_jianying_root_meta_path()
    if root_meta_path is None or not root_meta_path.exists():
        return False

    try:
        # One-time safety backup before first modification
        bak = root_meta_path.with_name("root_meta_info.json.vlogcut_bak")
        if not bak.exists():
            shutil.copy2(root_meta_path, bak)

        raw = json.loads(root_meta_path.read_text(encoding="utf-8", errors="ignore"))
        store = raw.get("all_draft_store")
        if not isinstance(store, list):
            store = []

        # Remove any prior entry with the exact same draft_fold_path
        store = [
            item
            for item in store
            if str(item.get("draft_fold_path", "")).replace("\\", "/").lower() != fold_fwd.lower()
        ]

        entry = {
            "cloud_draft_cover": False,
            "cloud_draft_sync": False,
            "draft_cloud_last_action_download": False,
            "draft_cloud_purchase_info": "",
            "draft_cloud_template_id": "",
            "draft_cloud_tutorial_info": "",
            "draft_cloud_videocut_purchase_info": "",
            "draft_cover": cover_str,
            "draft_fold_path": fold_fwd,
            "draft_id": draft_id,
            "draft_is_ai_shorts": False,
            "draft_is_cloud_temp_draft": False,
            "draft_is_infinite_canvas_draft": False,
            "draft_is_invisible": False,
            "draft_is_pippit_draft": False,
            "draft_is_web_article_video": False,
            "draft_json_file": json_str,
            "draft_name": draft_name,
            "draft_new_version": "",
            "draft_root_path": root_fwd,
            "draft_timeline_materials_size": 0,
            "draft_type": "",
            "draft_web_article_video_enter_from": "",
            "pippit_avatar_url": "",
            "pippit_extra_info": "",
            "pippit_id": "",
            "pippit_user_name": "",
            "streaming_edit_draft_ready": True,
            "tm_draft_create": now_us,
            "tm_draft_modified": now_us,
            "tm_draft_removed": 0,
            "tm_duration": dur_us,
        }
        store.insert(0, entry)
        raw["all_draft_store"] = store
        raw["draft_ids"] = int(raw.get("draft_ids", len(store)) or 0) + 1

        tmp_path = root_meta_path.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(root_meta_path)
        return True
    except Exception:
        return False


def draft_compatibility(project: ProjectState, bake_color: bool) -> list[str]:
    """Predict conversion losses from the current sequence without opening media or changing the draft."""
    visible = render_tracks(project)
    clips = expand_compound_clips(visible.clips)
    subs = map_subtitles_to_timeline(visible) if visible.subtitles else []
    return _draft_warnings(visible, clips, bake_color, subs)


def _draft_warnings(project, expanded_clips, bake_color, mapped_subs):
    """Use the same filtered inputs for preflight and actual handoff."""
    warnings = []
    clips = [c for c in expanded_clips if not c.disabled]
    assets = {a.id: a for a in project.assets}

    def note(count, detail):
        if count:
            warnings.append(f"{count} {detail}")

    note(sum(c.asset_id not in assets or assets[c.asset_id].source_missing for c in clips),
         "段素材缺失或标记为离线，原片不可读时会跳过，请先重新关联。")
    note(sum(clip_has_speed_curve(c) for c in clips),
         "段曲线变速将改为等时长的平均速度，请在剪映核对动作和节拍。")
    note(sum(not c.disabled for c in project.adjustment_clips),
         "个调节层无法转换，色彩预还原也不含调节层。请重新调色或直接导出 MP4。")
    note(sum(not c.disabled for c in project.effect_clips), "段特效轨效果需在剪映重新添加。")
    note(sum(not c.disabled for c in project.sticker_clips), "个贴纸无法转换，请在剪映补加。")
    note(sum(bool(c.keyframes) for c in clips), "段关键帧动画将变为静态变换，请重建运动轨迹。")
    note(sum(c.mask.type != "none" for c in clips), "段蒙版无法转换，请重新遮挡并检查画面是否露出隐私。")
    note(sum(c.chroma_key.enabled or c.transform.blend_mode != "normal" for c in clips),
         "段色度抠像或混合模式需在剪映重新设置。")
    note(sum(c.transform.fit_mode != "contain" for c in clips),
         "段填充裁切或模糊背景设置不会传递，请核对画幅和画面边缘。")
    note(sum(c.animation.in_type != "none" or c.animation.out_type != "none" or c.optical_flow for c in clips),
         "段出入场动画或光流补帧设置不会传递，请重新设置。")

    bakeable = unbaked = 0
    sounds = []
    for clip in clips:
        asset = assets.get(clip.asset_id)
        color = clip.color
        # Match the video branches below. A packed alpha overlay is converted
        # to ProRes instead of going through render_lut_baked_segment.
        if (needs_baked_color_lut(color) or color.video_denoise > .02 or color.sharpness * 1.4 > .05
                or max(color.vignette, color.beauty_smooth, color.beauty_whiten, color.beauty_rosy) > .02):
            if (color.lut_enabled and color.lut_id and asset and asset.media_type != "image"
                    and not (clip.track != "V1" and asset.alpha_packed)):
                bakeable += 1
            else:
                unbaked += 1
        if asset and (asset.media_type == "image" or not asset.has_audio):
            continue
        if clip.track != "V1" and (clip.sync_master_id or not clip.overlay_audio_enabled):
            continue
        duration = clip_effective_duration(clip)
        if duration and clip.audio.mute_on_speedup and (clip.source_end - clip.source_start) / duration >= 1.5:
            continue
        sounds.append(clip)
    if not bake_color:
        note(bakeable, "段视频的 LUT 与片段调色不会随原片传递，可切换到「色彩预还原」保留画面效果。")
    note(unbaked, "段调色或画质处理无法带入。图片、透明叠加素材和未启用 LUT 的片段需在剪映重做。")

    def describe(flags, items):
        return "、".join(f"{label} {count} 段" for label, check in flags
                         if (count := sum(bool(check(item)) for item in items)))

    voice = describe([
        ("音高", lambda a: a.pitch_semitones), ("齿音抑制", lambda a: a.deess_strength),
        ("变声", lambda a: a.voice_fx != "none"), ("降噪", lambda a: a.denoise_enabled),
        ("风噪消减", lambda a: a.wind_reduction), ("人声增强", lambda a: a.voice_enhance),
        ("声音淡入淡出", lambda a: a.fade_in or a.fade_out),
        ("提前入声或延后出声", lambda a: a.audio_lead_in or a.audio_trail_out),
    ], [c.audio for c in sounds])
    if voice:
        warnings.append(f"{voice}，草稿不保留这些声音处理。可另导出 WAV 替换剪映原声，避免叠音。")
    independent = [a for a in project.bgm_clips + project.voiceover_clips if not a.disabled]
    mix = describe([
        ("音量关键帧", lambda a: a.volume_keyframes), ("均衡效果", lambda a: a.eq_preset != "none"),
        ("淡入淡出", lambda a: a.fade_in or a.fade_out),
        ("配乐循环", lambda a: getattr(a, "loop", False)),
        ("人声避让", lambda a: getattr(a, "kind", "") == "bgm" and a.ducking_enabled),
    ], independent)
    if mix:
        warnings.append(f"独立音轨的{mix}，请在剪映重新设置。")
    tracks = {"V1_AUDIO" if c.track == "V1" else c.track for c in sounds}
    tracks.update(f"A{a.track_index + 1}" for a in independent)
    if any(not audible(project, track) for track in tracks):
        warnings.append("视频内嵌音频的静音或独听状态可能不同，请检查剪映中是否出现多余声音。")
    if tracks and (project.normalize_loudness or project.master_volume != 1 or any(
            project.track_volumes.get(t, 1) != 1 or project.track_pans.get(t, 0) != 0 for t in tracks)):
        warnings.append("调音台音量、声像与成片响度统一设置不写入草稿，请在剪映复核最终混音。")
    note(sum(bool(t.text.strip()) for t in project.text_overlays),
         "个标题或角标仅转为基础可编辑文字，请复核样式、位置和跟踪动画。")
    if mapped_subs and (project.subtitle_style.animation != "none" or project.subtitle_track_styles or any(
            s.get("style_override") or s.get("secondary_text") for s in mapped_subs)):
        warnings.append("导入字幕时保留可编辑文字，分轨样式、逐词高亮和双语排版请在剪映复核。")
    return warnings


def export_to_jianying_draft(
    project: ProjectState,
    req: ExportJianyingRequest,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict:
    """
    Generate an editable Jianying PC draft folder containing:
      - V1 main cut video & photo track (native CropSettings, speed, transitions, raw Log OR 10-bit LUT pre-restored)
      - V2..V8 overlay video & photo tracks (with native CropSettings & optional overlay audio)
      - A1 independent Vocals audio track & A2 independent Background/Ambient audio track
      - A1..A8 independent BGM / SFX / Voiceover tracks (with speed)
      - T1..Tn editable native Jianying Text subtitle tracks + Title badges
      - Auto-generated draft_cover.jpg & safe registration into Jianying Pro draft index
    """
    project = render_tracks(project)
    magnet_enabled = getattr(project, "magnet_enabled", True)
    expanded_clips = expand_compound_clips(project.clips)
    recompute_v1_timeline(expanded_clips, magnet_enabled)
    active_v1 = sorted((c for c in expanded_clips if c.track == "V1" and not c.disabled),
                       key=lambda c: c.timeline_start)
    has_any_v_overlay = any(c.track != "V1" and not c.disabled for c in expanded_clips)
    if not active_v1 and not has_any_v_overlay:
        raise ValueError("时间轴上没有有效视频或图片片段可导出到剪映")

    assets_by_id = {a.id: a for a in project.assets}
    pdir = project_dir(project.id)
    baked_dir = pdir / "exports" / "jianying_lut_baked"
    exports_dir = pdir / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)

    root_dir = Path(req.draft_root_dir or detect_jianying_draft_dir())
    root_dir.mkdir(parents=True, exist_ok=True)

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    raw_name = req.draft_name or project.name or "VlogCut草稿"
    safe_draft_name = re.sub(r'[\\/:*?"<>|]+', "_", raw_name).strip() or "VlogCut草稿"
    draft_name = f"{safe_draft_name}_{ts}"

    w, h = _aspect_to_canvas(project.aspect_ratio)
    fps = int(round(project.fps or 30))

    if progress_cb:
        progress_cb(5, f"正在初始化剪映草稿「{draft_name}」({w}×{h})...")

    df = draft.DraftFolder(str(root_dir))
    script = df.create_draft(draft_name, w, h, fps=fps, maintrack_adsorb=magnet_enabled, allow_replace=True)

    v1_ref = script.append_track(draft.TrackSpec(draft.TrackType.video, "V1_主视频轨"))

    def _v_rank(tr: str) -> int:
        m = re.match(r"^V(\d+)$", tr or "")
        return int(m.group(1)) if m else 2

    active_v_overlays = sorted(
        [c for c in expanded_clips if c.track != "V1" and not c.disabled],
        key=lambda c: (_v_rank(c.track), c.timeline_start),
    )
    overlay_v_refs: Dict[str, object] = {}
    for tr_name in sorted({c.track for c in active_v_overlays}, key=_v_rank):
        overlay_v_refs[tr_name] = script.append_track(
            draft.TrackSpec(draft.TrackType.video, f"{tr_name}_叠加视频轨")
        )

    has_any_stems = any(
        a.vocals_wav_path
        and a.background_wav_path
        and Path(a.vocals_wav_path).exists()
        and Path(a.background_wav_path).exists()
        for a in project.assets
    )

    a1_ref = (
        script.append_track(draft.TrackSpec(draft.TrackType.audio, "A_主轨人声"))
        if has_any_stems
        else None
    )
    a2_ref = (
        script.append_track(draft.TrackSpec(draft.TrackType.audio, "A_主轨背景音"))
        if has_any_stems
        else None
    )

    ind_audio_indices = sorted(
        {
            int(getattr(b, "track_index", 0) or 0)
            for b in project.bgm_clips
            if not getattr(b, "disabled", False)
        }
        | {
            int(getattr(v, "track_index", 1) or 0)
            for v in project.voiceover_clips
            if not getattr(v, "disabled", False)
        }
    )
    ind_audio_refs: Dict[int, object] = {}
    for ai in ind_audio_indices:
        ind_audio_refs[ai] = script.append_track(
            draft.TrackSpec(draft.TrackType.audio, f"A{ai + 1}_独立音频轨")
        )

    mapped_subs = map_subtitles_to_timeline(project) if req.include_subtitles else []
    warnings = _draft_warnings(project, expanded_clips, req.log_mode == "lut_baked", mapped_subs)
    sub_track_indices = sorted({int(s.get("track_index", 0) or 0) for s in mapped_subs})
    sub_track_refs: Dict[int, object] = {}
    for ti in sub_track_indices:
        t_name = f"T{ti + 1}_Vlog字幕轨" if ti == 0 else f"T{ti + 1}_独立字幕轨"
        sub_track_refs[ti] = script.append_track(draft.TrackSpec(draft.TrackType.text, t_name))
    t2_ref = (
        script.append_track(draft.TrackSpec(draft.TrackType.text, "T_标题角标轨"))
        if project.text_overlays
        else None
    )

    # Cache VideoMaterial by (path, crop_tuple) so differently cropped clips get distinct Jianying CropSettings!
    v_mat_cache: Dict[Tuple[str, Optional[Tuple[float, float, float, float]]], draft.VideoMaterial] = {}
    a_mat_cache: Dict[str, draft.AudioMaterial] = {}

    def get_v_mat(path: str, crop_tuple: Optional[Tuple[float, float, float, float]] = None) -> draft.VideoMaterial:
        key = (path, crop_tuple)
        if key not in v_mat_cache:
            crop_obj = _make_jy_crop_settings(crop_tuple)
            if crop_obj is not None:
                v_mat_cache[key] = draft.VideoMaterial(path, crop_settings=crop_obj)
            else:
                v_mat_cache[key] = draft.VideoMaterial(path)
        return v_mat_cache[key]

    def get_a_mat(path: str) -> draft.AudioMaterial:
        if path not in a_mat_cache:
            a_mat_cache[path] = draft.AudioMaterial(path)
        return a_mat_cache[path]

    total_v1 = len(active_v1)
    tr_map = _build_transition_map()
    # The draft API requires disjoint ranges on a single track. Meet in the
    # middle of each xfade and retain the unused halves as source handles.
    starts = [c.timeline_start for c in active_v1]
    ends = [c.timeline_start + clip_effective_duration(c) for c in active_v1]
    overlaps = [0.0] * total_v1
    for idx in range(total_v1 - 1):
        overlap = ends[idx] - starts[idx + 1]
        if overlap > 0:
            overlaps[idx] = overlap
            ends[idx] = starts[idx + 1] = (ends[idx] + starts[idx + 1]) / 2

    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset or not Path(asset.source_path).exists():
            continue
        is_img = getattr(asset, "media_type", "video") == "image"
        crop_tuple = _build_crop_tuple(clip)

        target_dur = ends[idx] - starts[idx]
        if target_dur <= 0:
            continue
        if is_img:
            src_dur = target_dur
            spd = 1.0
            s = 0.0
            e = target_dur
        else:
            spd = (clip.source_end - clip.source_start) / clip_effective_duration(clip)
            s = max(0.0, clip.source_start + (starts[idx] - clip.timeline_start) * spd)
            e = min(clip.source_end, s + target_dur * spd)
            if asset.duration > 0:
                e = min(asset.duration, e)
            src_dur = e - s
            if src_dur <= 0:
                continue

        if progress_cb:
            pct = 10.0 + (idx / max(1, total_v1)) * 68.0
            mode_txt = "静态图片/裁剪" if is_img else ("10-bit LUT 渲染" if req.log_mode == "lut_baked" else "写入剪映时间轴")
            progress_cb(pct, f"处理主轨片段 {idx + 1}/{total_v1} ({mode_txt})...")

        # Decide video material (photo native vs raw Log vs 10-bit LUT pre-rendered segment)
        needs_bake = (
            not is_img
            and req.log_mode == "lut_baked"
            and clip.color.lut_enabled
            and bool(clip.color.lut_id)
        )
        if needs_bake:
            seg_file = baked_dir / f"{draft_name}_seg_{idx:03d}_{clip.id}.mp4"
            render_lut_baked_segment(
                Path(asset.source_path),
                seg_file,
                source_start=s,
                source_end=e,
                color=clip.color,
                use_hw_accel=True,
            )
            v_mat = get_v_mat(str(seg_file), crop_tuple)
            v_src_range = draft.trange_seconds(0.0, duration=src_dur)
        else:
            v_mat = get_v_mat(asset.source_path, crop_tuple)
            v_src_range = draft.trange_seconds(0.0 if is_img else s, duration=src_dur)

        target_range = draft.trange_seconds(starts[idx], end=ends[idx])

        # Determine audio routing: if asset has separated stems, mute video track and populate A1 + A2!
        clip_has_stems = bool(
            not is_img
            and a1_ref is not None
            and a2_ref is not None
            and asset.vocals_wav_path
            and asset.background_wav_path
            and Path(asset.vocals_wav_path).exists()
            and Path(asset.background_wav_path).exists()
        )
        mute_speed = clip.audio.mute_on_speedup and spd >= 1.5

        if is_img or mute_speed or clip_has_stems:
            vid_vol = 0.0
        else:
            vid_vol = max(0.0, min(2.0, clip.audio.vocals_volume))

        clip_settings = draft.ClipSettings(
            alpha=float(getattr(clip.transform, "opacity", 1.0)),
            flip_horizontal=clip.transform.flip_horizontal,
            scale_x=clip.transform.scale,
            scale_y=clip.transform.scale,
            rotation=float(clip.transform.rotation),
            transform_x=clip.transform.pos_x,
            transform_y=clip.transform.pos_y,
        )

        v_seg = draft.VideoSegment(
            v_mat,
            target_range,
            source_timerange=v_src_range,
            volume=vid_vol,
            clip_settings=clip_settings,
        )
        # pyJianYingDraft registers the transition when adding its owner.
        if overlaps[idx] > 0.0001:
            transition_name = active_v1[idx + 1].transition_in.type
            transition = tr_map.get(transition_name)
            if transition is not None:
                v_seg.add_transition(transition, duration=round(overlaps[idx] * 1_000_000))
                if transition_name not in {"fade", "fadeblack", "fadewhite", "wipeleft", "wiperight", "wipeup", "wipedown"}:
                    warnings.append(f"第 {idx + 1} 处转场近似转换为剪映「{transition.name}」，请核对方向和节奏")
            else:
                warnings.append(f"第 {idx + 1} 处转场无法映射，已保留切点")
        script.add_segment(v_seg, track=v1_ref)

        # Populate A1 (Vocals) and A2 (Background) independently!
        if clip_has_stems and not mute_speed:
            v_vol = clip.audio.vocals_volume
            b_vol = clip.audio.background_volume
            if clip.audio.mode == "vocals_only":
                b_vol = 0.0
            elif clip.audio.mode == "background_only":
                v_vol = 0.0

            a_src_range = draft.trange_seconds(s, duration=src_dur)
            voc_seg = draft.AudioSegment(
                get_a_mat(asset.vocals_wav_path),  # type: ignore[arg-type]
                target_range,
                source_timerange=a_src_range,
                volume=max(0.0, min(2.0, v_vol)),
            )
            bg_seg = draft.AudioSegment(
                get_a_mat(asset.background_wav_path),  # type: ignore[arg-type]
                target_range,
                source_timerange=a_src_range,
                volume=max(0.0, min(2.0, b_vol)),
            )
            script.add_segment(voc_seg, track=a1_ref)
            script.add_segment(bg_seg, track=a2_ref)

    # V2..V8 Overlay Video & Photo Tracks (full parity: LUT baking, separated stems, alpha-packed, crop & transforms!)
    ov_stem_refs: Dict[str, Tuple[object, object]] = {}
    for bclip in active_v_overlays:
        target_v_ref = overlay_v_refs.get(bclip.track)
        if target_v_ref is None:
            continue
        b_asset = assets_by_id.get(bclip.asset_id)
        if not b_asset or not Path(b_asset.source_path).exists():
            continue
        b_is_img = getattr(b_asset, "media_type", "video") == "image"
        b_crop = _build_crop_tuple(bclip)
        if b_is_img:
            bdur = clip_effective_duration(bclip)
            bs = 0.0
            b_src_dur = bdur
            bspd = 1.0
        else:
            bs = max(0.0, bclip.source_start)
            be = min(b_asset.duration, bclip.source_end) if b_asset.duration > 0 else bclip.source_end
            if be <= bs:
                continue
            b_src_dur = be - bs
            bdur = clip_effective_duration(bclip)
            bspd = b_src_dur / bdur

        b_start_sec = max(0.0, bclip.timeline_start)
        if bdur <= 0:
            continue
        b_target_range = draft.trange_seconds(b_start_sec, duration=bdur)

        b_src_path = b_asset.source_path
        b_src_range = draft.trange_seconds(0.0 if b_is_img else bs, duration=b_src_dur)
        if not b_is_img and getattr(b_asset, "alpha_packed", False):
            mov_out = baked_dir / f"{draft_name}_v_alpha_{bclip.id}.mov"
            convert_alpha_packed_to_prores4444(Path(b_asset.source_path), mov_out)
            b_src_path = str(mov_out)
        elif (
            not b_is_img
            and req.log_mode == "lut_baked"
            and bclip.color.lut_enabled
            and bool(bclip.color.lut_id)
        ):
            seg_file = baked_dir / f"{draft_name}_ov_{bclip.id}.mp4"
            render_lut_baked_segment(
                Path(b_asset.source_path),
                seg_file,
                source_start=bs,
                source_end=bs + b_src_dur,
                color=bclip.color,
                use_hw_accel=True,
            )
            b_src_path = str(seg_file)
            b_src_range = draft.trange_seconds(0.0, duration=b_src_dur)

        b_mute_speed = bool(getattr(bclip.audio, "mute_on_speedup", True) and bspd >= 1.5)
        want_ov_audio = (
            not b_is_img
            and b_asset.has_audio
            and not b_mute_speed
            and not bclip.sync_master_id
            and bool(getattr(bclip, "overlay_audio_enabled", True))
        )
        b_has_stems = bool(
            want_ov_audio
            and bclip.audio.mode != "original"
            and b_asset.vocals_wav_path
            and b_asset.background_wav_path
            and Path(b_asset.vocals_wav_path).exists()
            and Path(b_asset.background_wav_path).exists()
        )
        ov_vol = 0.0 if (not want_ov_audio or b_has_stems) else max(0.0, min(2.0, bclip.audio.vocals_volume))

        b_seg = draft.VideoSegment(
            get_v_mat(b_src_path, b_crop),
            b_target_range,
            source_timerange=b_src_range,
            speed=bspd,
            volume=ov_vol,
            clip_settings=draft.ClipSettings(
                alpha=bclip.transform.opacity,
                flip_horizontal=bclip.transform.flip_horizontal,
                scale_x=bclip.transform.scale,
                scale_y=bclip.transform.scale,
                rotation=float(bclip.transform.rotation),
                transform_x=bclip.transform.pos_x,
                transform_y=bclip.transform.pos_y,
            ),
        )
        script.add_segment(b_seg, track=target_v_ref)

        if b_has_stems:
            if bclip.track not in ov_stem_refs:
                ov_v_ref = script.append_track(draft.TrackSpec(draft.TrackType.audio, f"{bclip.track}_人声"))
                ov_b_ref = script.append_track(draft.TrackSpec(draft.TrackType.audio, f"{bclip.track}_背景音"))
                ov_stem_refs[bclip.track] = (ov_v_ref, ov_b_ref)
            ov_v_ref, ov_b_ref = ov_stem_refs[bclip.track]
            vv = 0.0 if bclip.audio.mode == "background_only" else bclip.audio.vocals_volume
            bv = 0.0 if bclip.audio.mode == "vocals_only" else bclip.audio.background_volume
            ba_src_range = draft.trange_seconds(bs, duration=b_src_dur)
            script.add_segment(
                draft.AudioSegment(
                    get_a_mat(b_asset.vocals_wav_path),  # type: ignore[arg-type]
                    b_target_range,
                    source_timerange=ba_src_range,
                    speed=bspd,
                    volume=max(0.0, min(2.0, vv)),
                ),
                track=ov_v_ref,
            )
            script.add_segment(
                draft.AudioSegment(
                    get_a_mat(b_asset.background_wav_path),  # type: ignore[arg-type]
                    b_target_range,
                    source_timerange=ba_src_range,
                    speed=bspd,
                    volume=max(0.0, min(2.0, bv)),
                ),
                track=ov_b_ref,
            )

    # Independent Multi-Track Audio Clips (BGM / SFX / Extracted / Voiceover on A1..A8)
    for bgm in project.bgm_clips:
        if getattr(bgm, "disabled", False) or not Path(bgm.file_path).exists():
            continue
        ai = int(getattr(bgm, "track_index", 0) or 0)
        t_ref_a = ind_audio_refs.get(ai)
        if t_ref_a is None:
            continue
        ms = max(0.0, bgm.source_start)
        me = audio_source_end(bgm)
        m_spd = max(0.5, min(3.0, float(getattr(bgm, "speed", 1.0) or 1.0)))
        src_span = me - ms
        mdur = src_span / m_spd
        if mdur <= 0:
            continue
        m_seg = draft.AudioSegment(
            get_a_mat(bgm.file_path),
            draft.trange_seconds(max(0.0, bgm.timeline_start), duration=mdur),
            source_timerange=draft.trange_seconds(ms, duration=min(src_span, mdur * m_spd)),
            speed=m_spd,
            volume=max(0.0, min(1.5, bgm.volume)),
        )
        script.add_segment(m_seg, track=t_ref_a)

    for vo in project.voiceover_clips:
        if getattr(vo, "disabled", False) or not Path(vo.file_path).exists():
            continue
        ai = int(getattr(vo, "track_index", 1) or 0)
        t_ref_a = ind_audio_refs.get(ai)
        if t_ref_a is None:
            continue
        vs = max(0.0, float(getattr(vo, "source_start", 0.0) or 0.0))
        ve = audio_source_end(vo)
        v_spd = max(0.5, min(3.0, float(getattr(vo, "speed", 1.0) or 1.0)))
        v_src = ve - vs
        if v_src <= 0:
            continue
        vdur = v_src / v_spd
        vo_seg = draft.AudioSegment(
            get_a_mat(vo.file_path),
            draft.trange_seconds(max(0.0, vo.timeline_start), duration=vdur),
            source_timerange=draft.trange_seconds(vs, duration=v_src),
            speed=v_spd,
            volume=max(0.0, min(2.0, vo.volume)),
        )
        script.add_segment(vo_seg, track=t_ref_a)

    # T2 Title & Location Badge Overlays
    if t2_ref is not None:
        for ov in project.text_overlays:
            if not ov.text.strip():
                continue
            full_t = ov.text.strip() + (f"\n{ov.subtext.strip()}" if ov.subtext.strip() else "")
            tx = 0.0 if ov.style in ("chapter_title", "center_big") else round(ov.pos_x * 2.0 - 0.85, 3)
            ty = 0.0 if ov.style in ("chapter_title", "center_big") else round(1.0 - 2.0 * ov.pos_y, 3)
            ov_seg = draft.TextSegment(
                full_t,
                draft.trange_seconds(max(0.0, ov.timeline_start), duration=max(0.3, ov.duration)),
                style=draft.TextStyle(
                    size=max(5.0, round(ov.font_size / 4.8, 1)),
                    bold=True,
                    color=_hex_to_rgb_unit(ov.color),
                    align=1 if ov.style in ("chapter_title", "center_big") else 0,
                ),
                background=draft.TextBackground(color="#000000", alpha=0.62, round_radius=0.2),
                clip_settings=draft.ClipSettings(transform_x=tx, transform_y=ty),
            )
            script.add_segment(ov_seg, track=t2_ref)

    # T1..Tn Native Editable Independent Subtitle Tracks
    if sub_track_refs and mapped_subs:
        if progress_cb:
            progress_cb(85, f"正在写入 {len(mapped_subs)} 条可编辑剪映原生字幕...")
        st = project.subtitle_style
        text_color = _hex_to_rgb_unit(st.color)
        border_color = _hex_to_rgb_unit(st.outline_color)
        jy_y = round(1.0 - 2.0 * st.pos_y, 3)
        jy_size = max(5.0, round(st.font_size / 5.5, 1))

        for sub in mapped_subs:
            sdur = max(0.1, sub["end"] - sub["start"])
            ti = int(sub.get("track_index", 0) or 0)
            target_t_ref = sub_track_refs.get(ti)
            if target_t_ref is None:
                continue
            sub_jy_y = round(min(0.85, jy_y + ti * 0.14), 3)
            text_style = draft.TextStyle(
                size=jy_size,
                bold=True,
                color=text_color,
                align=1,
                auto_wrapping=True,
                max_line_width=0.84,
            )
            border = (
                draft.TextBorder(color=border_color, width=min(100.0, st.outline_width * 18.0))
                if st.outline_width > 0.1
                else None
            )
            bg = (
                draft.TextBackground(color="#000000", alpha=0.62, round_radius=0.18)
                if st.bg_enabled
                else None
            )
            t_seg = draft.TextSegment(
                sub["text"],
                draft.trange_seconds(sub["start"], duration=sdur),
                style=text_style,
                border=border,
                background=bg,
                clip_settings=draft.ClipSettings(transform_y=sub_jy_y),
            )
            script.add_segment(t_seg, track=target_t_ref)

    if progress_cb:
        progress_cb(92, "正在保存剪映草稿并生成封面...")

    script.save()
    duration_sec = script.duration / 1_000_000
    draft_path = root_dir / draft_name
    cover_path = _generate_draft_cover(project, active_v1, assets_by_id, draft_path)
    registered = _sync_draft_meta_and_register(
        root_dir=root_dir,
        draft_path=draft_path,
        draft_name=draft_name,
        duration_sec=duration_sec,
        cover_path=cover_path,
        register_in_jianying=bool(getattr(req, "register_in_jianying", True)),
    )

    srt_copy: Optional[Path] = None
    if req.export_srt_copy and mapped_subs:
        srt_copy = write_srt_file(mapped_subs, exports_dir / f"{draft_name}.srt")

    if progress_cb:
        reg_msg = "（已同步注册到剪映草稿箱，重启或打开剪映即可直接精剪！）" if registered else "（草稿已生成，打开剪映即可查看）"
        progress_cb(100, f"剪映草稿「{draft_name}」导出成功！{reg_msg}")

    return {
        "draft_name": draft_name,
        "draft_dir": str(draft_path),
        "log_mode": req.log_mode,
        "clip_count": len(active_v1),
        "has_separated_stems": has_any_stems,
        "subtitle_count": len(mapped_subs),
        "registered_in_jianying": registered,
        "cover_path": str(cover_path) if cover_path else None,
        "srt_path": str(srt_copy) if srt_copy else None,
        "duration": round(duration_sec, 2),
        "warnings": warnings,
    }
