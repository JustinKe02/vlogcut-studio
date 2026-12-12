from importlib.util import find_spec
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, model_validator

from services.storage import load_project
from services.tasks import task_manager
from services.visual_restore import fetch_model, ready, render_visual_copy

router = APIRouter()


class RestoreRequest(BaseModel):
    clip_id: str
    mode: Literal["night", "x2", "erase", "deflicker", "rife"]
    denoise: float = Field(0.55, ge=0, le=1)
    deflicker_strength: float = Field(.85, gt=0, le=1)
    correct_bands: bool = True
    sample: bool = False
    box: tuple[float, float, float, float] | None = None
    follow: bool = True

    @model_validator(mode="after")
    def check_parameters(self):
        if self.mode == "night" and self.denoise <= 0:
            raise ValueError("请选择降噪强度")
        if self.mode == "erase":
            if not self.box:
                raise ValueError("请先框选物体")
            x, y, w, h = self.box
            if not (0 <= x < x+w <= 1.000001 and 0 <= y < y+h <= 1.000001 and w*h <= 0.65):
                raise ValueError("选区太大或超出画面")
        return self


@router.get("/api/visual-restore/status")
def restore_status():
    return {"x2": ready("x2"), "erase": ready("erase"), "rife": ready("rife"), "opencv": find_spec("cv2") is not None}


@router.post("/api/projects/{pid}/visual-restore/model/{key}")
def prepare_restore_model(pid: str, key: Literal["x2", "erase", "rife"]):
    load_project(pid)

    def job(cb, tid):
        fetch_model(key, cb, lambda: task_manager.is_cancelled(tid))
        return {"key": key}

    return task_manager.submit("ai_model", pid, "下载本地画面修复模型", job)


@router.post("/api/projects/{pid}/visual-restore")
def create_restore_copy(pid: str, req: RestoreRequest):
    project = load_project(pid)
    clip = next((c for c in project.clips if c.id == req.clip_id), None)
    if not clip:
        raise HTTPException(404, "片段已不存在")
    asset = next((a for a in project.assets if a.id == clip.asset_id), None)
    if not asset or asset.source_missing:
        raise HTTPException(404, "原素材离线，请重新定位")
    if req.mode in ("deflicker", "rife") and asset.media_type == "image":
        raise HTTPException(400, "去频闪与补帧需要选择视频片段")
    if req.mode in ("erase", "x2", "rife") and not ready(req.mode):
        raise HTTPException(400, "对应模型未准备或校验失败")

    # Snapshot inputs when submitted. No stale project write when the task finishes.
    def job(cb, tid):
        return render_visual_copy(pid, asset, clip, req, cb, lambda p: task_manager.register_process(tid, p),
                                  lambda: task_manager.is_cancelled(tid))

    title = {"night": "夜景降噪", "x2": "FSRCNN 2× 超分", "erase": "MI-GAN 物体消除",
             "deflicker": "室内 LED 去频闪", "rife": "RIFE 4.9 神经补帧"}[req.mode]
    return task_manager.submit("visual_restore", pid, title, job)
