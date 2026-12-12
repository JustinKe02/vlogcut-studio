"""
Safe, declarative Agent Tool Registry (`backend/agent/tool_registry.py`).

Explicitly forbids direct SQLite writes, direct source video edits, arbitrary shell
execution, raw FFmpeg invocation, or unconfirmed file deletion.
Every state mutation is strictly routed through `execute_project_command`.
"""
from __future__ import annotations

from typing import Any, Dict, List

from agent.command_adapter import StoreBridge, execute_project_command, list_command_logs
from agent.context import build_inspection_agent_context
from inspection_schemas import GenerateEditPlanRequest, ProjectCommandRequest
from planning.timeline_planner import generate_edit_plan
from services.storage import load_project

FORBIDDEN_AGENT_CAPABILITIES: Dict[str, str] = {
    "direct_sqlite_write": "严禁 Agent 直接读写或执行 SQL 修改 SQLite 数据库文件，必须通过 ProjectCommand API。",
    "direct_source_media_edit": "严禁直接修改、覆写、截断或转码用户原始视频/照片素材，所有编辑必须非破坏性。",
    "arbitrary_shell_exec": "严禁执行任意操作系统 Shell/PowerShell/CMD 命令。",
    "raw_ffmpeg_exec": "严禁直接拼接或执行原始 FFmpeg 命令行，粗剪规划仅允许生成声明式 EditPlan JSON。",
    "unconfirmed_file_delete": "严禁未经用户显式确认删除任何工程文件、原素材或导出目录。",
}

AGENT_INSPECTION_TOOLS: List[Dict[str, Any]] = [
    # ---------------- Safe Read-Only Tools ---------------- #
    {
        "name": "get_inspection_context",
        "kind": "read",
        "mutates_state": False,
        "description": "读取工程当前 revision、AI 看片统计、高光镜头、重复组、精选汇总与最近命令日志。",
        "input_schema": {"type": "object", "properties": {}},
    },
    {
        "name": "list_inspection_segments",
        "kind": "read",
        "mutates_state": False,
        "description": "按审阅状态、场景类型或最低分列出工程中的 SceneSegment 列表。",
        "input_schema": {
            "type": "object",
            "properties": {
                "review_status": {"type": "string", "enum": ["UNREVIEWED", "KEEP", "MAYBE", "REJECT"]},
                "scene_type": {"type": "string"},
                "min_score": {"type": "number"},
                "limit": {"type": "integer", "default": 50},
            },
        },
    },
    {
        "name": "search_inspection_segments",
        "kind": "read",
        "mutates_state": False,
        "description": "结合台词、视觉标签与离线 Chinese-CLIP 向量执行本地混合语义搜索。",
        "input_schema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "top_k": {"type": "integer", "default": 16},
                "review_status": {"type": "array", "items": {"type": "string"}},
                "min_score": {"type": "number"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_duplicate_groups",
        "kind": "read",
        "mutates_state": False,
        "description": "查询重复/相似镜头分组及每组 AI 推荐保留的代表镜头。",
        "input_schema": {"type": "object", "properties": {}},
    },
    {
        "name": "plan_rough_cut",
        "kind": "read",
        "mutates_state": False,
        "description": "生成可预览的粗剪方案，支持主题顺序、避让和本机代理精定位，不写入时间线。",
        "input_schema": {
            "type": "object",
            "properties": {
                "vlog_mode": {"type": "string", "enum": ["daily", "travel", "walk", "talking_head", "food", "mixed"]},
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
                "transition_style": {"type": "string", "enum": ["cut_only", "gentle_dissolve", "rhythmic"]},
            },
        },
    },
    {
        "name": "list_command_logs",
        "kind": "read",
        "mutates_state": False,
        "description": "查询工程最近执行的 ProjectCommand 审计日志与可撤销状态。",
        "input_schema": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "default": 30}},
        },
    },
    # ---------------- Safe Command-Routed Mutation Tools ---------------- #
    {
        "name": "set_segment_status",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "SET_SEGMENT_STATUS",
        "supports_dry_run": True,
        "requires_confirmation_by_default": True,
        "description": "批量修改镜头审阅状态（KEEP/MAYBE/REJECT/UNREVIEWED）或收藏星标；支持 dry_run 预演与撤销。",
        "input_schema": {
            "type": "object",
            "properties": {
                "segment_ids": {"type": "array", "items": {"type": "string"}},
                "review_status": {"type": "string", "enum": ["UNREVIEWED", "KEEP", "MAYBE", "REJECT"]},
                "is_favorite": {"type": "boolean"},
                "note": {"type": "string"},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": True},
            },
            "required": ["segment_ids"],
        },
    },
    {
        "name": "trim_segment",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "TRIM_SEGMENT",
        "supports_dry_run": True,
        "requires_confirmation_by_default": True,
        "description": "非破坏性调整镜头片段的有效入出点（trim_start / trim_end）；支持 dry_run 与撤销。",
        "input_schema": {
            "type": "object",
            "properties": {
                "segment_id": {"type": "string"},
                "trim_start": {"type": ["number", "null"]},
                "trim_end": {"type": ["number", "null"]},
                "note": {"type": "string"},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": True},
            },
            "required": ["segment_id"],
        },
    },
    {
        "name": "create_selection",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "CREATE_SELECTION",
        "supports_dry_run": True,
        "requires_confirmation_by_default": True,
        "description": "编排精选素材包顺序（custom / capture_time / score），可选提升为 KEEP；支持 dry_run 与撤销。",
        "input_schema": {
            "type": "object",
            "properties": {
                "segment_ids": {"type": "array", "items": {"type": "string"}},
                "order_mode": {"type": "string", "enum": ["custom", "capture_time", "score"], "default": "custom"},
                "promote_to_keep": {"type": "boolean", "default": False},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": True},
            },
        },
    },
    {
        "name": "apply_edit_plan",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "APPLY_EDIT_PLAN",
        "supports_dry_run": True,
        "requires_confirmation_by_default": True,
        "description": "校验并将 EditPlan 非破坏性写入时间线（默认新建独立序列保护原时间线）；支持 dry_run 与撤销。",
        "input_schema": {
            "type": "object",
            "properties": {
                "edit_plan": {"type": "object"},
                "create_new_sequence": {"type": "boolean", "default": True},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": True},
            },
            "required": ["edit_plan"],
        },
    },
    {
        "name": "move_clip",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "MOVE_CLIP",
        "supports_dry_run": True,
        "requires_confirmation_by_default": True,
        "description": "调整时间轴片段的位置（按序号 to_index 或时间点 timeline_start）；支持 dry_run 与撤销。",
        "input_schema": {
            "type": "object",
            "properties": {
                "clip_id": {"type": "string"},
                "to_index": {"type": "integer"},
                "timeline_start": {"type": "number"},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": True},
            },
            "required": ["clip_id"],
        },
    },
    {
        "name": "undo_command",
        "kind": "mutation",
        "mutates_state": True,
        "routes_through": "execute_project_command",
        "command_type": "UNDO",
        "supports_dry_run": True,
        "requires_confirmation_by_default": False,
        "description": "撤销上一条可回滚的 ProjectCommand（或指定 command_id）。",
        "input_schema": {
            "type": "object",
            "properties": {
                "command_id": {"type": "string"},
                "expectedRevision": {"type": "integer"},
                "dry_run": {"type": "boolean", "default": False},
            },
        },
    },
]

_TOOL_BY_NAME: Dict[str, Dict[str, Any]] = {t["name"]: t for t in AGENT_INSPECTION_TOOLS}


def get_agent_tool_registry() -> Dict[str, Any]:
    """Return declarative tool registry plus explicit security guardrails."""
    return {
        "schema_version": "1.0",
        "mutation_gateway": "POST /api/projects/{project_id}/commands (execute_project_command)",
        "forbidden_capabilities": dict(FORBIDDEN_AGENT_CAPABILITIES),
        "tools": list(AGENT_INSPECTION_TOOLS),
    }


def dispatch_agent_tool(
    project_id: str,
    tool_name: str,
    arguments: Dict[str, Any],
    source: str = "agent_tool",
) -> Dict[str, Any]:
    """
    Safely execute a registered inspection/planning/command tool.
    Explicitly rejects forbidden capabilities and routes every mutation through
    `execute_project_command`.
    """
    if tool_name in FORBIDDEN_AGENT_CAPABILITIES:
        raise PermissionError(f"安全策略拦截：{FORBIDDEN_AGENT_CAPABILITIES[tool_name]}")

    spec = _TOOL_BY_NAME.get(tool_name)
    if spec is None:
        raise ValueError(f"未注册的 Agent 工具: {tool_name}")

    args = dict(arguments or {})

    # Read tools
    if tool_name == "get_inspection_context":
        return build_inspection_agent_context(project_id)

    if tool_name == "list_inspection_segments":
        load_project(project_id)
        segs = StoreBridge(project_id).list_segments()
        st = args.get("review_status")
        sc = args.get("scene_type")
        min_sc = args.get("min_score")
        limit = max(1, min(500, int(args.get("limit", 50))))
        if st:
            segs = [s for s in segs if s.review_status == str(st).upper()]
        if sc:
            segs = [s for s in segs if (s.scene_type or "").lower() == str(sc).lower()]
        if min_sc is not None:
            segs = [s for s in segs if float(s.score.overall if s.score else 0.0) >= float(min_sc)]
        return {"count": len(segs), "segments": [s.model_dump() for s in segs[:limit]]}

    if tool_name == "search_inspection_segments":
        proj = load_project(project_id)
        bridge = StoreBridge(project_id)
        segs = bridge.list_segments()
        trs = bridge.list_transcripts()
        from vision.embedding_index import search_segments_hybrid

        return search_segments_hybrid(
            project=proj,
            segments=segs,
            transcripts=trs,
            query=str(args.get("query") or ""),
            top_k=int(args.get("top_k", 16)),
            review_status=args.get("review_status"),
            min_score=args.get("min_score"),
        )

    if tool_name == "get_duplicate_groups":
        load_project(project_id)
        groups = StoreBridge(project_id).list_duplicate_groups()
        return {
            "duplicate_groups": [g.model_dump() if hasattr(g, "model_dump") else dict(g) for g in groups]
        }

    if tool_name == "plan_rough_cut":
        proj = load_project(project_id)
        segs = StoreBridge(project_id).list_segments()
        plan_req = GenerateEditPlanRequest.model_validate(args)
        plan = generate_edit_plan(proj, segs, plan_req)
        return {"edit_plan": plan.model_dump()}

    if tool_name == "list_command_logs":
        return {"logs": list_command_logs(project_id, limit=int(args.get("limit", 30)))}

    # Mutation tools -> strictly routed through execute_project_command
    cmd_type = spec["command_type"]
    expected_rev = args.pop("expectedRevision", args.pop("expected_revision", None))
    dry_run = bool(args.pop("dry_run", spec.get("requires_confirmation_by_default", True)))
    cmd_req = ProjectCommandRequest(
        projectId=project_id,
        expectedRevision=expected_rev,
        type=cmd_type,  # type: ignore[arg-type]
        payload=args,
        source=source,
        dry_run=dry_run,
    )
    res = execute_project_command(project_id, cmd_req)
    return res.model_dump()
