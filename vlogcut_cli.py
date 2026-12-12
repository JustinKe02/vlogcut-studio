#!/usr/bin/env python3
"""
VlogCut Studio Local AI CLI Bridge (`vlogcut_cli.py`)

Allows any local AI assistant (Gemini CLI, Codex, GPT, Claude, etc.) with shell access
to directly read state from, inspect media, plan rough cuts, export selection packages,
and execute editing commands inside the running VlogCut Studio app.

Examples:
  python vlogcut_cli.py state
  python vlogcut_cli.py schema
  python vlogcut_cli.py exec crop_clip '{"all_images": true, "ratio": "16:9"}'
  python vlogcut_cli.py inspect-run --vlog-mode travel --sync
  python vlogcut_cli.py segments --status KEEP --min-score 70
  python vlogcut_cli.py search "海边日落" --top-k 10
  python vlogcut_cli.py command SET_SEGMENT_STATUS '{"segment_ids":["seg_1"],"review_status":"KEEP"}' --dry-run
  python vlogcut_cli.py plan --vlog-mode travel --target-duration 60
  python vlogcut_cli.py export-package --copy-mode stream_copy --sync
  python vlogcut_cli.py intent "把今天拍的海边、吃饭和人物互动镜头挑出来，模糊的先放到待定"
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE = os.environ.get("VLOGCUT_API_BASE", "http://127.0.0.1:8765").rstrip("/")


def call_api(base: str, method: str, path: str, payload=None, timeout: int = 45):
    url = f"{base}{path}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        print(json.dumps({"ok": False, "status": exc.code, "error": body}, ensure_ascii=False, indent=2), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"连接 VlogCut Studio 失败 ({url}): {exc}"}, ensure_ascii=False, indent=2), file=sys.stderr)
        sys.exit(1)


def resolve_project_id(base: str, explicit_pid):
    if explicit_pid and str(explicit_pid).strip():
        return str(explicit_pid).strip()
    ctx = call_api(base, "GET", "/api/agent/context")
    pid = (ctx.get("project") or {}).get("id") or ctx.get("project_id")
    if not pid:
        print(
            json.dumps(
                {"ok": False, "error": "无法确定当前活跃工程，请使用 --project 指定工程 ID"},
                ensure_ascii=False,
                indent=2,
            ),
            file=sys.stderr,
        )
        sys.exit(1)
    return str(pid)


def _load_json_arg(raw: str):
    if raw.startswith("@"):
        with open(raw[1:], "r", encoding="utf-8") as f:
            raw = f.read()
    return json.loads(raw)


def main():
    parser = argparse.ArgumentParser(description="VlogCut Studio Local AI Control CLI")
    parser.add_argument("--base", default=DEFAULT_BASE, help="API base URL (default: http://127.0.0.1:8765)")
    parser.add_argument("--project", default=None, help="Optional project_id (defaults to active open project)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    # ---------------- Legacy Editor Bridge Subcommands ---------------- #
    sub.add_parser("state", help="Read current open project state (assets, clips, subtitles, LUTs)")
    sub.add_parser("schema", help="List all supported AI control actions & parameters")
    sub.add_parser("logs", help="Show recent AI control action logs")

    p_exec = sub.add_parser("exec", help="Execute a single editing action")
    p_exec.add_argument("action", help="Action name, e.g. crop_clip, set_image_duration, export_jianying")
    p_exec.add_argument("params_json", nargs="?", default="{}", help="JSON params object")

    p_batch = sub.add_parser("batch", help="Execute a JSON array of actions atomically")
    p_batch.add_argument("actions_json", help="JSON array of {action, params} OR @path/to/file.json")

    # ---------------- Inspection / Planning / Command / Selection Subcommands ---------------- #
    p_insp = sub.add_parser("inspect-run", help="Run AI media inspection pipeline on a project")
    p_insp.add_argument(
        "--vlog-mode",
        default="mixed",
        choices=["daily", "travel", "walk", "talking_head", "food", "mixed"],
        help="Vlog scoring profile mode",
    )
    p_insp.add_argument("--asset-ids", default=None, help="Comma-separated asset IDs to inspect")
    p_insp.add_argument("--force", action="store_true", help="Force re-analyze existing assets")
    p_insp.add_argument("--sync", action="store_true", help="Wait synchronously for inspection completion")

    p_segs = sub.add_parser("segments", help="List inspected segments (or duplicate groups)")
    p_segs.add_argument("--status", default=None, help="Filter by review_status (e.g. KEEP,MAYBE)")
    p_segs.add_argument("--scene-type", default=None, help="Filter by scene_type")
    p_segs.add_argument("--asset-id", default=None, help="Filter by asset_id")
    p_segs.add_argument("--min-score", type=float, default=None, help="Minimum highlight score")
    p_segs.add_argument("--only-issues", action="store_true", help="Only segments with technical quality issues")
    p_segs.add_argument("--only-favorites", action="store_true", help="Only favorited segments")
    p_segs.add_argument("--duplicates", action="store_true", help="Fetch duplicate groups instead of segment list")
    p_segs.add_argument("--sort-by", default="capture_time", help="Sort field (capture_time, overall_score, duration, selection_order)")
    p_segs.add_argument("--desc", action="store_true", help="Sort descending")

    p_search = sub.add_parser("search", help="Hybrid semantic search over inspected segments")
    p_search.add_argument("query", help="Search query (Chinese or English)")
    p_search.add_argument("--top-k", type=int, default=16, help="Maximum hits to return")
    p_search.add_argument("--status", default=None, help="Optional comma-separated review_status filter")
    p_search.add_argument("--min-score", type=float, default=None, help="Optional min highlight or relevance score")

    p_cmd = sub.add_parser("command", help="Execute unified ProjectCommand (or view command logs)")
    p_cmd.add_argument(
        "command_type",
        nargs="?",
        default=None,
        choices=["SET_SEGMENT_STATUS", "TRIM_SEGMENT", "CREATE_SELECTION", "APPLY_EDIT_PLAN", "MOVE_CLIP", "UNDO"],
        help="Unified ProjectCommand type",
    )
    p_cmd.add_argument("payload_json", nargs="?", default="{}", help="JSON payload object OR @path/to/file.json")
    p_cmd.add_argument("--expected-revision", type=int, default=None, help="Optimistic lock expectedRevision")
    p_cmd.add_argument("--dry-run", action="store_true", help="Validate & preview impact without mutating state")
    p_cmd.add_argument("--command-id", default="", help="Optional custom commandId")
    p_cmd.add_argument("--logs", action="store_true", help="List recent ProjectCommand logs instead of executing")
    p_cmd.add_argument("--limit", type=int, default=50, help="Log limit when --logs is used")

    p_plan = sub.add_parser("plan", help="Generate declarative Auto Rough-Cut EditPlan")
    p_plan.add_argument(
        "--vlog-mode",
        default="mixed",
        choices=["daily", "travel", "walk", "talking_head", "food", "mixed"],
    )
    p_plan.add_argument("--target-duration", type=float, help="Optional fixed target, otherwise follow the content")
    p_plan.add_argument("--music-id", default="auto", help="auto, none or a local library ID")
    p_plan.add_argument("--keep-grade", action="store_true", help="Keep the current grade instead of converting DJI Action 5")
    p_plan.add_argument("--avoid-sensitive", action="store_true", help="Opt in to filtering possible personal information")
    p_plan.add_argument("--story", action="store_true", help="Use story order even with no brief")
    p_plan.add_argument("--brief", default="", help="Ordered subjects, dialogue and exclusions for story mode")
    p_plan.add_argument("--aspect", choices=["auto", "16:9", "9:16"], default="auto")
    p_plan.add_argument("--allow-sensitive", action="store_true", help=argparse.SUPPRESS)
    p_plan.add_argument("--refine-moments", action="store_true", help="Locate events using local video proxies")
    p_plan.add_argument("--auto-subtitles", action="store_true", help="Transcribe retained Chinese dialogue with the local Whisper model")
    p_plan.add_argument("--include-maybe", action="store_true", help="Include MAYBE segments")
    p_plan.add_argument("--only-keep", action="store_true", help="Only use user-reviewed KEEP segments")
    p_plan.add_argument("--sequence-name", default=None, help="Optional target sequence name")
    p_plan.add_argument(
        "--transition-style",
        default="gentle_dissolve",
        choices=["cut_only", "gentle_dissolve", "rhythmic"],
    )
    p_plan.add_argument("--apply", action="store_true", help="Immediately apply generated plan via APPLY_EDIT_PLAN")
    p_plan.add_argument("--expected-revision", type=int, default=None, help="Optional expectedRevision when --apply is set")

    p_pkg = sub.add_parser("export-package", help="Export universal Selection Package")
    p_pkg.add_argument("--output-dir", default=None, help="Destination directory")
    p_pkg.add_argument("--package-name", default=None, help="Package folder name")
    p_pkg.add_argument(
        "--copy-mode",
        default="stream_copy",
        choices=["reference_only", "stream_copy", "standard_mp4"],
    )
    p_pkg.add_argument("--order-mode", default="custom", choices=["custom", "capture_time", "score"])
    p_pkg.add_argument("--no-maybe", action="store_true", help="Exclude MAYBE segments")
    p_pkg.add_argument("--no-photos", action="store_true", help="Exclude photo assets")
    p_pkg.add_argument("--no-audio", action="store_true", help="Skip exporting retained audio files")
    p_pkg.add_argument("--jianying", action="store_true", help="Also export Jianying Pro draft")
    p_pkg.add_argument("--register-jianying", action="store_true", help="Register draft in Jianying Pro")
    p_pkg.add_argument("--sync", action="store_true", help="Run export synchronously")

    p_intent = sub.add_parser("intent", help="Parse natural-language editing/culling instruction offline")
    p_intent.add_argument("instruction", help="Chinese or English instruction")
    p_intent.add_argument(
        "--vlog-mode",
        default="mixed",
        choices=["daily", "travel", "walk", "talking_head", "food", "mixed"],
    )
    p_intent.add_argument("--auto-confirm", action="store_true", help="Execute proposed commands immediately")
    p_intent.add_argument("--expected-revision", type=int, default=None, help="Optional expectedRevision")

    args = parser.parse_args()
    base = args.base.rstrip("/")

    if args.cmd == "state":
        q = f"?project_id={urllib.parse.quote(args.project)}" if args.project else ""
        out = call_api(base, "GET", f"/api/agent/context{q}")
    elif args.cmd == "schema":
        out = call_api(base, "GET", "/api/agent/schema")
    elif args.cmd == "logs":
        out = call_api(base, "GET", "/api/agent/logs")
    elif args.cmd == "exec":
        params = _load_json_arg(args.params_json)
        out = call_api(
            base,
            "POST",
            "/api/agent/execute",
            {"project_id": args.project, "action": args.action, "params": params, "source": "cli"},
        )
    elif args.cmd == "batch":
        actions = _load_json_arg(args.actions_json)
        if isinstance(actions, dict) and "actions" in actions:
            actions = actions["actions"]
        out = call_api(
            base,
            "POST",
            "/api/agent/execute",
            {"project_id": args.project, "actions": actions, "source": "cli"},
        )
    elif args.cmd == "inspect-run":
        pid = resolve_project_id(base, args.project)
        body = {
            "vlog_mode": args.vlog_mode,
            "force_reanalyze": bool(args.force),
        }
        if args.asset_ids:
            body["asset_ids"] = [x.strip() for x in args.asset_ids.split(",") if x.strip()]
        qs = "?sync=true" if args.sync else ""
        out = call_api(
            base,
            "POST",
            f"/api/projects/{urllib.parse.quote(pid)}/inspection/run{qs}",
            body,
            timeout=600 if args.sync else 45,
        )
    elif args.cmd == "segments":
        pid = resolve_project_id(base, args.project)
        if args.duplicates:
            out = call_api(base, "GET", f"/api/projects/{urllib.parse.quote(pid)}/inspection/duplicates")
        else:
            q_params = {"sort_by": args.sort_by, "sort_desc": str(bool(args.desc)).lower()}
            if args.status:
                q_params["review_status"] = args.status
            if args.scene_type:
                q_params["scene_type"] = args.scene_type
            if args.asset_id:
                q_params["asset_id"] = args.asset_id
            if args.min_score is not None:
                q_params["min_score"] = args.min_score
            if args.only_issues:
                q_params["only_issues"] = "true"
            if args.only_favorites:
                q_params["only_favorites"] = "true"
            qs = urllib.parse.urlencode(q_params)
            out = call_api(base, "GET", f"/api/projects/{urllib.parse.quote(pid)}/inspection/segments?{qs}")
    elif args.cmd == "search":
        pid = resolve_project_id(base, args.project)
        body = {"query": args.query, "top_k": args.top_k}
        if args.status:
            body["review_status"] = [s.strip().upper() for s in args.status.split(",") if s.strip()]
        if args.min_score is not None:
            body["min_score"] = args.min_score
        out = call_api(base, "POST", f"/api/projects/{urllib.parse.quote(pid)}/inspection/search", body)
    elif args.cmd == "command":
        pid = resolve_project_id(base, args.project)
        if args.logs or not args.command_type:
            out = call_api(
                base,
                "GET",
                f"/api/projects/{urllib.parse.quote(pid)}/commands/logs?limit={int(args.limit)}",
            )
        else:
            payload = _load_json_arg(args.payload_json)
            body = {
                "commandId": args.command_id,
                "projectId": pid,
                "type": args.command_type,
                "payload": payload,
                "source": "cli",
                "dry_run": bool(args.dry_run),
            }
            if args.expected_revision is not None:
                body["expectedRevision"] = args.expected_revision
            out = call_api(base, "POST", f"/api/projects/{urllib.parse.quote(pid)}/commands", body)
    elif args.cmd == "plan":
        pid = resolve_project_id(base, args.project)
        body = {
            "vlog_mode": args.vlog_mode,
            "target_duration_sec": args.target_duration if args.target_duration is not None else 60,
            "duration_mode": "target" if args.target_duration is not None else "content",
            "music_id": args.music_id,
            "action_lut": not args.keep_grade,
            "auto_subtitles": args.auto_subtitles,
            "story_mode": True,
            "story_brief": args.brief,
            "target_aspect": args.aspect,
            "avoid_sensitive": args.avoid_sensitive and not args.allow_sensitive,
            "refine_moments": args.refine_moments,
            "include_maybe": bool(args.include_maybe),
            "only_reviewed_keep": bool(args.only_keep),
            "transition_style": args.transition_style,
        }
        if args.sequence_name:
            body["sequence_name"] = args.sequence_name
        out = call_api(base, "POST", f"/api/projects/{urllib.parse.quote(pid)}/planning/edit-plan",
                       body, timeout=900 if args.auto_subtitles else 180 if args.refine_moments else 45)
        if args.apply and isinstance(out, dict) and out.get("edit_plan"):
            cmd_body = {
                "projectId": pid,
                "type": "APPLY_EDIT_PLAN",
                "payload": {"edit_plan": out["edit_plan"], "create_new_sequence": True},
                "source": "cli",
                "dry_run": False,
            }
            if args.expected_revision is not None:
                cmd_body["expectedRevision"] = args.expected_revision
            applied = call_api(base, "POST", f"/api/projects/{urllib.parse.quote(pid)}/commands", cmd_body)
            out = {"edit_plan": out["edit_plan"], "applied_command": applied}
    elif args.cmd == "export-package":
        pid = resolve_project_id(base, args.project)
        body = {
            "include_maybe": not bool(args.no_maybe),
            "include_photos": not bool(args.no_photos),
            "export_retained_audio": not bool(args.no_audio),
            "copy_mode": args.copy_mode,
            "order_mode": args.order_mode,
            "also_export_jianying_draft": bool(args.jianying),
            "register_in_jianying": bool(args.register_jianying),
        }
        if args.output_dir:
            body["output_dir"] = args.output_dir
        if args.package_name:
            body["package_name"] = args.package_name
        qs = "?sync=true" if args.sync else ""
        out = call_api(
            base,
            "POST",
            f"/api/projects/{urllib.parse.quote(pid)}/selection/export-package{qs}",
            body,
            timeout=300 if args.sync else 45,
        )
    elif args.cmd == "intent":
        pid = resolve_project_id(base, args.project)
        body = {
            "instruction": args.instruction,
            "vlog_mode": args.vlog_mode,
            "auto_confirm": bool(args.auto_confirm),
        }
        if args.expected_revision is not None:
            body["expected_revision"] = args.expected_revision
        out = call_api(base, "POST", f"/api/projects/{urllib.parse.quote(pid)}/agent/parse-intent", body)
    else:
        parser.print_help()
        sys.exit(2)

    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
