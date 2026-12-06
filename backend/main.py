import asyncio
import base64
import os
import re
import shutil
import uuid
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles

from config import (
    BASE_DIR,
    DEFAULT_JIANYING_DRAFT_DIR,
    FFMPEG_BIN,
    LUTS_DIR,
    MODELS_DIR,
    PROJECTS_DIR,
)

# Ensure FFmpeg/ffprobe folder is first on PATH for third-party libraries (pyJianYingDraft / demucs)
_ffmpeg_dir = str(Path(FFMPEG_BIN).resolve().parent)
if _ffmpeg_dir and _ffmpeg_dir not in os.environ.get("PATH", ""):
    os.environ["PATH"] = _ffmpeg_dir + os.pathsep + os.environ.get("PATH", "")

from models import (  # noqa: E402
    AddPresetRequest,
    AddSfxRequest,
    AiConfigUpdateRequest,
    AiRoughCutRequest,
    AutoHighlightsRequest,
    AutoReframeRequest,
    BeatDetectRequest,
    BgmClip,
    CleanCacheRequest,
    ColorMatchRequest,
    ColorSettings,
    CreateProjectRequest,
    CropSaveImageRequest,
    ExportJianyingRequest,
    ExportMp4Request,
    ExtractAudioRequest,
    FreezeFrameRequest,
    GenerateChaptersRequest,
    GlossaryUpdateRequest,
    ImportLocalPathsRequest,
    MediaAsset,
    PortraitMattingRequest,
    ProjectState,
    RelinkAssetRequest,
    ReverseClipRequest,
    SaveCoverRequest,
    SeparateRequest,
    StabilizeClipRequest,
    StickerClip,
    SubjectTrackRequest,
    TextOverlay,
    TimelineClip,
    TranscribeRequest,
    TranslateSubtitlesRequest,
    TtsRequest,
    VisualSearchRequest,
    VoiceoverClip,
)
from services.audio_fx import (  # noqa: E402
    SFX_DIR,
    detect_audio_beats,
    ensure_builtin_sfx_library,
)
from services.jianying_export import export_to_jianying_draft  # noqa: E402
from services.matting import run_portrait_matting  # noqa: E402
from services.presets import (  # noqa: E402
    add_color_preset,
    add_overlay_preset,
    add_subtitle_preset,
    delete_preset,
    load_user_presets,
    update_glossary,
)
from services.smart_script import detect_ng_retakes, generate_vlog_chapters  # noqa: E402
from services.svip_ai import (  # noqa: E402
    compute_shot_color_match,
    get_offline_models_status,
    list_local_tts_voices,
    reverse_clip_video,
    stabilize_clip_video,
    synthesize_local_tts_wav,
    translate_subtitles_offline,
)
from services.vision_ai import (  # noqa: E402
    analyze_highlight_shots,
    auto_reframe_clip,
    index_project_visuals,
    search_project_visuals,
    track_subject_in_clip,
)
from services.lut_manager import ensure_builtin_luts, get_lut_path, list_luts  # noqa: E402
from services.media import (  # noqa: E402
    IMAGE_EXTS,
    check_nvenc_support,
    compute_audio_waveform_json,
    convert_voiceover_to_wav,
    create_freeze_frame_video,
    ensure_image_preview_file,
    extract_clip_audio_to_wav,
    generate_proxy_and_assets,
    probe_audio_duration,
    probe_media,
    render_export_mp4,
    save_cropped_image_file,
    write_srt_file,
)
from services.separator import separate_asset_audio  # noqa: E402
from services.storage import (  # noqa: E402
    create_project,
    delete_project,
    list_projects,
    load_project,
    map_subtitles_to_timeline,
    project_dir,
    recompute_v1_timeline,
    restore_project_backup,
    save_project,
)
from services.tasks import task_manager  # noqa: E402
from services.transcriber import transcribe_asset  # noqa: E402

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".m4v", ".avi", ".webm", ".mts", ".m2ts"}
MEDIA_EXTS = VIDEO_EXTS | IMAGE_EXTS

app = FastAPI(title="VlogCut Studio Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def _startup() -> None:
    task_manager.bind_loop(asyncio.get_running_loop())
    ensure_builtin_luts()


def _detect_gpu_info() -> tuple[str, bool]:
    try:
        import torch

        if torch.cuda.is_available():
            return torch.cuda.get_device_name(0), True
    except Exception:
        pass
    return "CPU 模式（等待 PyTorch CUDA 就绪）", False


@app.get("/api/system/info")
def get_system_info():
    gpu_name, cuda_ok = _detect_gpu_info()
    nvenc = check_nvenc_support()
    return {
        "gpu_name": gpu_name,
        "cuda_available": cuda_ok,
        "nvenc_h264": nvenc.get("h264_nvenc", False),
        "nvenc_hevc": nvenc.get("hevc_nvenc", False),
        "ffmpeg_ok": Path(FFMPEG_BIN).exists() or shutil.which("ffmpeg") is not None,
        "jianying_draft_dir": DEFAULT_JIANYING_DRAFT_DIR,
        "luts_dir": str(LUTS_DIR),
        "projects_dir": str(PROJECTS_DIR),
    }


# ---------------- LUT Endpoints ---------------- #
@app.get("/api/luts")
def api_list_luts():
    return list_luts()


@app.post("/api/luts/upload")
async def api_upload_lut(file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".cube"):
        raise HTTPException(status_code=400, detail="请上传标准 .cube 格式的 3D LUT 文件")
    safe_name = Path(file.filename).name
    dest = LUTS_DIR / safe_name
    content = await file.read()
    dest.write_bytes(content)
    for preset in list_luts():
        if preset.id == safe_name:
            return preset
    raise HTTPException(status_code=500, detail="LUT 保存失败")


@app.get("/api/luts/{lut_id}/raw")
def api_get_lut_raw(lut_id: str):
    path = get_lut_path(lut_id)
    if not path:
        raise HTTPException(status_code=404, detail=f"未找到 LUT: {lut_id}")
    return PlainTextResponse(path.read_text(encoding="utf-8", errors="ignore"))


# ---------------- Project CRUD ---------------- #
@app.get("/api/projects")
def api_list_projects():
    return list_projects()


@app.post("/api/projects")
def api_create_project(req: CreateProjectRequest):
    return create_project(req.name, req.aspect_ratio)


@app.get("/api/projects/{project_id}")
def api_get_project(project_id: str):
    try:
        return load_project(project_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.put("/api/projects/{project_id}")
def api_save_project(project_id: str, project: ProjectState):
    if project.id != project_id:
        raise HTTPException(status_code=400, detail="工程 ID 不匹配")
    return save_project(project)


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str):
    delete_project(project_id)
    return {"ok": True}


# ---------------- Media Files Serving (Range Supported) ---------------- #
@app.get("/api/projects/{project_id}/files/{category}/{filename}")
def api_serve_project_file(project_id: str, category: str, filename: str):
    if category not in {"media", "proxies", "audio", "exports", "thumbs"}:
        raise HTTPException(status_code=400, detail="非法文件目录")
    fpath = project_dir(project_id) / category / Path(filename).name
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="文件不存在")
    return FileResponse(fpath)


@app.get("/api/projects/{project_id}/assets/{asset_id}/image")
def api_serve_asset_image(project_id: str, asset_id: str):
    """Serve an EXIF-oriented, high-res RGB preview image directly for instant WebGL & Crop Studio rendering."""
    project = load_project(project_id)
    asset = next((a for a in project.assets if a.id == asset_id), None)
    if not asset:
        raise HTTPException(status_code=404, detail="素材不存在")
    try:
        out_p = ensure_image_preview_file(project_id, asset)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"图片预处理失败: {exc}")
    media_type = "image/png" if out_p.suffix.lower() == ".png" else "image/jpeg"
    return FileResponse(out_p, media_type=media_type)


@app.post("/api/projects/{project_id}/assets/{asset_id}/crop-save")
def api_crop_save_image_asset(project_id: str, asset_id: str, req: CropSaveImageRequest):
    """Permanently crop a photo asset (e.g. 4:3 -> 16:9) and add it as a new project image asset."""
    project = load_project(project_id)
    asset = next((a for a in project.assets if a.id == asset_id), None)
    if not asset:
        raise HTTPException(status_code=404, detail="图片素材不存在")
    out_p = save_cropped_image_file(
        project_id,
        asset,
        top=req.top,
        bottom=req.bottom,
        left=req.left,
        right=req.right,
        rotation=req.rotation,
        flip_horizontal=req.flip_horizontal,
        ratio_label=req.ratio_label,
    )
    project, tasks = _register_media_files(project, [out_p], auto_add_to_timeline=False, sort_by_creation_time=False)
    new_asset = project.assets[-1] if project.assets else None
    return {"project": project, "asset": new_asset, "tasks": tasks}


# ---------------- Media Import & Proxy Generation ---------------- #
def _register_media_files(
    project: ProjectState,
    file_paths: List[Path],
    auto_add_to_timeline: bool = True,
    sort_by_creation_time: bool = True,
):
    new_assets: List[MediaAsset] = []
    for p in file_paths:
        if not p.exists() or not p.is_file():
            continue
        meta = probe_media(p)
        aid = f"asset_{uuid.uuid4().hex[:8]}"
        dev_type = meta["device_type"]
        default_lut = project.device_lut_rules.get(dev_type)
        is_img_asset = meta.get("media_type", "video") == "image"
        asset = MediaAsset(
            id=aid,
            name=p.name,
            source_path=str(p.resolve()),
            image_url=f"/api/projects/{project.id}/assets/{aid}/image" if is_img_asset else None,
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type=dev_type,
            device_label=meta["device_label"],
            creation_time=meta["creation_time"],
            has_audio=meta["has_audio"],
            media_type=meta.get("media_type", "video"),
            default_lut_id=default_lut,
            proxy_status="running",
        )
        new_assets.append(asset)

    if sort_by_creation_time:
        new_assets.sort(key=lambda a: (a.creation_time or "", a.name.lower()))

    project.assets.extend(new_assets)

    if auto_add_to_timeline:
        for asset in new_assets:
            default_end = 4.0 if asset.media_type == "image" else max(0.5, asset.duration)
            clip = TimelineClip(
                id=f"clip_{uuid.uuid4().hex[:8]}",
                asset_id=asset.id,
                track="V1",
                source_start=0.0,
                source_end=default_end,
                timeline_start=0.0,
                speed=1.0,
                color=ColorSettings(
                    lut_id=asset.default_lut_id,
                    lut_enabled=bool(asset.default_lut_id),
                    lut_intensity=1.0,
                ),
            )
            project.clips.append(clip)

    recompute_v1_timeline(project.clips)
    save_project(project)

    # Launch background proxy + thumbnail + filmstrip + waveform tasks
    tasks = []
    for asset in new_assets:
        asset_id = asset.id
        project_id = project.id

        def _make_job(pid: str, aid: str):
            def _job(cb):
                proj = load_project(pid)
                target = next((x for x in proj.assets if x.id == aid), None)
                if not target:
                    return None
                try:
                    updated = generate_proxy_and_assets(pid, target, progress_cb=cb)
                    proj_latest = load_project(pid)
                    for i, x in enumerate(proj_latest.assets):
                        if x.id == aid:
                            proj_latest.assets[i] = updated
                            break
                    save_project(proj_latest)
                    return {"asset_id": aid, "proxy_url": updated.proxy_url}
                except Exception:
                    proj_err = load_project(pid)
                    for x in proj_err.assets:
                        if x.id == aid:
                            x.proxy_status = "error"
                    save_project(proj_err)
                    raise

            return _job

        t = task_manager.submit(
            kind="proxy",
            project_id=project_id,
            title=f"预处理: {asset.name}",
            fn=_make_job(project_id, asset_id),
        )
        tasks.append(t)

    return project, tasks


@app.post("/api/projects/{project_id}/media/upload")
async def api_upload_media(project_id: str, files: List[UploadFile] = File(...)):
    project = load_project(project_id)
    media_dir = project_dir(project_id) / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: List[Path] = []

    for f in files:
        if not f.filename:
            continue
        safe_name = Path(f.filename).name
        dest = media_dir / safe_name
        if dest.exists():
            dest = media_dir / f"{dest.stem}_{uuid.uuid4().hex[:4]}{dest.suffix}"
        with dest.open("wb") as out:
            while chunk := await f.read(1024 * 1024):
                out.write(chunk)
        saved_paths.append(dest)

    if not saved_paths:
        raise HTTPException(status_code=400, detail="未接收到有效视频文件")

    project, tasks = _register_media_files(project, saved_paths, True, True)
    return {"project": project, "tasks": tasks}


@app.post("/api/projects/{project_id}/media/import-paths")
def api_import_local_paths(project_id: str, req: ImportLocalPathsRequest):
    project = load_project(project_id)
    resolved: List[Path] = []
    for raw in req.paths:
        p = Path(raw.strip().strip('"').strip("'"))
        if not p.exists():
            continue
        if p.is_file() and p.suffix.lower() in MEDIA_EXTS:
            resolved.append(p)
        elif p.is_dir():
            for child in sorted(p.iterdir()):
                if child.is_file() and child.suffix.lower() in MEDIA_EXTS:
                    resolved.append(child)

    if not resolved:
        raise HTTPException(status_code=400, detail="未在指定路径找到受支持的视频或图片文件 (.mp4/.mov/.jpg/.png)")

    project, tasks = _register_media_files(
        project, resolved, req.auto_add_to_timeline, req.sort_by_creation_time
    )
    return {"project": project, "tasks": tasks}


@app.post("/api/projects/{project_id}/bgm/upload")
async def api_upload_bgm(
    project_id: str,
    file: UploadFile = File(...),
    track_index: int = Form(0),
    timeline_start: float = Form(0.0),
):
    project = load_project(project_id)
    if not file.filename:
        raise HTTPException(status_code=400, detail="请选择音频文件")
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:6]
    safe_name = f"bgm_{uid}_{Path(file.filename).name}"
    dest = audio_dir / safe_name
    dest.write_bytes(await file.read())
    dur = probe_audio_duration(dest)
    wf_json = audio_dir / f"bgm_{uid}_wf.json"
    wf_url = None
    if compute_audio_waveform_json(dest, wf_json, dur):
        wf_url = f"/api/projects/{project_id}/files/audio/{wf_json.name}"
    ti = max(0, min(7, int(track_index)))
    bgm = BgmClip(
        id=f"bgm_{uuid.uuid4().hex[:8]}",
        name=Path(file.filename).name,
        file_path=str(dest),
        audio_url=f"/api/projects/{project_id}/files/audio/{safe_name}",
        duration=dur,
        timeline_start=max(0.0, float(timeline_start)),
        source_start=0.0,
        source_end=dur,
        track_index=ti,
        kind="bgm",
        waveform_url=wf_url,
    )
    project.audio_track_count = max(project.audio_track_count, ti + 1)
    project.bgm_clips.append(bgm)
    save_project(project)
    return {"project": project}


@app.post("/api/projects/{project_id}/clips/{clip_id}/extract-audio")
def api_extract_clip_audio(project_id: str, clip_id: str, req: ExtractAudioRequest):
    """Jianying-style 分离音频: extract clip audio onto an independent audio track & mute video clip audio."""
    project = load_project(project_id)
    clip = next((c for c in project.clips if c.id == clip_id), None)
    if not clip:
        raise HTTPException(status_code=404, detail="片段不存在")
    asset = next((a for a in project.assets if a.id == clip.asset_id), None)
    if not asset or not asset.has_audio:
        raise HTTPException(status_code=400, detail="该素材没有音轨")
    out_wav, dur, wf_url = extract_clip_audio_to_wav(project_id, asset, clip, kind=req.kind)
    # Pick a clean audio track slot
    ti = max(0, min(7, int(req.track_index)))
    kind_label = {"original": "分离音频", "vocals": "分离人声", "background": "分离背景音"}.get(req.kind, "分离音频")
    extracted = BgmClip(
        id=f"ext_{uuid.uuid4().hex[:8]}",
        name=f"{Path(asset.name).stem} ({kind_label})",
        file_path=str(out_wav),
        audio_url=f"/api/projects/{project_id}/files/audio/{out_wav.name}",
        duration=dur,
        timeline_start=max(0.0, clip.timeline_start),
        source_start=0.0,
        source_end=dur,
        volume=1.0,
        ducking_enabled=False,
        fade_in=0.0,
        fade_out=0.0,
        track_index=ti,
        kind="extracted",
        waveform_url=wf_url,
    )
    # Mute embedded audio on the source clip so there's zero double-audio!
    clip.audio.vocals_volume = 0.0
    clip.audio.background_volume = 0.0
    project.audio_track_count = max(project.audio_track_count, ti + 1)
    project.bgm_clips.append(extracted)
    save_project(project)
    return {"project": project, "audio_clip": extracted}


@app.post("/api/projects/{project_id}/voiceover/upload")
async def api_upload_voiceover(
    project_id: str,
    file: UploadFile = File(...),
    timeline_start: float = Form(0.0),
    name: str = Form("后期旁白"),
):
    project = load_project(project_id)
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:6]
    raw_tmp = audio_dir / f".tmp_vo_{uid}_{Path(file.filename or 'rec.webm').name}"
    dst_wav = audio_dir / f"vo_{uid}.wav"
    raw_tmp.write_bytes(await file.read())
    try:
        dur = convert_voiceover_to_wav(raw_tmp, dst_wav)
    finally:
        try:
            raw_tmp.unlink()
        except Exception:
            pass
    vo = VoiceoverClip(
        id=f"vo_{uid}",
        name=name or f"旁白 {len(project.voiceover_clips) + 1}",
        file_path=str(dst_wav),
        audio_url=f"/api/projects/{project_id}/files/audio/{dst_wav.name}",
        duration=dur,
        timeline_start=max(0.0, float(timeline_start)),
        volume=1.15,
    )
    project.voiceover_clips.append(vo)
    save_project(project)
    return {"project": project, "voiceover": vo}


@app.post("/api/projects/{project_id}/media/freeze-frame")
def api_freeze_frame(project_id: str, req: FreezeFrameRequest):
    project = load_project(project_id)
    clip_idx = next((i for i, c in enumerate(project.clips) if c.id == req.clip_id), None)
    if clip_idx is None:
        raise HTTPException(status_code=404, detail="未找到目标片段")
    src_clip = project.clips[clip_idx]
    src_asset = next((a for a in project.assets if a.id == src_clip.asset_id), None)
    if not src_asset:
        raise HTTPException(status_code=404, detail="未找到关联素材")

    freeze_mp4 = create_freeze_frame_video(project_id, src_asset, req.source_time, req.duration)
    meta = probe_media(freeze_mp4)
    aid = f"asset_{uuid.uuid4().hex[:8]}"
    new_asset = MediaAsset(
        id=aid,
        name=freeze_mp4.name,
        source_path=str(freeze_mp4.resolve()),
        duration=meta["duration"],
        width=meta["width"],
        height=meta["height"],
        fps=meta["fps"],
        codec=meta["codec"],
        pix_fmt=meta["pix_fmt"],
        bit_depth=meta["bit_depth"],
        device_type=src_asset.device_type,
        device_label="定格画面",
        creation_time=meta["creation_time"],
        has_audio=False,
        default_lut_id=src_clip.color.lut_id,
        proxy_status="running",
    )
    new_asset = generate_proxy_and_assets(project_id, new_asset)
    project.assets.append(new_asset)

    # Split src_clip at req.source_time and insert the freeze clip in between!
    freeze_clip = TimelineClip(
        id=f"clip_{uuid.uuid4().hex[:8]}",
        asset_id=new_asset.id,
        track=src_clip.track,
        source_start=0.0,
        source_end=new_asset.duration,
        timeline_start=src_clip.timeline_start,
        speed=1.0,
        color=src_clip.color.model_copy(),
        transform=src_clip.transform.model_copy(),
    )

    cut_t = max(src_clip.source_start, min(src_clip.source_end, req.source_time))
    new_clips = list(project.clips)
    if cut_t - src_clip.source_start >= 0.08 and src_clip.source_end - cut_t >= 0.08:
        left_c = src_clip.model_copy(update={"source_end": round(cut_t, 3)})
        right_c = src_clip.model_copy(
            update={"id": f"clip_{uuid.uuid4().hex[:8]}", "source_start": round(cut_t, 3)}
        )
        new_clips[clip_idx : clip_idx + 1] = [left_c, freeze_clip, right_c]
    else:
        new_clips.insert(clip_idx + 1, freeze_clip)

    project.clips = new_clips
    recompute_v1_timeline(project.clips)
    save_project(project)
    return {"project": project, "freeze_clip_id": freeze_clip.id}


@app.post("/api/luts/import-paths")
def api_import_lut_paths(req: ImportLocalPathsRequest):
    copied = []
    for raw in req.paths:
        p = Path(raw.strip().strip('"').strip("'"))
        if p.exists() and p.is_file() and p.suffix.lower() == ".cube":
            dest = LUTS_DIR / p.name
            if p.resolve() != dest.resolve():
                shutil.copy2(p, dest)
            copied.append(dest.name)
    return {"imported": copied, "luts": list_luts()}


# ---------------- 100% Local Offline AI Endpoints: TTS, Translation, Stabilize, Reverse & Color Match ---------------- #
@app.get("/api/models/offline-status")
def api_offline_models_status():
    return get_offline_models_status()


@app.get("/api/tts/voices")
def api_list_tts_voices():
    return list_local_tts_voices()


@app.post("/api/projects/{project_id}/tts")
async def api_generate_tts(project_id: str, req: TtsRequest):
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="请输入需要朗读的旁白文案")
    project = load_project(project_id)
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:6]
    dst_wav = audio_dir / f"tts_{uid}.wav"
    try:
        dur = await asyncio.to_thread(synthesize_local_tts_wav, req.text, req.voice, req.rate, dst_wav)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"本地离线配音生成失败: {exc}")

    short_label = req.name.strip() or f"本地配音: {req.text.strip()[:12]}"
    vo = VoiceoverClip(
        id=f"tts_{uid}",
        name=short_label,
        file_path=str(dst_wav),
        audio_url=f"/api/projects/{project_id}/files/audio/{dst_wav.name}",
        duration=dur,
        timeline_start=max(0.0, float(req.timeline_start)),
        volume=1.1,
    )
    project.voiceover_clips.append(vo)
    save_project(project)
    return {"project": project, "voiceover": vo}


@app.post("/api/projects/{project_id}/subtitles/translate")
def api_translate_subtitles(project_id: str, req: TranslateSubtitlesRequest):
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        updated = translate_subtitles_offline(
            proj.subtitles,
            target_lang=req.target_lang,
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )
        proj.subtitles = updated
        save_project(proj)
        return {"translated": sum(1 for s in updated if s.secondary_text)}

    return task_manager.submit(
        kind="transcribe",
        project_id=project_id,
        title=f"本地离线双语翻译 ({req.target_lang})",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/stabilize")
def api_stabilize_clip(project_id: str, req: StabilizeClipRequest):
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        clip_idx = next((i for i, c in enumerate(proj.clips) if c.id == req.clip_id), None)
        if clip_idx is None:
            raise ValueError("未找到要防抖的目标片段")
        clip = proj.clips[clip_idx]
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联原素材")

        out_mp4 = stabilize_clip_video(
            project_id,
            asset,
            clip,
            strength=req.strength,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
        )
        meta = probe_media(out_mp4)
        aid = f"asset_{uuid.uuid4().hex[:8]}"
        new_asset = MediaAsset(
            id=aid,
            name=out_mp4.name,
            source_path=str(out_mp4.resolve()),
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type=asset.device_type,
            device_label=f"已防抖 ({req.strength})",
            creation_time=meta["creation_time"],
            has_audio=meta["has_audio"],
            default_lut_id=clip.color.lut_id,
            proxy_status="running",
        )
        new_asset = generate_proxy_and_assets(project_id, new_asset)

        p_latest = load_project(project_id)
        p_latest.assets.append(new_asset)
        for c in p_latest.clips:
            if c.id == req.clip_id:
                c.asset_id = new_asset.id
                c.source_start = 0.0
                c.source_end = new_asset.duration
                break
        recompute_v1_timeline(p_latest.clips)
        save_project(p_latest)
        cb(100, f"防抖增稳完成，已替换片段为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title=f"本地视频防抖 ({req.strength})",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/reverse")
def api_reverse_clip(project_id: str, req: ReverseClipRequest):
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到要倒放的目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联原素材")

        out_mp4 = reverse_clip_video(
            project_id,
            asset,
            clip,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
        )
        meta = probe_media(out_mp4)
        aid = f"asset_{uuid.uuid4().hex[:8]}"
        new_asset = MediaAsset(
            id=aid,
            name=out_mp4.name,
            source_path=str(out_mp4.resolve()),
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type=asset.device_type,
            device_label="倒放片段",
            creation_time=meta["creation_time"],
            has_audio=meta["has_audio"],
            default_lut_id=clip.color.lut_id,
            proxy_status="running",
        )
        new_asset = generate_proxy_and_assets(project_id, new_asset)

        p_latest = load_project(project_id)
        p_latest.assets.append(new_asset)
        for c in p_latest.clips:
            if c.id == req.clip_id:
                c.asset_id = new_asset.id
                c.source_start = 0.0
                c.source_end = new_asset.duration
                break
        recompute_v1_timeline(p_latest.clips)
        save_project(p_latest)
        cb(100, f"倒放渲染完成，已替换片段为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title="本地视频倒放",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/color-match")
def api_color_match_clip(project_id: str, req: ColorMatchRequest):
    project = load_project(project_id)
    tgt_clip = next((c for c in project.clips if c.id == req.target_clip_id), None)
    ref_clip = next((c for c in project.clips if c.id == req.reference_clip_id), None)
    if not tgt_clip or not ref_clip:
        raise HTTPException(status_code=404, detail="未找到目标片段或参考镜头")
    tgt_asset = next((a for a in project.assets if a.id == tgt_clip.asset_id), None)
    ref_asset = next((a for a in project.assets if a.id == ref_clip.asset_id), None)
    if not tgt_asset or not ref_asset:
        raise HTTPException(status_code=404, detail="未找到关联素材")
    try:
        patch = compute_shot_color_match(ref_asset, ref_clip, tgt_asset, tgt_clip)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"镜头色彩匹配失败: {exc}")
    return {"color_patch": patch}


@app.post("/api/projects/{project_id}/media/relink")
def api_relink_missing_media(project_id: str, req: RelinkAssetRequest):
    project = load_project(project_id)
    p = Path(req.new_path.strip().strip('"').strip("'"))
    if not p.exists():
        raise HTTPException(status_code=400, detail=f"指定路径不存在: {p}")

    relinked = 0
    if p.is_file() and req.asset_id:
        for a in project.assets:
            if a.id == req.asset_id:
                a.source_path = str(p.resolve())
                a.source_missing = False
                relinked += 1
                break
    elif p.is_dir():
        by_name: Dict[str, Path] = {}
        for child in p.rglob("*"):
            if child.is_file() and child.suffix.lower() in VIDEO_EXTS:
                by_name.setdefault(child.name.lower(), child)
        for a in project.assets:
            if req.asset_id and a.id != req.asset_id:
                continue
            cand = by_name.get(Path(a.source_path).name.lower()) or by_name.get(a.name.lower())
            if cand and cand.exists():
                a.source_path = str(cand.resolve())
                a.source_missing = False
                relinked += 1
    else:
        raise HTTPException(status_code=400, detail="请选择目标视频文件或包含原素材的文件夹")

    save_project(project)
    return {"project": project, "relinked": relinked}


@app.post("/api/projects/{project_id}/media/save-cover")
def api_save_cover_image(project_id: str, req: SaveCoverRequest):
    project = load_project(project_id)
    exports_dir = project_dir(project.id) / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)
    m = re.match(r"^data:image/(png|jpeg|jpg);base64,(.+)$", req.image_data_url, flags=re.DOTALL)
    if not m:
        raise HTTPException(status_code=400, detail="无效的封面图片数据")
    ext = "jpg" if m.group(1) in ("jpeg", "jpg") else "png"
    raw = base64.b64decode(m.group(2))
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    stem = re.sub(r'[\\/:*?"<>|]+', "_", req.filename or f"Cover_{project.name}_{ts}")
    out_path = exports_dir / f"{stem}.{ext}"
    out_path.write_bytes(raw)
    return {
        "cover_path": str(out_path),
        "cover_url": f"/api/projects/{project.id}/files/exports/{out_path.name}",
    }


# ---------------- Personal Presets, Glossary & F-Drive Cache Management ---------------- #
@app.get("/api/presets")
def api_get_presets():
    return load_user_presets()


@app.post("/api/presets/glossary")
def api_update_glossary(req: GlossaryUpdateRequest):
    return update_glossary(req.terms, req.replacements)


@app.post("/api/presets/subtitle")
def api_add_subtitle_preset(req: AddPresetRequest):
    return add_subtitle_preset(req.name, req.payload)


@app.post("/api/presets/color")
def api_add_color_preset(req: AddPresetRequest):
    return add_color_preset(req.name, req.payload)


@app.post("/api/presets/overlay")
def api_add_overlay_preset(req: AddPresetRequest):
    return add_overlay_preset(req.name, req.payload)


@app.delete("/api/presets/{kind}/{preset_id}")
def api_delete_preset(kind: str, preset_id: str):
    if kind not in ("subtitle", "color", "overlay"):
        raise HTTPException(status_code=400, detail="未知预设类型")
    return delete_preset(kind, preset_id)


@app.post("/api/projects/{project_id}/restore-backup")
def api_restore_project_backup(project_id: str):
    try:
        proj = restore_project_backup(project_id)
        return {"project": proj}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/projects/{project_id}/export/srt")
def api_export_srt_only(project_id: str):
    project = load_project(project_id)
    mapped = map_subtitles_to_timeline(project)
    if not mapped:
        raise HTTPException(status_code=400, detail="当前时间轴上没有可导出的有效字幕")
    exports_dir = project_dir(project.id) / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    safe = re.sub(r'[\\/:*?"<>|]+', "_", project.name or "subtitles")
    srt_path = write_srt_file(mapped, exports_dir / f"{safe}_{ts}.srt")
    return {
        "srt_path": str(srt_path),
        "srt_url": f"/api/projects/{project.id}/files/exports/{srt_path.name}",
        "count": len(mapped),
    }


# ---------------- Stage 3/4 Smart Vision: Auto-Reframe, Subject Tracking, Semantic Search & Highlights ---------------- #
@app.post("/api/projects/{project_id}/media/auto-reframe")
def api_auto_reframe_clip(project_id: str, req: AutoReframeRequest):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联素材")
        kfs = auto_reframe_clip(asset, clip, smoothness=req.smoothness, progress_cb=cb)
        p_latest = load_project(project_id)
        for c in p_latest.clips:
            if c.id == req.clip_id:
                c.transform.fit_mode = "cover"
                c.keyframes = kfs
                break
        p_latest.aspect_ratio = "9:16"
        save_project(p_latest)
        return {"keyframes": len(kfs)}

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title="横转竖自动追人重构图 (9:16)",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/track-subject")
def api_track_subject(project_id: str, req: SubjectTrackRequest):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联素材")
        tkfs = track_subject_in_clip(
            asset,
            clip,
            target_mode=req.target_mode,
            init_x=req.init_x,
            init_y=req.init_y,
            progress_cb=cb,
        )
        p_latest = load_project(project_id)
        dur = max(0.5, (clip.source_end - clip.source_start) / max(0.1, clip.speed))
        if req.overlay_id:
            for ov in p_latest.text_overlays:
                if ov.id == req.overlay_id:
                    ov.timeline_start = clip.timeline_start
                    ov.duration = dur
                    ov.track_keyframes = tkfs
                    break
            ov_id = req.overlay_id
        else:
            ov_id = f"ov_tr_{uuid.uuid4().hex[:6]}"
            p_latest.text_overlays.append(
                TextOverlay(
                    id=ov_id,
                    text=req.label_text.strip() or "📍 主体跟随",
                    subtext="",
                    style="location_badge",
                    timeline_start=clip.timeline_start,
                    duration=dur,
                    pos_x=tkfs[0].pos_x if tkfs else 0.5,
                    pos_y=tkfs[0].pos_y if tkfs else 0.3,
                    font_size=30,
                    track_keyframes=tkfs,
                )
            )
        save_project(p_latest)
        return {"overlay_id": ov_id, "points": len(tkfs)}

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title="本地主体跟踪绑定贴片",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/search/index")
def api_index_project_visuals(project_id: str):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        return index_project_visuals(proj, progress_cb=cb)

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title="构建本地中文 CLIP 视觉索引",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/search/query")
def api_search_project_visuals(project_id: str, req: VisualSearchRequest):
    proj = load_project(project_id)
    try:
        return search_project_visuals(proj, req.query, top_k=req.top_k)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"本地语义搜镜头失败: {exc}")


@app.post("/api/projects/{project_id}/media/auto-highlights")
def api_auto_highlights(project_id: str, req: AutoHighlightsRequest):
    proj = load_project(project_id)
    try:
        return analyze_highlight_shots(proj, max_shots=req.max_shots, clip_len_sec=req.clip_len_sec)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"精彩镜头分析失败: {exc}")


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for f in path.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except Exception:
                pass
    return total


@app.get("/api/system/cache")
def api_get_cache_stats():
    proxies_b = 0
    thumbs_b = 0
    audio_b = 0
    exports_b = 0
    if PROJECTS_DIR.exists():
        for pdir in PROJECTS_DIR.iterdir():
            if not pdir.is_dir():
                continue
            proxies_b += _dir_size_bytes(pdir / "proxies")
            thumbs_b += _dir_size_bytes(pdir / "thumbs")
            audio_b += _dir_size_bytes(pdir / "audio")
            exports_b += _dir_size_bytes(pdir / "exports")
    models_b = _dir_size_bytes(MODELS_DIR)
    to_mb = lambda b: round(b / (1024 * 1024), 1)
    return {
        "proxies_mb": to_mb(proxies_b),
        "thumbs_mb": to_mb(thumbs_b),
        "audio_mb": to_mb(audio_b),
        "exports_mb": to_mb(exports_b),
        "models_mb": to_mb(models_b),
        "total_mb": to_mb(proxies_b + thumbs_b + audio_b + exports_b + models_b),
        "models_dir": str(MODELS_DIR),
        "projects_dir": str(PROJECTS_DIR),
    }


@app.post("/api/system/cache/clean")
def api_clean_cache(req: CleanCacheRequest):
    freed = 0
    if PROJECTS_DIR.exists():
        for pdir in PROJECTS_DIR.iterdir():
            if not pdir.is_dir():
                continue
            for sub in req.targets:
                target_dir = pdir / sub
                if target_dir.exists() and target_dir.is_dir():
                    freed += _dir_size_bytes(target_dir)
                    for child in target_dir.iterdir():
                        try:
                            if child.is_file():
                                child.unlink()
                            elif child.is_dir():
                                shutil.rmtree(child, ignore_errors=True)
                        except Exception:
                            pass
    return {"freed_mb": round(freed / (1024 * 1024), 1), "cache": api_get_cache_stats()}


# ---------------- SVIP Wave-2 AI Endpoints: Portrait Matting, Smart NG & Auto Chapters ---------------- #
@app.post("/api/projects/{project_id}/media/portrait-matting")
def api_portrait_matting(project_id: str, req: PortraitMattingRequest):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联原素材")

        out_mp4, is_alpha_packed = run_portrait_matting(
            project_id,
            asset,
            clip,
            mode=req.mode,
            blur_strength=req.blur_strength,
            progress_cb=cb,
        )
        meta = probe_media(out_mp4)
        aid = f"asset_{uuid.uuid4().hex[:8]}"
        mode_lbl = {
            "transparent": "AI透明抠像",
            "bokeh": "AI背景虚化",
            "green_screen": "AI纯绿幕",
        }.get(req.mode, "AI抠像")

        new_asset = MediaAsset(
            id=aid,
            name=out_mp4.name,
            source_path=str(out_mp4.resolve()),
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"] // 2 if is_alpha_packed else meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type=asset.device_type,
            device_label=mode_lbl,
            creation_time=meta["creation_time"],
            has_audio=meta["has_audio"],
            default_lut_id=clip.color.lut_id,
            proxy_status="running",
            alpha_packed=is_alpha_packed,
        )
        new_asset = generate_proxy_and_assets(project_id, new_asset)

        p_latest = load_project(project_id)
        p_latest.assets.append(new_asset)
        if is_alpha_packed:
            # Place transparent portrait cutout directly on V2 track at same timeline position!
            v2_clip = TimelineClip(
                id=f"clip_{uuid.uuid4().hex[:8]}",
                asset_id=new_asset.id,
                track="V2",
                source_start=0.0,
                source_end=new_asset.duration,
                timeline_start=clip.timeline_start,
                speed=clip.speed,
                color=clip.color.model_copy(),
                transform=clip.transform.model_copy(),
            )
            p_latest.clips.append(v2_clip)
            done_msg = f"AI 无绿幕人像抠像完成，已自动叠加到 V2 透明轨道 ({new_asset.name})"
        else:
            for c in p_latest.clips:
                if c.id == req.clip_id:
                    c.asset_id = new_asset.id
                    c.source_start = 0.0
                    c.source_end = new_asset.duration
                    break
            done_msg = f"{mode_lbl} 渲染完成，已替换当前片段 ({new_asset.name})"

        recompute_v1_timeline(p_latest.clips)
        save_project(p_latest)
        cb(100, done_msg)
        return {"asset_id": new_asset.id, "alpha_packed": is_alpha_packed}

    mode_title = {"transparent": "无绿幕透明抠像", "bokeh": "单反背景虚化", "green_screen": "生成纯绿幕"}.get(
        req.mode, "人像抠像"
    )
    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title=f"AI {mode_title}",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/script/detect-ng")
def api_detect_ng_retakes(project_id: str):
    project = load_project(project_id)
    return detect_ng_retakes(project)


@app.post("/api/projects/{project_id}/script/generate-chapters")
def api_generate_chapters(project_id: str, req: GenerateChaptersRequest):
    project = load_project(project_id)
    return generate_vlog_chapters(project, max_chapters=req.max_chapters)


# ---------------- AI Operations: Vocal/BG Separation & Transcription ---------------- #
@app.post("/api/projects/{project_id}/separate")
def api_separate_audio(project_id: str, req: SeparateRequest):
    load_project(project_id)  # verify exists

    def _job(cb):
        proj = load_project(project_id)
        targets = [a for a in proj.assets if a.id in req.asset_ids and a.has_audio]
        if not targets:
            raise ValueError("所选素材没有可分离的音轨")

        total = len(targets)
        results = []
        for idx, asset in enumerate(targets):
            # Mark running
            p_cur = load_project(project_id)
            for x in p_cur.assets:
                if x.id == asset.id:
                    x.separation_status = "running"
            save_project(p_cur)

            def sub_cb(sub_pct: float, msg: str):
                overall = (idx / total) * 100.0 + (sub_pct / total)
                cb(overall, f"[{idx + 1}/{total}] {asset.name}: {msg}")

            try:
                voc_p, bg_p, model_name = separate_asset_audio(
                    project_id, asset, quality=req.quality, progress_cb=sub_cb
                )
                p_done = load_project(project_id)
                for x in p_done.assets:
                    if x.id == asset.id:
                        x.vocals_wav_path = str(voc_p)
                        x.background_wav_path = str(bg_p)
                        x.vocals_url = f"/api/projects/{project_id}/files/audio/{voc_p.name}"
                        x.background_url = f"/api/projects/{project_id}/files/audio/{bg_p.name}"
                        x.separation_status = "done"
                        x.separation_model = model_name
                save_project(p_done)
                results.append({"asset_id": asset.id, "model": model_name})
            except Exception:
                p_err = load_project(project_id)
                for x in p_err.assets:
                    if x.id == asset.id:
                        x.separation_status = "error"
                save_project(p_err)
                raise

        cb(100, f"已完成 {total} 个素材的人声与背景分离")
        return {"separated": results}

    return task_manager.submit(
        kind="separate",
        project_id=project_id,
        title=f"人声/背景分离 ({'高保真' if req.quality == 'high' else '极速'})",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/transcribe")
def api_transcribe(project_id: str, req: TranscribeRequest):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        targets = [a for a in proj.assets if a.id in req.asset_ids and a.has_audio]
        if not targets:
            raise ValueError("所选素材没有音轨可识别")

        total = len(targets)
        total_subs = 0
        for idx, asset in enumerate(targets):
            p_cur = load_project(project_id)
            for x in p_cur.assets:
                if x.id == asset.id:
                    x.transcription_status = "running"
            save_project(p_cur)

            def sub_cb(sub_pct: float, msg: str):
                overall = (idx / total) * 100.0 + (sub_pct / total)
                cb(overall, f"[{idx + 1}/{total}] {msg}")

            try:
                subs = transcribe_asset(
                    asset,
                    model_size=req.model_size,
                    language=req.language,
                    detect_silence=req.detect_silence,
                    min_silence_sec=req.min_silence_sec,
                    progress_cb=sub_cb,
                )
                p_done = load_project(project_id)
                # Replace subtitles for this asset while preserving other assets' subtitles
                p_done.subtitles = [s for s in p_done.subtitles if s.asset_id != asset.id] + subs
                for x in p_done.assets:
                    if x.id == asset.id:
                        x.transcription_status = "done"
                save_project(p_done)
                total_subs += len(subs)
            except Exception:
                p_err = load_project(project_id)
                for x in p_err.assets:
                    if x.id == asset.id:
                        x.transcription_status = "error"
                save_project(p_err)
                raise

        cb(100, f"语音转文字完成，共生成 {total_subs} 条台词与静音标记")
        return {"subtitle_items": total_subs}

    return task_manager.submit(
        kind="transcribe",
        project_id=project_id,
        title=f"语音转文字 ({req.model_size})",
        fn=_job,
    )


# ---------------- Built-in Offline SFX, Beat Detection & Sticker Upload ---------------- #
@app.get("/api/sfx")
def api_list_sfx():
    return {"items": ensure_builtin_sfx_library()}


@app.get("/api/sfx/{sfx_id}/file")
def api_get_sfx_file(sfx_id: str):
    items = ensure_builtin_sfx_library()
    item = next((x for x in items if x["id"] == sfx_id), None)
    if not item:
        raise HTTPException(status_code=404, detail="音效不存在")
    p = Path(item["file_path"])
    if not p.exists():
        raise HTTPException(status_code=404, detail="音效文件不存在")
    return FileResponse(p, media_type="audio/wav")


@app.post("/api/projects/{project_id}/sfx/add")
def api_add_sfx_to_project(project_id: str, req: AddSfxRequest):
    project = load_project(project_id)
    items = ensure_builtin_sfx_library()
    item = next((x for x in items if x["id"] == req.sfx_id), None)
    if not item:
        raise HTTPException(status_code=404, detail="音效不存在")
    src = Path(item["file_path"])
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    cid = f"sfx_{uuid.uuid4().hex[:8]}"
    dst = audio_dir / f"{cid}_{src.name}"
    shutil.copy2(src, dst)
    dur = probe_audio_duration(dst) or float(item.get("duration") or 0.6)
    wf_url = None
    try:
        wf_path = audio_dir / f"{cid}_waveform.json"
        if compute_audio_waveform_json(dst, wf_path):
            wf_url = f"/api/projects/{project_id}/files/audio/{wf_path.name}"
    except Exception:
        wf_url = None

    clip = BgmClip(
        id=cid,
        name=item["name"],
        file_path=str(dst),
        audio_url=f"/api/projects/{project_id}/files/audio/{dst.name}",
        duration=dur,
        timeline_start=max(0.0, float(req.timeline_start)),
        source_start=0.0,
        source_end=dur,
        volume=0.85,
        ducking_enabled=False,
        fade_in=0.0,
        fade_out=0.05,
        track_index=max(0, min(7, int(req.track_index))),
        kind="sfx",
        waveform_url=wf_url,
    )
    project.bgm_clips.append(clip)
    if clip.track_index + 1 > project.audio_track_count:
        project.audio_track_count = min(8, clip.track_index + 1)
    save_project(project)
    return {"project": project, "clip": clip}


@app.post("/api/projects/{project_id}/audio/{bgm_id}/detect-beats")
def api_detect_bgm_beats(project_id: str, bgm_id: str, req: BeatDetectRequest):
    project = load_project(project_id)
    bgm = next((b for b in project.bgm_clips if b.id == bgm_id), None)
    if not bgm:
        raise HTTPException(status_code=404, detail="音频片段不存在")
    p = Path(bgm.file_path)
    if not p.exists():
        raise HTTPException(status_code=404, detail="音频源文件不存在")
    beats = detect_audio_beats(p, sensitivity=req.sensitivity)
    bgm.beat_markers = beats
    save_project(project)
    return {"project": project, "beats": beats}


@app.post("/api/projects/{project_id}/stickers/upload")
async def api_upload_sticker(
    project_id: str,
    file: UploadFile = File(...),
    timeline_start: float = Form(0.0),
    duration: float = Form(3.0),
):
    project = load_project(project_id)
    ext = Path(file.filename or "sticker.png").suffix.lower()
    if ext not in {".png", ".gif", ".webp", ".jpg", ".jpeg", ".bmp"}:
        raise HTTPException(status_code=400, detail="仅支持 PNG/GIF/WebP/JPG 贴纸图片")
    media_dir = project_dir(project_id) / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    sid = f"stk_{uuid.uuid4().hex[:8]}"
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(file.filename or "sticker").stem)[:40] or "sticker"
    dst = media_dir / f"{sid}_{safe_stem}{ext}"
    data = await file.read()
    dst.write_bytes(data)
    sticker = StickerClip(
        id=sid,
        name=safe_stem,
        kind="image",
        content=f"/api/projects/{project_id}/files/media/{dst.name}",
        file_path=str(dst),
        timeline_start=max(0.0, float(timeline_start)),
        duration=max(0.3, min(60.0, float(duration))),
        pos_x=0.5,
        pos_y=0.35,
        scale=1.0,
        rotation=0.0,
        opacity=1.0,
    )
    project.sticker_clips.append(sticker)
    save_project(project)
    return {"project": project, "sticker": sticker}


# ---------------- Export Endpoints ---------------- #
@app.post("/api/projects/{project_id}/export/mp4")
def api_export_mp4(project_id: str, req: ExportMp4Request):
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        return render_export_mp4(
            proj,
            req,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    fmt_label = req.export_format.upper()
    title = (
        f"导出 {fmt_label} ({req.resolution} {req.bit_depth}-bit)"
        if req.export_format == "mp4"
        else f"导出 {fmt_label}"
    )
    return task_manager.submit(
        kind="export_mp4",
        project_id=project_id,
        title=title,
        fn=_job,
    )


@app.post("/api/projects/{project_id}/export/jianying")
def api_export_jianying(project_id: str, req: ExportJianyingRequest):
    load_project(project_id)

    def _job(cb):
        proj = load_project(project_id)
        return export_to_jianying_draft(proj, req, progress_cb=cb)

    return task_manager.submit(
        kind="export_jianying",
        project_id=project_id,
        title=f"导出剪映草稿 ({'色彩预还原' if req.log_mode == 'lut_baked' else '极速原片'})",
        fn=_job,
    )


# ---------------- Task Status & WebSocket ---------------- #
@app.get("/api/tasks")
def api_list_tasks(project_id: Optional[str] = None):
    return task_manager.list_for_project(project_id)


@app.get("/api/tasks/{task_id}")
def api_get_task(task_id: str):
    t = task_manager.get(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="任务不存在")
    return t


@app.post("/api/tasks/{task_id}/cancel")
def api_cancel_task(task_id: str):
    t = task_manager.cancel(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="任务不存在")
    return t


@app.websocket("/ws/tasks")
async def ws_tasks(websocket: WebSocket):
    await websocket.accept()
    q = task_manager.subscribe()
    try:
        while True:
            payload = await q.get()
            await websocket.send_json(payload)
    except WebSocketDisconnect:
        pass
    finally:
        task_manager.unsubscribe(q)


# ---------------- Serve Built Frontend Bundle ---------------- #
_frontend_dist = BASE_DIR / "frontend" / "dist"
if _frontend_dist.exists():
    app.mount("/assets", StaticFiles(directory=str(_frontend_dist / "assets")), name="assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith("api/") or full_path.startswith("ws/"):
            raise HTTPException(status_code=404)
        index_html = _frontend_dist / "index.html"
        if index_html.exists():
            return FileResponse(index_html)
        raise HTTPException(status_code=404, detail="前端尚未构建")
