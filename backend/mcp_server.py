#!/usr/bin/env python3
"""
VlogCut Studio — Standard MCP (Model Context Protocol) Server over stdio.

Connects local AI agents (Gemini CLI, Antigravity, Codex, GPT, Claude Desktop / Claude Code, Cursor)
directly to the running VlogCut Studio local app via http://127.0.0.1:8765/api/agent/*.
All edits update the open VlogCut Studio window LIVE via WebSocket and remain Ctrl+Z undoable.
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

API_BASE = os.environ.get("VLOGCUT_API_BASE", "http://127.0.0.1:8765").rstrip("/")
SERVER_INFO = {"name": "vlogcut-studio", "version": "1.0.0"}
PROTOCOL_VERSION = "2024-11-05"


def _http_json(method: str, path: str, body: Optional[Dict[str, Any]] = None, timeout: int = 45) -> Any:
    url = f"{API_BASE}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"VlogCut API HTTP {exc.code}: {err_body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"无法连接到本地 VlogCut Studio ({API_BASE})，请先启动 VlogCut Studio 桌面版。详情: {exc}"
        ) from exc


def _http_bytes(path: str, timeout: int = 30) -> tuple[bytes, str]:
    url = f"{API_BASE}{path}"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            ctype = resp.headers.get("Content-Type", "image/jpeg").split(";")[0].strip()
            return resp.read(), ctype
    except Exception as exc:
        raise RuntimeError(f"读取画面帧失败 ({url}): {exc}") from exc


TOOLS: List[Dict[str, Any]] = [
    {
        "name": "get_editor_state",
        "description": "读取当前打开的 VlogCut Studio 工程状态：全部视频/图片素材（含分辨率与比例）、时间轴所有轨道片段、带时间码字幕、标题、标记、可用 LUT 与剪映草稿目录。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "可选，不传则读取当前打开的工程"}
            },
        },
    },
    {
        "name": "list_projects",
        "description": "列出 VlogCut Studio 中的所有工程草稿。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "inspect_asset_frame",
        "description": "获取指定图片素材或视频某一秒的画面图片（返回图像给多模态 AI 直接查看画面构图与主体位置）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "asset_id": {"type": "string", "description": "素材 ID"},
                "time_sec": {"type": "number", "description": "视频时间点（秒），图片可填 0", "default": 0},
                "project_id": {"type": "string", "description": "可选工程 ID"},
            },
            "required": ["asset_id"],
        },
    },
    {
        "name": "crop_photo_or_clip",
        "description": "裁剪图片或视频画面（例如将 4:3 照片裁剪为 16:9 满屏、9:16 竖屏、3:4、1:1 等），支持上下/左右构图偏移、旋转、镜像，以及批量裁剪全部图片。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "clip_id": {"type": "string", "description": "要裁剪的片段 ID（与 all_images 二选一）"},
                "all_images": {"type": "boolean", "description": "为 true 时批量裁剪时间轴上所有图片片段"},
                "ratio": {
                    "type": "string",
                    "enum": ["16:9", "9:16", "4:3", "3:4", "4:5", "1:1", "2.35:1", "free"],
                    "description": "目标裁剪比例，例如把 4:3 照片裁为 '16:9'",
                },
                "offset_x": {"type": "number", "description": "可选水平偏移 (-0.5..0.5)"},
                "offset_y": {"type": "number", "description": "可选垂直偏移 (-0.5..0.5)，负值偏上、正值偏下"},
                "top": {"type": "number", "description": "自由裁剪上边缘 (0..0.48)"},
                "bottom": {"type": "number", "description": "自由裁剪下边缘 (0..0.48)"},
                "left": {"type": "number", "description": "自由裁剪左边缘 (0..0.48)"},
                "right": {"type": "number", "description": "自由裁剪右边缘 (0..0.48)"},
                "rotation": {"type": "number", "description": "可选旋转角度"},
                "flip_horizontal": {"type": "boolean", "description": "可选水平镜像"},
                "save_as_new_image": {"type": "boolean", "description": "可选，为 true 时将单个图片永久另存为裁剪后高分辨率新图"},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "edit_image_motion_and_duration",
        "description": "修改图片片段展示时长（秒）和/或添加 Ken Burns 动感运镜（缓慢推进/拉远/摇镜）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "clip_id": {"type": "string"},
                "all_images": {"type": "boolean"},
                "duration_sec": {"type": "number", "description": "图片展示时长（0.5..60 秒）"},
                "ken_burns": {
                    "type": "string",
                    "enum": ["zoom_in", "zoom_out", "pan_left", "pan_right", "pan_down", "none"],
                },
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "build_rough_cut",
        "description": "按导演构思一键编排整条 V1 粗剪时间线（可新建时间线标签以保护原时间线不被覆盖）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "create_new_sequence": {"type": "boolean", "default": True},
                "sequence_name": {"type": "string", "description": "新建时间线标签名"},
                "clips": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "asset_id": {"type": "string"},
                            "source_start": {"type": "number"},
                            "source_end": {"type": "number"},
                            "duration": {"type": "number"},
                            "speed": {"type": "number"},
                            "crop_ratio": {"type": "string"},
                            "transition": {"type": "string"},
                            "ken_burns": {"type": "string"},
                        },
                        "required": ["asset_id"],
                    },
                },
                "project_id": {"type": "string"},
            },
            "required": ["clips"],
        },
    },
    {
        "name": "cut_subtitles_and_silences",
        "description": "按字幕 ID 删掉 NG/重复/废话口播并自动联动剪除对应视频片段，或一键剪除静音气口。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "subtitle_ids": {"type": "array", "items": {"type": "string"}},
                "also_cut_video": {"type": "boolean", "default": True},
                "remove_silences": {"type": "boolean", "default": False},
                "silence_padding_sec": {"type": "number", "default": 0.15},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "edit_timeline",
        "description": "通用时间轴操控入口：可执行任意一条或多条 VlogCut Studio 剪辑指令（add_clip, trim_clip, split_clip, delete_clip, reorder_clips, sort_clips_by_time, set_clip_speed, set_clip_transition, set_clip_color, set_clip_audio, add_subtitle, update_subtitle, add_text_overlay, add_marker, create_sequence, set_project_settings, ui_focus）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "actions": {
                    "type": "array",
                    "description": "要按顺序原子执行的动作列表",
                    "items": {
                        "type": "object",
                        "properties": {
                            "action": {"type": "string"},
                            "params": {"type": "object"},
                        },
                        "required": ["action"],
                    },
                },
                "project_id": {"type": "string"},
            },
            "required": ["actions"],
        },
    },
    {
        "name": "run_local_ai_processing",
        "description": "调用本地 RTX GPU 执行语音转字幕 (transcribe) 或人声背景分离 (separate_audio)。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string", "enum": ["transcribe", "separate_audio"]},
                "asset_ids": {"type": "array", "items": {"type": "string"}},
                "model_size": {"type": "string", "enum": ["small", "medium", "large-v3-turbo"]},
                "quality": {"type": "string", "enum": ["fast", "high"]},
                "project_id": {"type": "string"},
            },
            "required": ["task"],
        },
    },
    {
        "name": "export_to_jianying",
        "description": "将当前初剪工程一键导入剪映专业版草稿箱（完整保留视频/照片裁剪、多轨音视频与原生字幕），并可选直接启动剪映。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "draft_name": {"type": "string"},
                "log_mode": {"type": "string", "enum": ["raw_log", "lut_baked"], "default": "raw_log"},
                "include_subtitles": {"type": "boolean", "default": True},
                "register_in_jianying": {"type": "boolean", "default": True},
                "launch_jianying": {"type": "boolean", "default": False},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "export_mp4",
        "description": "提交本地 RTX NVENC 硬件加速 MP4 成片导出任务。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "filename": {"type": "string"},
                "resolution": {"type": "string", "enum": ["480p", "720p", "1080p", "2k", "4k", "original"], "default": "1080p"},
                "fps": {"type": "number", "enum": [24, 25, 29.97, 30, 50, 59.94, 60, 120], "default": 60},
                "burn_subtitles": {"type": "boolean", "default": True},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "list_inspection_segments",
        "description": "列出 AI 素材初检生成的镜头片段（SceneSegment），支持按审阅状态、场景类型、主体、口播、最低分、质量问题、重复组或收藏筛选与排序。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "可选，不传则使用当前活跃工程"},
                "asset_id": {"type": "string"},
                "review_status": {"type": "string", "description": "UNREVIEWED/KEEP/MAYBE/REJECT，可用逗号分隔多个"},
                "scene_type": {"type": "string"},
                "subject": {"type": "string"},
                "has_speech": {"type": "boolean"},
                "min_score": {"type": "number"},
                "only_issues": {"type": "boolean", "default": False},
                "only_duplicates": {"type": "boolean", "default": False},
                "only_unreviewed": {"type": "boolean", "default": False},
                "only_favorites": {"type": "boolean", "default": False},
                "sort_by": {"type": "string", "default": "capture_time"},
                "sort_desc": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "search_inspection_segments",
        "description": "使用本地离线台词 + 视觉标签 + Chinese-CLIP 向量混合语义检索镜头片段。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "中文或英文语义查询，例如 '海边日落'、'吃饭美食'"},
                "top_k": {"type": "integer", "default": 16},
                "review_status": {"type": "array", "items": {"type": "string"}},
                "min_score": {"type": "number"},
                "project_id": {"type": "string"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_duplicate_groups",
        "description": "获取工程中检测到的跨素材重复/相似镜头分组及每组 AI 推荐保留的代表镜头。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "execute_project_command",
        "description": "通过统一 ProjectCommand API 执行镜头标态/裁剪/精选排序/应用粗剪方案/移动片段/撤销。默认 dry_run=true 以保证安全预演，确认后再传 dry_run=false 执行。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "type": {
                    "type": "string",
                    "enum": [
                        "SET_SEGMENT_STATUS",
                        "TRIM_SEGMENT",
                        "CREATE_SELECTION",
                        "APPLY_EDIT_PLAN",
                        "MOVE_CLIP",
                        "UNDO",
                    ],
                },
                "payload": {"type": "object", "default": {}},
                "expectedRevision": {"type": "integer", "description": "乐观锁版本号，不匹配将返回 HTTP 409"},
                "dry_run": {"type": "boolean", "default": True, "description": "默认 true（安全预演不落盘）"},
                "commandId": {"type": "string"},
                "project_id": {"type": "string"},
            },
            "required": ["type"],
        },
    },
    {
        "name": "plan_rough_cut",
        "description": "生成可预览的粗剪方案，支持主题顺序、避让和本机代理精定位，不写入时间线。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "vlog_mode": {
                    "type": "string",
                    "enum": ["daily", "travel", "walk", "talking_head", "food", "mixed"],
                    "default": "mixed",
                },
                "target_duration_sec": {"type": "number", "default": 60.0},
                "story_mode": {"type": "boolean", "default": False},
                "story_brief": {"type": "string", "maxLength": 500, "description": "按顺序描述场景、台词和要避开的内容"},
                "target_aspect": {"type": "string", "enum": ["auto", "16:9", "9:16", "4:3", "3:4", "4:5", "1:1", "2.35:1"], "default": "auto"},
                "duration_mode": {"type": "string", "enum": ["content", "target"], "description": "故事模式默认按内容，最长15分钟。指定目标时长时可选target。"},
                "music_id": {"type": "string", "default": "auto", "description": "自动配乐 auto、仅原声 none 或本地曲库 ID"},
                "action_lut": {"type": "boolean", "default": True},
                "auto_subtitles": {"type": "boolean", "default": False, "description": "故事粗剪时用本机模型识别入选中文对白"},
                "avoid_sensitive": {"type": "boolean", "default": False},
                "refine_moments": {"type": "boolean", "default": False},
                "include_maybe": {"type": "boolean", "default": False},
                "only_reviewed_keep": {"type": "boolean", "default": False},
                "sequence_name": {"type": "string"},
                "transition_style": {
                    "type": "string",
                    "enum": ["cut_only", "gentle_dissolve", "rhythmic"],
                    "default": "gentle_dissolve",
                },
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "export_selection_package",
        "description": "导出通用精选素材包（含精选片段、manifest.json、报告，可选同步生成剪映草稿）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "output_dir": {"type": "string"},
                "package_name": {"type": "string"},
                "include_maybe": {"type": "boolean", "default": True},
                "include_photos": {"type": "boolean", "default": True},
                "export_retained_audio": {"type": "boolean", "default": True},
                "copy_mode": {
                    "type": "string",
                    "enum": ["reference_only", "stream_copy", "standard_mp4"],
                    "default": "stream_copy",
                },
                "order_mode": {
                    "type": "string",
                    "enum": ["custom", "capture_time", "score"],
                    "default": "custom",
                },
                "also_export_jianying_draft": {"type": "boolean", "default": False},
                "jianying_draft_name": {"type": "string"},
                "jianying_draft_root_dir": {"type": "string"},
                "register_in_jianying": {"type": "boolean", "default": False},
                "sync": {"type": "boolean", "default": False},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "agent_parse_intent",
        "description": "100% 本地离线解析中英文自然语言看片/选片/去重/粗剪/撤销指令，返回候选镜头与待确认的 ProjectCommand 方案（默认 auto_confirm=false）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instruction": {"type": "string", "description": "自然语言指令，例如 '把海边和吃饭镜头挑出来，模糊的先放到待定'"},
                "vlog_mode": {
                    "type": "string",
                    "enum": ["daily", "travel", "walk", "talking_head", "food", "mixed"],
                    "default": "mixed",
                },
                "auto_confirm": {"type": "boolean", "default": False},
                "expected_revision": {"type": "integer"},
                "project_id": {"type": "string"},
            },
            "required": ["instruction"],
        },
    },
]


def _resolve_project_id(explicit_pid: Optional[str]) -> str:
    if explicit_pid and str(explicit_pid).strip():
        return str(explicit_pid).strip()
    ctx = _http_json("GET", "/api/agent/context")
    pid = (ctx.get("project") or {}).get("id") or ctx.get("project_id")
    if not pid:
        raise ValueError("无法确定当前活跃工程，请传入 project_id 或先在 VlogCut Studio 中打开工程")
    return str(pid)


def _handle_tool_call(name: str, args: Dict[str, Any]) -> List[Dict[str, Any]]:
    pid = args.get("project_id")

    if name == "get_editor_state":
        q = f"?project_id={urllib.parse.quote(pid)}" if pid else ""
        ctx = _http_json("GET", f"/api/agent/context{q}")
        return [{"type": "text", "text": json.dumps(ctx, ensure_ascii=False, indent=2)}]

    if name == "list_projects":
        res = _http_json("POST", "/api/agent/execute", {"action": "list_projects", "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "inspect_asset_frame":
        aid = args["asset_id"]
        t = float(args.get("time_sec", 0.0) or 0.0)
        q = f"?t={t}" + (f"&project_id={urllib.parse.quote(pid)}" if pid else "")
        raw_bytes, mime = _http_bytes(f"/api/agent/assets/{urllib.parse.quote(aid)}/frame{q}")
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        return [
            {"type": "image", "data": b64, "mimeType": mime},
            {"type": "text", "text": f"已获取素材 {aid} 在 {t:.1f}s 处的画面帧。"},
        ]

    if name == "crop_photo_or_clip":
        act = "crop_save_image" if args.get("save_as_new_image") else "crop_clip"
        params = {k: v for k, v in args.items() if k not in ("project_id", "save_as_new_image") and v is not None}
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "action": act, "params": params, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "edit_image_motion_and_duration":
        actions = []
        base = {k: args[k] for k in ("clip_id", "all_images") if k in args and args[k] is not None}
        if args.get("duration_sec") is not None:
            actions.append({"action": "set_image_duration", "params": {**base, "duration": args["duration_sec"]}})
        if args.get("ken_burns"):
            actions.append({"action": "apply_ken_burns", "params": {**base, "preset": args["ken_burns"]}})
        if not actions:
            raise ValueError("请至少提供 duration_sec 或 ken_burns")
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "actions": actions, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "build_rough_cut":
        params = {k: v for k, v in args.items() if k != "project_id" and v is not None}
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "action": "build_rough_cut", "params": params, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "cut_subtitles_and_silences":
        actions = []
        if args.get("subtitle_ids"):
            actions.append({
                "action": "cut_subtitles",
                "params": {
                    "subtitle_ids": args["subtitle_ids"],
                    "also_cut_video": args.get("also_cut_video", True),
                },
            })
        if args.get("remove_silences"):
            actions.append({
                "action": "remove_silences",
                "params": {"padding_sec": args.get("silence_padding_sec", 0.15)},
            })
        if not actions:
            raise ValueError("请提供 subtitle_ids 或设置 remove_silences=true")
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "actions": actions, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "edit_timeline":
        res = _http_json(
            "POST",
            "/api/agent/execute",
            {"project_id": pid, "actions": args.get("actions", []), "source": "mcp"},
        )
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "run_local_ai_processing":
        act = "run_transcribe" if args.get("task") == "transcribe" else "run_separate_audio"
        params = {k: v for k, v in args.items() if k not in ("project_id", "task") and v is not None}
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "action": act, "params": params, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "export_to_jianying":
        actions = [
            {
                "action": "export_jianying",
                "params": {k: v for k, v in args.items() if k not in ("project_id", "launch_jianying") and v is not None},
            }
        ]
        if args.get("launch_jianying"):
            actions.append({"action": "launch_jianying", "params": {}})
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "actions": actions, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "export_mp4":
        params = {k: v for k, v in args.items() if k != "project_id" and v is not None}
        res = _http_json("POST", "/api/agent/execute", {"project_id": pid, "action": "export_mp4", "params": params, "source": "mcp"})
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "list_inspection_segments":
        resolved_pid = _resolve_project_id(pid)
        q_params: Dict[str, Any] = {}
        for k in (
            "asset_id",
            "review_status",
            "scene_type",
            "subject",
            "has_speech",
            "min_score",
            "only_issues",
            "only_duplicates",
            "only_unreviewed",
            "only_favorites",
            "sort_by",
            "sort_desc",
        ):
            if k in args and args[k] is not None:
                v = args[k]
                q_params[k] = str(v).lower() if isinstance(v, bool) else v
        qs = f"?{urllib.parse.urlencode(q_params)}" if q_params else ""
        res = _http_json("GET", f"/api/projects/{urllib.parse.quote(resolved_pid)}/inspection/segments{qs}")
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "search_inspection_segments":
        resolved_pid = _resolve_project_id(pid)
        body = {
            k: args[k]
            for k in ("query", "top_k", "review_status", "min_score")
            if k in args and args[k] is not None
        }
        res = _http_json("POST", f"/api/projects/{urllib.parse.quote(resolved_pid)}/inspection/search", body)
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "get_duplicate_groups":
        resolved_pid = _resolve_project_id(pid)
        res = _http_json("GET", f"/api/projects/{urllib.parse.quote(resolved_pid)}/inspection/duplicates")
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "execute_project_command":
        resolved_pid = _resolve_project_id(pid)
        # Default dry_run=True for safety unless caller explicitly passes dry_run=False
        body: Dict[str, Any] = {
            "projectId": resolved_pid,
            "type": args["type"],
            "payload": args.get("payload") or {},
            "source": "mcp",
            "dry_run": bool(args.get("dry_run", True)),
        }
        if args.get("expectedRevision") is not None:
            body["expectedRevision"] = int(args["expectedRevision"])
        if args.get("commandId"):
            body["commandId"] = str(args["commandId"])
        res = _http_json("POST", f"/api/projects/{urllib.parse.quote(resolved_pid)}/commands", body)
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "plan_rough_cut":
        resolved_pid = _resolve_project_id(pid)
        body = {
            k: args[k]
            for k in (
                "vlog_mode",
                "target_duration_sec",
                "story_mode", "story_brief", "target_aspect", "avoid_sensitive", "refine_moments",
                "duration_mode", "music_id", "action_lut", "auto_subtitles",
                "include_maybe",
                "only_reviewed_keep",
                "sequence_name",
                "transition_style",
            )
            if k in args and args[k] is not None
        }
        res = _http_json("POST", f"/api/projects/{urllib.parse.quote(resolved_pid)}/planning/edit-plan",
                         body, timeout=900 if body.get("auto_subtitles") else 180 if body.get("refine_moments") else 45)
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "export_selection_package":
        resolved_pid = _resolve_project_id(pid)
        sync_flag = bool(args.get("sync", False))
        body = {
            k: args[k]
            for k in (
                "output_dir",
                "package_name",
                "include_maybe",
                "include_photos",
                "export_retained_audio",
                "copy_mode",
                "order_mode",
                "also_export_jianying_draft",
                "jianying_draft_name",
                "jianying_draft_root_dir",
                "register_in_jianying",
            )
            if k in args and args[k] is not None
        }
        qs = "?sync=true" if sync_flag else ""
        res = _http_json(
            "POST",
            f"/api/projects/{urllib.parse.quote(resolved_pid)}/selection/export-package{qs}",
            body,
            timeout=180 if sync_flag else 45,
        )
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    if name == "agent_parse_intent":
        resolved_pid = _resolve_project_id(pid)
        body: Dict[str, Any] = {
            "instruction": args["instruction"],
            "vlog_mode": args.get("vlog_mode", "mixed"),
            "auto_confirm": bool(args.get("auto_confirm", False)),
        }
        if args.get("expected_revision") is not None:
            body["expected_revision"] = int(args["expected_revision"])
        res = _http_json("POST", f"/api/projects/{urllib.parse.quote(resolved_pid)}/agent/parse-intent", body)
        return [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}]

    raise ValueError(f"Unknown MCP tool: {name}")


def _write_message(msg: Dict[str, Any], use_content_length: bool) -> None:
    raw = json.dumps(msg, ensure_ascii=False)
    if use_content_length:
        body = raw.encode("utf-8")
        sys.stdout.buffer.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii"))
        sys.stdout.buffer.write(body)
        sys.stdout.buffer.flush()
    else:
        sys.stdout.buffer.write((raw + "\n").encode("utf-8"))
        sys.stdout.buffer.flush()


def _read_message() -> tuple[Optional[Dict[str, Any]], bool]:
    """Read either newline-delimited JSON-RPC (standard MCP stdio) or Content-Length framed JSON-RPC."""
    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            return None, False
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            length = int(stripped.split(b":", 1)[1].strip())
            # Consume remaining headers until empty line
            while True:
                h = stdin.readline()
                if not h or h in (b"\r\n", b"\n"):
                    break
            payload = stdin.read(length)
            return json.loads(payload.decode("utf-8")), True
        return json.loads(stripped.decode("utf-8")), False


def main() -> None:
    while True:
        try:
            msg, framed = _read_message()
        except Exception:
            break
        if msg is None:
            break

        req_id = msg.get("id")
        method = msg.get("method", "")
        params = msg.get("params") or {}

        # Notifications have no id and expect no reply
        if req_id is None:
            continue

        try:
            if method == "initialize":
                result = {
                    "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
                    "capabilities": {"tools": {"listChanged": False}, "resources": {"listChanged": False}},
                    "serverInfo": SERVER_INFO,
                }
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                tname = params.get("name", "")
                targs = params.get("arguments") or {}
                try:
                    content = _handle_tool_call(tname, targs)
                    result = {"content": content, "isError": False}
                except Exception as exc:
                    result = {"content": [{"type": "text", "text": f"执行失败: {exc}"}], "isError": True}
            elif method == "resources/list":
                result = {
                    "resources": [
                        {
                            "uri": "vlogcut://active-project/context",
                            "name": "当前 VlogCut Studio 工程上下文",
                            "mimeType": "application/json",
                            "description": "实时读取当前打开工程的素材、时间轴与字幕状态",
                        }
                    ]
                }
            elif method == "resources/read":
                uri = params.get("uri", "")
                if uri == "vlogcut://active-project/context":
                    ctx = _http_json("GET", "/api/agent/context")
                    result = {
                        "contents": [
                            {
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": json.dumps(ctx, ensure_ascii=False, indent=2),
                            }
                        ]
                    }
                else:
                    raise ValueError(f"Unknown resource URI: {uri}")
            else:
                _write_message(
                    {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}},
                    framed,
                )
                continue

            _write_message({"jsonrpc": "2.0", "id": req_id, "result": result}, framed)
        except Exception as exc:
            _write_message(
                {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}},
                framed,
            )


if __name__ == "__main__":
    main()
