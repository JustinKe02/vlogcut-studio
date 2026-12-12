"""Draft and shutdown regressions. All project data lives under a temporary directory."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

import main
from models import AgentExecuteRequest, MediaAsset, ProjectState, SubtitleSegment
from services import agent_bridge, storage
from services.tasks import TaskInfo, TaskManager


class EditorSaveTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory(prefix="vlogcut_save_")))
        self.enterContext(patch.object(storage, "PROJECTS_DIR", root))
        self.enterContext(patch.object(storage, "_last_snapshot_ts", {}))
        self.enterContext(patch.object(main, "set_active_project_id"))
        self.enterContext(patch.object(agent_bridge, "_ACTION_LOGS", []))
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        self.project = storage.create_project("原始标题")
        self.pid = self.project.id
        self.url = f"/api/projects/{self.pid}"
        self.main = storage.project_json_path(self.pid)
        self.backup = storage.project_backup_path(self.pid)

    def test_unload_cannot_overwrite_new_subtitles_and_editor_can_merge(self):
        old = self.project.model_dump()
        old["name"] = "前台标题"
        storage.mutate_project(
            self.pid, lambda p: p.subtitles.append(SubtitleSegment(id="new", text="后台刚写入的字幕"))
        )
        before = self.main.read_bytes()
        self.assertEqual(self.client.put(self.url, json=old).status_code, 409)
        explicit = self.client.put(self.url, params={"expected_revision": old["revision"]}, json=old)
        self.assertEqual(explicit.status_code, 200)
        current = explicit.json()["conflict"]
        self.assertEqual(self.main.read_bytes(), before)
        self.assertEqual(current["subtitles"][0]["text"], "后台刚写入的字幕")
        current["name"] = old["name"]
        # An undo snapshot can contain an older revision. The explicit base is authoritative.
        result = self.client.put(self.url, params={"expected_revision": current["revision"]},
                                 json={**current, "revision": old["revision"]})
        self.assertEqual(result.json()["revision"], current["revision"] + 1)
        reopened = self.client.get(self.url).json()
        self.assertEqual(reopened["name"], "前台标题")
        self.assertEqual(reopened["subtitles"], current["subtitles"])
        self.assertEqual(self.backup.read_bytes(), before)

    def test_old_client_requires_a_real_version_and_cannot_recreate_deleted_project(self):
        old = self.project.model_dump()
        version = old.pop("revision")
        self.assertEqual(self.client.put(self.url, json=old).status_code, 428)
        self.assertIn("conflict", storage.save_editor_project(ProjectState.model_validate(old)))
        old["revision"] = version
        self.assertEqual(self.client.put(self.url, json=old).json()["revision"], version + 1)
        self.assertEqual(self.client.put(self.url, json=old).status_code, 409)
        storage.delete_project(self.pid)
        self.assertEqual(self.client.put(self.url, json=old).status_code, 404)
        self.assertFalse(self.main.parent.exists())

    def test_two_clients_cannot_commit_the_same_revision(self):
        def write(name):
            project = self.project.model_copy(deep=True, update={"name": name})
            return storage.save_editor_project(project, self.project.revision)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(write, ["A", "B"]))
        saved, = [r for r in results if isinstance(r, ProjectState)]
        conflict, = [r["conflict"] for r in results if isinstance(r, dict)]
        self.assertEqual(saved.revision, self.project.revision + 1)
        self.assertEqual(conflict, saved)
        self.assertEqual(storage.load_project(self.pid), saved)

    def test_failed_durable_write_has_no_success_receipt_and_can_retry(self):
        data = self.project.model_dump()
        data["name"] = "等待重试"
        before = self.main.read_bytes()
        with patch.object(storage.os, "fsync", side_effect=OSError("disk full")):
            response = self.client.put(self.url, params={"expected_revision": data["revision"]}, json=data)
        self.assertEqual(response.status_code, 500)
        self.assertIn("写入失败", response.json()["detail"])
        self.assertEqual(self.main.read_bytes(), before)
        self.assertEqual(list(self.main.parent.glob("*.tmp")), [])
        retry = self.client.put(self.url, params={"expected_revision": data["revision"]}, json=data)
        self.assertEqual(retry.json()["revision"], data["revision"] + 1)
        self.assertEqual(storage.load_project(self.pid).name, "等待重试")
        self.assertEqual(self.backup.read_bytes(), before)

    def test_failed_primary_replace_preserves_the_file_and_revision(self):
        original_replace = Path.replace
        calls = []

        def replace(src, dest):
            if dest == self.main:
                calls.append(dest)
                raise PermissionError("locked")
            return original_replace(src, dest)

        before = self.main.read_bytes()
        version = self.project.revision
        self.project.name = "重试后保留"
        with patch.object(Path, "replace", replace), patch.object(storage.time, "sleep"):
            with self.assertRaises(PermissionError):
                storage.save_editor_project(self.project)
        self.assertEqual(len(calls), 5)
        self.assertEqual(self.project.revision, version)
        self.assertEqual(self.main.read_bytes(), before)
        self.assertFalse(list(self.main.parent.glob("*.tmp")))
        self.assertEqual(storage.save_editor_project(self.project).revision, version + 1)

    def test_restore_never_reuses_old_revision_or_discards_the_newer_copy(self):
        initial = self.project.model_dump()
        self.project.name = "后续修改"
        storage.save_project(self.project)
        saved = self.main.read_bytes()
        restored = storage.restore_project_backup(self.pid)
        self.assertEqual(restored.name, initial["name"])
        self.assertGreater(restored.revision, self.project.revision)
        self.assertEqual(self.backup.read_bytes(), saved)
        self.assertEqual(self.client.put(self.url, json=initial).status_code, 409)
        self.assertEqual(storage.restore_project_backup(self.pid).name, "后续修改")

    def test_failed_restore_keeps_the_selected_snapshot_for_retry(self):
        self.project.name = "当前工程"
        storage.save_project(self.project)
        current, original = self.main.read_bytes(), self.backup.read_bytes()
        with patch.object(storage, "_atomic_write_json", side_effect=PermissionError("locked")):
            response = self.client.post(f"{self.url}/restore-backup")
        self.assertEqual(response.status_code, 500)
        self.assertEqual(self.main.read_bytes(), current)
        self.assertEqual(self.backup.read_bytes(), original)
        retry = self.client.post(f"{self.url}/backups/restore", json={})
        self.assertEqual(retry.json()["project"]["name"], "原始标题")
        self.assertEqual(self.backup.read_bytes(), current)

    def test_clone_does_not_inherit_or_restore_foreign_backups(self):
        storage.save_project(self.project)
        copied = storage.duplicate_project(self.pid)
        self.assertEqual(storage.list_project_backups(copied.id), [])
        self.assertEqual(storage.load_project(copied.id), copied)
        current = self.main.read_bytes()
        self.backup.write_bytes(storage.project_json_path(copied.id).read_bytes())
        response = self.client.post(f"{self.url}/backups/restore", json={})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.main.read_bytes(), current)

    def test_recover_deleted_snapshot_preserves_edits_without_recreating_original_id(self):
        original = self.project.model_copy(deep=True)
        original.name = "临时剪辑"
        original.subtitles.append(SubtitleSegment(id="s", text="仅在内存", timeline_start=0, timeline_end=2))
        original.assets.append(MediaAsset(id="missing", name="失联视频", source_path=str(self.main.parent / "media" / "missing.mp4"),
                                         proxy_url="/old-proxy", proxy_status="done", transcription_status="running"))
        self.main.parent.rename(self.main.parent.with_name("temporarily-moved"))
        other = storage.create_project(original.name)
        untouched = storage.project_json_path(other.id).read_bytes()
        response = self.client.post(f"{self.url}/recover-copy", json=original.model_dump())
        self.assertEqual(response.status_code, 200, response.text)
        copy = storage.load_project(response.json()["id"])
        self.assertNotIn(copy.id, {original.id, other.id})
        self.assertEqual(copy.revision, 1)
        self.assertEqual(copy.name, "临时剪辑 · 恢复副本")
        self.assertEqual(copy.subtitles[0].text, "仅在内存")
        self.assertIsNone(copy.assets[0].proxy_url)
        self.assertTrue(copy.assets[0].source_missing)
        self.assertEqual(copy.assets[0].transcription_status, "idle")
        self.assertFalse(self.main.parent.exists())
        self.assertEqual(storage.project_json_path(other.id).read_bytes(), untouched)

    def test_recovery_uses_the_open_snapshot_and_keeps_project_files(self):
        current = self.main.read_bytes()
        source = self.main.parent / "media" / "clip.mp4"
        source.write_bytes(b"source clip")
        self.project.assets.append(MediaAsset(id="file", name="素材", source_path=str(source)))
        self.project.name = "窗口中的修改"
        response = self.client.post(f"{self.url}/recover-copy", json=self.project.model_dump())
        self.assertEqual(response.status_code, 200)
        copy = storage.load_project(response.json()["id"])
        self.assertEqual(copy.name, "窗口中的修改 · 恢复副本")
        self.assertNotEqual(Path(copy.assets[0].source_path), source)
        self.assertEqual(Path(copy.assets[0].source_path).read_bytes(), source.read_bytes())
        self.assertEqual(self.main.read_bytes(), current)
        mismatch = self.client.post(f"{self.url}/recover-copy", json=copy.model_dump())
        self.assertEqual(mismatch.status_code, 400)

    def test_damaged_main_does_not_destroy_the_only_recoverable_backup(self):
        self.project.name = "模拟损坏版本"
        storage.save_project(self.project)
        good = self.backup.read_bytes()
        for broken in [b"{broken", b'{"name":"missing required fields"}', None]:
            if broken is None:
                self.main.unlink()
            else:
                self.main.write_bytes(broken)
            self.assertEqual(storage.list_projects()[0]["name"], "原始标题")
            recovered = storage.load_project(self.pid)
            recovered.name = "已从备份恢复"
            storage.save_editor_project(recovered)
            self.assertEqual(storage.load_project(self.pid).name, "已从备份恢复")
            self.assertEqual(self.backup.read_bytes(), good)

    def test_queued_agent_jobs_preserve_intervening_edits_and_timeline_switches(self):
        self.project.assets = [MediaAsset(id="a", name="原片", source_path="mock-video.mp4")]
        storage.save_project(self.project)
        pending = {}

        def queue(kind, fn, **kw):
            pending[kind] = fn
            return {"kind": kind}

        with patch.object(agent_bridge.task_manager, "submit", side_effect=queue):
            agent_bridge.execute_agent_request(AgentExecuteRequest(project_id=self.pid, actions=[
                {"action": "run_transcribe"}, {"action": "run_separate_audio"},
            ]))

        def switch(p):
            p.sequences = [p.snapshot_sequence()]
            p.active_sequence_id = "vertical"
            p.aspect_ratio = "9:16"
            p.name = "用户标题"

        storage.mutate_project(self.pid, switch)
        subtitle = SubtitleSegment(id="sub", text="转写", asset_id="a")
        with patch.object(agent_bridge, "transcribe_asset", return_value=[subtitle]):
            pending["transcribe"](lambda *_: None)
        with patch.object(agent_bridge, "separate_asset_audio",
                          return_value=(Path("v.wav"), Path("b.wav"), "demo")):
            pending["separate"](lambda *_: None)
        reopened = storage.load_project(self.pid)
        self.assertEqual((reopened.name, reopened.active_sequence_id), ("用户标题", "vertical"))
        self.assertEqual(reopened.subtitles, [])
        self.assertEqual(reopened.for_sequence("seq_main").subtitles, [subtitle])
        self.assertEqual(reopened.assets[0].separation_model, "demo")
        self.assertEqual(reopened.assets[0].transcription_status, "done")

    def test_manual_captions_win_and_removed_assets_stay_removed(self):
        asset = MediaAsset(id="a", name="原片", source_path="demo.mp4")
        self.project.assets = [asset]
        storage.save_project(self.project)
        sub = SubtitleSegment(id="manual", text="人工校正", asset_id="a")
        storage.mutate_project(self.pid, lambda p: p.subtitles.append(sub))
        with self.assertRaisesRegex(ValueError, "手动编辑"):
            storage.commit_transcription(self.project, asset, [])
        self.assertEqual(storage.load_project(self.pid).subtitles, [sub])
        storage.mutate_project(self.pid, lambda p: p.assets.clear())
        with self.assertRaisesRegex(ValueError, "移除"):
            storage.commit_separation(self.pid, asset, Path("v.wav"), Path("b.wav"), "demo")
        self.assertFalse(storage.load_project(self.pid).assets)

    def test_active_task_query_includes_older_jobs_from_all_projects_without_results(self):
        manager = TaskManager()
        statuses = ["running", "queued", "cancelled", "error"] + ["done"] * 60
        for n, status in enumerate(statuses):
            manager._tasks[str(n)] = TaskInfo(id=str(n), title=f"工作{n}", kind="transcribe", status=status,
                                              project_id="A" if n == 0 else "B", created_at=n, result="large")
        with patch.object(main, "task_manager", manager):
            self.assertEqual(len(self.client.get("/api/tasks").json()), 50)
            active = self.client.get("/api/tasks?active_only=true").json()
            self.assertEqual({t["id"] for t in active}, {"0", "1"})
            self.assertEqual(set(active[0]), {"id", "title", "kind", "status", "project_id"})
            scoped = self.client.get("/api/tasks?active_only=true&project_id=B").json()
            self.assertEqual([t["id"] for t in scoped], ["1"])
