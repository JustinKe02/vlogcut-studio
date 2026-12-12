"""Read-only analysis routes for the local editor."""
from pathlib import Path
import json
import subprocess

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from models import AudioClipSettings
from services.camera_sync import align_camera_group, sync_cameras
from services.storage import load_project
from services.voice_review import compare_voice

router = APIRouter(prefix="/api/projects/{project_id}/sound")


class CameraSyncRequest(BaseModel):
    master_id: str
    secondary_id: str


class CameraGroupRequest(BaseModel):
    master_id: str
    secondary_ids: list[str] = Field(min_length=1, max_length=8)
    reuse: bool = False


class VoiceReviewRequest(BaseModel):
    asset_id: str
    start: float = Field(ge=0)
    duration: float = Field(ge=0.4, le=8)
    audio: AudioClipSettings


def _asset(project, asset_id):
    media = next((a for a in project.assets if a.id == asset_id), None)
    if not media or not media.has_audio or not Path(media.source_path).is_file():
        raise HTTPException(400, "请使用工程中可正常读取且有声的视频素材")
    return media


@router.post("/sync")
def align_cameras(project_id: str, req: CameraSyncRequest):
    if req.master_id == req.secondary_id:
        raise HTTPException(400, "请指定两段不同的录像")
    project = load_project(project_id)
    a = _asset(project, req.master_id)
    b = _asset(project, req.secondary_id)
    if max(a.duration, b.duration) > 3600:
        raise HTTPException(400, "单段超过 60 分钟，请先分段同步")
    try:
        return sync_cameras(Path(a.source_path), Path(b.source_path))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(408, "波形解码超时") from exc


@router.post("/sync-group")
def align_group(project_id: str, req: CameraGroupRequest):
    if req.master_id in req.secondary_ids or len(set(req.secondary_ids)) != len(req.secondary_ids):
        raise HTTPException(400, "同一录像不能占用多个机位")
    project = load_project(project_id)
    master = _asset(project, req.master_id)
    if master.duration > 3600 or master.media_type != "video":
        raise HTTPException(400, "主机位请选择 60 分钟内的有声录像")
    recordings = {a.id: a for a in project.assets}
    seen = {Path(master.source_path).resolve()}
    cameras = []
    for aid in req.secondary_ids:
        asset = recordings.get(aid)
        path = None
        if asset and asset.has_audio and asset.media_type == "video" and asset.duration <= 3600:
            try:
                candidate = Path(asset.source_path).resolve(strict=True)
                if candidate not in seen and candidate.is_file():
                    seen.add(candidate)
                    path = candidate
            except (OSError, RuntimeError, ValueError):
                # Inaccessible removable media must not fail the other angles.
                pass
        cameras.append((aid, path))

    def stream():
        for result in align_camera_group(Path(master.source_path), cameras, reuse=req.reuse):
            yield json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n"

    return StreamingResponse(stream(), media_type="application/x-ndjson")


@router.post("/compare")
def voice_comparison(project_id: str, req: VoiceReviewRequest):
    asset = _asset(load_project(project_id), req.asset_id)
    try:
        return compare_voice(asset, req.audio, req.start, req.duration)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(408, "试听处理超时") from exc
