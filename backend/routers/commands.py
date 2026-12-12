"""
FastAPI Router for Auto Rough-Cut Planning, Unified ProjectCommand API,
and Local Offline Natural-Language Intent Parsing (`backend/routers/commands.py`).
"""
from __future__ import annotations

from functools import lru_cache
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore
from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Query, Response

from agent.command_adapter import (
    RevisionConflictError,
    StoreBridge,
    execute_project_command,
    list_command_logs,
)
from agent.runtime import handle_natural_intent
from inspection_schemas import (
    AgentNaturalIntentRequest,
    GenerateEditPlanRequest,
    ProjectCommandRequest,
    ProjectCommandResult,
)
from planning.timeline_planner import generate_edit_plan
from services.storage import load_project

router = APIRouter(prefix="/api/projects/{project_id}", tags=["planning-and-commands"])


_thumbnail_slots = BoundedSemaphore(2)


@lru_cache(maxsize=128)
def _thumbnail(source: str, modified_ns: int, time_ms: int) -> bytes:
    from media.keyframe import _extract_video_frame_pil

    with _thumbnail_slots:
        frame = _extract_video_frame_pil(source, time_ms / 1000)
    if frame is None:
        raise HTTPException(status_code=404, detail="无法读取该时刻的画面")
    frame.thumbnail((384, 288))
    data = BytesIO()
    frame.save(data, format="JPEG", quality=84)
    return data.getvalue()


@router.get("/planning/thumbnail/{asset_id}")
def api_plan_thumbnail(project_id: str, asset_id: str, time_ms: int = Query(ge=0)):
    """Decode only visible preview cards, never during pure plan generation."""
    from media.analysis_source import resolve_analysis_source
    try:
        asset = next((a for a in load_project(project_id).assets if a.id == asset_id), None)
        if not asset or asset.media_type != "video" or asset.source_missing or time_ms > asset.duration * 1000:
            raise HTTPException(status_code=404, detail="预览时刻超出素材范围或素材不可用")
        path = resolve_analysis_source(asset)
        data = _thumbnail(path, Path(path).stat().st_mtime_ns, time_ms)
    except OSError as exc:
        raise HTTPException(status_code=404, detail="素材或代理不可用") from exc
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.post("/planning/edit-plan")
def api_generate_edit_plan(project_id: str, req: GenerateEditPlanRequest) -> Dict[str, Any]:
    """Generate an explainable, validated declarative EditPlan (never emits FFmpeg commands)."""
    try:
        proj = load_project(project_id)
        segments = StoreBridge(project_id).list_segments()
        plan = generate_edit_plan(proj, segments, req)
        return {"edit_plan": plan}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/commands", response_model=ProjectCommandResult)
def api_execute_project_command(
    project_id: str,
    req: ProjectCommandRequest,
) -> ProjectCommandResult:
    """
    Unified Section 8.3 ProjectCommand endpoint.
    Enforces validation (400), optimistic revision locking (409), dry_run preview,
    atomic persistence, audit/undo logging, and live WebSocket broadcast.
    """
    try:
        return execute_project_command(project_id, req)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RevisionConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "revision_conflict",
                "expectedRevision": exc.expected,
                "actualRevision": exc.actual,
                "message": str(exc),
            },
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/commands/logs")
def api_list_command_logs(
    project_id: str,
    limit: int = Query(default=50, ge=1, le=200),
) -> Dict[str, Any]:
    """Return recent ProjectCommand execution & undo audit logs for a project."""
    try:
        logs = list_command_logs(project_id, limit=limit, include_snapshots=False)
        return {"logs": logs}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/agent/parse-intent")
def api_parse_agent_intent(
    project_id: str,
    req: AgentNaturalIntentRequest,
) -> Dict[str, Any]:
    """
    Parse natural-language Chinese/English curation & rough-cut intents offline.
    Only executes mutations when `req.auto_confirm=True`; otherwise returns a
    safe confirmation proposal with matched segments and proposed ProjectCommands.
    """
    try:
        return handle_natural_intent(project_id, req)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RevisionConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "revision_conflict",
                "expectedRevision": exc.expected,
                "actualRevision": exc.actual,
                "message": str(exc),
            },
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
