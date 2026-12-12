"""Windows-only check for installation diagnostics and an actual cold engine start."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

from save_exit_smoke import (
    DEFAULT_EXE, NAME_INPUT, ROOT, check, launch, post_close, rename, require_no_instance, wait_for, wait_for_workspace,
)


def run():
    require_no_instance()
    exe = Path(sys.argv[1]).resolve(strict=True) if len(sys.argv) > 1 else (
        DEFAULT_EXE if DEFAULT_EXE.exists() else ROOT / "VlogCut Studio.exe")
    runtime = Path(sys.executable).parent.resolve()
    check((runtime / "python.exe").is_file(), "Run from the desktop Python environment")
    requests = []

    class OtherInstallation(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            requests.append(self.path)
            self.send_response(200)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "projects_dir": "X:/Other/projects"}).encode())

    with tempfile.TemporaryDirectory(prefix="vlogcut-boot-") as temp:
        root = Path(temp).resolve() / "剪辑 安装"
        root.mkdir()
        private = root / "VlogCut Studio.exe"
        shutil.copyfile(exe, private)
        shutil.copyfile(exe.with_name("WebView2Loader.dll"), root / "WebView2Loader.dll")
        with HTTPServer(("127.0.0.1", 8765), OtherInstallation, bind_and_activate=False) as server:
            server.allow_reuse_address = False
            server.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            server.server_bind()
            server.server_activate()
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            with launch(private, root / "profile", None) as (proc, evaluate):
                def expect(message):
                    wait_for(lambda: evaluate("document.querySelector('.vc-startup h1')?.textContent") == message,
                             message, proc, 12)
                    print("PASS", message, flush=True)

                def retry():
                    evaluate("document.querySelector('.vc-startup .vc-primary').click()")

                expect("缺少本地引擎文件")
                shutil.copytree(exe.parent / "backend" if (exe.parent / "backend").exists() else ROOT / "backend",
                                root / "backend", ignore=shutil.ignore_patterns("__pycache__"))
                # Crash the test's private Python process before its first
                # write. The unmodified application must preserve the edit.
                with (root / "backend/main.py").open("a", encoding="utf-8") as script:
                    script.write("""
_normal_save = save_editor_project
def save_editor_project(*args, **kw):
    marker = Path(__file__).parent / 'fail-once'
    if marker.exists():
        marker.unlink()
        os._exit(23)
    return _normal_save(*args, **kw)
""")
                retry()
                expect("另一份安装正在使用本地引擎")
                check(requests == ["/api/system/health"], "Requested another installation's data")
                server.shutdown()
                server.server_close()
                worker.join(timeout=2)
                retry()
                expect("还需要安装剪辑环境")
                # Only the temporary EXE can use this link. No files are copied
                # into the real environment or into the editor's draft folder.
                env = root / ".conda_env"
                subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(env), str(runtime)],
                               creationflags=subprocess.CREATE_NO_WINDOW, check=True, stdout=subprocess.DEVNULL)
                try:
                    started = time.monotonic()
                    retry()
                    wait_for(lambda: evaluate(f"{NAME_INPUT}?.value") == "我的第一个 Vlog 粗剪",
                             "first draft", proc, timeout=60)
                    wait_for_workspace(proc, evaluate)
                    print(f"PASS working editor in {time.monotonic() - started:.2f}s after retry", flush=True)
                    (root / "backend/fail-once").touch()
                    rename(proc, evaluate, "重启验证")
                    state = "document.querySelector('.vc-saved')?.dataset.state"
                    wait_for(lambda: evaluate(state) == "error", "disconnection feedback", proc)
                    check(evaluate(f"{NAME_INPUT}?.value") == "重启验证", "Lost in-memory changes")
                    evaluate("document.querySelector('.vc-saved').click()")
                    wait_for(lambda: evaluate(state) == "saved", "sidecar recovery", proc, timeout=60)
                    print("PASS editor survived engine exit and reconnected", flush=True)
                    post_close(proc)
                    proc.wait(timeout=20)
                    drafts = list((root / "projects").glob("*/project.json"))
                    check(len(drafts) == 1 and json.loads(drafts[0].read_bytes())["name"] == "重启验证",
                          "Incorrect first draft")
                    print("PASS one isolated draft saved", flush=True)
                finally:
                    # rmdir a Windows directory junction, never recurse into it.
                    if env.resolve() == runtime:
                        env.rmdir()
        # WebView2 sometimes keeps BrowserMetrics open briefly after the
        # window exits. Retry only inside this test's disposable profile.
        profile = root / "profile"
        check(profile.resolve().parent == root, "Unexpected profile path")

        def release_profile():
            try:
                shutil.rmtree(profile)
            except FileNotFoundError:
                return not profile.exists()
            except OSError:
                return False
            return True

        wait_for(release_profile, "WebView2 releasing its test profile", timeout=10)


if __name__ == "__main__":
    run()
