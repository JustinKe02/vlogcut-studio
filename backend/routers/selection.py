"""
FastAPI Router for Selection Summary, Custom Reordering, and Universal Selection Package Export.
"""
from __future__ import annotations

from typing import Any, Dict, List

from fastapi import APIRouter, HTTPException, Query

from inspection_schemas import (
    ExportSelectionPackageRequest,
    ReorderSelectionRequest,
    ReviewFeedbackRecord,
    SelectionSummary,
)
from media.segment_store import SegmentStore
from selection.package_exporter import export_selection_package
from selection.selection_service import (
    build_selection_summary,
    reorder_selection_segments,
)
from services.storage import load_project
from services.tasks import task_manager

router = APIRouter(prefix="/api/projects/{project_id}/selection", tags=["selection"])


def _load_project_or_404(project_id: str):
    try:
        return load_project(project_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


def _group_feedback_by_segment(store: SegmentStore) -> Dict[str, List[ReviewFeedbackRecord]]:
    grouped: Dict[str, List[ReviewFeedbackRecord]] = {}
    for fb in store.list_feedback(limit=5000):
        grouped.setdefault(fb.segment_id, []).append(fb)
    return grouped


@router.get("", response_model=SelectionSummary)
@router.get("/", response_model=SelectionSummary, include_in_schema=False)
def api_get_selection(
    project_id: str,
    include_maybe: bool = Query(default=True),
    order_mode: str = Query(default="custom"),
) -> SelectionSummary:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    segments = store.list_segments()
    metas_by_asset = {m.asset_id: m for m in store.list_asset_metas()}
    return build_selection_summary(
        project=project,
        segments=segments,
        metas_by_asset=metas_by_asset,
        include_maybe=include_maybe,
        order_mode=order_mode,
    )


@router.post("/reorder")
def api_reorder_selection(project_id: str, req: ReorderSelectionRequest) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)
    store = SegmentStore(project_id)
    updated_count = reorder_selection_segments(store, req.segment_ids)
    segments = store.list_segments()
    metas_by_asset = {m.asset_id: m for m in store.list_asset_metas()}
    summary = build_selection_summary(
        project=project,
        segments=segments,
        metas_by_asset=metas_by_asset,
        include_maybe=True,
        order_mode="custom",
    )
    return {
        "ok": True,
        "updated": updated_count,
        "summary": summary,
    }


@router.post("/export-package")
def api_export_selection_package(
    project_id: str,
    req: ExportSelectionPackageRequest,
    sync: bool = Query(default=False),
) -> Dict[str, Any]:
    project = _load_project_or_404(project_id)

    def _execute(progress_cb=None, cancel_check=None) -> Dict[str, Any]:
        fresh_project = load_project(project_id)
        store = SegmentStore(project_id)
        segments = store.list_segments()
        metas_by_asset = {m.asset_id: m for m in store.list_asset_metas()}
        feedback_by_seg = _group_feedback_by_segment(store)
        return export_selection_package(
            project=fresh_project,
            segments=segments,
            metas_by_asset=metas_by_asset,
            feedback_by_seg=feedback_by_seg,
            req=req,
            progress_cb=progress_cb,
            cancel_check=cancel_check,
        )

    if sync:
        try:
            return _execute()
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"导出精选素材包失败: {exc}")

    def _job(cb, task_id):
        return _execute(
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    return task_manager.submit(
        kind="export",
        project_id=project_id,
        title=f"导出精选素材包: {project.name}",
        fn=_job,
    )
