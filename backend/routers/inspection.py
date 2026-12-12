"""
FastAPI Router & Reusable Pipeline for VlogCut Studio AI Media Inspection.

Coordinates:
- Extended probing, scene segmentation, adaptive keyframe extraction & SQLite SegmentStore (`media/*`)
- Pure NumPy/SciPy technical quality & FFT phase-correlation stability (`inspection/quality_metrics.py`)
- Local offline vision tagging & hybrid semantic search (`vision/*`)
- Duplicate cluster detection, 5-dim highlight scoring, human review & talk-cut candidates (`inspection/*`)
"""
from __future__ import annotations

from collections import Counter
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import numpy as np
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse

from inspection.duplicate_detector import detect_duplicate_segments
from inspection.highlight_scorer import VLOG_MODE_WEIGHTS, score_segments
from inspection.quality_metrics import analyze_segment_quality
from inspection.review_service import (
    apply_segment_review,
    batch_review_segments,
    build_talk_cut_candidates,
)
from inspection_schemas import (
    AdjustSegmentBoundaryRequest,
    BatchReviewRequest,
    DuplicateGroup,
    FrameAnalysis,
    MediaAssetInspectionMeta,
    RescoreRequest,
    RunInspectionRequest,
    SceneSegment,
    ScoreWeights,
    SegmentReviewRequest,
    SegmentSearchRequest,
    sec_to_us,
    us_to_sec,
)
from media.keyframe import extract_adaptive_keyframes
from media.probe import probe_asset_extended
from media.scene_detect import (
    detect_scenes_for_asset,
    merge_two_segments,
    preserve_reviewed_boundaries,
    split_segment_at,
)
from media.segment_store import SegmentStore
from models import MediaAsset, ProjectState
from selection.selection_service import effective_range_us
from services.storage import load_project, now_iso, project_dir
from services.tasks import TaskCancelledError, task_manager
from vision.embedding_index import (
    load_segment_embeddings,
    save_segment_embeddings,
    search_segments_hybrid,
)
from vision.scene_tagger import analyze_and_tag_segments
from vision.deep_caption import caption_key, describe_segments, selected_paths

TAGGING_REVISION = 2

router = APIRouter(prefix="/api/projects/{project_id}/inspection", tags=["inspection"])


def _load_project_or_404(project_id: str) -> ProjectState:
    try:
        return load_project(project_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


def _parse_time_base(time_base: str) -> tuple[float, float]:
    if time_base and "/" in time_base:
        parts = time_base.split("/", 1)
        try:
            num, den = float(parts[0]), float(parts[1])
            if num > 0 and den > 0:
                return num, den
        except (ValueError, TypeError):
            pass
    return 1.0, 1_000_000.0


def _sec_to_pts(sec: float, time_base: str, start_pts: int) -> int:
    num, den = _parse_time_base(time_base)
    return int(start_pts) + int(round(max(0.0, sec) * den / num))


def _build_inspection_summary_payload(
    project: ProjectState,
    store: SegmentStore,
) -> Dict[str, Any]:
    segments = store.list_segments()
    metas = store.list_asset_metas()
    dup_groups = store.list_duplicate_groups()
    emb_map = load_segment_embeddings(project.id)

    keep_count = 0
    maybe_count = 0
    reject_count = 0
    unreviewed_count = 0
    favorite_count = 0
    issues_count = 0
    duplicate_segment_count = 0
    speech_segment_count = 0
    high_score_count = 0
    analyzed_count = 0

    orig_total_us = 0
    keep_total_us = 0
    maybe_total_us = 0
    scores: List[float] = []

    scene_counts: Counter = Counter()
    subject_counts: Counter = Counter()
    issue_counts: Counter = Counter()

    for seg in segments:
        orig_total_us += max(0, int(seg.source_end_us) - int(seg.source_start_us))
        eff_s, eff_e = effective_range_us(seg)
        eff_span = max(0, eff_e - eff_s)

        if seg.review_status == "KEEP":
            keep_count += 1
            keep_total_us += eff_span
        elif seg.review_status == "MAYBE":
            maybe_count += 1
            maybe_total_us += eff_span
        elif seg.review_status == "REJECT":
            reject_count += 1
        else:
            unreviewed_count += 1

        if seg.is_favorite:
            favorite_count += 1
        if seg.quality and seg.quality.issues:
            issues_count += 1
            for iss in seg.quality.issues:
                issue_counts[iss] += 1
        if seg.duplicate_group_id:
            duplicate_segment_count += 1
        if seg.has_speech:
            speech_segment_count += 1
        if seg.analysis_status == "done":
            analyzed_count += 1

        sc = float(seg.score.overall) if seg.score else 0.0
        scores.append(sc)
        if sc >= 75.0:
            high_score_count += 1

        if seg.scene_type and seg.scene_type != "unknown":
            scene_counts[seg.scene_type] += 1
        for subj in seg.subjects or []:
            subject_counts[subj] += 1

    orig_dur = round(orig_total_us / 1_000_000.0, 3)
    keep_dur = round(keep_total_us / 1_000_000.0, 3)
    maybe_dur = round(maybe_total_us / 1_000_000.0, 3)
    reduction_ratio = (
        round(max(0.0, min(1.0, 1.0 - (keep_total_us / float(orig_total_us)))), 4)
        if orig_total_us > 0
        else 0.0
    )

    vlog_mode = store.get_meta("vlog_mode", "mixed")
    default_weights = VLOG_MODE_WEIGHTS.get(vlog_mode, VLOG_MODE_WEIGHTS["mixed"]).model_dump()
    saved_weights = store.get_meta("weights", default_weights)
    last_run_at = store.get_meta("last_run_at", "")

    return {
        "project_id": project.id,
        "asset_count": len(project.assets),
        "analyzed_asset_count": len(metas),
        "total_segments": len(segments),
        "analyzed_segments": analyzed_count,
        "keep_count": keep_count,
        "maybe_count": maybe_count,
        "reject_count": reject_count,
        "unreviewed_count": unreviewed_count,
        "favorite_count": favorite_count,
        "issues_count": issues_count,
        "duplicate_segment_count": duplicate_segment_count,
        "duplicate_group_count": len(dup_groups),
        "speech_segment_count": speech_segment_count,
        "high_score_count": high_score_count,
        "avg_score": round(sum(scores) / len(scores), 2) if scores else 0.0,
        "original_total_duration": orig_dur,
        "selected_keep_duration": keep_dur,
        "selected_maybe_duration": maybe_dur,
        "reduction_ratio": reduction_ratio,
        "scene_type_counts": dict(scene_counts.most_common(12)),
        "subject_counts": dict(subject_counts.most_common(12)),
        "issue_counts": dict(issue_counts),
        "vlog_mode": vlog_mode,
        "weights": saved_weights,
        "available_vlog_modes": {k: v.model_dump() for k, v in VLOG_MODE_WEIGHTS.items()},
        "indexed_embeddings_count": len(emb_map),
        "last_run_at": last_run_at,
    }


def run_project_inspection_pipeline(
    project_id: str,
    req: RunInspectionRequest,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    """
    End-to-end local AI media inspection pipeline (usable from REST, CLI, Agent, and tests):
      1. Extended FFprobe/PIL probing -> `media_assets_ext`
      2. Scene detection -> `scene_segments` (non-destructive, respects existing reviews unless force_reanalyze)
      3. Adaptive keyframe extraction + 64-bit DCT pHash -> `frame_analyses`
      4. Subtitle-to-Transcript synchronization -> `transcript_segments` + `has_speech`
      5. Technical quality & FFT phase-correlation stability -> `seg.quality` (before vision so camera_motion is accurate)
      6. Offline vision tagging & segment embedding index -> `seg.*` + `segment_embeddings.npz`
      7. Cross-asset duplicate clustering -> `duplicate_groups`
      8. Multi-dimensional explainable highlight scoring -> `seg.score`
    """
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    from media.inspection_identity import changed_source, refresh_source, stale_assets
    from services.storage import mutate_project

    project = load_project(project_id)
    store = SegmentStore(project_id)
    if req.deep_segment_ids is not None:
        requested = set(req.deep_segment_ids)
        stale = stale_assets(project) if requested else set()
        if stale and any(s.segment_id in requested for s in store.list_segments(asset_id=list(stale))):
            raise ValueError("源素材已更换或不可读，请先重新初检后再深度看片。")
        return describe_segments(store, req.deep_segment_ids, progress_cb, cancel_check)

    id_filter = set(req.asset_ids) if req.asset_ids else None
    target_assets: List[MediaAsset] = [
        a for a in project.assets if (id_filter is None or a.id in id_filter)
    ]
    assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in project.assets}

    if not target_assets:
        if progress_cb:
            progress_cb(100.0, "当前工程暂无可初检的素材")
        return {
            "ok": True,
            "project_id": project_id,
            "processed_assets": 0,
            "total_segments": len(store.list_segments()),
            "duplicate_groups": len(store.list_duplicate_groups()),
            "summary": _build_inspection_summary_payload(project, store),
        }

    total_assets = len(target_assets)
    metas_by_asset: Dict[str, MediaAssetInspectionMeta] = {
        m.asset_id: m for m in store.list_asset_metas()
    }
    target_segment_ids: set[str] = set()
    saved_captions: Dict[str, tuple[str, str]] = {}
    changed_metas: Dict[str, MediaAssetInspectionMeta] = {}
    obsolete_ids: set[str] = set()

    # ---------------- Stage 1-3: Probe, Scene Detect, Adaptive Keyframes (0..40%) ---------------- #
    for idx, asset in enumerate(target_assets):
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")

        base_pct = (idx / float(max(1, total_assets))) * 38.0
        if progress_cb:
            progress_cb(
                round(2.0 + base_pct, 1),
                f"初检准备 [{idx + 1}/{total_assets}]：{asset.name}（元数据/镜头切分/关键帧）",
            )

        meta = metas_by_asset.get(asset.id)
        changed = meta is not None and changed_source(asset, meta.source_path, meta.file_hash)
        if changed:
            # In-place replacement can bypass the relink endpoint. Do not
            # feed the old project's proxy or cached WAV into the new scan.
            if not Path(asset.source_path).is_file():
                raise ValueError(f"素材丢失，请先重连：{asset.name}")
            if (Path(meta.source_path) == Path(asset.source_path)
                    or asset.proxy_url or asset.audio_wav_path or asset.thumbnail_url):
                def _refresh(current: ProjectState) -> MediaAsset:
                    live = next((a for a in current.assets if a.id == asset.id), None)
                    if not live or live.source_path != asset.source_path:
                        raise ValueError("素材已再次更换，请重新初检。")
                    refresh_source(project_id, live)
                    return live

                _, asset = mutate_project(project_id, _refresh)
                assets_by_id[asset.id] = asset
            meta = probe_asset_extended(project_id, asset)
            if not meta.file_hash or meta.metadata_json.get("probe_error"):
                raise ValueError(f"无法分析替换素材：{asset.name}")
            # Publish the replacement fingerprint only after all stages succeed.
            changed_metas[asset.id] = meta
        elif meta is None or req.force_reanalyze or meta.source_path != asset.source_path:
            meta = probe_asset_extended(project_id, asset)
            store.upsert_asset_meta(meta)

        existing_segs = store.list_segments(asset_id=asset.id, sort_by="source_start_us")
        if changed:
            obsolete_ids.update(s.segment_id for s in existing_segs)
        else:
            saved_captions.update({s.segment_id: (s.caption_key, s.summary) for s in existing_segs if s.caption_key})
        need_scene_detect = changed or (not existing_segs) or (req.run_scene_detect and req.force_reanalyze)

        if need_scene_detect:
            asset_segs = detect_scenes_for_asset(
                project_id=project_id,
                asset=asset,
                meta=meta,
                cancel_check=cancel_check,
            )
            asset_segs = preserve_reviewed_boundaries(asset_segs, existing_segs)
            if changed:
                retained = {s.segment_id: s for s in asset_segs}
                if not retained or any(
                    s.segment_id not in retained or (
                        s.trim_start_us is not None and retained[s.segment_id].trim_start_us != s.trim_start_us
                    ) or (
                        s.trim_end_us is not None and retained[s.segment_id].trim_end_us != s.trim_end_us
                    )
                    for s in existing_segs
                    if s.review_status != "UNREVIEWED" or s.is_favorite or s.selection_order is not None
                    or s.trim_start_us is not None or s.trim_end_us is not None
                ):
                    raise ValueError(f"替换素材无法保留原审核范围，请单独导入：{asset.name}")
            else:
                store.replace_segments_for_asset(asset.id, asset_segs)
        else:
            asset_segs = existing_segs

        # Extract keyframes for segments missing keyframes on disk (or when force_reanalyze)
        segs_needing_kf = [
            s
            for s in asset_segs
            if changed or req.force_reanalyze
            or not s.keyframe_paths
            or not any(Path(p).exists() for p in s.keyframe_paths)
            or not store.list_frames(s.segment_id)
        ]
        if segs_needing_kf:
            if changed:
                # Reused segment IDs also reuse JPEG paths. After the first
                # write, a cancellation must invalidate *both* source versions.
                store.upsert_asset_meta(meta.model_copy(update={"file_hash": ""}))
            kf_map = extract_adaptive_keyframes(
                project_id=project_id,
                asset=asset,
                segments=segs_needing_kf,
                cancel_check=cancel_check,
            )
            if changed:
                if not all(kf_map.get(s.segment_id) for s in asset_segs):
                    raise ValueError(f"替换素材无法读取关键帧：{asset.name}")
                store.replace_segments_for_asset(asset.id, asset_segs)
            for seg in segs_needing_kf:
                store.replace_frames_for_segment(seg.segment_id, kf_map.get(seg.segment_id, []))
            store.upsert_segments(segs_needing_kf)

        for seg in asset_segs:
            target_segment_ids.add(seg.segment_id)

    # ---------------- Stage 4: Sync Subtitles -> Transcripts (40..44%) ---------------- #
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")
    if progress_cb:
        progress_cb(42.0, "正在将语音转写字幕按源时间戳关联至各镜头片段...")
    store.sync_subtitles_to_transcripts(project)

    all_segments = store.list_segments(sort_by="capture_time")
    all_frames_by_seg: Dict[str, List[FrameAnalysis]] = {}
    for fa in store.list_frames():
        all_frames_by_seg.setdefault(fa.segment_id, []).append(fa)

    target_segments = [s for s in all_segments if s.segment_id in target_segment_ids]

    # ---------------- Stage 5: Technical Quality Analysis (44..64%) ---------------- #
    if req.run_quality_analysis and target_segments:
        q_targets = [
            s
            for s in target_segments
            if req.force_reanalyze or s.analysis_status != "done"
        ]
        total_q = len(q_targets)
        for idx, seg in enumerate(q_targets):
            if cancel_check and cancel_check():
                raise TaskCancelledError("任务已取消")
            if progress_cb:
                pct = 44.0 + (idx / float(max(1, total_q))) * 20.0
                progress_cb(round(pct, 1), f"画面与音频技术质量检测 [{idx + 1}/{total_q}]：{seg.asset_name}")
            asset = assets_by_id.get(seg.asset_id)
            if asset is None:
                continue
            seg_frames = all_frames_by_seg.get(seg.segment_id, [])
            seg.quality = analyze_segment_quality(asset, seg, seg_frames)
            seg.updated_at = now_iso()
            if seg_frames:
                store.replace_frames_for_segment(seg.segment_id, seg_frames)
        if q_targets:
            store.upsert_segments(q_targets)

    # ---------------- Stage 6: Local Vision Tagging & Embeddings (64..84%) ---------------- #
    existing_embeddings = load_segment_embeddings(project_id)
    if req.run_vision_tagging and target_segments:
        v_targets = [
            s
            for s in target_segments
            if req.force_reanalyze
            or s.analysis_status != "done"
            or s.tagging_revision != TAGGING_REVISION
            or s.segment_id not in existing_embeddings
        ]
        if v_targets:
            def _vision_cb(pct: float, msg: str) -> None:
                if progress_cb:
                    progress_cb(round(64.0 + (pct / 100.0) * 20.0, 1), msg)

            _, new_embeddings = analyze_and_tag_segments(
                project_id=project_id,
                segments=v_targets,
                frames_by_seg=all_frames_by_seg,
                progress_cb=_vision_cb,
                cancel_check=cancel_check,
            )
            for seg in v_targets:
                seg.tagging_revision = TAGGING_REVISION
                seg.caption_key = ""
                if seg.segment_id in saved_captions and seg.analysis_status == "done":
                    key, previous_summary = saved_captions[seg.segment_id]
                    if key == caption_key(seg, selected_paths(seg.keyframe_paths)):
                        seg.caption_key, seg.summary = key, previous_summary
                seg_frames = all_frames_by_seg.get(seg.segment_id, [])
                if seg_frames:
                    store.replace_frames_for_segment(seg.segment_id, seg_frames)
            store.upsert_segments(v_targets)

            valid_ids = {s.segment_id for s in all_segments}
            # A failed re-analysis must not return a previous shot's embedding.
            untouched = valid_ids.difference(s.segment_id for s in v_targets)
            merged_embeddings: Dict[str, np.ndarray] = {
                sid: vec for sid, vec in existing_embeddings.items() if sid in untouched
            }
            merged_embeddings.update(new_embeddings)
            save_segment_embeddings(project_id, merged_embeddings, all_segments)
            existing_embeddings = merged_embeddings
    else:
        if obsolete_ids.intersection(existing_embeddings):
            existing_embeddings = {sid: vec for sid, vec in existing_embeddings.items() if sid not in obsolete_ids}
            save_segment_embeddings(project_id, existing_embeddings, all_segments)
        # Mark unanalyzed target segments as done if quality ran and vision was intentionally skipped
        marked: List[SceneSegment] = []
        for seg in target_segments:
            if seg.analysis_status == "pending":
                seg.analysis_status = "done"
                seg.updated_at = now_iso()
                marked.append(seg)
        if marked:
            store.upsert_segments(marked)

    # ---------------- Stage 7: Cross-Asset Duplicate Detection (84..91%) ---------------- #
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    dup_groups: List[DuplicateGroup] = store.list_duplicate_groups()
    if obsolete_ids and not req.run_duplicate_detect:
        removed = {g.duplicate_group_id for g in dup_groups if obsolete_ids.intersection(g.segment_ids)}
        if removed:
            dup_groups = [g for g in dup_groups if g.duplicate_group_id not in removed]
            store.replace_duplicate_groups(dup_groups)
            affected = [s for s in all_segments if s.duplicate_group_id in removed]
            for seg in affected:
                seg.duplicate_group_id = None
                seg.is_duplicate_recommended = False
            store.upsert_segments(affected)
    if req.run_duplicate_detect:
        if progress_cb:
            progress_cb(86.0, "正在检测跨素材重复/连拍相似镜头...")
        dup_groups = detect_duplicate_segments(
            project_id=project_id,
            segments=all_segments,
            frames_by_seg=all_frames_by_seg,
            embeddings=existing_embeddings,
        )
        store.replace_duplicate_groups(dup_groups)
        store.upsert_segments(all_segments)

    # ---------------- Stage 8: Multi-Dimensional Highlight Scoring (91..100%) ---------------- #
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    resolved_weights: ScoreWeights = (
        req.weights or VLOG_MODE_WEIGHTS.get(req.vlog_mode, VLOG_MODE_WEIGHTS["mixed"])
    ).normalized()

    if req.run_highlight_scoring:
        if progress_cb:
            progress_cb(93.0, f"正在按「{req.vlog_mode}」模式计算五维精彩评分与推荐理由...")
        score_segments(
            segments=all_segments,
            vlog_mode=req.vlog_mode,
            custom_weights=resolved_weights,
            duplicate_groups=dup_groups,
        )
        store.upsert_segments(all_segments)

    for meta in changed_metas.values():
        store.upsert_asset_meta(meta)
    store.set_meta("vlog_mode", req.vlog_mode)
    store.set_meta("weights", resolved_weights.model_dump())
    store.set_meta("last_run_at", now_iso())

    summary = _build_inspection_summary_payload(project, store)
    if progress_cb:
        progress_cb(
            100.0,
            f"AI 素材初检完成：共分析 {total_assets} 个素材，生成 {summary['total_segments']} 个镜头片段，"
            f"发现 {summary['duplicate_group_count']} 组重复镜头",
        )

    return {
        "ok": True,
        "project_id": project_id,
        "processed_assets": total_assets,
        "total_segments": summary["total_segments"],
        "duplicate_groups": summary["duplicate_group_count"],
        "indexed_embeddings": len(existing_embeddings),
        "vlog_mode": req.vlog_mode,
        "weights": resolved_weights.model_dump(),
        "summary": summary,
    }


# ---------------- FastAPI Endpoints ---------------- #
@router.post("/run")
def api_run_inspection(
    project_id: str,
    req: Optional[RunInspectionRequest] = None,
    sync: bool = Query(default=False),
) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    effective_req = req or RunInspectionRequest()

    if sync:
        try:
            return run_project_inspection_pipeline(project_id, effective_req)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"AI 素材初检失败: {exc}")

    def _job(cb, task_id):
        return run_project_inspection_pipeline(
            project_id=project_id,
            req=effective_req,
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    return task_manager.submit(
        kind="inspection",
        project_id=project_id,
        title=f"{'深度看片' if effective_req.deep_segment_ids is not None else 'AI 素材初检'} · {project.name}",
        fn=_job,
    )


@router.get("/summary")
def api_get_inspection_summary(project_id: str) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    return _build_inspection_summary_payload(project, store)


@router.get("/segments")
def api_list_inspection_segments(
    project_id: str,
    asset_id: Optional[str] = Query(default=None),
    review_status: Optional[str] = Query(default=None),
    scene_type: Optional[str] = Query(default=None),
    subject: Optional[str] = Query(default=None),
    has_speech: Optional[bool] = Query(default=None),
    min_score: Optional[float] = Query(default=None),
    only_issues: bool = Query(default=False),
    only_duplicates: bool = Query(default=False),
    only_unreviewed: bool = Query(default=False),
    only_favorites: bool = Query(default=False),
    sort_by: str = Query(default="capture_time"),
    sort_desc: bool = Query(default=False),
) -> Dict[str, Any]:
    _load_project_or_404(project_id)
    store = SegmentStore(project_id)

    parsed_status: Optional[Any] = None
    if review_status:
        parts = [s.strip() for s in review_status.split(",") if s.strip()]
        if len(parts) == 1:
            parsed_status = parts[0]
        elif len(parts) > 1:
            parsed_status = parts

    parsed_asset: Optional[Any] = None
    if asset_id:
        parts = [a.strip() for a in asset_id.split(",") if a.strip()]
        if len(parts) == 1:
            parsed_asset = parts[0]
        elif len(parts) > 1:
            parsed_asset = parts

    segments = store.list_segments(
        asset_id=parsed_asset,
        review_status=parsed_status,
        scene_type=scene_type,
        subject=subject,
        has_speech=has_speech,
        min_score=min_score,
        only_issues=only_issues,
        only_duplicates=only_duplicates,
        only_unreviewed=only_unreviewed,
        only_favorites=only_favorites,
        sort_by=sort_by,
        sort_desc=sort_desc,
    )
    return {
        "segments": segments,
        "total": len(segments),
    }


@router.post("/segments/batch-review")
def api_batch_review_segments(
    project_id: str,
    req: BatchReviewRequest,
) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    if req.expected_revision is not None and int(req.expected_revision) != int(project.revision):
        raise HTTPException(
            status_code=409,
            detail=f"工程版本冲突：期望 revision={req.expected_revision}，当前为 {project.revision}",
        )

    store = SegmentStore(project_id)
    if req.dry_run:
        matched = [
            seg for sid in dict.fromkeys(req.segment_ids)
            if (seg := store.get_segment(sid)) is not None
        ]
        return {
            "ok": True,
            "dry_run": True,
            "would_update": len(matched),
            "review_status": req.review_status,
            "segment_ids": [s.segment_id for s in matched],
            "revision": project.revision,
        }

    try:
        updated_segs, feedbacks = batch_review_segments(
            store=store,
            segment_ids=req.segment_ids,
            review_status=req.review_status,
            note=req.note,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return {
        "ok": True,
        "dry_run": False,
        "updated_count": len(updated_segs),
        "segments": updated_segs,
        "feedback": feedbacks,
        "revision": project.revision,
    }


@router.get("/segments/{segment_id}")
def api_get_segment_detail(project_id: str, segment_id: str) -> Dict[str, Any]:
    _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    seg = store.get_segment(segment_id)
    if seg is None:
        raise HTTPException(status_code=404, detail=f"未找到镜头片段: {segment_id}")

    frames = store.list_frames(segment_id=segment_id)
    transcripts = store.list_transcripts(segment_id=segment_id)
    if not transcripts:
        # Fallback: overlapping asset transcripts if segment_id link not set yet
        asset_transcripts = store.list_transcripts(asset_id=seg.asset_id)
        transcripts = [
            t
            for t in asset_transcripts
            if t.end_us >= seg.source_start_us and t.start_us <= seg.source_end_us
        ]
    feedback = store.list_feedback(segment_id=segment_id, limit=100)

    return {
        "segment": seg,
        "frames": frames,
        "transcripts": transcripts,
        "feedback": feedback,
    }


@router.post("/segments/{segment_id}/review")
def api_review_segment(
    project_id: str,
    segment_id: str,
    req: SegmentReviewRequest,
) -> Dict[str, Any]:
    _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    try:
        seg, fb = apply_segment_review(
            store=store,
            segment_id=segment_id,
            review_status=req.review_status,
            is_favorite=req.is_favorite,
            trim_start=req.trim_start,
            trim_end=req.trim_end,
            note=req.note,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return {
        "ok": True,
        "segment": seg,
        "feedback": fb,
    }


@router.post("/segments/{segment_id}/boundary")
def api_adjust_segment_boundary(
    project_id: str,
    segment_id: str,
    req: AdjustSegmentBoundaryRequest,
) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    seg = store.get_segment(segment_id)
    if seg is None:
        raise HTTPException(status_code=404, detail=f"未找到镜头片段: {segment_id}")

    if req.action == "split":
        if req.split_time is None:
            raise HTTPException(status_code=400, detail="split 操作必须提供 split_time")
        try:
            left, right = split_segment_at(seg, float(req.split_time))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        old_frames = store.list_frames(segment_id=segment_id)
        left_frames: List[FrameAnalysis] = []
        right_frames: List[FrameAnalysis] = []
        for idx, fa in enumerate(old_frames):
            cloned = fa.model_copy(deep=True)
            if cloned.timestamp_us < left.source_end_us:
                cloned.segment_id = left.segment_id
                cloned.frame_id = f"{left.segment_id}_f{idx}"
                left_frames.append(cloned)
            else:
                cloned.segment_id = right.segment_id
                cloned.frame_id = f"{right.segment_id}_f{idx}"
                right_frames.append(cloned)

        store.delete_segment(segment_id)
        store.upsert_segments([left, right])
        if left_frames:
            store.replace_frames_for_segment(left.segment_id, left_frames)
        if right_frames:
            store.replace_frames_for_segment(right.segment_id, right_frames)
        store.sync_subtitles_to_transcripts(project)

        left_fresh = store.get_segment(left.segment_id) or left
        right_fresh = store.get_segment(right.segment_id) or right
        return {
            "ok": True,
            "action": "split",
            "removed_segment_id": segment_id,
            "segments": [left_fresh, right_fresh],
        }

    if req.action == "merge_next":
        asset_segs = store.list_segments(asset_id=seg.asset_id, sort_by="source_start_us")
        pos = next((i for i, s in enumerate(asset_segs) if s.segment_id == segment_id), -1)
        if pos < 0 or pos + 1 >= len(asset_segs):
            raise HTTPException(status_code=400, detail="当前镜头后方没有可合并的相邻镜头")
        next_seg = asset_segs[pos + 1]
        try:
            merged = merge_two_segments(seg, next_seg)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        combined_frames: List[FrameAnalysis] = []
        raw_frames = store.list_frames(segment_id=seg.segment_id) + store.list_frames(segment_id=next_seg.segment_id)
        raw_frames.sort(key=lambda f: f.timestamp_us)
        for idx, fa in enumerate(raw_frames):
            cloned = fa.model_copy(deep=True)
            cloned.segment_id = merged.segment_id
            cloned.frame_id = f"{merged.segment_id}_f{idx}"
            combined_frames.append(cloned)

        store.delete_segment(seg.segment_id)
        store.delete_segment(next_seg.segment_id)
        store.upsert_segment(merged)
        if combined_frames:
            store.replace_frames_for_segment(merged.segment_id, combined_frames)
        store.sync_subtitles_to_transcripts(project)

        merged_fresh = store.get_segment(merged.segment_id) or merged
        return {
            "ok": True,
            "action": "merge_next",
            "removed_segment_ids": [seg.segment_id, next_seg.segment_id],
            "segment": merged_fresh,
        }

    if req.action == "update_range":
        if req.source_start is None and req.source_end is None:
            raise HTTPException(status_code=400, detail="update_range 操作需提供 source_start 或 source_end")

        meta = store.get_asset_meta(seg.asset_id)
        asset = next((a for a in project.assets if a.id == seg.asset_id), None)
        max_dur_us = 0
        if meta and meta.duration_us > 0:
            max_dur_us = int(meta.duration_us)
        elif asset and asset.duration > 0:
            max_dur_us = sec_to_us(asset.duration)

        new_start_us = sec_to_us(req.source_start) if req.source_start is not None else int(seg.source_start_us)
        new_end_us = sec_to_us(req.source_end) if req.source_end is not None else int(seg.source_end_us)

        new_start_us = max(0, new_start_us)
        if max_dur_us > 0:
            new_start_us = min(new_start_us, max(0, max_dur_us - 50_000))
            new_end_us = min(new_end_us, max_dur_us)

        if new_end_us <= new_start_us + 50_000:
            raise HTTPException(status_code=400, detail="更新后的镜头范围无效（结束时间必须大于起始时间至少 0.05 秒）")

        seg.source_start_us = new_start_us
        seg.source_end_us = new_end_us
        seg.source_start = us_to_sec(new_start_us)
        seg.source_end = us_to_sec(new_end_us)
        if meta is not None:
            seg.start_pts = _sec_to_pts(seg.source_start, meta.time_base, meta.start_pts)
            seg.end_pts = _sec_to_pts(seg.source_end, meta.time_base, meta.start_pts)
            seg.time_base = meta.time_base

        # Clamp existing user trim inside updated source bounds
        if seg.trim_start_us is not None or seg.trim_end_us is not None:
            ts = new_start_us if seg.trim_start_us is None else max(new_start_us, int(seg.trim_start_us))
            te = new_end_us if seg.trim_end_us is None else min(new_end_us, int(seg.trim_end_us))
            if te <= ts + 50_000:
                seg.trim_start_us = None
                seg.trim_end_us = None
                seg.trim_start = None
                seg.trim_end = None
            else:
                seg.trim_start_us = ts
                seg.trim_end_us = te
                seg.trim_start = us_to_sec(ts)
                seg.trim_end = us_to_sec(te)

        seg.updated_at = now_iso()
        store.upsert_segment(seg)
        store.sync_subtitles_to_transcripts(project)
        fresh = store.get_segment(seg.segment_id) or seg
        return {
            "ok": True,
            "action": "update_range",
            "segment": fresh,
        }

    raise HTTPException(status_code=400, detail=f"不支持的边界操作: {req.action}")


@router.post("/search")
def api_search_segments(project_id: str, req: SegmentSearchRequest) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    segments = store.list_segments()
    transcripts = store.list_transcripts()
    return search_segments_hybrid(
        project=project,
        segments=segments,
        transcripts=transcripts,
        query=req.query,
        top_k=req.top_k,
        review_status=list(req.review_status) if req.review_status else None,
        min_score=req.min_score,
    )


@router.post("/rescore")
def api_rescore_segments(project_id: str, req: RescoreRequest) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    segments = store.list_segments(sort_by="capture_time")
    dup_groups = store.list_duplicate_groups()

    resolved_weights = (
        req.weights or VLOG_MODE_WEIGHTS.get(req.vlog_mode, VLOG_MODE_WEIGHTS["mixed"])
    ).normalized()

    scored = score_segments(
        segments=segments,
        vlog_mode=req.vlog_mode,
        custom_weights=resolved_weights,
        duplicate_groups=dup_groups,
    )
    if scored:
        store.upsert_segments(scored)
    store.set_meta("vlog_mode", req.vlog_mode)
    store.set_meta("weights", resolved_weights.model_dump())

    return {
        "ok": True,
        "vlog_mode": req.vlog_mode,
        "weights": resolved_weights.model_dump(),
        "count": len(scored),
        "segments": scored,
        "summary": _build_inspection_summary_payload(project, store),
    }


@router.get("/duplicates")
def api_list_duplicates(project_id: str) -> Dict[str, Any]:
    _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    groups = store.list_duplicate_groups()
    segments_by_id: Dict[str, SceneSegment] = {}
    for grp in groups:
        for sid in grp.segment_ids:
            if sid not in segments_by_id:
                seg = store.get_segment(sid)
                if seg is not None:
                    segments_by_id[sid] = seg
    return {
        "groups": groups,
        "total": len(groups),
        "segments_by_id": segments_by_id,
    }


@router.get("/talk-cuts")
def api_list_talk_cuts(
    project_id: str,
    pad_sec: float = Query(default=0.12, ge=0.0, le=0.5),
) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    segments = store.list_segments()
    candidates = build_talk_cut_candidates(
        project=project,
        segments=segments,
        pad_sec=pad_sec,
    )
    return {
        "candidates": candidates,
        "total": len(candidates),
    }


@router.get("/keyframes/{filename}")
def api_serve_inspection_keyframe(project_id: str, filename: str):
    safe_name = Path(filename).name
    if not safe_name or safe_name in (".", ".."):
        raise HTTPException(status_code=400, detail="非法文件名")
    fpath = project_dir(project_id) / "inspection" / "keyframes" / safe_name
    if not fpath.is_file():
        raise HTTPException(status_code=404, detail="关键帧文件不存在")
    media_type = "image/png" if fpath.suffix.lower() == ".png" else "image/jpeg"
    return FileResponse(fpath, media_type=media_type)
