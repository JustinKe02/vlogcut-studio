"""
EditPlan schema re-exports & structural/safety validator (`edit_plan_schema.py`).

Every AI rough-cut plan must pass `validate_edit_plan` before being applied to
a project timeline. Hard errors are prefixed with `[ERROR] ` and soft advisories
with `[WARN] `.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Tuple

from inspection_schemas import (
    EditPlan,
    GenerateEditPlanRequest,
    PlannedClipEntry,
    SceneSegment,
)
from models import MediaAsset, ProjectState

__all__ = [
    "EditPlan",
    "PlannedClipEntry",
    "GenerateEditPlanRequest",
    "validate_edit_plan",
    "split_validation_issues",
]


def _load_segments_lazy(project_id: str) -> List[SceneSegment]:
    """Best-effort lazy load of project segments from SegmentStore without hard coupling."""
    try:
        from media.segment_store import SegmentStore  # type: ignore[import-not-found]

        store = SegmentStore(project_id)
        if hasattr(store, "list_segments"):
            return list(store.list_segments())
    except Exception:
        pass
    return []


def split_validation_issues(issues: List[str]) -> Tuple[List[str], List[str]]:
    """Split `validate_edit_plan` output into (errors, warnings)."""
    errors: List[str] = []
    warnings: List[str] = []
    for item in issues:
        if item.startswith("[WARN]"):
            warnings.append(item)
        else:
            errors.append(item)
    return errors, warnings


def validate_edit_plan(
    plan: EditPlan,
    project: ProjectState,
    segments: Optional[List[SceneSegment]] = None,
) -> List[str]:
    """
    Validate an EditPlan against a ProjectState (and optional inspected segments).

    Checks:
      1. Plan contains at least one clip.
      2. Every referenced `asset_id` exists in `project.assets` (and warns if source_missing).
      3. `source_end > source_start` and `source_end_us > source_start_us` with non-negative bounds.
      4. Non-negative, monotonically increasing timeline positions per track.
      5. No `REJECT` segments (or assets tagged `reject`) are accidentally included.
      6. Duplicate `segment_id` reuse advisory and source duration bounds advisory.

    Returns a list of issue strings (empty list means completely clean).
    """
    issues: List[str] = []
    assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in (project.assets or [])}

    if not plan.clips:
        issues.append("[ERROR] EditPlan 不包含任何片段 (clips 为空)")
        return issues

    seg_list = segments if segments is not None else _load_segments_lazy(project.id)
    segs_by_id: Dict[str, SceneSegment] = {s.segment_id: s for s in seg_list}

    seen_segment_ids: Dict[str, int] = {}
    last_track_pos: Dict[str, Tuple[float, float, int]] = {}  # track -> (timeline_start, timeline_end, order)

    for idx, clip in enumerate(plan.clips):
        label = f"片段 #{clip.order if clip.order is not None else idx} ({clip.segment_id or clip.asset_id})"

        # 1. Asset existence check
        asset = assets_by_id.get(clip.asset_id)
        if asset is None:
            issues.append(f"[ERROR] {label} 引用的素材 asset_id={clip.asset_id} 不存在于工程中")
        else:
            if getattr(asset, "source_missing", False):
                issues.append(f"[WARN] {label} 引用的素材「{asset.name}」源文件当前缺失")
            if (
                getattr(asset, "media_type", "video") == "video"
                and asset.duration > 0.0
                and clip.source_end > asset.duration + 0.35
            ):
                issues.append(
                    f"[WARN] {label} 的 source_end ({clip.source_end:.2f}s) 超出原素材时长 ({asset.duration:.2f}s)"
                )

        # 2. Source range validity
        if clip.source_start < -1e-4 or clip.source_start_us < 0:
            issues.append(f"[ERROR] {label} 的 source_start 不能为负数 ({clip.source_start})")
        if clip.source_end <= clip.source_start + 1e-4:
            issues.append(
                f"[ERROR] {label} 的 source_end ({clip.source_end}) 必须大于 source_start ({clip.source_start})"
            )
        if clip.source_end_us <= clip.source_start_us:
            issues.append(
                f"[ERROR] {label} 的 source_end_us ({clip.source_end_us}) 必须大于 source_start_us ({clip.source_start_us})"
            )

        # 3. Timeline position validity & per-track monotonicity
        if clip.timeline_start < -1e-4:
            issues.append(f"[ERROR] {label} 的 timeline_start 不能为负数 ({clip.timeline_start})")
        if clip.timeline_end <= clip.timeline_start + 1e-4:
            issues.append(
                f"[ERROR] {label} 的 timeline_end ({clip.timeline_end}) 必须大于 timeline_start ({clip.timeline_start})"
            )

        track = (clip.track or "V1").strip() or "V1"
        if track in last_track_pos:
            prev_start, prev_end, prev_order = last_track_pos[track]
            if clip.timeline_start < prev_start - 1e-3:
                issues.append(
                    f"[ERROR] 轨道 {track} 时间线位置非单调递增：{label} timeline_start={clip.timeline_start:.3f}s "
                    f"早于前一片段 #{prev_order} ({prev_start:.3f}s)"
                )
            elif track == "V1":
                allowed_overlap = (
                    max(0.0, float(clip.transition_duration or 0.0)) + 0.08
                    if clip.transition_in != "none"
                    else 0.05
                )
                overlap = prev_end - clip.timeline_start
                if overlap > allowed_overlap:
                    issues.append(
                        f"[ERROR] V1 轨道片段 #{prev_order} 与 {label} 存在非法重叠 ({overlap:.3f}s > 允许转场重叠 {allowed_overlap:.3f}s)"
                    )
            elif clip.timeline_start < prev_end - 1e-3:
                issues.append(
                    f"[WARN] 叠加轨道 {track} 片段 #{prev_order} 与 {label} 存在时间重叠"
                )
        last_track_pos[track] = (clip.timeline_start, clip.timeline_end, clip.order)

        # 4. Strict REJECT exclusion check
        seg = segs_by_id.get(clip.segment_id) if clip.segment_id else None
        if seg is not None and seg.review_status == "REJECT":
            issues.append(
                f"[ERROR] {label} 已被标记为 REJECT（排除），禁止出现在 EditPlan 中"
            )
        elif seg is None and asset is not None and getattr(asset, "tag", "none") == "reject":
            issues.append(
                f"[ERROR] {label} 对应素材「{asset.name}」已被标记为 reject（排除），禁止出现在 EditPlan 中"
            )

        # 5. Duplicate segment reuse check
        if clip.segment_id:
            if clip.segment_id in seen_segment_ids:
                issues.append(
                    f"[WARN] {label} 在计划中重复出现（首次位于片段 #{seen_segment_ids[clip.segment_id]}）"
                )
            else:
                seen_segment_ids[clip.segment_id] = clip.order

    return issues
