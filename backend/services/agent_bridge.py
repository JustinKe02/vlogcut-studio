import math
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from config import BASE_DIR, detect_jianying_draft_dir, find_jianying_executable
from models import (
    AgentActionItem,
    AgentExecuteRequest,
    AudioClipSettings,
    ClipKeyframe,
    ColorSettings,
    CropSettings,
    ExportJianyingRequest,
    ExportMp4Request,
    ProjectState,
    SubtitleSegment,
    TextOverlay,
    TimelineClip,
    TimelineMarker,
    TimelineSequence,
    TransformSettings,
    TransitionSettings,
)
from services.jianying_export import export_to_jianying_draft
from services.lut_manager import list_luts
from services.media import render_export_mp4, save_cropped_image_file
from services.separator import separate_asset_audio
from services.storage import (
    clip_effective_duration,
    list_projects,
    load_project,
    map_subtitles_to_timeline,
    recompute_v1_timeline,
    save_project,
)
from services.tasks import task_manager
from services.transcriber import transcribe_asset

_STATE_LOCK = threading.Lock()
_ACTIVE_PROJECT_ID: Optional[str] = None
_ACTION_LOGS: List[Dict[str, Any]] = []

RATIO_MAP: Dict[str, float] = {
    "16:9": 16.0 / 9.0,
    "9:16": 9.0 / 16.0,
    "4:3": 4.0 / 3.0,
    "3:4": 3.0 / 4.0,
    "1:1": 1.0,
    "2.35:1": 2.35,
}


def set_active_project_id(project_id: str) -> None:
    global _ACTIVE_PROJECT_ID
    with _STATE_LOCK:
        _ACTIVE_PROJECT_ID = project_id


def get_active_project_id(explicit_id: Optional[str] = None) -> str:
    if explicit_id:
        return explicit_id
    with _STATE_LOCK:
        if _ACTIVE_PROJECT_ID:
            try:
                load_project(_ACTIVE_PROJECT_ID)
                return _ACTIVE_PROJECT_ID
            except Exception:
                pass
    projs = list_projects()
    if not projs:
        raise ValueError("当前没有任何工程草稿，请先在 VlogCut Studio 中新建工程")
    first = projs[0]
    pid = first["id"] if isinstance(first, dict) else first.id
    set_active_project_id(pid)
    return pid


def get_action_logs(limit: int = 40) -> List[Dict[str, Any]]:
    with _STATE_LOCK:
        return list(_ACTION_LOGS[:limit])


def _append_log(entry: Dict[str, Any]) -> None:
    with _STATE_LOCK:
        _ACTION_LOGS.insert(0, entry)
        del _ACTION_LOGS[60:]


def _aspect_label(w: int, h: int) -> str:
    if w <= 0 or h <= 0:
        return "unknown"
    r = w / h
    for k, v in RATIO_MAP.items():
        if abs(r - v) < 0.03:
            return k
    return f"{r:.2f}:1"


def _compute_crop_for_ratio(
    src_w: int,
    src_h: int,
    ratio: str,
    offset_x: float = 0.0,
    offset_y: float = 0.0,
) -> CropSettings:
    if ratio == "free" or ratio not in RATIO_MAP:
        return CropSettings(top=0.0, bottom=0.0, left=0.0, right=0.0, ratio="free")
    src_ratio = (src_w / src_h) if (src_w > 0 and src_h > 0) else (16.0 / 9.0)
    tgt = RATIO_MAP[ratio]
    if src_ratio > tgt:
        keep_w = max(0.1, min(1.0, tgt / src_ratio))
        total_trim = max(0.0, 1.0 - keep_w)
        shift = max(-0.5, min(0.5, float(offset_x))) * total_trim
        left = round(max(0.0, min(total_trim, total_trim / 2.0 + shift)), 4)
        right = round(max(0.0, total_trim - left), 4)
        return CropSettings(top=0.0, bottom=0.0, left=left, right=right, ratio=ratio)  # type: ignore[arg-type]
    else:
        keep_h = max(0.1, min(1.0, src_ratio / tgt))
        total_trim = max(0.0, 1.0 - keep_h)
        shift = max(-0.5, min(0.5, float(offset_y))) * total_trim
        top = round(max(0.0, min(total_trim, total_trim / 2.0 + shift)), 4)
        bottom = round(max(0.0, total_trim - top), 4)
        return CropSettings(top=top, bottom=bottom, left=0.0, right=0.0, ratio=ratio)  # type: ignore[arg-type]


def _cut_source_interval_on_v1(
    clips: List[TimelineClip], asset_id: str, cut_s: float, cut_e: float
) -> List[TimelineClip]:
    out: List[TimelineClip] = []
    for c in clips:
        if c.track != "V1" or c.disabled or c.asset_id != asset_id:
            out.append(c)
            continue
        if cut_e <= c.source_start + 0.02 or cut_s >= c.source_end - 0.02:
            out.append(c)
            continue
        # Left remainder
        if cut_s - c.source_start >= 0.08:
            out.append(c.model_copy(deep=True, update={"source_end": round(cut_s, 3)}))
        # Right remainder
        if c.source_end - cut_e >= 0.08:
            out.append(
                c.model_copy(
                    deep=True,
                    update={"id": f"clip_{uuid.uuid4().hex[:8]}", "source_start": round(cut_e, 3)},
                )
            )
    return out


def _apply_ken_burns_to_clip(clip: TimelineClip, preset: str) -> str:
    dur = max(0.2, round(clip_effective_duration(clip), 2))
    rot = float(clip.transform.rotation or 0.0)
    op = float(getattr(clip.transform, "opacity", 1.0))
    if preset == "none":
        clip.keyframes = []
        return "清除运镜关键帧"
    defs = {
        "zoom_in": ("缓慢推进", (1.0, 0.0, 0.0), (1.15, 0.0, 0.0)),
        "zoom_out": ("缓慢拉远", (1.16, 0.0, 0.0), (1.0, 0.0, 0.0)),
        "pan_left": ("左→右摇镜", (1.12, 0.08, 0.0), (1.12, -0.08, 0.0)),
        "pan_right": ("右→左摇镜", (1.12, -0.08, 0.0), (1.12, 0.08, 0.0)),
        "pan_down": ("上→下摇镜", (1.14, 0.0, 0.08), (1.14, 0.0, -0.08)),
    }
    label, a, b = defs.get(preset, defs["zoom_in"])
    clip.keyframes = [
        ClipKeyframe(
            id=f"kf_{uuid.uuid4().hex[:6]}",
            time=0.0,
            scale=a[0],
            pos_x=a[1],
            pos_y=a[2],
            rotation=rot,
            opacity=op,
        ),
        ClipKeyframe(
            id=f"kf_{uuid.uuid4().hex[:6]}",
            time=dur,
            scale=b[0],
            pos_x=b[1],
            pos_y=b[2],
            rotation=rot,
            opacity=op,
        ),
    ]
    return label


def build_agent_context(project_id: Optional[str] = None) -> Dict[str, Any]:
    """Return complete, AI-friendly snapshot of the currently active VlogCut Studio project."""
    pid = get_active_project_id(project_id)
    proj = load_project(pid)
    recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
    assets_by_id = {a.id: a for a in proj.assets}

    total_dur = 0.0
    for c in proj.clips:
        if c.track == "V1" and not c.disabled:
            total_dur = max(total_dur, c.timeline_start + clip_effective_duration(c))

    assets_out = [
        {
            "id": a.id,
            "name": a.name,
            "media_type": getattr(a, "media_type", "video"),
            "width": a.width,
            "height": a.height,
            "aspect": _aspect_label(a.width, a.height),
            "duration": round(a.duration, 2),
            "fps": round(a.fps, 2),
            "device_label": a.device_label,
            "creation_time": a.creation_time,
            "tag": a.tag,
            "has_audio": a.has_audio,
            "separation_status": a.separation_status,
            "transcription_status": a.transcription_status,
            "source_path": a.source_path,
        }
        for a in proj.assets
    ]

    clips_out = []
    for c in proj.clips:
        a = assets_by_id.get(c.asset_id)
        dur = round(clip_effective_duration(c), 3)
        crop = getattr(c.transform, "crop", None)
        clips_out.append(
            {
                "id": c.id,
                "asset_id": c.asset_id,
                "asset_name": a.name if a else c.asset_id,
                "media_type": getattr(a, "media_type", "video") if a else "video",
                "track": c.track,
                "timeline_start": round(c.timeline_start, 3),
                "timeline_end": round(c.timeline_start + dur, 3),
                "duration": dur,
                "source_start": round(c.source_start, 3),
                "source_end": round(c.source_end, 3),
                "speed": c.speed,
                "disabled": c.disabled,
                "crop": crop.model_dump() if crop else {"top": 0, "bottom": 0, "left": 0, "right": 0, "ratio": "free"},
                "rotation": c.transform.rotation,
                "flip_horizontal": c.transform.flip_horizontal,
                "scale": c.transform.scale,
                "fit_mode": c.transform.fit_mode,
                "transition_in": c.transition_in.model_dump() if c.transition_in else None,
                "lut_id": c.color.lut_id if c.color.lut_enabled else None,
                "audio_mode": c.audio.mode,
                "keyframes_count": len(c.keyframes or []),
            }
        )

    mapped_subs = map_subtitles_to_timeline(proj)
    subs_out = [
        {
            "id": s["id"],
            "asset_id": s.get("asset_id", ""),
            "timeline_start": round(s["start"], 3),
            "timeline_end": round(s["end"], 3),
            "track_index": s.get("track_index", 0),
            "text": s["text"],
            "secondary_text": s.get("secondary_text", ""),
        }
        for s in mapped_subs
    ]

    overlays_out = [
        {
            "id": o.id,
            "text": o.text,
            "subtext": o.subtext,
            "style": o.style,
            "timeline_start": round(o.timeline_start, 2),
            "duration": round(o.duration, 2),
        }
        for o in proj.text_overlays
    ]

    markers_out = [
        {"id": m.id, "time": round(m.time, 2), "label": m.label, "color": m.color}
        for m in proj.markers
    ]

    luts_out = [{"id": l.id, "name": l.name, "device_hint": l.device_hint} for l in list_luts()]

    return {
        "project": {
            "id": proj.id,
            "name": proj.name,
            "aspect_ratio": proj.aspect_ratio,
            "fps": proj.fps,
            "duration": round(total_dur, 3),
            "active_sequence_id": proj.active_sequence_id,
            "active_sequence_name": proj.active_sequence_name,
            "sequences": [{"id": s.id, "name": s.name} for s in (proj.sequences or [])],
        },
        "assets": assets_out,
        "clips": clips_out,
        "subtitles": subs_out,
        "text_overlays": overlays_out,
        "markers": markers_out,
        "bgm_count": len(proj.bgm_clips),
        "voiceover_count": len(proj.voiceover_clips),
        "available_luts": luts_out,
        "jianying_draft_dir": detect_jianying_draft_dir(),
        "active_tasks": [
            {
                "id": t["id"],
                "kind": t["kind"],
                "title": t["title"],
                "status": t["status"],
                "progress": t["progress"],
                "message": t["message"],
            }
            for t in task_manager.list_for_project(proj.id)[:8]
        ],
    }


AGENT_ACTION_CATALOG: List[Dict[str, Any]] = [
    {
        "action": "crop_clip",
        "desc": "裁剪图片或视频片段（支持 4:3→16:9 / 9:16 / 3:4 / 1:1 / 2.35:1 比例预设、自由四边裁剪、水平拉直与镜像）",
        "params": {
            "clip_id": "可选，目标片段 ID",
            "all_images": "可选 bool，true 时批量裁剪时间轴上所有图片片段",
            "ratio": "可选: '16:9'|'9:16'|'4:3'|'3:4'|'1:1'|'2.35:1'|'free'",
            "offset_x": "可选 float (-0.5..0.5)，水平偏移构图",
            "offset_y": "可选 float (-0.5..0.5)，上下偏移构图（例如 4:3→16:9 上移多留天空）",
            "top/bottom/left/right": "可选 float (0..0.48)，精确裁剪比例",
            "rotation": "可选 float 旋转角度",
            "flip_horizontal": "可选 bool 水平镜像",
        },
    },
    {
        "action": "set_image_duration",
        "desc": "设置静态图片片段的展示时长（秒）",
        "params": {"clip_id": "可选", "all_images": "可选 bool", "duration": "float 秒数 (0.5..60)"},
    },
    {
        "action": "apply_ken_burns",
        "desc": "给图片或视频添加 Ken Burns 动感运镜关键帧",
        "params": {
            "clip_id": "可选",
            "all_images": "可选 bool",
            "preset": "'zoom_in'|'zoom_out'|'pan_left'|'pan_right'|'pan_down'|'none'",
        },
    },
    {
        "action": "add_clip",
        "desc": "将素材库中的视频或图片添加到时间轴（V1 主轨或 V2..V8 画中画轨）",
        "params": {
            "asset_id": "素材 ID",
            "track": "'V1' | 'V2' .. 'V8'",
            "source_start": "可选 float",
            "source_end": "可选 float",
            "duration": "图片可选时长",
            "timeline_start": "画中画轨起点秒数",
            "speed": "默认 1.0",
        },
    },
    {
        "action": "trim_clip",
        "desc": "修剪片段入出点 (source_start / source_end)",
        "params": {"clip_id": "片段 ID", "source_start": "float", "source_end": "float"},
    },
    {
        "action": "split_clip",
        "desc": "在指定时间轴秒数处切断片段",
        "params": {"timeline_time": "float 时间轴秒数", "clip_id": "可选"},
    },
    {
        "action": "delete_clip",
        "desc": "删除时间轴上的指定片段",
        "params": {"clip_id": "片段 ID"},
    },
    {
        "action": "reorder_clips",
        "desc": "按指定 clip_ids 顺序重排 V1 主轨片段",
        "params": {"clip_ids": "string[]"},
    },
    {
        "action": "sort_clips_by_time",
        "desc": "按素材拍摄时间顺序自动重排 V1 主轨",
        "params": {},
    },
    {
        "action": "set_clip_speed",
        "desc": "修改片段播放倍速 (0.25..8.0)",
        "params": {"clip_id": "片段 ID", "speed": "float"},
    },
    {
        "action": "set_clip_transition",
        "desc": "设置片段入场转场",
        "params": {
            "clip_id": "片段 ID",
            "type": "'none'|'fade'|'fadeblack'|'fadewhite'|'wipeleft'|'wiperight'|'slideright'|'slideleft'|'circleopen'|'zoomin'|'dissolve'",
            "duration": "默认 0.4",
        },
    },
    {
        "action": "set_clip_color",
        "desc": "调整片段 LUT、亮度、对比度、饱和度、色温或电影风格滤镜",
        "params": {
            "clip_id": "可选",
            "all_clips": "可选 bool",
            "lut_id": "可选",
            "lut_enabled": "可选 bool",
            "brightness": "-0.5..0.5",
            "contrast": "0.5..1.6",
            "saturation": "0..2.0",
            "temperature": "-1..1",
            "filter_preset": "'none'|'teal_orange'|'jp_fresh'|'fuji_film'|'black_gold'|'warm_retro'|'bw_doc'",
        },
    },
    {
        "action": "set_clip_audio",
        "desc": "调整音频模式、人声/背景音量与降噪增强",
        "params": {
            "clip_id": "可选",
            "all_clips": "可选 bool",
            "mode": "'original'|'vocals_only'|'background_only'|'custom'",
            "vocals_volume": "0..2",
            "background_volume": "0..2",
            "denoise_enabled": "bool",
            "voice_enhance": "bool",
        },
    },
    {
        "action": "build_rough_cut",
        "desc": "一键按 AI 导演脚本编排整条 V1 粗剪时间线（可选新建时间线标签，不覆盖原片）",
        "params": {
            "create_new_sequence": "bool，建议 true 保留原时间线",
            "sequence_name": "新时间线名称",
            "clips": "[{asset_id, source_start?, source_end?, speed?, crop_ratio?, transition?, ken_burns?}]",
        },
    },
    {
        "action": "cut_subtitles",
        "desc": "按字幕 ID 批量删掉 NG/废话/重复口播，并自动同步剪除对应视频片段",
        "params": {"subtitle_ids": "string[]", "also_cut_video": "默认 true"},
    },
    {
        "action": "remove_silences",
        "desc": "一键剪除已识别出的静音气口",
        "params": {"padding_sec": "默认 0.15"},
    },
    {
        "action": "add_subtitle",
        "desc": "在独立字幕轨新增字幕",
        "params": {"text": "字幕正文", "start": "float 秒", "end": "float 秒", "track_index": "0..5", "secondary_text": "可选双语"},
    },
    {
        "action": "update_subtitle",
        "desc": "修正或润色指定字幕文本",
        "params": {"subtitle_id": "字幕 ID", "text": "新文本", "secondary_text": "可选"},
    },
    {
        "action": "add_text_overlay",
        "desc": "添加章节大标题 / 地点角标 / 字幕条花字",
        "params": {"text": "主标题", "subtext": "副标题", "style": "'chapter_title'|'location_badge'|'lower_third'|'center_big'", "timeline_start": "float", "duration": "默认 3.5"},
    },
    {
        "action": "add_marker",
        "desc": "在时间轴添加剪辑标记",
        "params": {"time": "float 秒", "label": "标记内容", "color": "默认 #00D4DA"},
    },
    {
        "action": "create_sequence",
        "desc": "新建时间线标签（可复制当前时间线作为备份或新版本）",
        "params": {"name": "时间线名", "copy_current": "bool"},
    },
    {
        "action": "set_project_settings",
        "desc": "修改工程名、画幅比例 (16:9 / 9:16 / 4:3) 或帧率",
        "params": {"name": "可选", "aspect_ratio": "'16:9'|'9:16'|'4:3'", "fps": "24|30|60"},
    },
    {
        "action": "run_transcribe",
        "desc": "启动本地 RTX GPU Whisper 语音转字幕（异步任务）",
        "params": {"asset_ids": "可选，默认全部有声素材", "model_size": "'small'|'medium'|'large-v3-turbo'", "language": "'zh'"},
    },
    {
        "action": "run_separate_audio",
        "desc": "启动本地人声/背景音分离（异步任务）",
        "params": {"asset_ids": "可选", "quality": "'fast'|'high'"},
    },
    {
        "action": "export_jianying",
        "desc": "将当前工程导出为剪映专业版草稿并注册到剪映草稿箱（支持图片裁剪、多轨视频/音频与原生字幕）",
        "params": {
            "draft_name": "可选草稿名",
            "log_mode": "'raw_log'|'lut_baked'",
            "include_subtitles": "默认 true",
            "register_in_jianying": "默认 true",
            "draft_root_dir": "可选覆盖目录",
        },
    },
    {
        "action": "launch_jianying",
        "desc": "在本机启动剪映专业版",
        "params": {},
    },
    {
        "action": "export_mp4",
        "desc": "提交本地 RTX NVENC MP4 成片渲染导出任务",
        "params": {"filename": "可选", "resolution": "'1080p'|'4k'|'720p'", "fps": "60", "burn_subtitles": "true"},
    },
    {
        "action": "ui_focus",
        "desc": "控制正在打开的 VlogCut Studio 窗口：移动播放头、选中片段或弹出裁剪框",
        "params": {"playhead": "可选 float", "select_clip_id": "可选", "open_crop_modal_clip_id": "可选"},
    },
]


def get_agent_bridge_info(base_url: str = "http://127.0.0.1:8765") -> Dict[str, Any]:
    python_exe = str(BASE_DIR / ".conda_env" / "python.exe")
    if not Path(python_exe).exists():
        python_exe = sys.executable
    mcp_script = str(BASE_DIR / "backend" / "mcp_server.py")
    cli_script = str(BASE_DIR / "vlogcut_cli.py")
    mcp_config = {
        "mcpServers": {
            "vlogcut-studio": {
                "command": python_exe,
                "args": [mcp_script],
                "env": {"VLOGCUT_API_BASE": base_url},
            }
        }
    }
    prompt_template = (
        f"你现在可以通过本地控制接口直接操作我电脑上正在运行的 VlogCut Studio 剪辑软件。\n"
        f"- MCP 服务名: vlogcut-studio（如果未配置 MCP，也可直接通过终端运行 `\"{python_exe}\" \"{cli_script}\" state` 查看当前工程，用 `exec` 执行剪辑操作，或请求 `{base_url}/api/agent/context` 与 `POST {base_url}/api/agent/execute`）。\n"
        f"- 操作完成后软件界面会自动实时刷新，且保留 Ctrl+Z 撤销记录。\n"
        f"请先读取当前工程状态（素材、时间轴片段与字幕），然后按我的要求协助完成初剪。"
    )
    return {
        "api_base": base_url,
        "endpoints": {
            "context": f"{base_url}/api/agent/context",
            "schema": f"{base_url}/api/agent/schema",
            "execute": f"{base_url}/api/agent/execute",
            "logs": f"{base_url}/api/agent/logs",
            "frame": f"{base_url}/api/agent/assets/{{asset_id}}/frame?t=0",
        },
        "python_exe": python_exe,
        "mcp_script": mcp_script,
        "cli_script": cli_script,
        "mcp_config": mcp_config,
        "prompt_template": prompt_template,
        "actions": AGENT_ACTION_CATALOG,
    }


def _launch_jianying_local() -> Dict[str, Any]:
    exe = find_jianying_executable()
    if not exe:
        return {"ok": False, "message": "未在本机检测到 JianyingPro.exe，请手动打开剪映专业版查看草稿"}
    try:
        subprocess.Popen([exe], close_fds=True)
        return {"ok": True, "path": exe, "message": f"已启动剪映专业版 ({Path(exe).name})"}
    except Exception as exc:
        return {"ok": False, "path": exe, "message": f"启动剪映失败: {exc}"}


def execute_agent_request(req: AgentExecuteRequest) -> Dict[str, Any]:
    """Execute one or a batch of AI control commands against the live VlogCut Studio project."""
    action_items: List[AgentActionItem] = []
    if req.actions:
        action_items = list(req.actions)
    elif req.action:
        action_items = [AgentActionItem(action=req.action, params=req.params or {})]
    else:
        raise ValueError("请提供 action 或 actions 列表")

    # Handle project-level non-project commands cleanly
    if len(action_items) == 1 and action_items[0].action == "list_projects":
        projs = [p if isinstance(p, dict) else p.model_dump() for p in list_projects()]
        return {"ok": True, "results": [{"action": "list_projects", "ok": True, "projects": projs}]}

    if len(action_items) == 1 and action_items[0].action == "launch_jianying":
        res = _launch_jianying_local()
        return {"ok": res["ok"], "results": [{"action": "launch_jianying", **res}]}

    pid = get_active_project_id(req.project_id)
    if action_items and action_items[0].action == "switch_project":
        new_pid = str(action_items[0].params.get("project_id") or "")
        if new_pid:
            load_project(new_pid)
            set_active_project_id(new_pid)
            pid = new_pid

    project = load_project(pid)
    recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
    assets_by_id = {a.id: a for a in project.assets}

    results: List[Dict[str, Any]] = []
    ui_commands: List[Dict[str, Any]] = []
    project_mutated = False
    summaries: List[str] = []

    for item in action_items:
        act = item.action.strip()
        p = item.params or {}

        if act == "list_projects":
            results.append({"action": act, "ok": True, "projects": [x if isinstance(x, dict) else x.model_dump() for x in list_projects()]})
            continue

        if act == "switch_project":
            target_pid = str(p.get("project_id") or "")
            if not target_pid:
                raise ValueError("switch_project 需要 project_id")
            project = load_project(target_pid)
            set_active_project_id(target_pid)
            assets_by_id = {a.id: a for a in project.assets}
            ui_commands.append({"type": "switch_project", "project_id": target_pid})
            summaries.append(f"切换工程「{project.name}」")
            results.append({"action": act, "ok": True, "project_id": target_pid, "name": project.name})
            continue

        if act == "set_project_settings":
            if "name" in p and p["name"]:
                project.name = str(p["name"]).strip()
            if "aspect_ratio" in p and p["aspect_ratio"] in ("16:9", "9:16", "4:3"):
                project.aspect_ratio = p["aspect_ratio"]  # type: ignore[assignment]
            if "fps" in p and p["fps"]:
                project.fps = float(p["fps"])
            if "normalize_loudness" in p:
                project.normalize_loudness = bool(p["normalize_loudness"])
            project_mutated = True
            summaries.append(f"更新工程设置 ({project.aspect_ratio} / {int(project.fps)}fps)")
            results.append({"action": act, "ok": True, "aspect_ratio": project.aspect_ratio, "fps": project.fps})
            continue

        if act == "create_sequence":
            seq_name = str(p.get("name") or f"AI时间线_{datetime.now().strftime('%H%M')}").strip()
            copy_cur = bool(p.get("copy_current", False))
            cur_id = project.active_sequence_id or "seq_main"
            cur_snap = TimelineSequence(
                id=cur_id,
                name=project.active_sequence_name or "时间线01",
                clips=[c.model_copy(deep=True) for c in project.clips],
                bgm_clips=[b.model_copy(deep=True) for b in project.bgm_clips],
                voiceover_clips=[v.model_copy(deep=True) for v in project.voiceover_clips],
                text_overlays=[o.model_copy(deep=True) for o in project.text_overlays],
                adjustment_clips=[a.model_copy(deep=True) for a in project.adjustment_clips],
                effect_clips=[e.model_copy(deep=True) for e in project.effect_clips],
                sticker_clips=[s.model_copy(deep=True) for s in project.sticker_clips],
                markers=[m.model_copy(deep=True) for m in project.markers],
                subtitles=[s.model_copy(deep=True) for s in project.subtitles],
                video_track_count=project.video_track_count,
                audio_track_count=project.audio_track_count,
                subtitle_track_count=project.subtitle_track_count,
            )
            existing = list(project.sequences or [])
            if any(s.id == cur_id for s in existing):
                existing = [cur_snap if s.id == cur_id else s for s in existing]
            else:
                existing.insert(0, cur_snap)
            new_id = f"seq_{uuid.uuid4().hex[:6]}"
            new_seq = cur_snap.model_copy(deep=True, update={"id": new_id, "name": seq_name}) if copy_cur else TimelineSequence(id=new_id, name=seq_name)
            existing.append(new_seq)
            project.sequences = existing
            project.active_sequence_id = new_id
            project.active_sequence_name = seq_name
            if not copy_cur:
                project.clips = []
                project.bgm_clips = []
                project.voiceover_clips = []
                project.text_overlays = []
                project.adjustment_clips = []
                project.effect_clips = []
                project.sticker_clips = []
                project.markers = []
            project_mutated = True
            summaries.append(f"新建时间线「{seq_name}」")
            results.append({"action": act, "ok": True, "sequence_id": new_id, "name": seq_name})
            continue

        if act == "crop_clip":
            target_clips: List[TimelineClip] = []
            if p.get("all_images"):
                target_clips = [
                    c for c in project.clips
                    if not c.disabled and getattr(assets_by_id.get(c.asset_id), "media_type", "video") == "image"
                ]
            elif p.get("clip_id"):
                c = next((x for x in project.clips if x.id == p["clip_id"]), None)
                if not c:
                    raise ValueError(f"未找到片段: {p['clip_id']}")
                target_clips = [c]
            else:
                raise ValueError("crop_clip 需要提供 clip_id 或 all_images=true")

            cropped_ids = []
            for c in target_clips:
                a = assets_by_id.get(c.asset_id)
                ratio = str(p.get("ratio") or "")
                if ratio:
                    c.transform.crop = _compute_crop_for_ratio(
                        a.width if a else 1920,
                        a.height if a else 1080,
                        ratio,
                        offset_x=float(p.get("offset_x", 0.0) or 0.0),
                        offset_y=float(p.get("offset_y", 0.0) or 0.0),
                    )
                else:
                    cur_c = c.transform.crop or CropSettings()
                    c.transform.crop = CropSettings(
                        top=max(0.0, min(0.48, float(p.get("top", cur_c.top)))),
                        bottom=max(0.0, min(0.48, float(p.get("bottom", cur_c.bottom)))),
                        left=max(0.0, min(0.48, float(p.get("left", cur_c.left)))),
                        right=max(0.0, min(0.48, float(p.get("right", cur_c.right)))),
                        ratio="free",
                    )
                if "rotation" in p and p["rotation"] is not None:
                    c.transform.rotation = float(p["rotation"])
                if "flip_horizontal" in p and p["flip_horizontal"] is not None:
                    c.transform.flip_horizontal = bool(p["flip_horizontal"])
                if "fit_mode" in p and p["fit_mode"] in ("contain", "cover", "blur_bg"):
                    c.transform.fit_mode = p["fit_mode"]  # type: ignore[assignment]
                cropped_ids.append(c.id)

            if cropped_ids:
                project_mutated = True
                first_c = target_clips[0]
                ui_commands.append({"type": "select_clip", "clip_id": first_c.id})
                ui_commands.append({"type": "seek_playhead", "time": first_c.timeline_start})
            summaries.append(f"裁剪 {len(cropped_ids)} 个片段 ({p.get('ratio') or '自定义'})")
            results.append({"action": act, "ok": True, "cropped_clip_ids": cropped_ids})
            continue

        if act == "crop_save_image":
            cid = str(p.get("clip_id") or "")
            c = next((x for x in project.clips if x.id == cid), None)
            if not c:
                raise ValueError(f"未找到片段: {cid}")
            a = assets_by_id.get(c.asset_id)
            if not a or getattr(a, "media_type", "video") != "image":
                raise ValueError("crop_save_image 仅支持静态图片片段")
            ratio = str(p.get("ratio") or "")
            crop_cfg = (
                _compute_crop_for_ratio(
                    a.width,
                    a.height,
                    ratio,
                    offset_x=float(p.get("offset_x", 0.0) or 0.0),
                    offset_y=float(p.get("offset_y", 0.0) or 0.0),
                )
                if ratio
                else (c.transform.crop or CropSettings(
                    top=float(p.get("top", 0.0)),
                    bottom=float(p.get("bottom", 0.0)),
                    left=float(p.get("left", 0.0)),
                    right=float(p.get("right", 0.0)),
                ))
            )
            rot = float(p.get("rotation", c.transform.rotation or 0.0))
            flip = bool(p.get("flip_horizontal", c.transform.flip_horizontal))
            out_p = save_cropped_image_file(
                project.id,
                a,
                top=crop_cfg.top,
                bottom=crop_cfg.bottom,
                left=crop_cfg.left,
                right=crop_cfg.right,
                rotation=rot,
                flip_horizontal=flip,
                ratio_label=(ratio or "crop").replace(":", "x"),
            )
            from services.media import probe_media
            from models import MediaAsset

            meta = probe_media(out_p)
            new_aid = f"asset_{uuid.uuid4().hex[:8]}"
            new_asset = MediaAsset(
                id=new_aid,
                name=out_p.name,
                source_path=str(out_p.resolve()),
                image_url=f"/api/projects/{project.id}/assets/{new_aid}/image",
                thumbnail_url=f"/api/projects/{project.id}/assets/{new_aid}/image",
                duration=meta["duration"],
                width=meta["width"],
                height=meta["height"],
                fps=meta["fps"],
                codec=meta["codec"],
                pix_fmt=meta["pix_fmt"],
                bit_depth=meta["bit_depth"],
                device_type=meta["device_type"],
                device_label=meta["device_label"],
                creation_time=meta["creation_time"],
                has_audio=False,
                media_type="image",
                proxy_status="done",
            )
            project.assets.append(new_asset)
            assets_by_id[new_aid] = new_asset
            c.asset_id = new_aid
            c.transform.crop = CropSettings()
            c.transform.rotation = 0.0
            c.transform.flip_horizontal = False
            project_mutated = True
            summaries.append(f"另存裁剪图片「{new_asset.name}」({new_asset.width}×{new_asset.height})")
            results.append({"action": act, "ok": True, "asset_id": new_aid, "width": new_asset.width, "height": new_asset.height})
            continue

        if act == "set_image_duration":
            dur = max(0.5, min(60.0, float(p.get("duration", 4.0))))
            targets = (
                [c for c in project.clips if not c.disabled and getattr(assets_by_id.get(c.asset_id), "media_type", "video") == "image"]
                if p.get("all_images")
                else [c for c in project.clips if c.id == p.get("clip_id")]
            )
            for c in targets:
                c.source_end = round(c.source_start + dur, 3)
            if targets:
                project_mutated = True
            summaries.append(f"调整 {len(targets)} 张图片时长为 {dur:.1f}s")
            results.append({"action": act, "ok": True, "updated_count": len(targets), "duration": dur})
            continue

        if act == "apply_ken_burns":
            preset = str(p.get("preset") or "zoom_in")
            targets = (
                [c for c in project.clips if not c.disabled and getattr(assets_by_id.get(c.asset_id), "media_type", "video") == "image"]
                if p.get("all_images")
                else [c for c in project.clips if c.id == p.get("clip_id")]
            )
            label = preset
            for c in targets:
                label = _apply_ken_burns_to_clip(c, preset)
            if targets:
                project_mutated = True
            summaries.append(f"为 {len(targets)} 个片段应用运镜：{label}")
            results.append({"action": act, "ok": True, "updated_count": len(targets), "preset": preset})
            continue

        if act == "add_clip":
            aid = str(p.get("asset_id") or "")
            a = assets_by_id.get(aid)
            if not a:
                raise ValueError(f"未找到素材: {aid}")
            track = str(p.get("track") or "V1")
            is_img = getattr(a, "media_type", "video") == "image"
            s0 = max(0.0, float(p.get("source_start", 0.0)))
            default_end = (s0 + float(p.get("duration", 4.0))) if is_img else max(s0 + 0.2, a.duration)
            s1 = float(p.get("source_end", default_end))
            spd = max(0.25, min(8.0, float(p.get("speed", 1.0))))
            tl_start = float(p.get("timeline_start", 0.0))
            if track == "V1":
                recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
                tl_start = sum(clip_effective_duration(x) for x in project.clips if x.track == "V1" and not x.disabled)
            lut_id = a.default_lut_id or project.device_lut_rules.get(a.device_type)
            new_clip = TimelineClip(
                id=f"clip_{uuid.uuid4().hex[:8]}",
                asset_id=a.id,
                track=track,
                source_start=round(s0, 3),
                source_end=round(max(s0 + 0.1, s1), 3),
                timeline_start=round(max(0.0, tl_start), 3),
                speed=spd,
                color=ColorSettings(lut_id=lut_id, lut_enabled=bool(lut_id)),
                transform=TransformSettings(scale=0.52 if track != "V1" else 1.0),
            )
            project.clips.append(new_clip)
            project_mutated = True
            ui_commands.append({"type": "select_clip", "clip_id": new_clip.id})
            ui_commands.append({"type": "seek_playhead", "time": new_clip.timeline_start})
            summaries.append(f"添加素材「{a.name}」到 {track}")
            results.append({"action": act, "ok": True, "clip_id": new_clip.id})
            continue

        if act == "trim_clip":
            c = next((x for x in project.clips if x.id == p.get("clip_id")), None)
            if not c:
                raise ValueError(f"未找到片段: {p.get('clip_id')}")
            s0 = max(0.0, float(p.get("source_start", c.source_start)))
            s1 = max(s0 + 0.1, float(p.get("source_end", c.source_end)))
            c.source_start = round(s0, 3)
            c.source_end = round(s1, 3)
            project_mutated = True
            summaries.append(f"修剪片段 {c.id} ({s0:.1f}s→{s1:.1f}s)")
            results.append({"action": act, "ok": True, "clip_id": c.id})
            continue

        if act == "split_clip":
            t_cut = float(p.get("timeline_time", 0.0))
            recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
            cid = p.get("clip_id")
            target_idx = None
            for idx, c in enumerate(project.clips):
                if c.disabled:
                    continue
                if cid and c.id != cid:
                    continue
                if not cid and c.track != "V1":
                    continue
                dur = clip_effective_duration(c)
                if c.timeline_start + 0.08 < t_cut < c.timeline_start + dur - 0.08:
                    target_idx = idx
                    break
            if target_idx is None:
                raise ValueError(f"在时间 {t_cut:.2f}s 处没有可切分的片段")
            orig = project.clips[target_idx]
            local_t = t_cut - orig.timeline_start
            split_src = round(orig.source_start + local_t * max(0.05, orig.speed), 3)
            left_c = orig.model_copy(deep=True, update={"source_end": split_src})
            right_c = orig.model_copy(
                deep=True,
                update={"id": f"clip_{uuid.uuid4().hex[:8]}", "source_start": split_src, "timeline_start": round(t_cut, 3)},
            )
            project.clips[target_idx : target_idx + 1] = [left_c, right_c]
            project_mutated = True
            summaries.append(f"在 {t_cut:.1f}s 处分割片段")
            results.append({"action": act, "ok": True, "left_clip_id": left_c.id, "right_clip_id": right_c.id})
            continue

        if act == "delete_clip":
            cid = str(p.get("clip_id") or "")
            before = len(project.clips)
            project.clips = [c for c in project.clips if c.id != cid]
            if len(project.clips) < before:
                project_mutated = True
            summaries.append(f"删除片段 {cid}")
            results.append({"action": act, "ok": True, "deleted": len(project.clips) < before})
            continue

        if act == "reorder_clips":
            order = [str(x) for x in (p.get("clip_ids") or [])]
            v1_map = {c.id: c for c in project.clips if c.track == "V1"}
            others = [c for c in project.clips if c.track != "V1"]
            reordered = [v1_map[cid] for cid in order if cid in v1_map]
            remaining = [c for c in project.clips if c.track == "V1" and c.id not in set(order)]
            project.clips = reordered + remaining + others
            project_mutated = True
            summaries.append("重排 V1 主轨顺序")
            results.append({"action": act, "ok": True, "v1_count": len(reordered) + len(remaining)})
            continue

        if act == "sort_clips_by_time":
            v1 = [c for c in project.clips if c.track == "V1"]
            others = [c for c in project.clips if c.track != "V1"]
            v1.sort(key=lambda c: ((assets_by_id.get(c.asset_id).creation_time if assets_by_id.get(c.asset_id) else "") or "", c.source_start))
            project.clips = v1 + others
            project_mutated = True
            summaries.append("按拍摄时间重排主轨")
            results.append({"action": act, "ok": True})
            continue

        if act == "set_clip_speed":
            c = next((x for x in project.clips if x.id == p.get("clip_id")), None)
            if not c:
                raise ValueError(f"未找到片段: {p.get('clip_id')}")
            c.speed = max(0.25, min(8.0, float(p.get("speed", 1.0))))
            project_mutated = True
            summaries.append(f"设置片段倍速 {c.speed}x")
            results.append({"action": act, "ok": True, "clip_id": c.id, "speed": c.speed})
            continue

        if act == "set_clip_disabled":
            c = next((x for x in project.clips if x.id == p.get("clip_id")), None)
            if not c:
                raise ValueError(f"未找到片段: {p.get('clip_id')}")
            c.disabled = bool(p.get("disabled", True))
            project_mutated = True
            summaries.append(f"{'禁用' if c.disabled else '启用'}片段 {c.id}")
            results.append({"action": act, "ok": True})
            continue

        if act == "set_clip_transition":
            c = next((x for x in project.clips if x.id == p.get("clip_id")), None)
            if not c:
                raise ValueError(f"未找到片段: {p.get('clip_id')}")
            tr_type = str(p.get("type") or "fade")
            tr_dur = max(0.1, min(2.0, float(p.get("duration", 0.4))))
            c.transition_in = TransitionSettings(type=tr_type, duration=tr_dur)  # type: ignore[arg-type]
            project_mutated = True
            summaries.append(f"设置转场 {tr_type} ({tr_dur}s)")
            results.append({"action": act, "ok": True})
            continue

        if act == "set_clip_color":
            targets = project.clips if p.get("all_clips") else [c for c in project.clips if c.id == p.get("clip_id")]
            for c in targets:
                for k in ("lut_id", "lut_enabled", "lut_intensity", "brightness", "contrast", "saturation", "temperature", "filter_preset"):
                    if k in p and p[k] is not None:
                        setattr(c.color, k, p[k])
            if targets:
                project_mutated = True
            summaries.append(f"调整 {len(targets)} 个片段调色/LUT")
            results.append({"action": act, "ok": True, "updated_count": len(targets)})
            continue

        if act == "set_clip_audio":
            targets = project.clips if p.get("all_clips") else [c for c in project.clips if c.id == p.get("clip_id")]
            for c in targets:
                for k in ("mode", "vocals_volume", "background_volume", "denoise_enabled", "denoise_strength", "voice_enhance", "fade_in", "fade_out"):
                    if k in p and p[k] is not None:
                        setattr(c.audio, k, p[k])
            if targets:
                project_mutated = True
            summaries.append(f"调整 {len(targets)} 个片段音频参数")
            results.append({"action": act, "ok": True, "updated_count": len(targets)})
            continue

        if act == "build_rough_cut":
            specs = p.get("clips") or []
            if not isinstance(specs, list) or not specs:
                raise ValueError("build_rough_cut 需要非空的 clips 列表")
            if p.get("create_new_sequence", False):
                seq_name = str(p.get("sequence_name") or f"AI初剪_{datetime.now().strftime('%H%M')}")
                cur_id = project.active_sequence_id or "seq_main"
                cur_snap = TimelineSequence(
                    id=cur_id,
                    name=project.active_sequence_name or "时间线01",
                    clips=[c.model_copy(deep=True) for c in project.clips],
                    bgm_clips=[b.model_copy(deep=True) for b in project.bgm_clips],
                    voiceover_clips=[v.model_copy(deep=True) for v in project.voiceover_clips],
                    text_overlays=[o.model_copy(deep=True) for o in project.text_overlays],
                    adjustment_clips=[a.model_copy(deep=True) for a in project.adjustment_clips],
                    effect_clips=[e.model_copy(deep=True) for e in project.effect_clips],
                    sticker_clips=[s.model_copy(deep=True) for s in project.sticker_clips],
                    markers=[m.model_copy(deep=True) for m in project.markers],
                    subtitles=[s.model_copy(deep=True) for s in project.subtitles],
                )
                existing = list(project.sequences or [])
                if any(s.id == cur_id for s in existing):
                    existing = [cur_snap if s.id == cur_id else s for s in existing]
                else:
                    existing.insert(0, cur_snap)
                new_id = f"seq_{uuid.uuid4().hex[:6]}"
                existing.append(TimelineSequence(id=new_id, name=seq_name))
                project.sequences = existing
                project.active_sequence_id = new_id
                project.active_sequence_name = seq_name

            others = [c for c in project.clips if c.track != "V1"]
            built: List[TimelineClip] = []
            for sp in specs:
                aid = str(sp.get("asset_id") or "")
                a = assets_by_id.get(aid)
                if not a:
                    continue
                is_img = getattr(a, "media_type", "video") == "image"
                s0 = max(0.0, float(sp.get("source_start", 0.0)))
                default_e = (s0 + float(sp.get("duration", 4.0))) if is_img else max(s0 + 0.2, a.duration)
                s1 = max(s0 + 0.15, float(sp.get("source_end", default_e)))
                spd = max(0.25, min(8.0, float(sp.get("speed", 1.0))))
                lut_id = a.default_lut_id or project.device_lut_rules.get(a.device_type)
                crop_cfg = (
                    _compute_crop_for_ratio(a.width, a.height, str(sp["crop_ratio"]))
                    if sp.get("crop_ratio")
                    else CropSettings()
                )
                tr_cfg = (
                    TransitionSettings(type=str(sp["transition"]), duration=float(sp.get("transition_duration", 0.4)))  # type: ignore[arg-type]
                    if sp.get("transition")
                    else TransitionSettings()
                )
                nc = TimelineClip(
                    id=f"clip_{uuid.uuid4().hex[:8]}",
                    asset_id=a.id,
                    track="V1",
                    source_start=round(s0, 3),
                    source_end=round(s1, 3),
                    speed=spd,
                    color=ColorSettings(lut_id=lut_id, lut_enabled=bool(lut_id)),
                    transform=TransformSettings(crop=crop_cfg),
                    transition_in=tr_cfg,
                )
                if sp.get("ken_burns"):
                    _apply_ken_burns_to_clip(nc, str(sp["ken_burns"]))
                built.append(nc)
            if not built:
                raise ValueError("build_rough_cut 中没有匹配的有效 asset_id")
            project.clips = built + others
            project_mutated = True
            ui_commands.append({"type": "seek_playhead", "time": 0.0})
            summaries.append(f"AI 编排粗剪时间线 ({len(built)} 个片段)")
            results.append({"action": act, "ok": True, "clip_count": len(built)})
            continue

        if act == "cut_subtitles":
            ids = set(str(x) for x in (p.get("subtitle_ids") or []))
            also_video = bool(p.get("also_cut_video", True))
            cut_cnt = 0
            for sub in project.subtitles:
                if sub.id in ids and not sub.deleted:
                    sub.deleted = True
                    cut_cnt += 1
                    if also_video and sub.asset_id and sub.source_end > sub.source_start:
                        project.clips = _cut_source_interval_on_v1(
                            project.clips, sub.asset_id, sub.source_start, sub.source_end
                        )
            if cut_cnt > 0:
                project_mutated = True
            summaries.append(f"剪除 {cut_cnt} 句字幕{'及对应视频片段' if also_video else ''}")
            results.append({"action": act, "ok": True, "cut_count": cut_cnt})
            continue

        if act == "remove_silences":
            pad = max(0.0, min(0.5, float(p.get("padding_sec", 0.15))))
            removed = 0
            for sub in project.subtitles:
                if sub.is_silence and not sub.deleted and sub.asset_id:
                    s0 = sub.source_start + pad
                    s1 = sub.source_end - pad
                    if s1 - s0 >= 0.15:
                        sub.deleted = True
                        project.clips = _cut_source_interval_on_v1(project.clips, sub.asset_id, s0, s1)
                        removed += 1
            if removed > 0:
                project_mutated = True
            summaries.append(f"剪除 {removed} 段静音气口")
            results.append({"action": act, "ok": True, "removed_count": removed})
            continue

        if act == "add_subtitle":
            txt = str(p.get("text") or "").strip()
            if not txt:
                raise ValueError("add_subtitle 需要 text")
            s0 = max(0.0, float(p.get("start", 0.0)))
            s1 = max(s0 + 0.3, float(p.get("end", s0 + 3.0)))
            ti = max(0, min(5, int(p.get("track_index", 0))))
            sub = SubtitleSegment(
                id=f"sub_{uuid.uuid4().hex[:8]}",
                asset_id="",
                source_start=round(s0, 3),
                source_end=round(s1, 3),
                timeline_start=round(s0, 3),
                timeline_end=round(s1, 3),
                track_index=ti,
                text=txt,
                secondary_text=str(p.get("secondary_text") or ""),
            )
            project.subtitles.append(sub)
            project.subtitle_track_count = max(project.subtitle_track_count, ti + 1)
            project_mutated = True
            summaries.append(f"添加独立字幕「{txt[:12]}」")
            results.append({"action": act, "ok": True, "subtitle_id": sub.id})
            continue

        if act == "update_subtitle":
            sid = str(p.get("subtitle_id") or "")
            sub = next((s for s in project.subtitles if s.id == sid), None)
            if not sub:
                raise ValueError(f"未找到字幕: {sid}")
            if "text" in p and p["text"] is not None:
                sub.text = str(p["text"])
            if "secondary_text" in p and p["secondary_text"] is not None:
                sub.secondary_text = str(p["secondary_text"])
            project_mutated = True
            summaries.append(f"润色字幕「{sub.text[:12]}」")
            results.append({"action": act, "ok": True, "subtitle_id": sid})
            continue

        if act == "add_text_overlay":
            txt = str(p.get("text") or "").strip()
            if not txt:
                raise ValueError("add_text_overlay 需要 text")
            style = str(p.get("style") or "chapter_title")
            ov = TextOverlay(
                id=f"ov_{uuid.uuid4().hex[:8]}",
                text=txt,
                subtext=str(p.get("subtext") or ""),
                style=style,  # type: ignore[arg-type]
                timeline_start=max(0.0, round(float(p.get("timeline_start", 0.0)), 2)),
                duration=max(0.5, min(20.0, float(p.get("duration", 3.5)))),
                pos_x=0.08 if style == "location_badge" else 0.5,
                pos_y=0.12 if style == "location_badge" else 0.2,
                font_size=54 if style == "center_big" else 38,
            )
            project.text_overlays.append(ov)
            project_mutated = True
            summaries.append(f"添加标题「{txt[:12]}」")
            results.append({"action": act, "ok": True, "overlay_id": ov.id})
            continue

        if act == "add_marker":
            mk = TimelineMarker(
                id=f"mk_{uuid.uuid4().hex[:8]}",
                time=max(0.0, round(float(p.get("time", 0.0)), 2)),
                label=str(p.get("label") or "AI 标记"),
                color=str(p.get("color") or "#00D4DA"),
            )
            project.markers.append(mk)
            project_mutated = True
            summaries.append(f"添加标记「{mk.label}」@{mk.time}s")
            results.append({"action": act, "ok": True, "marker_id": mk.id})
            continue

        if act == "run_transcribe":
            aids = [str(x) for x in (p.get("asset_ids") or [a.id for a in project.assets if a.has_audio])]
            model_size = str(p.get("model_size") or "medium")
            lang = str(p.get("language") or "zh")
            if project_mutated:
                recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
                save_project(project)
                project_mutated = False

            def _tr_job(cb):
                proj_cur = load_project(project.id)
                total = max(1, len(aids))
                for idx_a, aid in enumerate(aids):
                    a = next((x for x in proj_cur.assets if x.id == aid), None)
                    if not a or not a.has_audio:
                        continue
                    segs = transcribe_asset(
                        a,
                        model_size=model_size,
                        language=lang,
                        progress_cb=lambda pct, msg, ii=idx_a: cb((ii + pct / 100.0) / total * 100.0, msg),
                    )
                    proj_cur.subtitles = [s for s in proj_cur.subtitles if s.asset_id != aid] + segs
                    a.transcription_status = "done"
                    save_project(proj_cur)
                return {"asset_count": len(aids)}

            t = task_manager.submit(kind="transcribe", project_id=project.id, title="AI 触发语音转字幕", fn=_tr_job)
            summaries.append(f"启动语音转字幕 ({len(aids)} 个素材)")
            results.append({"action": act, "ok": True, "task": t})
            continue

        if act == "run_separate_audio":
            aids = [str(x) for x in (p.get("asset_ids") or [a.id for a in project.assets if a.has_audio])]
            qual = str(p.get("quality") or "fast")

            def _sep_job(cb):
                proj_cur = load_project(project.id)
                total = max(1, len(aids))
                for idx_a, aid in enumerate(aids):
                    a = next((x for x in proj_cur.assets if x.id == aid), None)
                    if not a or not a.has_audio:
                        continue
                    voc_p, bg_p, model_name = separate_asset_audio(
                        proj_cur.id,
                        a,
                        quality=qual,
                        progress_cb=lambda pct, msg, ii=idx_a: cb((ii + pct / 100.0) / total * 100.0, msg),
                    )
                    a.vocals_wav_path = str(voc_p)
                    a.background_wav_path = str(bg_p)
                    a.vocals_url = f"/api/projects/{proj_cur.id}/files/audio/{voc_p.name}"
                    a.background_url = f"/api/projects/{proj_cur.id}/files/audio/{bg_p.name}"
                    a.separation_status = "done"
                    a.separation_model = model_name
                    save_project(proj_cur)
                return {"asset_count": len(aids)}

            t = task_manager.submit(kind="separate", project_id=project.id, title="AI 触发人声分离", fn=_sep_job)
            summaries.append(f"启动人声/背景分离 ({len(aids)} 个素材)")
            results.append({"action": act, "ok": True, "task": t})
            continue

        if act == "export_jianying":
            if project_mutated:
                recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
                save_project(project)
                project_mutated = False
            jy_req = ExportJianyingRequest(
                draft_name=p.get("draft_name") or project.name,
                draft_root_dir=p.get("draft_root_dir") or None,
                log_mode=p.get("log_mode", "raw_log"),
                include_subtitles=bool(p.get("include_subtitles", True)),
                export_srt_copy=True,
                register_in_jianying=bool(p.get("register_in_jianying", True)),
            )

            def _jy_job(cb):
                proj_cur = load_project(project.id)
                return export_to_jianying_draft(proj_cur, jy_req, progress_cb=cb)

            t = task_manager.submit(kind="export_jianying", project_id=project.id, title="AI 触发导入剪映草稿", fn=_jy_job)
            summaries.append(f"导出剪映草稿「{jy_req.draft_name}」")
            results.append({"action": act, "ok": True, "task": t})
            continue

        if act == "launch_jianying":
            res = _launch_jianying_local()
            summaries.append(res.get("message", "启动剪映"))
            results.append({"action": act, **res})
            continue

        if act == "export_mp4":
            if project_mutated:
                recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
                save_project(project)
                project_mutated = False
            mp4_req = ExportMp4Request(
                filename=p.get("filename") or project.name,
                resolution=p.get("resolution", "1080p"),
                fps=int(p.get("fps", 60)),
                burn_subtitles=bool(p.get("burn_subtitles", True)),
                export_srt=bool(p.get("export_srt", True)),
            )

            def _mp4_job(cb, task_id):
                proj_cur = load_project(project.id)
                return render_export_mp4(
                    proj_cur,
                    mp4_req,
                    progress_cb=cb,
                    proc_cb=lambda pr: task_manager.register_process(task_id, pr),
                    cancel_check=lambda: task_manager.is_cancelled(task_id),
                )

            t = task_manager.submit(kind="export_mp4", project_id=project.id, title="AI 触发导出 MP4", fn=_mp4_job)
            summaries.append(f"提交 MP4 渲染 ({mp4_req.resolution})")
            results.append({"action": act, "ok": True, "task": t})
            continue

        if act == "ui_focus":
            if "playhead" in p and p["playhead"] is not None:
                ui_commands.append({"type": "seek_playhead", "time": float(p["playhead"])})
            if "select_clip_id" in p and p["select_clip_id"]:
                ui_commands.append({"type": "select_clip", "clip_id": str(p["select_clip_id"])})
            if "open_crop_modal_clip_id" in p and p["open_crop_modal_clip_id"]:
                ui_commands.append({"type": "open_crop_modal", "clip_id": str(p["open_crop_modal_clip_id"])})
            summaries.append("同步界面预览焦点")
            results.append({"action": act, "ok": True})
            continue

        raise ValueError(f"不支持的 AI 操控指令: {act}（请调用 GET /api/agent/schema 查看支持的指令清单）")

    if project_mutated:
        recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
        save_project(project)

    summary_text = "；".join(summaries) if summaries else f"执行 {len(action_items)} 项指令"
    log_entry = {
        "id": f"log_{uuid.uuid4().hex[:8]}",
        "timestamp": datetime.now().strftime("%H:%M:%S"),
        "source": req.source,
        "project_id": project.id,
        "actions": [a.action for a in action_items],
        "summary": summary_text,
        "ok": True,
    }
    _append_log(log_entry)

    # Push instant live-sync notification over WebSocket to the open VlogCut Studio UI!
    task_manager.broadcast_event(
        "agent_sync",
        {
            "project_id": project.id,
            "mutated": project_mutated,
            "summary": summary_text,
            "log_entry": log_entry,
            "ui_commands": ui_commands,
        },
    )

    return {
        "ok": True,
        "project_id": project.id,
        "mutated": project_mutated,
        "summary": summary_text,
        "results": results,
        "log_entry": log_entry,
    }
