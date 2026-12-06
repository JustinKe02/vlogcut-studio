"""
Selection & Culling service for VlogCut Studio.

Builds explainable, non-destructive SelectionSummary views over inspected
SceneSegments and persists custom selection ordering in SegmentStore.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from inspection_schemas import (
    MediaAssetInspectionMeta,
    SceneSegment,
    SelectionItem,
    SelectionSummary,
    sec_to_us,
    us_to_sec,
)
from models import MediaAsset, ProjectState


def effective_range_us(seg: SceneSegment) -> Tuple[int, int]:
    """Return effective trimmed [start_us, end_us] for a SceneSegment."""
    if seg.trim_start_us is not None:
        start_us = int(seg.trim_start_us)
    elif seg.trim_start is not None:
        start_us = sec_to_us(seg.trim_start)
    else:
        start_us = int(seg.source_start_us)

    if seg.trim_end_us is not None:
        end_us = int(seg.trim_end_us)
    elif seg.trim_end is not None:
        end_us = sec_to_us(seg.trim_end)
    else:
        end_us = int(seg.source_end_us)

    start_us = max(0, start_us)
    end_us = max(start_us, end_us)
    return start_us, end_us


def _resolve_capture_time(
    seg: SceneSegment,
    meta: Optional[MediaAssetInspectionMeta],
    asset: Optional[MediaAsset],
) -> str:
    return (
        (seg.capture_time or "").strip()
        or ((meta.capture_time or "").strip() if meta else "")
        or ((asset.creation_time or "").strip() if asset else "")
    )


def build_selection_summary(
    project: ProjectState,
    segments: List[SceneSegment],
    metas_by_asset: Dict[str, MediaAssetInspectionMeta],
    include_maybe: bool = True,
    order_mode: str = "custom",
) -> SelectionSummary:
    """Compute summary counts, durations, reduction ratio, and ordered SelectionItems."""
    assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in project.assets}

    keep_count = 0
    maybe_count = 0
    reject_count = 0
    unreviewed_count = 0
    favorite_count = 0

    original_total_us = 0
    selected_keep_us = 0
    selected_maybe_us = 0

    for seg in segments:
        orig_span_us = max(0, int(seg.source_end_us) - int(seg.source_start_us))
        eff_start_us, eff_end_us = effective_range_us(seg)
        eff_span_us = max(0, eff_end_us - eff_start_us)

        original_total_us += orig_span_us

        if seg.is_favorite:
            favorite_count += 1

        status = seg.review_status
        if status == "KEEP":
            keep_count += 1
            selected_keep_us += eff_span_us
        elif status == "MAYBE":
            maybe_count += 1
            selected_maybe_us += eff_span_us
        elif status == "REJECT":
            reject_count += 1
        else:
            unreviewed_count += 1

    allowed_statuses = {"KEEP", "MAYBE"} if include_maybe else {"KEEP"}
    chosen = [seg for seg in segments if seg.review_status in allowed_statuses]

    mode = (order_mode or "custom").strip().lower()

    def _sort_key(seg: SceneSegment) -> Tuple[Any, ...]:
        meta = metas_by_asset.get(seg.asset_id)
        asset = assets_by_id.get(seg.asset_id)
        cap = _resolve_capture_time(seg, meta, asset)
        cap_missing = 0 if cap else 1
        asset_name = (seg.asset_name or (asset.name if asset else "")).lower()

        if mode == "capture_time":
            return (cap_missing, cap, asset_name, int(seg.source_start_us), seg.segment_id)
        if mode == "score":
            score_val = float(seg.score.overall) if seg.score else 0.0
            return (
                -score_val,
                0 if seg.is_favorite else 1,
                cap_missing,
                cap,
                int(seg.source_start_us),
                seg.segment_id,
            )
        # Default: "custom" — respects explicit selection_order first, then capture_time
        has_order = seg.selection_order is not None
        order_val = int(seg.selection_order) if has_order else 10**9
        return (
            0 if has_order else 1,
            order_val,
            cap_missing,
            cap,
            asset_name,
            int(seg.source_start_us),
            seg.segment_id,
        )

    chosen.sort(key=_sort_key)

    items: List[SelectionItem] = []
    for idx, seg in enumerate(chosen):
        meta = metas_by_asset.get(seg.asset_id)
        asset = assets_by_id.get(seg.asset_id)

        source_path = (
            (meta.source_path if meta and meta.source_path else "")
            or (asset.source_path if asset and asset.source_path else "")
        )
        asset_name = (
            seg.asset_name
            or (asset.name if asset else "")
            or (Path(source_path).name if source_path else seg.asset_id)
        )
        media_type = seg.media_type
        if media_type not in ("video", "image"):
            media_type = (
                meta.media_type
                if meta and meta.media_type in ("video", "image")
                else (asset.media_type if asset else "video")
            )

        eff_start_us, eff_end_us = effective_range_us(seg)
        orig_dur = us_to_sec(max(0, int(seg.source_end_us) - int(seg.source_start_us)))
        eff_dur = us_to_sec(max(0, eff_end_us - eff_start_us))

        if media_type == "image":
            preserve_audio = False
        elif asset is not None:
            preserve_audio = bool(asset.has_audio)
        elif meta is not None:
            preserve_audio = bool(meta.audio_codec)
        else:
            preserve_audio = True

        score_obj = seg.score
        score_breakdown = {
            "overall": round(float(score_obj.overall), 2),
            "quality": round(float(score_obj.quality), 2),
            "content": round(float(score_obj.content), 2),
            "visual": round(float(score_obj.visual), 2),
            "audio": round(float(score_obj.audio), 2),
            "editing_fit": round(float(score_obj.editing_fit), 2),
        }

        keyframe_url = ""
        if seg.keyframe_urls:
            keyframe_url = seg.keyframe_urls[0]
        elif asset and asset.thumbnail_url:
            keyframe_url = asset.thumbnail_url
        elif asset and media_type == "image" and asset.image_url:
            keyframe_url = asset.image_url

        items.append(
            SelectionItem(
                segment_id=seg.segment_id,
                asset_id=seg.asset_id,
                asset_name=asset_name,
                source_path=source_path,
                file_hash=meta.file_hash if meta else "",
                media_type=media_type,
                review_status=seg.review_status,
                is_favorite=bool(seg.is_favorite),
                order_index=idx,
                capture_time=_resolve_capture_time(seg, meta, asset),
                source_start_us=int(seg.source_start_us),
                source_end_us=int(seg.source_end_us),
                effective_start_us=eff_start_us,
                effective_end_us=eff_end_us,
                effective_duration=eff_dur,
                original_duration=orig_dur,
                preserve_audio=preserve_audio,
                score=round(float(score_obj.overall), 2),
                score_breakdown=score_breakdown,
                reasons=list(score_obj.reasons),
                summary=seg.summary or "",
                tags=list(seg.tags),
                quality_issues=list(seg.quality.issues) if seg.quality else [],
                keyframe_url=keyframe_url,
            )
        )

    original_total_duration = round(original_total_us / 1_000_000.0, 3)
    selected_keep_duration = round(selected_keep_us / 1_000_000.0, 3)
    selected_maybe_duration = round(selected_maybe_us / 1_000_000.0, 3)
    if original_total_us > 0:
        reduction_ratio = round(
            max(0.0, min(1.0, 1.0 - (selected_keep_us / float(original_total_us)))),
            4,
        )
    else:
        reduction_ratio = 0.0

    return SelectionSummary(
        project_id=project.id,
        total_segments=len(segments),
        keep_count=keep_count,
        maybe_count=maybe_count,
        reject_count=reject_count,
        unreviewed_count=unreviewed_count,
        favorite_count=favorite_count,
        original_total_duration=original_total_duration,
        selected_keep_duration=selected_keep_duration,
        selected_maybe_duration=selected_maybe_duration,
        reduction_ratio=reduction_ratio,
        items=items,
    )


def reorder_selection_segments(store: Any, ordered_segment_ids: List[str]) -> int:
    """Persist custom selection_order = idx on each matching segment in SegmentStore."""
    seen: set[str] = set()
    unique_ids: List[str] = []
    for sid in ordered_segment_ids:
        s = (sid or "").strip()
        if s and s not in seen:
            seen.add(s)
            unique_ids.append(s)

    if not unique_ids:
        return 0

    updated_segments: List[SceneSegment] = []
    for idx, sid in enumerate(unique_ids):
        seg: Optional[SceneSegment] = None
        if hasattr(store, "get_segment"):
            seg = store.get_segment(sid)
        elif hasattr(store, "list_segments"):
            all_segs = store.list_segments()
            seg = next((x for x in all_segs if x.segment_id == sid), None)
        if seg is None:
            continue
        seg.selection_order = idx
        updated_segments.append(seg)

    if not updated_segments:
        return 0

    if hasattr(store, "upsert_segments"):
        store.upsert_segments(updated_segments)
    elif hasattr(store, "save_segments"):
        store.save_segments(updated_segments)
    elif hasattr(store, "upsert_segment"):
        for seg in updated_segments:
            store.upsert_segment(seg)
    elif hasattr(store, "save_segment"):
        for seg in updated_segments:
            store.save_segment(seg)
    else:
        raise AttributeError("SegmentStore does not expose a supported save/upsert method")

    return len(updated_segments)
