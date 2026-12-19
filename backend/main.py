import asyncio
import base64
import os
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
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
    detect_jianying_draft_dir,
    find_jianying_executable,
)

# Ensure FFmpeg/ffprobe folder is first on PATH for third-party libraries (pyJianYingDraft / demucs)
_ffmpeg_dir = str(Path(FFMPEG_BIN).resolve().parent)
if _ffmpeg_dir and _ffmpeg_dir not in os.environ.get("PATH", ""):
    os.environ["PATH"] = _ffmpeg_dir + os.pathsep + os.environ.get("PATH", "")

from models import (  # noqa: E402
    MaskSettings,
    AddPresetRequest,
    AddSfxRequest,
    AgentActiveProjectRequest,
    AgentExecuteRequest,
    AutoHighlightsRequest,
    AutoReframeRequest,
    BeatDetectRequest,
    BgmClip,
    CleanCacheRequest,
    ColorMatchRequest,
    ColorSettings,
    CreateProjectRequest,
    CropSaveImageRequest,
    DuplicateProjectRequest,
    ExportBatchSequencesRequest,
    ExportJianyingRequest,
    ExportMp4Request,
    ExtractAudioRequest,
    FreezeFrameRequest,
    GenerateChaptersRequest,
    GlossaryUpdateRequest,
    ImportLocalPathsRequest,
    MatchScriptRequest,
    MediaAsset,
    ModelManageRequest,
    ObjectRemovalRequest,
    PortraitMattingRequest,
    PrivacyBlurRequest,
    ProjectState,
    RebuildProxiesRequest,
    RelinkAssetRequest,
    RestoreBackupRequest,
    ReverseClipRequest,
    SaveCoverRequest,
    SeparateRequest,
    SpeedCurvePoint,
    StabilizeClipRequest,
    StickerClip,
    StrictOfflineRequest,
    SubjectTrackRequest,
    SubtitleSegment,
    TextOverlay,
    TimelineClip,
    TranscriptWord,
    TransitionSettings,
    TranscribeRequest,
    TranslateSubtitlesRequest,
    TtsRequest,
    UpdateAssetRequest,
    VisualSearchRequest,
    VoiceoverClip,
)
from services.agent_bridge import (  # noqa: E402
    build_agent_context,
    execute_agent_request,
    get_action_logs,
    get_agent_bridge_info,
    set_active_project_id,
)
from services.audio_fx import (  # noqa: E402
    SFX_DIR,
    detect_audio_beats,
    ensure_builtin_sfx_library,
)
from services.jianying_export import export_to_jianying_draft  # noqa: E402
from services.jianying_preflight import check_draft  # noqa: E402
from services.lut_manager import delete_lut, ensure_builtin_luts, get_lut_path, list_luts  # noqa: E402
from services.matting import run_portrait_matting  # noqa: E402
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
)
from services.overlay_renderer import enumerate_local_fonts  # noqa: E402
from services.caption_files import CaptionDelivery, export_captions  # noqa: E402
from services.clip_transcription import clip_targets, commit_clip_captions  # noqa: E402
from services.subtitle_postprocess import align_script_lines_to_words, split_script_to_lines  # noqa: E402
from services.cache_cleanup import CacheConflict, cache_stats, clean_cache, preview_cache  # noqa: E402
from services.presets import (  # noqa: E402
    add_color_preset,
    add_overlay_preset,
    add_subtitle_preset,
    delete_preset,
    load_user_presets,
    update_glossary,
)
from services.separator import separate_asset_audio  # noqa: E402
from services.smart_script import detect_ng_retakes, generate_vlog_chapters  # noqa: E402
from services.storage import (  # noqa: E402
    clip_effective_duration,
    clip_has_speed_curve,
    commit_separation,
    commit_transcription,
    create_project,
    delete_project,
    duplicate_project,
    evaluate_speed_curve_at,
    list_project_backups,
    list_projects,
    load_project,
    map_subtitles_to_timeline,
    mutate_project,
    mutate_sequence,
    save_editor_project,
    project_dir,
    recompute_v1_timeline,
    restore_project_backup,
    save_project,
    source_offset_to_timeline_offset,
)
from services.svip_ai import (  # noqa: E402
    compute_shot_color_match,
    delete_offline_model,
    download_offline_model,
    get_offline_models_status,
    get_strict_offline_mode,
    list_local_tts_voices,
    reverse_clip_video,
    set_strict_offline_mode,
    stabilize_clip_video,
    synthesize_local_tts_wav,
    translate_subtitles_offline,
)
from services.tasks import TaskCancelledError, task_manager  # noqa: E402
from services.transcriber import AudioDecodeError, resolve_whisper_size, transcribe_asset  # noqa: E402
from services.vision_ai import (  # noqa: E402
    analyze_highlight_shots,
    auto_reframe_clip,
    index_project_visuals,
    render_object_removal_video,
    render_privacy_blur_video,
    search_project_visuals,
    track_subject_in_clip,
)
from services.vram_manager import get_vram_status, unload_all_vram_models  # noqa: E402

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".m4v", ".avi", ".webm", ".mts", ".m2ts"}
AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".wma"}
MEDIA_EXTS = VIDEO_EXTS | IMAGE_EXTS
_SKIP_SCAN_DIRS = {".git", "__pycache__", "node_modules", "$recycle.bin", "system volume information"}

@asynccontextmanager
async def lifespan(app: FastAPI):
    task_manager.bind_loop(asyncio.get_running_loop())
    ensure_builtin_luts()
    get_strict_offline_mode()
    yield


app = FastAPI(title="VlogCut Studio Backend", version="1.2.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:8765",
        "http://localhost:8765",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ],
    allow_origin_regex=r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$|^tauri://localhost$|^https?://tauri\.localhost$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _detect_gpu_info() -> tuple[str, bool]:
    try:
        import torch

        if torch.cuda.is_available():
            return torch.cuda.get_device_name(0), True
    except Exception:
        pass
    return "CPU 模式（等待 PyTorch CUDA 就绪）", False


@app.get("/api/system/health")
def api_system_health():
    # Desktop installs share a loopback port, but must never share a draft
    # directory accidentally. Keep this probe independent of GPU detection.
    return {"ok": True, "version": "1.2.0", "projects_dir": str(PROJECTS_DIR)}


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
        "jianying_draft_dir": detect_jianying_draft_dir(),
        "luts_dir": str(LUTS_DIR),
        "projects_dir": str(PROJECTS_DIR),
        "models_dir": str(MODELS_DIR),
        "strict_offline": get_strict_offline_mode(),
        "vram": get_vram_status(),
    }


@app.get("/api/system/fonts")
def api_list_system_fonts():
    return {"fonts": enumerate_local_fonts()}


@app.post("/api/system/text-mask")
def api_text_mask(mask: MaskSettings):
    from services.pen_mask import preview_text
    try:
        data, width, height = preview_text(mask)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"png": base64.b64encode(data).decode("ascii"), "width": width, "height": height}


@app.get("/api/system/vram")
def api_get_vram_status():
    return get_vram_status()


@app.post("/api/system/vram/unload")
def api_unload_vram():
    unloaded = unload_all_vram_models()
    return {"ok": True, "unloaded": unloaded, "vram": get_vram_status()}


@app.post("/api/system/launch-jianying")
def api_launch_jianying():
    import subprocess

    exe = find_jianying_executable()
    if not exe:
        raise HTTPException(status_code=404, detail="未在本机检测到剪映专业版 (JianyingPro.exe)，请手动打开剪映查看草稿")
    try:
        subprocess.Popen([exe], close_fds=True)
        return {"ok": True, "path": exe, "message": "已启动剪映专业版，请在草稿箱中打开刚导入的草稿"}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"启动剪映失败: {exc}")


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


@app.delete("/api/luts/{lut_id}")
def api_delete_lut(lut_id: str):
    try:
        delete_lut(lut_id)
        return {"ok": True, "luts": list_luts()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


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


@app.post("/api/projects/{project_id}/duplicate")
def api_duplicate_project(project_id: str, req: DuplicateProjectRequest):
    try:
        return duplicate_project(project_id, new_name=req.new_name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"复制工程失败: {exc}")


@app.post("/api/projects/{project_id}/recover-copy")
def api_recover_copy(project_id: str, project: ProjectState):
    """Save the open editor snapshot under a fresh ID, never overwrite by name."""
    try:
        copy = duplicate_project(project_id, f"{project.name.strip() or '未命名'} · 恢复副本", recovery=project)
    except ValueError as exc:
        raise HTTPException(400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(500, detail=f"另存失败，请检查磁盘空间和工程目录权限。{exc}") from exc
    set_active_project_id(copy.id)
    return copy


@app.get("/api/projects/{project_id}/backups")
def api_list_project_backups(project_id: str):
    load_project(project_id)
    return {"backups": list_project_backups(project_id)}


@app.post("/api/projects/{project_id}/backups/restore")
def api_restore_project_backup_file(project_id: str, req: RestoreBackupRequest):
    try:
        proj = restore_project_backup(project_id, filename=req.filename)
        return {"project": proj}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="备份已损坏或不属于此工程，请选择其他快照") from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail="恢复失败，请检查磁盘空间和文件权限后重试") from exc


@app.get("/api/projects/{project_id}")
def api_get_project(project_id: str):
    try:
        proj = load_project(project_id)
        set_active_project_id(project_id)
        return proj
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.put("/api/projects/{project_id}")
def api_save_project(project_id: str, project: ProjectState, expected_revision: Optional[int] = None):
    if project.id != project_id:
        raise HTTPException(status_code=400, detail="工程 ID 不匹配")
    if expected_revision is None and "revision" not in project.model_fields_set:
        raise HTTPException(status_code=428, detail="缺少工程版本号，请重新读取工程后再保存")
    try:
        saved = save_editor_project(project, expected_revision)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="找不到工程，请检查工程目录") from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"工程写入失败，请检查磁盘空间和写入权限后重试：{exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=500, detail="工程文件无法读取，请检查本地备份后重试") from exc
    if isinstance(saved, dict) and "conflict" in saved:
        if expected_revision is None:
            # Older clients expect a ProjectState on any 2xx response.
            raise HTTPException(status_code=409, detail="工程已更新，已保留磁盘上的新版本，请合并后再保存")
        return saved
    set_active_project_id(project_id)
    return saved


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str):
    delete_project(project_id)
    return {"ok": True}


# ---------------- Asset CRUD & Proxy Rebuild ---------------- #
def _submit_proxy_task(project_id: str, asset_id: str, asset_name: str):
    def _job(cb, task_id):
        proj = load_project(project_id)
        target = next((x for x in proj.assets if x.id == asset_id), None)
        if not target:
            return None
        try:
            updated = generate_proxy_and_assets(
                project_id,
                target,
                progress_cb=cb,
                proc_cb=lambda p: task_manager.register_process(task_id, p),
                cancel_check=lambda: task_manager.is_cancelled(task_id),
            )

            def _apply_done(p: ProjectState):
                for i, x in enumerate(p.assets):
                    if x.id == asset_id:
                        # Preserve user metadata edits (name/folder/tag/ambient_protected) made while proxy ran
                        updated.name = x.name
                        updated.folder = x.folder
                        updated.tag = x.tag
                        updated.ambient_protected = x.ambient_protected
                        p.assets[i] = updated
                        break

            mutate_project(project_id, _apply_done)
            return {"asset_id": asset_id, "proxy_url": updated.proxy_url}
        except TaskCancelledError:
            def _mark_pending(p: ProjectState):
                for x in p.assets:
                    if x.id == asset_id:
                        x.proxy_status = "pending"

            mutate_project(project_id, _mark_pending)
            raise
        except Exception:
            def _mark_err(p: ProjectState):
                for x in p.assets:
                    if x.id == asset_id:
                        x.proxy_status = "error"

            mutate_project(project_id, _mark_err)
            raise

    return task_manager.submit(
        kind="proxy",
        project_id=project_id,
        title=f"预处理: {asset_name}",
        fn=_job,
    )


@app.delete("/api/projects/{project_id}/assets/{asset_id}")
def api_delete_asset(project_id: str, asset_id: str):
    def _mut(p: ProjectState):
        before = len(p.assets)
        p.assets = [a for a in p.assets if a.id != asset_id]
        if len(p.assets) == before:
            raise FileNotFoundError("素材不存在")
        # Remove timeline clips referencing this asset (and clean compound children)
        new_clips = []
        for c in p.clips:
            if c.asset_id == asset_id and not c.is_compound:
                continue
            if c.is_compound and c.compound_children:
                kept_children = [
                    ch for ch in c.compound_children
                    if (ch.get("asset_id") if isinstance(ch, dict) else getattr(ch, "asset_id", None)) != asset_id
                ]
                if not kept_children:
                    continue
                c.compound_children = kept_children
            new_clips.append(c)
        p.clips = new_clips
        p.subtitles = [s for s in p.subtitles if s.asset_id != asset_id]
        recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))

    try:
        proj, _ = mutate_project(project_id, _mut)
        if (project_dir(project_id) / "inspection.db").exists():
            try:
                from media.segment_store import SegmentStore

                SegmentStore(project_id).delete_asset_data(asset_id)
            except Exception:
                pass
        return {"project": proj}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.patch("/api/projects/{project_id}/assets/{asset_id}")
def api_update_asset(project_id: str, asset_id: str, req: UpdateAssetRequest):
    def _mut(p: ProjectState):
        target = next((a for a in p.assets if a.id == asset_id), None)
        if not target:
            raise FileNotFoundError("素材不存在")
        if req.name is not None and req.name.strip():
            target.name = req.name.strip()
        if req.folder is not None:
            target.folder = req.folder.strip()
        if req.tag is not None:
            target.tag = req.tag.strip()
        if req.ambient_protected is not None:
            target.ambient_protected = bool(req.ambient_protected)
        if req.creation_time is not None:
            target.creation_time = req.creation_time.strip()
        if req.device_type is not None:
            target.device_type = req.device_type  # type: ignore[assignment]
            if req.device_type in p.device_lut_rules:
                target.default_lut_id = p.device_lut_rules.get(req.device_type)
        return target

    try:
        proj, asset = mutate_project(project_id, _mut)
        return {"project": proj, "asset": asset}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/projects/{project_id}/assets/rebuild-proxies")
def api_rebuild_proxies(project_id: str, req: RebuildProxiesRequest):
    to_rebuild: List[tuple[str, str]] = []

    def _mut(p: ProjectState):
        id_filter = set(req.asset_ids) if req.asset_ids else None
        for a in p.assets:
            if id_filter is not None and a.id not in id_filter:
                continue
            proxy_missing = True
            if a.proxy_url:
                proxy_file = project_dir(project_id) / "proxies" / Path(a.proxy_url).name
                if proxy_file.exists():
                    proxy_missing = False
            if a.media_type == "image" and a.thumbnail_url:
                thumb_p = project_dir(project_id) / "thumbs" / Path(a.thumbnail_url).name
                if thumb_p.exists():
                    proxy_missing = False
            if req.force or proxy_missing or a.proxy_status != "done":
                if Path(a.source_path).exists():
                    a.proxy_status = "running"
                    to_rebuild.append((a.id, a.name))

    proj, _ = mutate_project(project_id, _mut)
    tasks = [_submit_proxy_task(project_id, aid, name) for aid, name in to_rebuild]
    return {"project": proj, "tasks": tasks, "rebuilt": len(tasks)}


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
    """Permanently crop a photo asset (e.g. 4:3 -> 16:9) and optionally replace the target clip."""
    from models import CropSettings

    project = load_project(project_id)
    sequence_id = project.active_sequence_id
    asset = next((a for a in project.assets if a.id == asset_id), None)
    if not asset:
        raise HTTPException(status_code=404, detail="图片素材不存在")
    label = (req.ratio or req.ratio_label or "crop").replace(":", "x")
    out_p = save_cropped_image_file(
        project_id,
        asset,
        top=req.top,
        bottom=req.bottom,
        left=req.left,
        right=req.right,
        rotation=req.rotation,
        flip_horizontal=req.flip_horizontal,
        ratio_label=label,
    )
    project, tasks, created_assets = _register_media_files(
        project_id, [out_p], auto_add_to_timeline=False, sort_by_creation_time=False
    )
    new_asset = created_assets[-1] if created_assets else (project.assets[-1] if project.assets else None)
    if new_asset and req.replace_clip_id:
        def _replace(p: ProjectState):
            for c in p.clips:
                if c.id == req.replace_clip_id:
                    c.asset_id = new_asset.id
                    c.transform.crop = CropSettings()
                    c.transform.rotation = 0.0
                    c.transform.flip_horizontal = False
                    break

        project, _ = mutate_sequence(project_id, sequence_id, _replace)
    return {"project": project, "asset": new_asset, "tasks": tasks}


# ---------------- Media Import & Proxy Generation ---------------- #
def _iter_media_files_recursive(root: Path) -> List[Path]:
    found: List[Path] = []

    def _walk(d: Path) -> None:
        try:
            entries = sorted(d.iterdir(), key=lambda x: x.name.lower())
        except Exception:
            return
        for child in entries:
            name_low = child.name.lower()
            if child.is_dir():
                if name_low.startswith(".") or name_low in _SKIP_SCAN_DIRS:
                    continue
                _walk(child)
            elif child.is_file() and child.suffix.lower() in MEDIA_EXTS:
                found.append(child)

    _walk(root)
    return found


def _register_media_files(
    project_id: str,
    file_paths: List[Path],
    auto_add_to_timeline: bool = True,
    sort_by_creation_time: bool = True,
):
    probed: List[tuple[Path, Dict]] = []
    for p in file_paths:
        if not p.exists() or not p.is_file():
            continue
        probed.append((p, probe_media(p)))

    created_assets: List[MediaAsset] = []

    def _mut(project: ProjectState):
        batch: List[tuple[MediaAsset, str]] = []
        for p, meta in probed:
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
            batch.append((asset, str(meta.get("hdr_tone_map") or "none")))

        if sort_by_creation_time:
            batch.sort(key=lambda pair: (pair[0].creation_time or "", pair[0].name.lower()))

        for asset, _ in batch:
            project.assets.append(asset)
            created_assets.append(asset)

        if auto_add_to_timeline:
            for asset, hdr_tm in batch:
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
                        hdr_tone_map=hdr_tm if hdr_tm in ("none", "hlg_to_709", "pq_to_709") else "none",  # type: ignore[arg-type]
                    ),
                )
                project.clips.append(clip)

        recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))

    project, _ = mutate_project(project_id, _mut)
    tasks = [_submit_proxy_task(project_id, a.id, a.name) for a in created_assets]
    return project, tasks, created_assets


@app.post("/api/projects/{project_id}/media/upload")
async def api_upload_media(project_id: str, files: List[UploadFile] = File(...)):
    load_project(project_id)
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

    project, tasks, _ = await asyncio.to_thread(_register_media_files, project_id, saved_paths, True, True)
    return {"project": project, "tasks": tasks}


@app.post("/api/projects/{project_id}/media/import-paths")
async def api_import_local_paths(project_id: str, req: ImportLocalPathsRequest):
    load_project(project_id)
    resolved: List[Path] = []
    seen: set[str] = set()
    for raw in req.paths:
        p = Path(raw.strip().strip('"').strip("'"))
        if not p.exists():
            continue
        if p.is_file() and p.suffix.lower() in MEDIA_EXTS:
            key = str(p.resolve()).lower()
            if key not in seen:
                seen.add(key)
                resolved.append(p)
        elif p.is_dir():
            for child in _iter_media_files_recursive(p):
                key = str(child.resolve()).lower()
                if key not in seen:
                    seen.add(key)
                    resolved.append(child)

    if not resolved:
        raise HTTPException(status_code=400, detail="未在指定路径或子文件夹找到受支持的视频或图片文件 (.mp4/.mov/.jpg/.png)")

    project, tasks, _ = await asyncio.to_thread(
        _register_media_files,
        project_id,
        resolved,
        req.auto_add_to_timeline,
        req.sort_by_creation_time,
    )
    return {"project": project, "tasks": tasks}


@app.post("/api/projects/{project_id}/bgm/upload")
async def api_upload_bgm(
    project_id: str,
    file: UploadFile = File(...),
    track_index: int = Form(0),
    timeline_start: float = Form(0.0),
):
    sequence_id = load_project(project_id).active_sequence_id
    if not file.filename:
        raise HTTPException(status_code=400, detail="请选择音频文件")
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:6]
    safe_name = f"bgm_{uid}_{Path(file.filename).name}"
    dest = audio_dir / safe_name
    dest.write_bytes(await file.read())
    dur = await asyncio.to_thread(probe_audio_duration, dest)
    wf_json = audio_dir / f"bgm_{uid}_wf.json"
    wf_url = None
    if await asyncio.to_thread(compute_audio_waveform_json, dest, wf_json, dur):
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

    def _mut(p: ProjectState):
        p.audio_track_count = max(p.audio_track_count, ti + 1)
        p.bgm_clips.append(bgm)

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project}


def _editable_clip(p: ProjectState, clip_id: str, *other_tracks: str,
                   expected: Optional[TimelineClip] = None) -> TimelineClip:
    """Check both before rendering and during the eventual atomic edit."""
    clip = next((c for c in p.clips if c.id == clip_id), None)
    if not clip:
        raise HTTPException(status_code=404, detail="片段不存在")
    for key in (clip.track, *other_tracks):
        if p.track_locks.get(key):
            raise HTTPException(status_code=409, detail=f"{key} 轨道已锁定")
    if expected is not None and expected != clip:
        raise HTTPException(status_code=409, detail="处理期间片段已改变，请重新操作")
    return clip


@app.post("/api/projects/{project_id}/clips/{clip_id}/extract-audio")
async def api_extract_clip_audio(project_id: str, clip_id: str, req: ExtractAudioRequest):
    """Jianying-style 分离音频: extract clip audio onto an independent audio track & mute video clip audio."""
    project = load_project(project_id)
    sequence_id = project.active_sequence_id
    target = f"A{req.track_index + 1}"
    clip = _editable_clip(project, clip_id, target)
    asset = next((a for a in project.assets if a.id == clip.asset_id), None)
    if not asset or not asset.has_audio:
        raise HTTPException(status_code=400, detail="该素材没有音轨")
    out_wav, dur, wf_url = await asyncio.to_thread(
        extract_clip_audio_to_wav, project_id, asset, clip, req.kind
    )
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

    def _mut(p: ProjectState):
        c = _editable_clip(p, clip_id, target, expected=clip)
        c.audio.vocals_volume = 0.0
        c.audio.background_volume = 0.0
        p.audio_track_count = max(p.audio_track_count, ti + 1)
        p.bgm_clips.append(extracted)

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "audio_clip": extracted}


@app.post("/api/projects/{project_id}/voiceover/upload")
async def api_upload_voiceover(
    project_id: str,
    file: UploadFile = File(...),
    timeline_start: float = Form(0.0),
    name: str = Form("后期旁白"),
):
    sequence_id = load_project(project_id).active_sequence_id
    audio_dir = project_dir(project_id) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:6]
    raw_tmp = audio_dir / f".tmp_vo_{uid}_{Path(file.filename or 'rec.webm').name}"
    dst_wav = audio_dir / f"vo_{uid}.wav"
    raw_tmp.write_bytes(await file.read())
    try:
        dur = await asyncio.to_thread(convert_voiceover_to_wav, raw_tmp, dst_wav)
    finally:
        try:
            raw_tmp.unlink()
        except Exception:
            pass

    def _mut(p: ProjectState):
        vo = VoiceoverClip(
            id=f"vo_{uid}",
            name=name or f"旁白 {len(p.voiceover_clips) + 1}",
            file_path=str(dst_wav),
            audio_url=f"/api/projects/{project_id}/files/audio/{dst_wav.name}",
            duration=dur,
            timeline_start=max(0.0, float(timeline_start)),
            volume=1.15,
        )
        p.voiceover_clips.append(vo)
        return vo

    project, vo = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "voiceover": vo}


@app.post("/api/projects/{project_id}/media/freeze-frame")
async def api_freeze_frame(project_id: str, req: FreezeFrameRequest):
    project = load_project(project_id)
    sequence_id = project.active_sequence_id
    src_clip = _editable_clip(project, req.clip_id)
    cut_t = max(src_clip.source_start, min(src_clip.source_end, req.source_time))
    src_asset = next((a for a in project.assets if a.id == src_clip.asset_id), None)
    if not src_asset:
        raise HTTPException(status_code=404, detail="未找到关联素材")

    def _build_freeze():
        freeze_mp4 = create_freeze_frame_video(project_id, src_asset, cut_t, req.duration)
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
        return generate_proxy_and_assets(project_id, new_asset)

    new_asset = await asyncio.to_thread(_build_freeze)

    def _mut(p: ProjectState):
        cur_clip = _editable_clip(p, req.clip_id, expected=src_clip)
        clip_idx = p.clips.index(cur_clip)
        # Keep the original order when the new still spans the next non-magnetic cut.
        following = [c for c in p.clips if c.track == cur_clip.track and not c.disabled
                     and c.timeline_start > cur_clip.timeline_start]
        p.assets.append(new_asset)
        freeze_clip = TimelineClip(
            id=f"clip_{uuid.uuid4().hex[:8]}",
            asset_id=new_asset.id,
            track=cur_clip.track,
            source_start=0.0,
            source_end=new_asset.duration,
            timeline_start=cur_clip.timeline_start,
            speed=1.0,
            color=cur_clip.color.model_copy(),
            transform=cur_clip.transform.model_copy(),
            mask=cur_clip.mask.model_copy(deep=True),
            chroma_key=cur_clip.chroma_key.model_copy(),
        )
        if cut_t <= cur_clip.source_start + 1e-6:
            freeze_clip.transition_in = cur_clip.transition_in
            cur_clip.transition_in = TransitionSettings()
            cur_clip.timeline_start += freeze_clip.source_end
            p.clips.insert(clip_idx, freeze_clip)
        elif cut_t >= cur_clip.source_end - 1e-6:
            freeze_clip.timeline_start += clip_effective_duration(cur_clip)
            p.clips.insert(clip_idx + 1, freeze_clip)
        else:
            left = cur_clip.model_copy(deep=True, update={"source_end": cut_t})
            right = cur_clip.model_copy(deep=True, update={
                "id": f"clip_{uuid.uuid4().hex[:8]}", "source_start": cut_t,
                "transition_in": TransitionSettings(),
            })
            if clip_has_speed_curve(cur_clip):
                u = (cut_t - cur_clip.source_start) / (cur_clip.source_end - cur_clip.source_start)
                for part, start, end in ((left, 0, u), (right, u, 1)):
                    curve = cur_clip.speed_curve
                    part.speed_curve_preset = "custom"
                    part.speed_curve = [
                        SpeedCurvePoint(x=0, y=evaluate_speed_curve_at(curve, start)),
                        *(SpeedCurvePoint(x=(pt.x-start)/(end-start), y=pt.y) for pt in curve if start < pt.x < end),
                        SpeedCurvePoint(x=1, y=evaluate_speed_curve_at(curve, end)),
                    ]
            left.animation.out_type = "none"
            left.audio.fade_out = 0
            right.animation.in_type = "none"
            right.audio.fade_in = 0
            freeze_clip.timeline_start += clip_effective_duration(left)
            right.timeline_start = freeze_clip.timeline_start + freeze_clip.source_end
            p.clips[clip_idx : clip_idx + 1] = [left, freeze_clip, right]
        if not p.magnet_enabled or cur_clip.track != "V1":
            cursor = src_clip.timeline_start + clip_effective_duration(src_clip) + freeze_clip.source_end
            for item in sorted(following, key=lambda c: c.timeline_start):
                if item.timeline_start >= cursor:
                    break
                item.timeline_start = cursor
                cursor += clip_effective_duration(item)
        recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))
        return freeze_clip.id

    project, freeze_clip_id = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "freeze_clip_id": freeze_clip_id}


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


# ---------------- 100% Local Offline AI Endpoints: Model Hub, TTS, Translation, Stabilize, Reverse & Color Match ---------------- #
@app.get("/api/models/offline-status")
def api_offline_models_status(speech_only: bool = False):
    return get_offline_models_status(speech_only=speech_only)


@app.post("/api/models/strict-offline")
def api_set_strict_offline(req: StrictOfflineRequest):
    enabled = set_strict_offline_mode(req.enabled)
    return {"strict_offline": enabled, "status": get_offline_models_status()}


@app.post("/api/models/download")
def api_download_offline_model(req: ModelManageRequest):
    def _job(cb, task_id):
        return download_offline_model(
            req.model_key,
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    return task_manager.submit(
        kind="ai_model",
        project_id="__global__",
        title=f"下载本地模型: {req.model_key}",
        fn=_job,
    )


@app.post("/api/models/delete")
async def api_delete_offline_model(req: ModelManageRequest):
    try:
        res = await asyncio.to_thread(delete_offline_model, req.model_key)
        return {"result": res, "status": get_offline_models_status()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"删除模型缓存失败: {exc}")


@app.get("/api/tts/voices")
def api_list_tts_voices():
    return list_local_tts_voices()


@app.post("/api/projects/{project_id}/tts")
async def api_generate_tts(project_id: str, req: TtsRequest):
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="请输入需要朗读的旁白文案")
    sequence_id = load_project(project_id).active_sequence_id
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

    def _mut(p: ProjectState):
        p.voiceover_clips.append(vo)

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "voiceover": vo}


@app.post("/api/projects/{project_id}/subtitles/speaker-groups")
def api_speaker_groups(project_id: str, ids: List[str], count: int = 2):
    from services.speaker_groups import suggest_groups

    if count not in range(2, 7) or not 1 <= len(ids) <= 600:
        raise HTTPException(status_code=400, detail="每次可将 1 至 600 条语句分为 2 至 6 组")
    try:
        return suggest_groups(load_project(project_id), ids, count)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/projects/{project_id}/subtitles/translate")
def api_translate_subtitles(project_id: str, req: TranslateSubtitlesRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
        original = {s.id: (s.text, s.secondary_text) for s in proj.subtitles}
        updated = translate_subtitles_offline(
            proj.subtitles,
            target_lang=req.target_lang,
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )
        translated_map = {s.id: s.secondary_text for s in updated if s.secondary_text}

        def _mut(p: ProjectState):
            applied = 0
            for s in p.subtitles:
                if s.id in translated_map and original.get(s.id) == (s.text, s.secondary_text):
                    s.secondary_text = translated_map[s.id]
                    applied += 1
            return applied

        _, applied = mutate_sequence(project_id, sequence_id, _mut)
        return {"translated": applied, "skipped": len(translated_map) - applied}

    return task_manager.submit(
        kind="translate",
        project_id=project_id,
        title=f"本地离线双语翻译 ({req.target_lang})",
        fn=_job,
    )


def _mapped_timeline_words(proj: ProjectState) -> tuple[list[TranscriptWord], float]:
    mapped = map_subtitles_to_timeline(proj)
    words: list[TranscriptWord] = []
    max_end = 0.0
    for item in mapped:
        s_start = float(item["start"])
        s_end = float(item["end"])
        max_end = max(max_end, s_end)
        item_words = item.get("words") or []
        if item_words:
            for w in item_words:
                txt = str(w.get("word") or "")
                ws = float(w.get("start", s_start))
                we = float(w.get("end", s_end))
                if txt.strip() and we > ws:
                    words.append(TranscriptWord(word=txt, start=ws, end=we))
        else:
            txt = str(item.get("primary_text") or item.get("text") or "").strip()
            if txt and s_end > s_start:
                words.append(TranscriptWord(word=txt, start=s_start, end=s_end))
    words.sort(key=lambda w: w.start)
    return words, max_end


@app.post("/api/projects/{project_id}/subtitles/match-script")
def api_match_script(project_id: str, req: MatchScriptRequest):
    """Align a prepared script onto the active timeline's speech timestamps (剪映同款「文稿匹配」)."""
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id
    lines = split_script_to_lines(req.script_text, max_chars=req.max_chars, punctuation_mode=req.punctuation_mode)
    if not lines:
        raise HTTPException(status_code=400, detail="文稿中没有可匹配的文字内容")

    existing_words, max_end = _mapped_timeline_words(proj)
    if not req.retranscribe and existing_words:
        result = align_script_lines_to_words(lines, existing_words, total_duration=max_end)
        return {"mode": "preview", **result}

    # No existing timed speech (or explicit re-listen requested): transcribe timeline clips then align
    audible_ids = [
        c.id
        for c in proj.clips
        if not c.disabled and not c.is_compound and c.source_end > c.source_start
        and any(a.id == c.asset_id and a.media_type == "video" and a.has_audio for a in proj.assets)
    ]
    if not audible_ids:
        raise HTTPException(status_code=400, detail="当前时间线上没有可听辨的有声视频片段")
    try:
        cuts, skipped = clip_targets(proj, audible_ids, clear_existing=True)
        model_size = resolve_whisper_size(req.model_size, language=req.language)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    ordered = sorted(cuts.values(), key=lambda t: (t.clip.timeline_start, t.clip.track, t.clip.id))

    def _match_job(cb, task_id):
        def cancelled():
            return task_manager.is_cancelled(task_id)

        decoded = {}
        timeline_words: list[TranscriptWord] = []
        timeline_end = 0.0
        total = len(ordered)
        for idx, target in enumerate(ordered):
            if cancelled():
                raise TaskCancelledError("任务已取消")

            def progress(pct, msg):
                cb(1 + 88 * (idx + pct / 100) / total, f"[{idx + 1}/{total}] {msg}" if total > 1 else msg)

            key = target.source_key
            if key not in decoded:
                try:
                    decoded[key] = transcribe_asset(
                        target.asset,
                        model_size=model_size,
                        language=req.language,
                        detect_silence=False,
                        min_silence_sec=0.55,
                        progress_cb=progress,
                        cancel_check=cancelled,
                        source_start=target.clip.source_start,
                        source_end=target.clip.source_end,
                        denoise=req.denoise,
                        punctuation_mode="keep",
                        smart_breaks=True,
                    )
                except (FileNotFoundError, AudioDecodeError):
                    decoded[key] = []
            clip = target.clip
            clip_end = clip.timeline_start + source_offset_to_timeline_offset(clip, clip.source_end - clip.source_start)
            timeline_end = max(timeline_end, clip_end)
            for sub in decoded[key]:
                if sub.deleted or sub.is_silence:
                    continue
                for w in sub.words:
                    ws = clip.timeline_start + source_offset_to_timeline_offset(clip, w.start - clip.source_start)
                    we = clip.timeline_start + source_offset_to_timeline_offset(clip, w.end - clip.source_start)
                    if we > ws:
                        timeline_words.append(TranscriptWord(word=w.word, start=round(ws, 3), end=round(we, 3)))

        if cancelled():
            raise TaskCancelledError("任务已取消")
        if not timeline_words:
            raise ValueError("未能从时间线声音中检测到清晰人声，无法自动对齐文稿")
        cb(92, "正在将文稿与语音时间轴精准对齐…")
        timeline_words.sort(key=lambda w: w.start)
        aligned = align_script_lines_to_words(lines, timeline_words, total_duration=timeline_end)
        items = aligned["items"]

        def _commit(current: ProjectState):
            writable = [i for i in range(6) if not current.track_locks.get(f"T{i + 1}") and not current.track_muted.get(f"T{i + 1}")]
            if not writable:
                raise ValueError("所有字幕轨均已锁定或隐藏，无法写入对齐后的文稿字幕")
            if req.clear_existing:
                current.subtitles = [
                    s for s in current.subtitles if bool(current.track_locks.get(f"T{s.track_index + 1}"))
                ]
                track = writable[0]
            else:
                occupied_tracks = {s.track_index for s in current.subtitles if not s.deleted}
                track = next((i for i in writable if i not in occupied_tracks), writable[0])
            batch = f"sub_script_{uuid.uuid4().hex[:6]}_"
            added = [
                SubtitleSegment(
                    id=f"{batch}{i}",
                    asset_id="",
                    source_start=float(it["start"]),
                    source_end=float(it["end"]),
                    timeline_start=float(it["start"]),
                    timeline_end=float(it["end"]),
                    track_index=track,
                    text=str(it["text"]),
                    words=[TranscriptWord(**w) for w in it["words"]],
                    is_silence=False,
                    deleted=False,
                )
                for i, it in enumerate(items)
            ]
            current.subtitle_track_count = max(current.subtitle_track_count, track + 1)
            current.subtitle_style.enabled = True
            current.subtitles.extend(added)
            return len(added), track

        _, (count, track) = mutate_sequence(project_id, sequence_id, _commit)
        ratio_pct = int(round(float(aligned["match_ratio"]) * 100))
        cb(100, f"文稿匹配完成：已写入 {count} 句零错字字幕到 T{track + 1}（声画命中 {ratio_pct}%）")
        return {"subtitle_items": count, "track_index": track, "match_ratio": aligned["match_ratio"]}

    task = task_manager.submit(
        kind="transcribe",
        project_id=project_id,
        title=f"文稿匹配 · 智能对齐 ({model_size})",
        fn=_match_job,
    )
    return {"mode": "task", "task": task}


@app.post("/api/projects/{project_id}/media/stabilize")
def api_stabilize_clip(project_id: str, req: StabilizeClipRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到要防抖的目标片段")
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
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")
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
        new_asset = generate_proxy_and_assets(
            project_id,
            new_asset,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

        def _mut(p: ProjectState):
            p.assets.append(new_asset)
            for c in p.clips:
                if c.id == req.clip_id:
                    c.asset_id = new_asset.id
                    c.source_start = 0.0
                    c.source_end = new_asset.duration
                    break
            recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))

        mutate_sequence(project_id, sequence_id, _mut)
        cb(100, f"防抖增稳完成，已替换片段为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="stabilize",
        project_id=project_id,
        title=f"本地视频防抖 ({req.strength})",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/reverse")
def api_reverse_clip(project_id: str, req: ReverseClipRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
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
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")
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
        new_asset = generate_proxy_and_assets(
            project_id,
            new_asset,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

        def _mut(p: ProjectState):
            p.assets.append(new_asset)
            for c in p.clips:
                if c.id == req.clip_id:
                    c.asset_id = new_asset.id
                    c.source_start = 0.0
                    c.source_end = new_asset.duration
                    break
            recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))

        mutate_sequence(project_id, sequence_id, _mut)
        cb(100, f"倒放渲染完成，已替换片段为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="reverse",
        project_id=project_id,
        title="本地视频倒放",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/color-match")
async def api_color_match_clip(project_id: str, req: ColorMatchRequest):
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
        patch = await asyncio.to_thread(
            compute_shot_color_match,
            ref_asset,
            ref_clip,
            tgt_asset,
            tgt_clip,
            req.strength,
            req.protect_skin_highlights,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"镜头色彩匹配失败: {exc}")
    return {"color_patch": patch, "algorithm": "rgb_luma_stats_skin_protected_v2"}


@app.post("/api/projects/{project_id}/media/relink")
async def api_relink_missing_media(project_id: str, req: RelinkAssetRequest):
    from media.inspection_identity import inspected_sources, refresh_source, source_digest

    load_project(project_id)
    p = Path(req.new_path.strip().strip('"').strip("'"))
    if not p.exists():
        raise HTTPException(status_code=400, detail=f"指定路径不存在: {p}")

    all_relink_exts = MEDIA_EXTS | AUDIO_EXTS

    def _scan_dir(root: Path) -> Dict[str, Path]:
        by_name: Dict[str, Path] = {}

        def _walk(d: Path) -> None:
            try:
                entries = list(d.iterdir())
            except Exception:
                return
            for child in entries:
                low = child.name.lower()
                if child.is_dir():
                    if low.startswith(".") or low in _SKIP_SCAN_DIRS:
                        continue
                    _walk(child)
                elif child.is_file() and child.suffix.lower() in all_relink_exts:
                    by_name.setdefault(low, child)

        _walk(root)
        return by_name

    by_name: Dict[str, Path] = {}
    if p.is_dir():
        by_name = await asyncio.to_thread(_scan_dir, p)

    saved = await asyncio.to_thread(inspected_sources, project_id)

    def _relink(asset: MediaAsset, candidate: Path) -> None:
        new_path = str(candidate.resolve())
        if asset.proxy_status == "running" and any(
            job["kind"] == "proxy" for job in task_manager.list_active(project_id)
        ):
            raise ValueError(f"请等待素材预处理完成后再重连：{asset.name}")
        # A move of the same file keeps its proxy and inspection. If the old
        # path is gone and there was no inspection, reuse cannot be verified.
        inspected_path, old_hash = saved.get(asset.id, ("", ""))
        if Path(asset.source_path) != Path(new_path) and Path(asset.source_path) != Path(inspected_path):
            old_hash = source_digest(asset.source_path) or old_hash
        asset.source_path = new_path
        asset.source_missing = False
        if not old_hash or source_digest(new_path) != old_hash:
            refresh_source(project_id, asset)

    def _mut(proj: ProjectState) -> int:
        relinked = 0
        if p.is_file() and req.asset_id:
            for a in proj.assets:
                if a.id == req.asset_id:
                    _relink(a, p)
                    relinked += 1
                    break
        elif p.is_dir():
            for a in proj.assets:
                if req.asset_id and a.id != req.asset_id:
                    continue
                if not req.asset_id and Path(a.source_path).exists():
                    a.source_missing = False
                    continue
                cand = by_name.get(Path(a.source_path).name.lower()) or by_name.get(a.name.lower())
                if cand and cand.exists():
                    _relink(a, cand)
                    relinked += 1
            if not req.asset_id:
                for b in proj.bgm_clips:
                    if b.file_path and Path(b.file_path).exists():
                        continue
                    cand = by_name.get(Path(b.file_path).name.lower()) or by_name.get(b.name.lower())
                    if cand and cand.exists():
                        b.file_path = str(cand.resolve())
                        relinked += 1
                for v in proj.voiceover_clips:
                    if v.file_path and Path(v.file_path).exists():
                        continue
                    cand = by_name.get(Path(v.file_path).name.lower()) or by_name.get(v.name.lower())
                    if cand and cand.exists():
                        v.file_path = str(cand.resolve())
                        relinked += 1
        else:
            raise ValueError("请选择目标媒体文件或包含原素材的文件夹")
        return relinked

    try:
        project, relinked = await asyncio.to_thread(mutate_project, project_id, _mut)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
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
    return api_restore_project_backup_file(project_id, RestoreBackupRequest())


@app.post("/api/projects/{project_id}/export/captions")
def api_export_captions(project_id: str, req: CaptionDelivery):
    try:
        return export_captions(load_project(project_id), req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/projects/{project_id}/export/srt")
def api_export_srt_only(
    project_id: str,
    language: Literal["display", "primary", "secondary", "both"] = "display",
    include_hidden: bool = False,
):
    batch = api_export_captions(project_id, CaptionDelivery(language=language, include_hidden=include_hidden))
    first = batch["files"][0]
    return {"missing_translations": batch["missing_translations"], "srt_path": first["path"],
            "srt_url": first["url"], "count": batch["count"]}


# ---------------- Stage 3/4 Smart Vision: Auto-Reframe, Subject Tracking, Privacy Blur, Semantic Search & Highlights ---------------- #
@app.post("/api/projects/{project_id}/media/auto-reframe")
def api_auto_reframe_clip(project_id: str, req: AutoReframeRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联素材")
        kfs = auto_reframe_clip(asset, clip, smoothness=req.smoothness, progress_cb=cb)
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")

        def _mut(p: ProjectState):
            for c in p.clips:
                if c.id == req.clip_id:
                    c.transform.fit_mode = "cover"
                    c.keyframes = kfs
                    break
            p.aspect_ratio = "9:16"

        mutate_sequence(project_id, sequence_id, _mut)
        return {"keyframes": len(kfs)}

    return task_manager.submit(
        kind="vision",
        project_id=project_id,
        title="横转竖自动追人重构图 (9:16)",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/track-subject")
def api_track_subject(project_id: str, req: SubjectTrackRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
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
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")
        dur = max(0.5, clip_effective_duration(clip))

        def _mut(p: ProjectState) -> str:
            if req.overlay_id:
                for ov in p.text_overlays:
                    if ov.id == req.overlay_id:
                        ov.timeline_start = clip.timeline_start
                        ov.duration = dur
                        ov.track_keyframes = tkfs
                        break
                return req.overlay_id
            ov_id = f"ov_tr_{uuid.uuid4().hex[:6]}"
            p.text_overlays.append(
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
            return ov_id

        _, ov_id = mutate_sequence(project_id, sequence_id, _mut)
        return {"overlay_id": ov_id, "points": len(tkfs)}

    return task_manager.submit(
        kind="vision",
        project_id=project_id,
        title="本地主体跟踪绑定贴片",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/privacy-blur")
def api_privacy_blur(project_id: str, req: PrivacyBlurRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联素材")

        out_mp4 = render_privacy_blur_video(
            project_id,
            asset,
            clip,
            init_x=req.x,
            init_y=req.y,
            radius=req.radius,
            strength=req.strength,
            track_motion=req.track_motion,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")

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
            device_label="局部隐私打码",
            creation_time=meta["creation_time"],
            has_audio=meta["has_audio"],
            default_lut_id=clip.color.lut_id,
            proxy_status="running",
        )
        new_asset = generate_proxy_and_assets(
            project_id,
            new_asset,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

        def _mut(p: ProjectState):
            p.assets.append(new_asset)
            for c in p.clips:
                if c.id == req.clip_id:
                    c.asset_id = new_asset.id
                    c.source_start = 0.0
                    c.source_end = new_asset.duration
                    break
            recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))

        mutate_sequence(project_id, sequence_id, _mut)
        cb(100, f"局部隐私打码完成，已替换为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="privacy_blur",
        project_id=project_id,
        title="局部隐私跟踪打码",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/media/object-removal")
def api_object_removal(project_id: str, req: ObjectRemovalRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
        clip = next((c for c in proj.clips if c.id == req.clip_id), None)
        if not clip:
            raise ValueError("未找到目标片段")
        asset = next((a for a in proj.assets if a.id == clip.asset_id), None)
        if not asset:
            raise ValueError("未找到关联素材")

        out_path = render_object_removal_video(
            project_id,
            asset,
            clip,
            x=req.x,
            y=req.y,
            w_norm=req.w,
            h_norm=req.h,
            mode=req.mode,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")

        aid = f"asset_{uuid.uuid4().hex[:8]}"
        is_img = out_path.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")
        if is_img:
            from PIL import Image as _PilImg

            with _PilImg.open(out_path) as im:
                iw, ih = im.size
            new_asset = MediaAsset(
                id=aid,
                name=out_path.name,
                source_path=str(out_path.resolve()),
                duration=max(asset.duration, clip.source_end - clip.source_start, 4.0),
                width=iw,
                height=ih,
                fps=proj.fps or 30.0,
                codec="png",
                pix_fmt="rgb24",
                bit_depth=8,
                device_type="standard",
                device_label="消除笔修复图片",
                has_audio=False,
                media_type="image",
                image_url=f"/api/projects/{project_id}/media/{out_path.name}",
                thumbnail_url=f"/api/projects/{project_id}/media/{out_path.name}",
                proxy_status="done",
            )
        else:
            meta = probe_media(out_path)
            new_asset = MediaAsset(
                id=aid,
                name=out_path.name,
                source_path=str(out_path.resolve()),
                duration=meta["duration"],
                width=meta["width"],
                height=meta["height"],
                fps=meta["fps"],
                codec=meta["codec"],
                pix_fmt=meta["pix_fmt"],
                bit_depth=meta["bit_depth"],
                device_type=asset.device_type,
                device_label="消除笔/去水印",
                creation_time=meta["creation_time"],
                has_audio=meta["has_audio"],
                default_lut_id=clip.color.lut_id,
                proxy_status="running",
            )
            new_asset = generate_proxy_and_assets(
                project_id,
                new_asset,
                proc_cb=lambda p: task_manager.register_process(task_id, p),
                cancel_check=lambda: task_manager.is_cancelled(task_id),
            )

        def _mut(p: ProjectState):
            p.assets.append(new_asset)
            for c in p.clips:
                if c.id == req.clip_id:
                    c.asset_id = new_asset.id
                    if not is_img:
                        c.source_start = 0.0
                        c.source_end = new_asset.duration
                    break
            recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))

        mutate_sequence(project_id, sequence_id, _mut)
        cb(100, f"局部消除修复完成，已替换为 {new_asset.name}")
        return {"asset_id": new_asset.id}

    return task_manager.submit(
        kind="object_removal",
        project_id=project_id,
        title="视频消除笔 / 去水印",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/search/index")
def api_index_project_visuals(project_id: str):
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        return index_project_visuals(
            proj,
            progress_cb=cb,
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    return task_manager.submit(
        kind="vision",
        project_id=project_id,
        title="构建本地中文 CLIP 视觉索引",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/search/query")
async def api_search_project_visuals(project_id: str, req: VisualSearchRequest):
    proj = load_project(project_id)
    try:
        return await asyncio.to_thread(search_project_visuals, proj, req.query, req.top_k)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"本地语义搜镜头失败: {exc}")


@app.post("/api/projects/{project_id}/media/auto-highlights")
async def api_auto_highlights(project_id: str, req: AutoHighlightsRequest):
    proj = load_project(project_id)
    try:
        return await asyncio.to_thread(analyze_highlight_shots, proj, req.max_shots, req.clip_len_sec)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"精彩镜头分析失败: {exc}")


@app.get("/api/system/cache")
def api_get_cache_stats():
    return cache_stats(PROJECTS_DIR, MODELS_DIR)


@app.post("/api/system/cache/preview")
def api_preview_cache(req: CleanCacheRequest):
    try:
        return preview_cache(PROJECTS_DIR, req)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail="无法核对工程缓存，请检查读写权限") from exc


@app.post("/api/system/cache/clean")
def api_clean_cache(req: CleanCacheRequest):
    if not req.token:
        raise HTTPException(status_code=428, detail="请先预览清理清单")
    try:
        result = clean_cache(PROJECTS_DIR, req, task_manager)
    except (CacheConflict, FileNotFoundError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail="清理未完整执行，请刷新缓存并检查工程读写权限") from exc
    return {**result, "cache": api_get_cache_stats()}


# ---------------- SVIP Wave-2 AI Endpoints: Portrait Matting, Smart NG & Auto Chapters ---------------- #
@app.post("/api/projects/{project_id}/media/portrait-matting")
def api_portrait_matting(project_id: str, req: PortraitMattingRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id

    def _job(cb, task_id):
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
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )
        if task_manager.is_cancelled(task_id):
            raise TaskCancelledError("任务已取消")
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
        new_asset = generate_proxy_and_assets(
            project_id,
            new_asset,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

        def _mut(p: ProjectState) -> str:
            p.assets.append(new_asset)
            if is_alpha_packed:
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
                p.clips.append(v2_clip)
                msg = f"AI 无绿幕人像抠像完成，已自动叠加到 V2 透明轨道 ({new_asset.name})"
            else:
                for c in p.clips:
                    if c.id == req.clip_id:
                        c.asset_id = new_asset.id
                        c.source_start = 0.0
                        c.source_end = new_asset.duration
                        break
                msg = f"{mode_lbl} 渲染完成，已替换当前片段 ({new_asset.name})"
            recompute_v1_timeline(p.clips, getattr(p, "magnet_enabled", True))
            return msg

        _, done_msg = mutate_sequence(project_id, sequence_id, _mut)
        cb(100, done_msg)
        return {"asset_id": new_asset.id, "alpha_packed": is_alpha_packed}

    mode_title = {"transparent": "无绿幕透明抠像", "bokeh": "单反背景虚化", "green_screen": "生成纯绿幕"}.get(
        req.mode, "人像抠像"
    )
    return task_manager.submit(
        kind="matting",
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
    load_project(project_id)

    def _job(cb, task_id):
        proj = load_project(project_id)
        targets = [a for a in proj.assets if a.id in req.asset_ids and a.has_audio]
        if not targets:
            raise ValueError("所选素材没有可分离的音轨")

        total = len(targets)
        results = []
        for idx, asset in enumerate(targets):
            if task_manager.is_cancelled(task_id):
                raise TaskCancelledError("任务已取消")

            def _mark_run(p: ProjectState, aid=asset.id):
                for x in p.assets:
                    if x.id == aid:
                        x.separation_status = "running"

            mutate_project(project_id, _mark_run)

            def sub_cb(sub_pct: float, msg: str):
                overall = (idx / total) * 100.0 + (sub_pct / total)
                cb(overall, f"[{idx + 1}/{total}] {asset.name}: {msg}")

            try:
                voc_p, bg_p, model_name = separate_asset_audio(
                    project_id,
                    asset,
                    quality=req.quality,
                    progress_cb=sub_cb,
                    cancel_check=lambda: task_manager.is_cancelled(task_id),
                )

                commit_separation(project_id, asset, voc_p, bg_p, model_name)
                results.append({"asset_id": asset.id, "model": model_name})
            except TaskCancelledError:
                def _mark_idle(p: ProjectState, aid=asset.id):
                    for x in p.assets:
                        if x.id == aid and x.separation_status == "running":
                            x.separation_status = "idle"

                mutate_project(project_id, _mark_idle)
                raise
            except Exception:
                def _mark_err(p: ProjectState, aid=asset.id):
                    for x in p.assets:
                        if x.id == aid:
                            x.separation_status = "error"

                mutate_project(project_id, _mark_err)
                raise

        cb(100, f"已完成 {total} 个素材的人声与背景分离")
        return {"separated": results}

    return task_manager.submit(
        kind="separate",
        project_id=project_id,
        title=f"人声/背景分离 ({'高保真' if req.quality == 'high' else '极速'})",
        fn=_job,
    )


def _default_subtitle_max_chars(aspect_ratio: str) -> int:
    return 13 if aspect_ratio in ("9:16", "3:4", "4:5") else 18


def _chain_bilingual_translation(
    project_id: str,
    sequence_id: str,
    subtitle_ids: list[str],
    target_lang: str,
    cb,
    cancelled,
) -> tuple[int, Optional[str]]:
    if not subtitle_ids:
        return 0, None
    try:
        latest = load_project(project_id).for_sequence(sequence_id)
        id_set = set(subtitle_ids)
        chosen = [s for s in latest.subtitles if s.id in id_set and not s.is_silence and not s.deleted and s.text.strip()]
        if not chosen:
            return 0, None
        orig = {s.id: s.text for s in chosen}
        translated = translate_subtitles_offline(
            chosen,
            target_lang=target_lang,
            progress_cb=lambda p, m: cb(86 + 13 * min(1.0, p / 100.0), m),
            cancel_check=cancelled,
        )
        tmap = {s.id: s.secondary_text for s in translated if s.secondary_text}

        def _apply_tr(p: ProjectState):
            n = 0
            for s in p.subtitles:
                if s.id in tmap and orig.get(s.id) == s.text:
                    s.secondary_text = tmap[s.id]
                    n += 1
            if n:
                p.subtitle_style.secondary_enabled = True
            return n

        _, applied = mutate_sequence(project_id, sequence_id, _apply_tr)
        return applied, None
    except TaskCancelledError:
        raise
    except Exception as exc:
        return 0, str(exc)


@app.post("/api/projects/{project_id}/transcribe")
def api_transcribe(project_id: str, req: TranscribeRequest):
    proj = load_project(project_id)
    sequence_id = proj.active_sequence_id
    requested = set(req.asset_ids)
    if req.clip_id is not None and req.clip_ids is not None:
        raise HTTPException(status_code=400, detail="请只指定一种片段选区")
    clip_ids = [req.clip_id] if req.clip_id is not None else req.clip_ids
    if clip_ids is not None:
        selected = set(clip_ids)
        selected_assets = {c.asset_id for c in proj.clips if c.id in selected}
        if requested and requested != selected_assets:
            raise HTTPException(status_code=400, detail="片段与所选素材不一致，请重新选择")
        try:
            cuts, skipped = clip_targets(proj, clip_ids, clear_existing=req.clear_existing)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    else:
        targets = [a for a in proj.assets if a.id in requested and a.has_audio]
        if not targets:
            raise HTTPException(status_code=400, detail="所选素材没有音轨可识别")

    try:
        model_size = resolve_whisper_size(req.model_size, language=req.language)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    max_chars = req.max_chars if req.max_chars is not None else _default_subtitle_max_chars(proj.aspect_ratio)
    settings = (
        sequence_id, model_size, req.language, req.min_silence_sec,
        max_chars, req.punctuation_mode, req.remove_fillers, req.denoise,
        req.clear_existing, req.clear_scope, req.bilingual_target,
    )
    if clip_ids is not None:
        ordered = sorted(cuts.values(), key=lambda t: (t.clip.timeline_start, t.clip.track, t.clip.id))
        signature = tuple(sorted((cid, t.source_key) for cid, t in cuts.items()))
        total = len(ordered)
        asr_span = 84.0 if req.bilingual_target else 98.0

        def _clip_job(cb, task_id):
            def cancelled():
                return task_manager.is_cancelled(task_id)

            decoded, results = {}, {}
            for idx, target in enumerate(ordered):
                if cancelled():
                    raise TaskCancelledError("任务已取消")

                def progress(pct, msg):
                    overall = 1 + asr_span * (idx + pct / 100) / total
                    cb(overall, f"[{idx + 1}/{total}] {msg}" if total > 1 else msg)

                # Decode identical source cuts only once. Each use gets its own
                # timeline position, speed curve, caption IDs and subtitle track.
                key = target.source_key
                if key not in decoded:
                    try:
                        decoded[key] = transcribe_asset(
                            target.asset, model_size=model_size, language=req.language, detect_silence=False,
                            min_silence_sec=req.min_silence_sec, progress_cb=progress, cancel_check=cancelled,
                            source_start=target.clip.source_start, source_end=target.clip.source_end,
                            max_chars=max_chars, punctuation_mode=req.punctuation_mode,
                            remove_fillers=req.remove_fillers, denoise=req.denoise, smart_breaks=True,
                        )
                    except (FileNotFoundError, AudioDecodeError) as exc:
                        if total == 1:
                            raise
                        skipped[target.clip.id] = str(exc)
                        continue
                else:
                    progress(100, "正在复用相同原声区间的识别结果")
                if decoded[key]:
                    results[target.clip.id] = decoded[key]

            cb(asr_span + 1, "正在将识别结果写入字幕轨…")
            if cancelled():
                raise TaskCancelledError("任务已取消")
            if all(cid in skipped for cid in cuts):
                raise ValueError(next(skipped[cid] for cid in cuts))
            added_ids: list[str] = []
            count = commit_clip_captions(
                proj, cuts, results, skipped, cancelled,
                clear_existing=req.clear_existing, clear_scope=req.clear_scope, added_out=added_ids,
            )
            tr_note = ""
            if req.bilingual_target and added_ids:
                tr_n, tr_err = _chain_bilingual_translation(
                    project_id, sequence_id, added_ids, req.bilingual_target, cb, cancelled,
                )
                if tr_n:
                    tr_note = f"，并生成 {tr_n} 条双语译文"
                elif tr_err:
                    tr_note = f"（双语翻译跳过：{tr_err}）"

            if len(selected) == 1:
                cb(100, f"当前片段已生成 {count} 条字幕{tr_note}" if count else "该片段未识别到清晰人声，未新增字幕")
                return {"clip_id": ordered[0].clip.id, "subtitle_items": count}
            message = f"已处理 {len(selected) - len(skipped)} 段视频，生成 {count} 条字幕{tr_note}"
            if skipped:
                message += f"，跳过 {len(skipped)} 段（{next(iter(skipped.values()))}）"
            elif not count:
                message += "，未识别到清晰人声"
            cb(100, message)
            return {"clip_ids": [t.clip.id for t in ordered if t.clip.id not in skipped],
                    "subtitle_items": count, "skipped": skipped}

        title = (
            f"识别当前时间线字幕 · {len(selected)} 段"
            if req.clear_scope == "timeline" and len(selected) > 1
            else ("识别片段字幕" if len(selected) == 1 else f"批量识别字幕 · {len(selected)} 段")
        )
        return task_manager.submit(
            kind="transcribe", project_id=project_id, title=f"{title} ({model_size})", fn=_clip_job,
            dedupe_key=("clips", settings, signature, tuple(sorted(skipped))),
        )

    dedupe_key = ("assets", settings, tuple(sorted((a.id, a.source_path) for a in targets)), req.detect_silence)
    asr_span = 84.0 if req.bilingual_target else 98.0

    def _job(cb, task_id):
        total = len(targets)
        total_subs = 0
        added_ids: list[str] = []
        for idx, asset in enumerate(targets):
            if task_manager.is_cancelled(task_id):
                raise TaskCancelledError("任务已取消")

            def _mark_run(p: ProjectState, aid=asset.id):
                for x in p.assets:
                    if x.id == aid:
                        x.transcription_status = "running"

            mutate_project(project_id, _mark_run)

            def sub_cb(sub_pct: float, msg: str):
                overall = 1 + asr_span * (idx + sub_pct / 100) / total
                cb(overall, f"[{idx + 1}/{total}] {msg}" if total > 1 else msg)

            try:
                subs = transcribe_asset(
                    asset,
                    model_size=model_size,
                    language=req.language,
                    detect_silence=req.detect_silence,
                    min_silence_sec=req.min_silence_sec,
                    progress_cb=sub_cb,
                    cancel_check=lambda: task_manager.is_cancelled(task_id),
                    max_chars=max_chars,
                    punctuation_mode=req.punctuation_mode,
                    remove_fillers=req.remove_fillers,
                    denoise=req.denoise,
                    smart_breaks=True,
                )

                sub_cb(100, "正在将识别结果写入字幕轨…")
                if task_manager.is_cancelled(task_id):
                    raise TaskCancelledError("任务已取消")
                proj_after = commit_transcription(proj, asset, subs, clear_existing=req.clear_existing)
                added_ids.extend(s.id for s in subs if not s.is_silence)
                if (project_dir(project_id) / "inspection.db").exists():
                    try:
                        from media.segment_store import SegmentStore

                        SegmentStore(project_id).sync_subtitles_to_transcripts(
                            proj_after.for_sequence(sequence_id), only_asset_id=asset.id,
                        )
                    except Exception:
                        pass
                total_subs += len(subs)
            except TaskCancelledError:
                def _mark_idle(p: ProjectState, aid=asset.id):
                    for x in p.assets:
                        if x.id == aid and x.transcription_status == "running":
                            x.transcription_status = "idle"

                mutate_project(project_id, _mark_idle)
                raise
            except Exception:
                def _mark_err(p: ProjectState, aid=asset.id):
                    for x in p.assets:
                        if x.id == aid:
                            x.transcription_status = "error"

                mutate_project(project_id, _mark_err)
                raise

        tr_note = ""
        if req.bilingual_target and added_ids:
            tr_n, tr_err = _chain_bilingual_translation(
                project_id, sequence_id, added_ids, req.bilingual_target, cb,
                lambda: task_manager.is_cancelled(task_id),
            )
            if tr_n:
                tr_note = f"，并生成 {tr_n} 条双语译文"
            elif tr_err:
                tr_note = f"（双语翻译跳过：{tr_err}）"

        cb(100, f"语音转文字完成，共生成 {total_subs} 条台词与静音标记{tr_note}")
        return {"subtitle_items": total_subs}

    return task_manager.submit(
        kind="transcribe",
        project_id=project_id,
        title=f"语音转文字 ({model_size})",
        fn=_job,
        dedupe_key=dedupe_key,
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
    sequence_id = load_project(project_id).active_sequence_id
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
        if compute_audio_waveform_json(dst, wf_path, dur):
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

    def _mut(p: ProjectState):
        p.bgm_clips.append(clip)
        if clip.track_index + 1 > p.audio_track_count:
            p.audio_track_count = min(8, clip.track_index + 1)

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "clip": clip}


@app.post("/api/projects/{project_id}/audio/{bgm_id}/detect-beats")
async def api_detect_bgm_beats(project_id: str, bgm_id: str, req: BeatDetectRequest):
    project = load_project(project_id)
    sequence_id = project.active_sequence_id
    bgm = next((b for b in project.bgm_clips if b.id == bgm_id), None)
    if not bgm:
        raise HTTPException(status_code=404, detail="音频片段不存在")
    p = Path(bgm.file_path)
    if not p.exists():
        raise HTTPException(status_code=404, detail="音频源文件不存在")
    beats = await asyncio.to_thread(detect_audio_beats, p, req.sensitivity)

    def _mut(proj: ProjectState):
        for b in proj.bgm_clips:
            if b.id == bgm_id:
                b.beat_markers = beats
                break

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "beats": beats}


@app.post("/api/projects/{project_id}/stickers/upload")
async def api_upload_sticker(
    project_id: str,
    file: UploadFile = File(...),
    timeline_start: float = Form(0.0),
    duration: float = Form(3.0),
):
    sequence_id = load_project(project_id).active_sequence_id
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

    def _mut(p: ProjectState):
        p.sticker_clips.append(sticker)

    project, _ = mutate_sequence(project_id, sequence_id, _mut)
    return {"project": project, "sticker": sticker}


# ---------------- Export Endpoints ---------------- #
@app.post("/api/projects/{project_id}/export/preflight")
def api_export_preflight(project_id: str, project: ProjectState, options: ExportMp4Request):
    from services.export_check import inspect_export

    if project.id != project_id:
        raise HTTPException(400, "工程不匹配")
    return inspect_export(project, options)



@app.post("/api/projects/{project_id}/export/preflight-sequences")
def api_preflight_sequences(project_id: str, project: ProjectState, options: ExportMp4Request):
    from services.export_check import batch_targets, inspect_export

    if project.id != project_id:
        raise HTTPException(400, "工程不匹配")
    return [{"id": sid, **inspect_export(project, req)} for sid, _, req in batch_targets(project, options)]


def _load_export_project(project_id: str, expected_revision: Optional[int]) -> ProjectState:
    project = load_project(project_id)
    if expected_revision is not None and project.revision != expected_revision:
        raise HTTPException(409, "工程已在其他窗口或后台更新，请重新打开工程并核对导出内容")
    return project


@app.post("/api/projects/{project_id}/export/mp4")
def api_export_mp4(project_id: str, req: ExportMp4Request, expected_revision: Optional[int] = None):
    # Freeze the selected version at submission even when the encoder queue is busy.
    proj = _load_export_project(project_id, expected_revision)

    def _job(cb, task_id):
        return render_export_mp4(
            proj,
            req,
            progress_cb=cb,
            proc_cb=lambda p: task_manager.register_process(task_id, p),
            cancel_check=lambda: task_manager.is_cancelled(task_id),
        )

    from services.export_settings import VIDEO_FORMATS, container
    fmt_label = container(req).upper()
    title = (
        f"导出 {fmt_label} ({req.resolution} {req.bit_depth}-bit)"
        if req.export_format in VIDEO_FORMATS
        else f"导出 {fmt_label}"
    )
    return task_manager.submit(
        kind="export_mp4",
        project_id=project_id,
        title=title,
        fn=_job,
    )


@app.post("/api/projects/{project_id}/export/batch-sequences")
def api_export_batch_sequences(project_id: str, req: ExportBatchSequencesRequest, expected_revision: Optional[int] = None):
    from services.export_check import batch_targets, inspect_export

    proj = _load_export_project(project_id, expected_revision)
    try:
        targets = list(batch_targets(proj, req.export_opts, req.sequence_ids))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    def _job(cb, task_id):
        for _, _, sub_req in targets:
            if task_manager.is_cancelled(task_id):
                raise TaskCancelledError("任务已取消")
            check = inspect_export(proj, sub_req)
            if check["errors"]:
                raise ValueError(check["sequence"] + " · " + "；".join(check["errors"]))
        outputs = []
        total = len(targets)
        for idx, (seq_id, seq_label, sub_req) in enumerate(targets):
            if task_manager.is_cancelled(task_id):
                raise TaskCancelledError("任务已取消")

            def sub_cb(pct: float, msg: str, i=idx, lbl=seq_label):
                overall = (i / total) * 100.0 + (pct / total)
                cb(overall, f"[{i + 1}/{total} {lbl}] {msg}")

            res = render_export_mp4(
                proj,
                sub_req,
                progress_cb=sub_cb,
                proc_cb=lambda p: task_manager.register_process(task_id, p),
                cancel_check=lambda: task_manager.is_cancelled(task_id),
            )
            outputs.append({"sequence_id": seq_id, "sequence_name": seq_label, **res})
        cb(100, f"批量导出完成，共生成 {len(outputs)} 个成品文件")
        warnings = [f"{out['sequence_name']} · {w}" for out in outputs for w in out.get("warnings", [])]
        return {"outputs": outputs, "count": len(outputs), "warnings": warnings}

    return task_manager.submit(
        kind="export_mp4",
        project_id=project_id,
        title=f"批量导出 {len(targets)} 个序列",
        fn=_job,
    )


@app.post("/api/projects/{project_id}/export/jianying/preflight")
def api_jianying_preflight(project_id: str, project: ProjectState, options: ExportJianyingRequest):
    if project.id != project_id:
        raise HTTPException(400, "工程不匹配")
    return check_draft(project, options)


@app.post("/api/projects/{project_id}/export/jianying")
def api_export_jianying(project_id: str, req: ExportJianyingRequest, expected_revision: Optional[int] = None):
    proj = load_project(project_id)
    if expected_revision is not None and proj.revision != expected_revision:
        raise HTTPException(409, "工程已有新修改，请刷新后重新核对剪映草稿")
    report = check_draft(proj, req)
    if report["errors"]:
        raise HTTPException(422, "；".join(report["errors"][:3]))

    def _job(cb):
        return export_to_jianying_draft(proj, req, progress_cb=cb)

    return task_manager.submit(
        kind="export_jianying",
        project_id=project_id,
        title=f"导出剪映草稿 ({'色彩预还原' if req.log_mode == 'lut_baked' else '极速原片'})",
        fn=_job,
    )


# ---------------- Local AI Agent Control Bridge (MCP / CLI / HTTP Live Control) ---------------- #
@app.get("/api/agent/schema")
def api_agent_schema(request: Request):
    base = str(request.base_url).rstrip("/")
    return get_agent_bridge_info(base_url=base or "http://127.0.0.1:8765")


@app.get("/api/agent/context")
def api_agent_context(project_id: Optional[str] = None):
    try:
        return build_agent_context(project_id=project_id)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/agent/active-project")
def api_agent_set_active_project(req: AgentActiveProjectRequest):
    load_project(req.project_id)
    set_active_project_id(req.project_id)
    return {"ok": True, "project_id": req.project_id}


@app.get("/api/agent/logs")
def api_agent_logs(limit: int = 40):
    return {"logs": get_action_logs(limit=max(1, min(60, limit)))}


@app.post("/api/agent/execute")
def api_agent_execute(req: AgentExecuteRequest):
    try:
        return execute_agent_request(req)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"AI 指令执行失败: {exc}")


@app.get("/api/agent/assets/{asset_id}/frame")
def api_agent_asset_frame(asset_id: str, project_id: Optional[str] = None, t: float = 0.0):
    """Return a JPEG frame for local multimodal AI (Gemini / GPT) to visually inspect a photo or video moment."""
    import subprocess
    from services.agent_bridge import get_active_project_id

    pid = get_active_project_id(project_id)
    project = load_project(pid)
    asset = next((a for a in project.assets if a.id == asset_id), None)
    if not asset:
        raise HTTPException(status_code=404, detail="素材不存在")

    if getattr(asset, "media_type", "video") == "image":
        out_p = ensure_image_preview_file(pid, asset)
        return FileResponse(out_p, media_type="image/png" if out_p.suffix.lower() == ".png" else "image/jpeg")

    thumbs_dir = project_dir(pid) / "thumbs"
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    safe_t = max(0.0, min(max(0.0, asset.duration - 0.05), float(t)))
    out_jpg = thumbs_dir / f"{asset.id}_ai_frame_{int(round(safe_t * 10))}.jpg"
    if not out_jpg.exists():
        cmd = [
            FFMPEG_BIN,
            "-y",
            "-ss",
            f"{safe_t:.3f}",
            "-i",
            asset.source_path,
            "-frames:v",
            "1",
            "-vf",
            "scale=960:-2:flags=lanczos",
            "-q:v",
            "3",
            str(out_jpg),
        ]
        subprocess.run(cmd, capture_output=True, check=False)
    if not out_jpg.exists():
        raise HTTPException(status_code=500, detail="抽取视频帧失败")
    return FileResponse(out_jpg, media_type="image/jpeg")


# ---------------- Task Status & WebSocket ---------------- #
@app.get("/api/tasks")
def api_list_tasks(project_id: Optional[str] = None, active_only: bool = False):
    if active_only:
        return task_manager.list_active(project_id)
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

    async def receive_disconnect():
        while True:
            event = await websocket.receive()
            if event["type"] == "websocket.disconnect":
                return

    # An idle subscriber won't get a queue event after the user closes a window.
    # Watch the socket at the same time, so a reload releases its queue immediately.
    disconnected = asyncio.create_task(receive_disconnect())
    message = asyncio.create_task(q.get())
    try:
        while True:
            await asyncio.wait((disconnected, message), return_when=asyncio.FIRST_COMPLETED)
            if disconnected.done():
                return
            await websocket.send_json(message.result())
            message = asyncio.create_task(q.get())
    except WebSocketDisconnect:
        pass
    finally:
        task_manager.unsubscribe(q)
        message.cancel()
        disconnected.cancel()
        await asyncio.gather(message, disconnected, return_exceptions=True)


# ---------------- Modular AI Inspection, Selection & Command Routers ---------------- #
from routers.commands import router as commands_router  # noqa: E402
from routers.sound import router as sound_router  # noqa: E402
from routers.inspection import router as inspection_router  # noqa: E402
from routers.selection import router as selection_router  # noqa: E402
from routers.visual_restore import router as visual_restore_router  # noqa: E402

from routers.music import router as music_router
app.include_router(music_router)
app.include_router(inspection_router)
app.include_router(selection_router)
app.include_router(visual_restore_router)
app.include_router(commands_router)
app.include_router(sound_router)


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
