import re
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import pyJianYingDraft as draft

from config import DEFAULT_JIANYING_DRAFT_DIR
from models import ExportJianyingRequest, ProjectState
from services.matting import convert_alpha_packed_to_prores4444
from services.media import render_lut_baked_segment, write_srt_file
from services.storage import (
    clip_effective_duration,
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


def export_to_jianying_draft(
    project: ProjectState,
    req: ExportJianyingRequest,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict:
    """
    Generate an editable Jianying PC draft folder containing:
      - V1 main cut video track (raw 10-bit Log OR 10-bit LUT pre-restored)
      - V2 B-roll overlay track (if present)
      - A1 independent Vocals audio track (with per-clip volume)
      - A2 independent Background/Ambient audio track (with per-clip volume)
      - A3 BGM track (if present)
      - T editable native Jianying Text subtitle track
    """
    recompute_v1_timeline(project.clips)
    active_v1 = [c for c in project.clips if c.track == "V1" and not c.disabled]
    if not active_v1:
        raise ValueError("时间轴上没有有效视频片段可导出到剪映")

    assets_by_id = {a.id: a for a in project.assets}
    pdir = project_dir(project.id)
    baked_dir = pdir / "exports" / "jianying_lut_baked"
    exports_dir = pdir / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)

    root_dir = Path(req.draft_root_dir or DEFAULT_JIANYING_DRAFT_DIR)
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
    script = df.create_draft(draft_name, w, h, fps=fps, maintrack_adsorb=True, allow_replace=True)

    v1_ref = script.append_track(draft.TrackSpec(draft.TrackType.video, "V1_主视频轨"))

    def _v_rank(tr: str) -> int:
        m = re.match(r"^V(\d+)$", tr or "")
        return int(m.group(1)) if m else 2

    active_v_overlays = sorted(
        [c for c in project.clips if c.track != "V1" and not c.disabled],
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

    # Cache VideoMaterial / AudioMaterial by file path to keep draft lightweight
    v_mat_cache: Dict[str, draft.VideoMaterial] = {}
    a_mat_cache: Dict[str, draft.AudioMaterial] = {}

    def get_v_mat(path: str) -> draft.VideoMaterial:
        if path not in v_mat_cache:
            v_mat_cache[path] = draft.VideoMaterial(path)
        return v_mat_cache[path]

    def get_a_mat(path: str) -> draft.AudioMaterial:
        if path not in a_mat_cache:
            a_mat_cache[path] = draft.AudioMaterial(path)
        return a_mat_cache[path]

    total_v1 = len(active_v1)
    cursor_sec = 0.0
    prev_v_seg: Optional[draft.VideoSegment] = None
    tr_map = {
        "fade": draft.TransitionType.叠化,
        "fadeblack": draft.TransitionType.闪黑,
        "wipeleft": draft.TransitionType.向左擦除,
        "slideright": draft.TransitionType.横向滑动,
    }

    for idx, clip in enumerate(active_v1):
        asset = assets_by_id.get(clip.asset_id)
        if not asset:
            continue
        s = max(0.0, clip.source_start)
        e = min(asset.duration, clip.source_end) if asset.duration > 0 else clip.source_end
        src_dur = e - s
        if src_dur < 0.05:
            continue

        target_dur = clip_effective_duration(clip)
        spd = max(0.25, min(8.0, src_dur / max(0.05, target_dur)))

        if progress_cb:
            pct = 10.0 + (idx / max(1, total_v1)) * 68.0
            mode_txt = "10-bit LUT 渲染" if req.log_mode == "lut_baked" else "写入剪映时间轴"
            progress_cb(pct, f"处理主轨片段 {idx + 1}/{total_v1} ({mode_txt})...")

        # Decide video material (raw Log vs 10-bit LUT pre-rendered segment)
        needs_bake = (
            req.log_mode == "lut_baked"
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
            v_mat = get_v_mat(str(seg_file))
            v_src_range = draft.trange_seconds(0.0, duration=src_dur)
        else:
            v_mat = get_v_mat(asset.source_path)
            v_src_range = draft.trange_seconds(s, duration=src_dur)

        target_range = draft.trange_seconds(cursor_sec, duration=target_dur)

        # Determine audio routing: if asset has separated stems, mute video track and populate A1 + A2!
        clip_has_stems = bool(
            a1_ref is not None
            and a2_ref is not None
            and asset.vocals_wav_path
            and asset.background_wav_path
            and Path(asset.vocals_wav_path).exists()
            and Path(asset.background_wav_path).exists()
        )
        mute_speed = clip.audio.mute_on_speedup and spd >= 1.5

        if mute_speed or clip_has_stems:
            vid_vol = 0.0
        else:
            vid_vol = max(0.0, min(2.0, clip.audio.vocals_volume))

        clip_settings = draft.ClipSettings(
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
            speed=spd,
            volume=vid_vol,
            clip_settings=clip_settings,
        )
        # Apply Jianying seam transition on previous V1 segment when configured
        if prev_v_seg is not None and clip.transition_in and clip.transition_in.type in tr_map:
            try:
                prev_v_seg.add_transition(
                    tr_map[clip.transition_in.type],
                    duration=f"{clip.transition_in.duration:.2f}s",
                )
            except Exception:
                pass
        script.add_segment(v_seg, track=v1_ref)
        prev_v_seg = v_seg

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
                speed=spd,
                volume=max(0.0, min(2.0, v_vol)),
            )
            bg_seg = draft.AudioSegment(
                get_a_mat(asset.background_wav_path),  # type: ignore[arg-type]
                target_range,
                source_timerange=a_src_range,
                speed=spd,
                volume=max(0.0, min(2.0, b_vol)),
            )
            script.add_segment(voc_seg, track=a1_ref)
            script.add_segment(bg_seg, track=a2_ref)

        cursor_sec += target_dur

    # V2..V8 Overlay Video Tracks
    for bclip in active_v_overlays:
        target_v_ref = overlay_v_refs.get(bclip.track)
        if target_v_ref is None:
            continue
        b_asset = assets_by_id.get(bclip.asset_id)
        if not b_asset:
            continue
        bs = max(0.0, bclip.source_start)
        be = min(b_asset.duration, bclip.source_end) if b_asset.duration > 0 else bclip.source_end
        if be - bs < 0.05:
            continue
        bdur = clip_effective_duration(bclip)
        bspd = max(0.25, min(8.0, (be - bs) / max(0.05, bdur)))
        b_src_path = b_asset.source_path
        if getattr(b_asset, "alpha_packed", False):
            mov_out = baked_dir / f"{draft_name}_v_alpha_{bclip.id}.mov"
            convert_alpha_packed_to_prores4444(Path(b_asset.source_path), mov_out)
            b_src_path = str(mov_out)
        b_seg = draft.VideoSegment(
            get_v_mat(b_src_path),
            draft.trange_seconds(max(0.0, bclip.timeline_start), duration=bdur),
            source_timerange=draft.trange_seconds(bs, duration=be - bs),
            speed=bspd,
            volume=0.0,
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

    # Independent Multi-Track Audio Clips (BGM / SFX / Extracted / Voiceover on A1..A8)
    for bgm in project.bgm_clips:
        if getattr(bgm, "disabled", False) or not Path(bgm.file_path).exists():
            continue
        ai = int(getattr(bgm, "track_index", 0) or 0)
        t_ref_a = ind_audio_refs.get(ai)
        if t_ref_a is None:
            continue
        ms = max(0.0, bgm.source_start)
        me = bgm.source_end if bgm.source_end > ms else bgm.duration
        mdur = min(max(0.1, me - ms), max(0.5, cursor_sec - bgm.timeline_start))
        if mdur < 0.1:
            continue
        m_seg = draft.AudioSegment(
            get_a_mat(bgm.file_path),
            draft.trange_seconds(max(0.0, bgm.timeline_start), duration=mdur),
            source_timerange=draft.trange_seconds(ms, duration=mdur),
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
        ve = float(getattr(vo, "source_end", 0.0) or 0.0)
        vdur = max(0.1, (ve - vs) if ve > vs + 0.05 else vo.duration)
        vo_seg = draft.AudioSegment(
            get_a_mat(vo.file_path),
            draft.trange_seconds(max(0.0, vo.timeline_start), duration=vdur),
            source_timerange=draft.trange_seconds(vs, duration=vdur),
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
        # Convert pos_y [0..1] (top..bottom) into Jianying normalized transform_y [-1..1] (bottom..top)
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
        progress_cb(94, "正在保存剪映草稿工程文件...")

    script.save()
    draft_path = root_dir / draft_name

    srt_copy: Optional[Path] = None
    if req.export_srt_copy and mapped_subs:
        srt_copy = write_srt_file(mapped_subs, exports_dir / f"{draft_name}.srt")

    if progress_cb:
        progress_cb(100, f"剪映草稿「{draft_name}」导出成功！请打开剪映电脑版查看")

    return {
        "draft_name": draft_name,
        "draft_dir": str(draft_path),
        "log_mode": req.log_mode,
        "clip_count": len(active_v1),
        "has_separated_stems": has_any_stems,
        "subtitle_count": len(mapped_subs),
        "srt_path": str(srt_copy) if srt_copy else None,
        "duration": round(cursor_sec, 2),
    }
