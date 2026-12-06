#!/usr/bin/env python3
"""
VlogCut Studio Local AI CLI Bridge (`vlogcut_cli.py`)

Allows any local AI assistant (Gemini CLI, Codex, GPT, Claude, etc.) with shell access
to directly read state from and execute editing commands inside the running VlogCut Studio app.

Examples:
  python vlogcut_cli.py state
  python vlogcut_cli.py schema
  python vlogcut_cli.py exec crop_clip '{"all_images": true, "ratio": "16:9"}'
  python vlogcut_cli.py exec apply_ken_burns '{"all_images": true, "preset": "zoom_in"}'
  python vlogcut_cli.py batch '[{"action":"crop_clip","params":{"all_images":true,"ratio":"16:9"}}]'
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_BASE = os.environ.get("VLOGCUT_API_BASE", "http://127.0.0.1:8765").rstrip("/")


def call_api(base: str, method: str, path: str, payload=None):
    url = f"{base}{path}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        print(json.dumps({"ok": False, "status": exc.code, "error": body}, ensure_ascii=False, indent=2), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"连接 VlogCut Studio 失败 ({url}): {exc}"}, ensure_ascii=False, indent=2), file=sys.stderr)
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description="VlogCut Studio Local AI Control CLI")
    parser.add_argument("--base", default=DEFAULT_BASE, help="API base URL (default: http://127.0.0.1:8765)")
    parser.add_argument("--project", default=None, help="Optional project_id")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("state", help="Read current open project state (assets, clips, subtitles, LUTs)")
    sub.add_parser("schema", help="List all supported AI control actions & parameters")
    sub.add_parser("logs", help="Show recent AI control action logs")

    p_exec = sub.add_parser("exec", help="Execute a single editing action")
    p_exec.add_argument("action", help="Action name, e.g. crop_clip, set_image_duration, export_jianying")
    p_exec.add_argument("params_json", nargs="?", default="{}", help="JSON params object")

    p_batch = sub.add_parser("batch", help="Execute a JSON array of actions atomically")
    p_batch.add_argument("actions_json", help="JSON array of {action, params} OR @path/to/file.json")

    args = parser.parse_args()
    base = args.base.rstrip("/")

    if args.cmd == "state":
        q = f"?project_id={args.project}" if args.project else ""
        out = call_api(base, "GET", f"/api/agent/context{q}")
    elif args.cmd == "schema":
        out = call_api(base, "GET", "/api/agent/schema")
    elif args.cmd == "logs":
        out = call_api(base, "GET", "/api/agent/logs")
    elif args.cmd == "exec":
        params = json.loads(args.params_json)
        out = call_api(
            base,
            "POST",
            "/api/agent/execute",
            {"project_id": args.project, "action": args.action, "params": params, "source": "cli"},
        )
    elif args.cmd == "batch":
        raw = args.actions_json
        if raw.startswith("@"):
            with open(raw[1:], "r", encoding="utf-8") as f:
                raw = f.read()
        actions = json.loads(raw)
        if isinstance(actions, dict) and "actions" in actions:
            actions = actions["actions"]
        out = call_api(
            base,
            "POST",
            "/api/agent/execute",
            {"project_id": args.project, "actions": actions, "source": "cli"},
        )
    else:
        parser.print_help()
        sys.exit(2)

    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
