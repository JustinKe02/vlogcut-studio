"""
Structured Agent Context Builder for AI Media Inspection (`backend/agent/context.py`).

Produces a concise, token-efficient snapshot of project revision, inspection counts,
top highlight segments, duplicate groups, selection package summary, and recent
command logs for local offline agents / MCP / CLI.
"""
from __future__ import annotations

from collections import Counter
from typing import Any, Dict, List

from agent.command_adapter import StoreBridge, list_command_logs
from inspection_schemas import SceneSegment, us_to_sec
from services.storage import clip_effective_duration, load_project, recompute_v1_timeline


def _concise_segment(seg: SceneSegment) -> Dict[str, Any]:
    dur = us_to_sec(max(0, int(seg.source_end_us) - int(seg.source_start_us)))
    return {
        "segment_id": seg.segment_id,
        "asset_id": seg.asset_id,
        "asset_name": seg.asset_name,
        "media_type": seg.media_type,
        "capture_time": seg.capture_time,
        "source_start": round(float(seg.source_start), 2),
        "source_end": round(float(seg.source_end), 2),
        "duration": round(dur, 2),
        "scene_type": seg.scene_type,
        "subjects": list(seg.subjects[:5]),
        "actions": list(seg.actions[:5]),
        "shot_scale": seg.shot_scale,
        "tags": list(seg.tags[:8]),
        "summary": (seg.summary or "")[:120],
        "has_speech": bool(seg.has_speech),
        "transcript_snippet": (seg.transcript_snippet or "")[:80],
        "ambient_protected": bool(seg.ambient_protected),
        "score_overall": round(float(seg.score.overall if seg.score else 0.0), 1),
        "suggested_role": seg.score.suggested_role if seg.score else "body",
        "quality_issues": list(seg.quality.issues) if seg.quality else [],
        "blur_score": round(float(seg.quality.blur_score if seg.quality else 75.0), 1),
        "stability_score": round(float(seg.quality.stability_score if seg.quality else 80.0), 1),
        "review_status": seg.review_status,
        "is_favorite": bool(seg.is_favorite),
        "selection_order": seg.selection_order,
        "duplicate_group_id": seg.duplicate_group_id,
        "is_duplicate_recommended": bool(seg.is_duplicate_recommended),
    }


def _build_selection_summary_concise(project, segments: List[SceneSegment], metas_by_asset: Dict[str, Any]) -> Dict[str, Any]:
    try:
        from selection.selection_service import build_selection_summary

        summary = build_selection_summary(
            project=project,
            segments=segments,
            metas_by_asset=metas_by_asset,
            include_maybe=True,
            order_mode="custom",
        )
        return {
            "total_segments": summary.total_segments,
            "keep_count": summary.keep_count,
            "maybe_count": summary.maybe_count,
            "reject_count": summary.reject_count,
            "unreviewed_count": summary.unreviewed_count,
            "favorite_count": summary.favorite_count,
            "original_total_duration": summary.original_total_duration,
            "selected_keep_duration": summary.selected_keep_duration,
            "selected_maybe_duration": summary.selected_maybe_duration,
            "reduction_ratio": summary.reduction_ratio,
            "top_items": [
                {
                    "order_index": it.order_index,
                    "segment_id": it.segment_id,
                    "asset_name": it.asset_name,
                    "review_status": it.review_status,
                    "is_favorite": it.is_favorite,
                    "effective_duration": round(it.effective_duration, 2),
                    "score": it.score,
                    "tags": it.tags[:5],
                }
                for it in summary.items[:15]
            ],
        }
    except Exception:
        keep = [s for s in segments if s.review_status == "KEEP"]
        maybe = [s for s in segments if s.review_status == "MAYBE"]
        reject = [s for s in segments if s.review_status == "REJECT"]
        unrev = [s for s in segments if s.review_status == "UNREVIEWED"]
        return {
            "total_segments": len(segments),
            "keep_count": len(keep),
            "maybe_count": len(maybe),
            "reject_count": len(reject),
            "unreviewed_count": len(unrev),
            "favorite_count": sum(1 for s in segments if s.is_favorite),
            "original_total_duration": round(
                sum(us_to_sec(max(0, s.source_end_us - s.source_start_us)) for s in segments), 2
            ),
            "selected_keep_duration": round(
                sum(us_to_sec(max(0, s.source_end_us - s.source_start_us)) for s in keep), 2
            ),
            "selected_maybe_duration": round(
                sum(us_to_sec(max(0, s.source_end_us - s.source_start_us)) for s in maybe), 2
            ),
            "reduction_ratio": 0.0,
            "top_items": [],
        }


def build_inspection_agent_context(project_id: str) -> Dict[str, Any]:
    """
    Build concise structured context of project revision, inspection summary counts,
    top segments, duplicate groups, selection summary, and recent commands.
    """
    proj = load_project(project_id)
    recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
    v1_dur = 0.0
    for c in proj.clips:
        if c.track == "V1" and not c.disabled:
            v1_dur = max(v1_dur, c.timeline_start + clip_effective_duration(c))

    bridge = StoreBridge(project_id)
    segments = bridge.list_segments()
    dup_groups = bridge.list_duplicate_groups()
    asset_metas = bridge.list_asset_metas()
    recent_cmds = list_command_logs(project_id, limit=10, include_snapshots=False)

    status_counts = Counter(s.review_status for s in segments)
    scene_counts = Counter(
        s.scene_type for s in segments if (s.scene_type or "unknown") != "unknown"
    )

    blurry_count = sum(
        1 for s in segments if s.quality and ("blur" in (s.quality.issues or []) or s.quality.blur_score < 50.0)
    )
    shaky_count = sum(
        1 for s in segments if s.quality and ("shaky" in (s.quality.issues or []) or s.quality.stability_score < 50.0)
    )
    speech_count = sum(1 for s in segments if s.has_speech)
    ambient_count = sum(1 for s in segments if s.ambient_protected)
    analyzed_count = sum(1 for s in segments if s.analysis_status == "done")

    top_sorted = sorted(
        segments,
        key=lambda s: (
            1 if s.review_status == "KEEP" else (0 if s.review_status != "REJECT" else -1),
            1 if s.is_favorite else 0,
            float(s.score.overall if s.score else 0.0),
        ),
        reverse=True,
    )

    dup_out: List[Dict[str, Any]] = []
    for g in dup_groups[:20]:
        gd = g.model_dump() if hasattr(g, "model_dump") else dict(g)
        dup_out.append(
            {
                "duplicate_group_id": gd.get("duplicate_group_id", ""),
                "segment_ids": list(gd.get("segment_ids") or []),
                "count": len(gd.get("segment_ids") or []),
                "similarity": round(float(gd.get("similarity", 0.0)), 3),
                "recommended_keep_segment": gd.get("recommended_keep_segment", ""),
                "reason": gd.get("reason", ""),
            }
        )

    return {
        "project": {
            "id": proj.id,
            "name": proj.name,
            "revision": int(getattr(proj, "revision", 0) or 0),
            "aspect_ratio": proj.aspect_ratio,
            "fps": proj.fps,
            "active_sequence_id": proj.active_sequence_id,
            "active_sequence_name": proj.active_sequence_name,
            "sequence_count": max(1, len(proj.sequences or [])),
            "asset_count": len(proj.assets),
            "clip_count": len(proj.clips),
            "v1_duration_sec": round(v1_dur, 2),
            "subtitle_count": sum(1 for s in proj.subtitles if not s.deleted),
            "updated_at": proj.updated_at,
        },
        "inspection_summary": {
            "total_segments": len(segments),
            "analyzed_count": analyzed_count,
            "keep_count": status_counts.get("KEEP", 0),
            "maybe_count": status_counts.get("MAYBE", 0),
            "reject_count": status_counts.get("REJECT", 0),
            "unreviewed_count": status_counts.get("UNREVIEWED", 0),
            "favorite_count": sum(1 for s in segments if s.is_favorite),
            "blurry_count": blurry_count,
            "shaky_count": shaky_count,
            "speech_count": speech_count,
            "ambient_protected_count": ambient_count,
            "duplicate_group_count": len(dup_groups),
            "scene_type_counts": dict(scene_counts.most_common(12)),
        },
        "top_segments": [_concise_segment(s) for s in top_sorted[:15]],
        "duplicate_groups": dup_out,
        "selection_summary": _build_selection_summary_concise(proj, segments, asset_metas),
        "recent_commands": recent_cmds,
    }
