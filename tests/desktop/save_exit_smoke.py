r"""Manual Windows smoke test. Run with .conda_env\python.exe -B tests\desktop\save_exit_smoke.py [release.exe]."""

import argparse
import ctypes
from ctypes import wintypes
from contextlib import contextmanager
import hashlib
import http.client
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


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_EXE = ROOT / "src-tauri/target/release/vlogcut-studio.exe"
NAME_INPUT = """document.querySelector('input[aria-label="工程名称"]')"""
RETRY = """document.querySelector('dialog.vc-close-dialog[open] button[data-retry-close]:enabled')"""
RECOVER = """document.querySelector('dialog.vc-close-dialog[open] button[data-recover-copy]:enabled')"""
DISCARD = """document.querySelector('dialog.vc-close-dialog[open] button[data-discard]:enabled')"""
CONFIRM = """document.querySelector('dialog.vc-close-dialog[open] button[data-confirm-discard]:enabled')"""


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def wait_for(probe, description, process=None, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process and process.poll() is not None:
            raise RuntimeError(f"EXE exited with {process.returncode} while waiting for {description}")
        value = probe()
        if value:
            return value
        time.sleep(0.05)
    raise TimeoutError(f"Timed out waiting for {description}")


def require_no_instance():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenMutexW.restype = wintypes.HANDLE
    handle = kernel.OpenMutexW(0x100000, False, r"Local\VlogCutStudioSingleInstanceMutex")
    if handle:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise SystemExit("VlogCut Studio is already running. Test skipped.")
    if ctypes.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise ctypes.WinError(ctypes.get_last_error())


def main_window(pid):
    matches = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        hwnd = wintypes.HWND(hwnd)
        ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            title = ctypes.create_unicode_buffer(256)
            ctypes.windll.user32.GetWindowTextW(hwnd, title, len(title))
            if title.value.startswith("VlogCut Studio"):
                matches.append(hwnd)
        return True

    ctypes.windll.user32.EnumWindows(visit, 0)
    return matches[0] if matches else None


def debug_target(profile):
    # Port zero lets Chromium choose a free port. Read only this launch's private profile.
    try:
        active = next(profile.rglob("DevToolsActivePort"))
        port = int(active.read_text().splitlines()[0])
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
        try:
            client.request("GET", "/json/list")
            pages = json.load(client.getresponse())
        finally:
            client.close()
    except (StopIteration, IndexError, ValueError, OSError, http.client.HTTPException):
        return None
    for page in pages:
        if page["type"] == "page" and page["url"].startswith(("http://tauri.localhost/", "https://tauri.localhost/")):
            url = page["webSocketDebuggerUrl"]
            check(url.startswith(f"ws://127.0.0.1:{port}/"), "Unexpected WebView2 debugger host")
            return url


@contextmanager
def launch(exe, profile, expected_name):
    from websockets.sync.client import connect

    require_no_instance()
    profile.mkdir()
    env = dict(os.environ, WEBVIEW2_USER_DATA_FOLDER=str(profile),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=0 --remote-debugging-address=127.0.0.1")
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    proc = subprocess.Popen([str(exe)], cwd=exe.parent, env=env, startupinfo=startup,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        hwnd = wait_for(lambda: main_window(proc.pid), "main window", proc)
        ctypes.windll.user32.ShowWindowAsync(hwnd, 0)
        url = wait_for(lambda: debug_target(profile), "WebView2 debugger", proc)
        with connect(url, proxy=None, open_timeout=5, close_timeout=1) as ws:
            sequence = 0

            def evaluate(expression):
                nonlocal sequence
                sequence += 1
                ws.send(json.dumps({"id": sequence, "method": "Runtime.evaluate",
                                    "params": {"expression": expression, "returnByValue": True}}))
                while True:
                    reply = json.loads(ws.recv(timeout=5))
                    if reply.get("id") == sequence:
                        check("error" not in reply and "exceptionDetails" not in reply["result"], str(reply))
                        return reply["result"]["result"].get("value")

            if expected_name is not None:
                wait_for(lambda: evaluate(f"{NAME_INPUT}?.value") == expected_name, f"project {expected_name}", proc, 60)
                wait_for_workspace(proc, evaluate)
            yield proc, evaluate
            check(proc.wait(timeout=20) == 0, f"Bad exit code {proc.returncode}")
    finally:
        if proc.poll() is None:
            proc.terminate()  # Only the child created above, and only on test failure.
            proc.wait(timeout=10)


def wait_for_workspace(proc, evaluate, panel=".vc-edit .tl-toolbar, .inspection-workspace"):
    # The header mounts before the lazy workspace. Let WebView2 finish its
    # initial layout and effects before starting the strict 600 ms close check.
    wait_for(lambda: evaluate(f"!!document.querySelector('{panel}')"), "workspace mounted", proc, 20)
    evaluate("""(() => {
        window.testWorkspaceReady = false;
        document.fonts.ready.then(() => setTimeout(() => {window.testWorkspaceReady = true}, 0));
    })()""")
    wait_for(lambda: evaluate("window.testWorkspaceReady"), "first workspace layout", proc, 10)


def rename(proc, evaluate, name):
    evaluate(f"""(() => {{
        const field = {NAME_INPUT};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, {json.dumps(name)});
        field.dispatchEvent(new Event('input', {{bubbles: true}}));
    }})()""")
    wait_for(lambda: evaluate("document.querySelector('.vc-saved')?.dataset.state") == "dirty",
             "unsaved rename", proc, 0.4)


def post_close(proc):
    hwnd = main_window(proc.pid)
    check(hwnd and proc.poll() is None, "Lost the test window")
    check(ctypes.windll.user32.PostMessageW(hwnd, 0x0010, 0, 0), "WM_CLOSE failed")


def rename_and_close(proc, evaluate, name, calls):
    before = len(calls)
    started = time.monotonic()
    rename(proc, evaluate, name)
    check(len(calls) == before, "A new save started before WM_CLOSE")
    post_close(proc)
    elapsed = time.monotonic() - started
    check(elapsed < 0.6, "Missed the 600 ms debounce window")
    print(f"WM_CLOSE posted within {elapsed * 1000:.0f} ms of rename", flush=True)


def manual_save(evaluate):
    handled = evaluate(f"""!{NAME_INPUT}.dispatchEvent(new KeyboardEvent('keydown',
        {{ key:'s', ctrlKey:true, bubbles:true, cancelable:true }}))""")
    check(handled, "Ctrl+S was ignored")


def exercise(exe, temp, listener):
    import uvicorn

    # Copy code only. config.py creates directories on import and several modules
    # cache paths at import time. Even the EXE's fallback root must be isolated.
    for source in (ROOT / "backend").rglob("*.py"):
        target = temp / source.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    for source in (exe, exe.with_name("WebView2Loader.dll")):
        if source.is_file():
            shutil.copyfile(source, temp / source.name)
    exe = temp / exe.name
    print("Testing private copy, SHA256", hashlib.sha256(exe.read_bytes()).hexdigest(), flush=True)
    sys.path.insert(0, str(temp / "backend"))
    os.environ["LOCALAPPDATA"] = str(temp / "local")
    (temp / "local").mkdir()
    os.environ["HF_HUB_OFFLINE"] = "1"
    import config
    import main
    from models import SubtitleSegment
    from services import presets, storage

    check(config.PROJECTS_DIR == storage.PROJECTS_DIR == temp / "projects", "Unexpected project path")
    check(presets.PRESETS_PATH == temp / "user_presets.json", "Unexpected presets path")
    project = storage.create_project("退出测试")
    active_id = project.id
    subtitle = SubtitleSegment(id="background", text="后台字幕", timeline_start=0, timeline_end=1)
    calls = []
    allow_write = threading.Event()
    finish_job = threading.Event()
    fail = threading.Event()
    failed = threading.Event()
    original = main.save_editor_project

    def intercepted_save(pending, expected_revision):
        check(pending.id == active_id, "Unexpected project")
        calls.append(expected_revision)
        check(allow_write.wait(10), "Timed out waiting for the close dialog")
        if fail.is_set():
            failed.set()
            raise OSError("模拟写入失败")
        return original(pending, expected_revision)

    def verify_disk(name):
        saved = json.loads(storage.project_json_path(active_id).read_text(encoding="utf-8"))
        check(saved["id"] == active_id, "Draft on disk has the wrong project ID")
        check(saved["name"] == name, f"Expected {name}, got {saved['name']}")
        check([(s["id"], s["text"]) for s in saved["subtitles"]] == [(subtitle.id, subtitle.text)],
              "Background subtitle missing or duplicated")

    main.save_editor_project = intercepted_save
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=8765, log_level="error"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    thread.start()
    try:
        wait_for(lambda: server.started, "isolated API")
        with launch(exe, temp / "profile1", project.name) as (proc, evaluate):
            # The editor still holds its initial revision. Simulate a concurrent
            # subtitle job on disk before the editor's first PUT.
            storage.mutate_project(project.id, lambda current: current.subtitles.append(subtitle))
            rename_and_close(proc, evaluate, "已合并", calls)
            wait_for(lambda: calls and evaluate("!!document.querySelector('dialog.vc-close-dialog[open]')"),
                     "window waiting on first PUT", proc, 8)
            allow_write.set()
        check(calls == [project.revision, project.revision + 1], f"Expected conflict and retry, got {calls}")
        verify_disk("已合并")
        print("PASS rapid close and background subtitle merge", flush=True)

        with launch(exe, temp / "profile2", "已合并") as (proc, evaluate):
            fail.set()
            rename_and_close(proc, evaluate, "已重试", calls)
            wait_for(lambda: failed.is_set() and evaluate(f"!!{RETRY}"), "save failure dialog", proc)
            check(evaluate("document.querySelector('#exit-detail').textContent.includes('模拟写入失败')"),
                  "Close dialog did not explain the error")
            verify_disk("已合并")
            check(proc.poll() is None and main_window(proc.pid), "Window closed on failed save")
            fail.clear()
            evaluate(f"setTimeout(() => {RETRY}.click(), 30)")
        verify_disk("已重试")
        print("PASS reopen, failed save keeps window open, retry and close", flush=True)

        with launch(exe, temp / "profile3", "已重试") as (proc, evaluate):
            before = len(calls)
            allow_write.clear()
            rename(proc, evaluate, "保存中的草稿")
            wait_for(lambda: len(calls) == before + 1, "automatic save", proc, 5)
            rename_and_close(proc, evaluate, "写盘期间的最后一次改名", calls)
            wait_for(lambda: evaluate("!!document.querySelector('dialog.vc-close-dialog[open]')"),
                     "closing during autosave", proc, 5)
            allow_write.set()
        check(len(calls) == before + 2, "Expected exactly one additional PUT for the latest edit")
        verify_disk("写盘期间的最后一次改名")
        print("PASS wait for in-flight autosave and persist the newer edit", flush=True)

        with launch(exe, temp / "profile4", "写盘期间的最后一次改名") as (proc, evaluate):
            def delayed_worker(progress):
                check(finish_job.wait(15), "Timed out waiting for the user to resume exit")
                storage.mutate_project(project.id, lambda current: setattr(current, "fps", 50))

            job = main.task_manager.submit("transcribe", project.id, "测试后台处理", delayed_worker)
            waiting = "document.querySelector('dialog.vc-close-dialog[open] #exit-detail')?.textContent.includes('测试后台处理')"
            post_close(proc)
            wait_for(lambda: evaluate(waiting), "active task dialog", proc, 5)
            evaluate("document.querySelector('dialog.vc-close-dialog[open] footer button').click()")
            wait_for(lambda: not evaluate("!!document.querySelector('dialog.vc-close-dialog[open]')"),
                     "return to editor", proc, 5)
            check(main.task_manager.get(job["id"])["status"] == "running", "Exit cancelled the job")
            rename(proc, evaluate, "等待任务完成")
            manual_save(evaluate)
            wait_for(lambda: evaluate("document.querySelector('.vc-saved')?.dataset.state") == "saved",
                     "manual save", proc, 5)
            verify_disk("等待任务完成")
            post_close(proc)
            wait_for(lambda: evaluate(waiting), "second close waits for task", proc, 5)
            finish_job.set()
        check(main.task_manager.get(job["id"])["status"] == "done", "Worker did not finish")
        current = storage.load_project(project.id)
        check(current.fps == 50, "Worker edit lost")
        verify_disk("等待任务完成")
        print("PASS cancel exit without cancelling a task, Ctrl+S, then wait for the task", flush=True)
        previous = storage.restore_project_backup(project.id)
        check(previous.fps != current.fps and previous.revision > current.revision, "Bad backup restore")
        verify_disk("等待任务完成")
        print("PASS backup restored with newer revision and preserved subtitle", flush=True)

        with launch(exe, temp / "profile5", "等待任务完成") as (proc, evaluate):
            for index, name in [(0, "初检窗口编辑"), (1, "剪辑窗口编辑")]:
                button = f"document.querySelectorAll('.vc-mode button')[{index}]"
                evaluate(f"{button}.click()")
                wait_for(lambda: evaluate(f"{button}.getAttribute('aria-pressed') === 'true'"),
                         "switch workspace", proc, 5)
                panel = ".inspection-workspace" if index == 0 else ".vc-edit .tl-toolbar"
                wait_for_workspace(proc, evaluate, panel)
                fail.set()
                failed.clear()
                rename(proc, evaluate, name)
                manual_save(evaluate)
                wait_for(lambda: failed.is_set() and evaluate(
                    "document.querySelector('.vc-saved').dataset.state === 'error' && "
                    "document.querySelector('.studio-toast')?.textContent.includes('模拟写入失败')"
                ), "manual failure feedback", proc, 5)
                fail.clear()
                evaluate("document.querySelector('.vc-saved').click()")
                wait_for(lambda: evaluate(
                    "document.querySelector('.vc-saved').dataset.state === 'saved' && "
                    "document.querySelector('.studio-toast')?.textContent === '工程已保存'"
                ), "manual retry feedback", proc, 5)
                verify_disk(name)
            post_close(proc)
        print("PASS manual failure feedback and top bar retry in both workspaces", flush=True)

        # Move only our disposable draft, after the editor has loaded it, so
        # the normal PUT fails while the in-memory edit can still be recovered.
        recovered_name = "用户输入名 · 恢复副本"
        with launch(exe, temp / "profile6", "剪辑窗口编辑") as (proc, evaluate):
            source_dir = storage.project_dir(project.id)
            moved = temp / "moved-draft"
            check(source_dir.resolve(strict=True) == temp / "projects" / project.id
                  and source_dir.resolve().parent == temp / "projects"
                  and moved.resolve().parent == temp and not moved.exists(), "Unsafe test draft path")
            snapshot = storage.project_json_path(project.id).read_bytes()
            source_dir.rename(moved)
            rename_and_close(proc, evaluate, "用户输入名", calls)
            wait_for(lambda: evaluate(f"!!{RECOVER}"), "recovery action after missing draft", proc)
            check(evaluate("document.querySelector('#exit-detail').textContent.includes('找不到工程')"),
                  "Missing draft did not trigger the expected error")
            evaluate(f"{RECOVER}.click()")
            wait_for(lambda: evaluate(f"{NAME_INPUT}?.value") == recovered_name and evaluate(
                "!document.querySelector('dialog.vc-close-dialog[open]') && "
                "document.querySelector('.vc-saved')?.dataset.state === 'saved'"
            ), "open the saved recovery copy", proc)
            drafts = storage.list_projects()
            check(len(drafts) == 1 and drafts[0]["id"] != project.id, "Recovery did not create a new draft")
            active_id = drafts[0]["id"]
            verify_disk(recovered_name)
            post_close(proc)
        check(not source_dir.exists(), "Recovery recreated the missing draft")
        check((moved / "project.json").read_bytes() == snapshot, "Moved draft was changed")
        print("PASS missing draft, save and open recovery copy under a new ID with subtitle", flush=True)

        recovered_file = storage.project_json_path(active_id)
        saved_bytes = recovered_file.read_bytes()
        with launch(exe, temp / "profile7", recovered_name) as (proc, evaluate):
            fail.set()
            failed.clear()
            rename_and_close(proc, evaluate, "待放弃的更改", calls)
            wait_for(lambda: failed.is_set() and evaluate(f"!!{DISCARD}"), "discard option", proc)
            writes = len(calls)
            evaluate(f"{DISCARD}.click()")
            wait_for(lambda: evaluate(f"!!{CONFIRM}"), "discard confirmation", proc)
            warning = evaluate("document.querySelector('#exit-detail').textContent")
            check("待放弃的更改" in warning and "丢失" in warning and "不会被删除" in warning,
                  "Confirmation did not explain which changes would be discarded")
            evaluate(f"{CONFIRM}.parentElement.querySelector('button:not([data-confirm-discard])').click()")
            wait_for(lambda: evaluate(f"!!{DISCARD} && !{CONFIRM}"), "cancel discard", proc)
            check(main_window(proc.pid) and evaluate(f"{NAME_INPUT}?.value") == "待放弃的更改",
                  "Cancelling discard lost the pending edit or closed the window")
            evaluate(f"{DISCARD}.click()")
            wait_for(lambda: evaluate(f"!!{CONFIRM}"), "second discard confirmation", proc)
            evaluate(f"setTimeout(() => {CONFIRM}.click(), 30)")
        check(len(calls) == writes, "Discard triggered another write")
        check(recovered_file.read_bytes() == saved_bytes, "Discard altered the saved draft")
        check(not source_dir.exists(), "Discard revived the missing project")
        print("PASS cancel discard, confirm on second attempt, preserve on-disk draft", flush=True)
        fail.clear()
        # Exercise the cache UI only against this script's private media directories.
        draft = storage.project_dir(active_id)
        check(draft.resolve().parent == temp / "projects", "Unsafe cache test path")
        sample = draft / "proxies" / "sample.mp4"
        sample.write_bytes(b"test-proxy")
        final = draft / "exports" / "keep.mp4"
        final.write_bytes(b"test-export")
        with launch(exe, temp / "profile8", recovered_name) as (proc, evaluate):
            evaluate("""document.querySelector('button[aria-label="模型与缓存"]').click()""")
            wait_for(lambda: evaluate("!!document.querySelector('.vc-space-budget input')"), "cache panel", proc)
            check(evaluate("document.querySelector('.vc-space select').value") == active_id, "Wrong cleanup scope")
            evaluate("""(() => {
                const input = document.querySelector('.vc-space-budget input')
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2')
                input.dispatchEvent(new Event('input', {bubbles:true}))
            })()""")
            evaluate("document.querySelector('.vc-space-budget button').click()")
            wait_for(lambda: evaluate("!!document.querySelector('.vc-space-budget progress')"), "budget saved", proc)
            evaluate("document.querySelector('.vc-space-actions button').click()")
            wait_for(lambda: evaluate("!!document.querySelector('[data-clean-confirm]')"), "cache preview", proc)
            check(sample.exists() and evaluate("document.querySelector('.vc-space-list').textContent.includes('sample.mp4')"),
                  "Preview must list the proxy without touching it")
            evaluate("document.querySelector('[data-clean-confirm]').click()")
            wait_for(lambda: not sample.exists() and evaluate(
                "document.querySelector('.vc-space [role=status]')?.textContent.includes('已清理')"
            ), "cleanup after explicit confirmation", proc)
            check(final.read_bytes() == b"test-export", "Proxy cleanup affected exports")
            check(recovered_file.read_bytes() == saved_bytes, "Orphan cleanup changed the draft")
            post_close(proc)
        print("PASS project cache budget, preview, confirm proxy cleanup and retain exports", flush=True)
        from models import MediaAsset, TimelineClip

        def add_offline_clip(current):
            current.assets.append(MediaAsset(id="absent", name="missing.mp4",
                                             source_path=str(draft / "media" / "missing.mp4")))
            current.clips.append(TimelineClip(id="absent-shot", asset_id="absent", source_end=2,
                                             mask={"type": "rect"}, audio={"pitch_semitones": 4}))

        storage.mutate_project(active_id, add_offline_clip)
        with launch(exe, temp / "profile9", recovered_name) as (proc, evaluate):
            evaluate("""document.querySelector('button[aria-label="导出至剪映"]').click()""")
            wait_for(lambda: evaluate(
                "document.querySelector('[data-draft-check]')?.textContent.includes('原片缺失')"
            ), "draft preflight", proc, 10)
            detail = evaluate("document.querySelector('[data-draft-check]').textContent")
            check("蒙版" in detail and "音高" in detail, "Missing handoff warnings")
            check(evaluate("document.querySelector('.vc-export-dialog .vc-primary')?.disabled"),
                  "Jianying submit must be disabled while source is offline")
            post_close(proc)
        print("PASS draft preflight shows unavailable source, mask and pitch warnings without submitting", flush=True)
    finally:
        allow_write.set()
        finish_job.set()
        server.should_exit = True
        thread.join(timeout=10)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    # install-desktop.ps1 cleans up Cargo output. Always test a private copy,
    # including when the installed binary is the only available build.
    parser.add_argument("exe", type=Path, nargs="?",
                        default=DEFAULT_EXE if DEFAULT_EXE.exists() else ROOT / "VlogCut Studio.exe")
    exe = parser.parse_args().exe.resolve(strict=True)
    if os.name != "nt" or exe.suffix.lower() != ".exe" or not exe.is_file():
        parser.error("Use a Windows release build.")
    require_no_instance()
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            listener.bind(("127.0.0.1", 8765))
        except OSError as exc:
            raise SystemExit(f"Cannot reserve 127.0.0.1:8765. Test skipped. {exc}") from exc
        with tempfile.TemporaryDirectory(prefix="vlogcut-close-") as folder:
            exercise(exe, Path(folder).resolve(), listener)


if __name__ == "__main__":
    run()
