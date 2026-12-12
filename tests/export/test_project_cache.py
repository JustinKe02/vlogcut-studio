"""All cleanup candidates and file links live inside a disposable directory."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

import main
from models import MediaAsset, StickerClip, TimelineSequence
from services import storage
from services.tasks import TaskInfo, TaskManager


class ProjectCacheTests(unittest.TestCase):
    api = "/api/system/cache"

    def setUp(self):
        self.temp = Path(self.enterContext(TemporaryDirectory()))
        self.root = self.temp / "projects"
        self.root.mkdir()
        self.enterContext(patch.object(main, "PROJECTS_DIR", self.root))
        self.enterContext(patch.object(storage, "PROJECTS_DIR", self.root))
        self.enterContext(patch.object(main, "MODELS_DIR", self.temp / "models"))
        self.enterContext(patch.object(main, "task_manager", TaskManager()))
        self.a = storage.create_project("我的第一版")
        self.b = storage.create_project("我的第二版")
        self.scope = {"targets": ["proxies", "thumbs"], "project_id": self.a.id}
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)

    def file(self, path, size=11):
        target = self.temp / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x" * size)
        return target

    def preview(self, scope):
        response = self.client.post(self.api + "/preview", json=scope)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def clean(self, scope, preview, status=200):
        response = self.client.post(self.api + "/clean", json={**scope, "token": preview["token"]})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def test_export_cleanup_preserves_baked_media_linked_from_external_drafts(self):
        target = self.root / self.a.id / "exports"
        baked = self.file(target / "jianying_lut_baked/clip.mp4")
        rendered = self.file(target / "old.mp4")
        scope = {"project_id": self.a.id, "targets": ["exports"]}
        report = self.preview(scope)
        self.assertEqual((report["count"], report["protected_count"]), (1, 1))
        self.clean(scope, report)
        self.assertTrue(baked.exists())
        self.assertFalse(rendered.exists())

    def test_stats_and_targeted_cleanup_update_only_removed_urls(self):
        mb = 1024 * 1024
        a, b = self.root / self.a.id, self.root / self.b.id
        proxy = self.file(a / "proxies/a.mp4", mb)
        thumb = self.file(a / "thumbs/a.jpg", mb)
        raw = self.file(a / "media/raw.mp4")
        audio = self.file(a / "audio/song.wav", mb)
        other = self.file(b / "proxies/b.mp4", mb)
        model = self.file("models/example.bin", mb)
        unrelated = self.file(self.root / "scratch/exports/unmanaged.mp4", mb)
        self.file(self.root / "scratch/project.json")
        url = f"/api/projects/{self.a.id}/files/"
        self.a.assets = [MediaAsset(id="a", name="A", source_path=str(raw),
                                    proxy_status="done", proxy_url=url+"proxies/a.mp4",
                                    thumbnail_url=url+"thumbs/a.jpg", filmstrip_url=url+"thumbs/a.jpg")]
        storage.save_project(self.a)
        stats = self.client.get(self.api).json()
        self.assertEqual((stats["total_mb"], stats["models_mb"], stats["proxies_mb"]), (5, 1, 2))
        self.assertEqual({r["id"] for r in stats["projects"]}, {self.a.id, self.b.id})
        plan = self.preview(self.scope)
        self.assertEqual((plan["bytes"], plan["count"]), (2 * mb, 2))
        self.assertEqual(plan["projects"][0]["examples"], ["proxies/a.mp4", "thumbs/a.jpg"])
        self.assertTrue(proxy.exists() and thumb.exists())
        result = self.clean(self.scope, plan)
        self.assertEqual((result["removed_count"], result["freed_mb"], result["affected_projects"]), (2, 2, 1))
        self.assertEqual(result["cache"]["total_mb"], 3)
        self.assertFalse(proxy.exists() or thumb.exists())
        self.assertTrue(all(f.exists() for f in (raw, audio, model, unrelated, other)))
        saved = storage.load_project(self.a.id).assets[0]
        self.assertEqual((saved.proxy_status, saved.proxy_url, saved.thumbnail_url, saved.filmstrip_url),
                         ("pending", None, None, None))
        self.assertEqual(storage.load_project(self.b.id).revision, self.b.revision)
        self.clean(self.scope, plan, 409)

    def test_exports_referenced_by_other_projects_versions_and_backups(self):
        folder = self.root / self.a.id / "exports"
        raw, label, old, removable = [self.file(folder / name) for name in
                                      ("raw.mp4", "label.png", "old.mp4", "nested/cut.srt")]
        self.b.assets = [MediaAsset(id="source", name="素材", source_path=str(old))]
        storage.save_project(self.b)
        self.b.assets[0].source_path = str(raw)
        self.b.sequences = [TimelineSequence(id="other", sticker_clips=[
            StickerClip(id="label", file_path=str(label), kind="image")])]
        storage.save_project(self.b)
        scope = {"targets": ["exports"], "project_id": None}
        plan = self.preview(scope)
        self.assertEqual((plan["protected_count"], plan["count"]), (3, 1))
        self.assertEqual(plan["projects"][0]["examples"], ["exports/nested/cut.srt"])
        self.clean(scope, plan)
        self.assertFalse(removable.exists())
        self.assertTrue(all(f.exists() for f in (raw, label, old)))

    def test_missing_original_preserves_last_proxy_and_hard_links_are_skipped(self):
        proxy = self.file(self.root / self.a.id / "proxies/last.mp4")
        preview = self.file(self.root / self.a.id / "thumbs/photo_preview.jpg")
        self.a.assets = [MediaAsset(id="a", name="A", source_path=str(self.temp / "offline.mp4"),
                                    proxy_url=f"/api/projects/{self.a.id}/files/proxies/last.mp4"),
                         MediaAsset(id="photo", name="B", source_path=str(self.temp / "offline.jpg"),
                                    media_type="image")]
        storage.save_project(self.a)
        original = self.file("outside/source.mp4")
        link = self.root / self.a.id / "proxies/hard.mp4"
        link.hardlink_to(original)
        plan = self.preview(self.scope)
        self.assertEqual((plan["protected_count"], plan["count"]), (3, 0))
        self.assertEqual(self.clean(self.scope, plan)["affected_projects"], 0)
        self.assertTrue(all(f.exists() for f in (original, proxy, preview, link)))

    def test_damaged_draft_is_not_cleaned_but_its_backup_still_protects_sources(self):
        source = self.file(self.root / self.a.id / "exports/original.mp4")
        unrelated = self.file(self.root / self.b.id / "exports/untouched.mp4")
        self.b.assets = [MediaAsset(id="a", name="A", source_path=str(source))]
        storage.save_project(self.b)
        storage.save_project(self.b)
        storage.project_json_path(self.b.id).write_bytes(b"broken")
        scope = {"targets": ["exports"], "project_id": None}
        plan = self.preview(scope)
        self.assertEqual((plan["protected_count"], plan["count"]), (1, 0))
        self.clean(scope, plan)
        self.assertTrue(source.exists() and unrelated.exists())
        response = self.client.post(self.api + "/preview", json={**scope, "project_id": self.b.id})
        self.assertEqual(response.status_code, 404)

    def test_no_recursion_into_linked_directory(self):
        original = self.file("other/important.mp4")
        link = self.root / self.a.id / "proxies/linked"
        try:
            link.symlink_to(original.parent, target_is_directory=True)
        except OSError:
            # A regular directory with the Windows junction bit is equivalent
            # for the walker on accounts without symlink creation rights.
            from types import SimpleNamespace
            import stat
            link.mkdir()
            original = self.file(link / "important.mp4")
            lstat = Path.lstat
            self.enterContext(patch.object(Path, "lstat", lambda p: SimpleNamespace(
                st_mode=stat.S_IFDIR, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT
            ) if p == link else lstat(p)))
        plan = self.preview(self.scope)
        self.assertEqual((plan["count"], plan["protected_count"]), (0, 1))
        self.clean(self.scope, plan)
        self.assertTrue(original.exists())

    def test_requires_preview_scope_unchanged_manifest_and_idle_engine(self):
        proxy = self.file(self.root / self.a.id / "proxies/cache.mp4")
        plan = self.preview(self.scope)
        self.assertEqual(self.client.post(self.api + "/clean", json=self.scope).status_code, 428)
        for amendment in ({"project_id": None}, {"project_id": self.b.id}, {"targets": ["exports"]}):
            self.clean({**self.scope, **amendment}, plan, 409)
        for amendment in ({"project_id": "../outside"}, {"targets": ["audio"]}, {"targets": []},
                          {"projectId": self.a.id}, {"token": "无效"},
                          {"targets": ["exports", "proxies"]}):
            self.assertEqual(self.client.post(self.api + "/preview",
                                              json={**self.scope, **amendment}).status_code, 422)
        for status in ("queued", "running"):
            main.task_manager._tasks["task"] = TaskInfo("task", "proxy", self.a.id, "代理", status)
            self.clean(self.scope, plan, 409)
        main.task_manager._tasks.clear()
        later = self.file(self.root / self.a.id / "thumbs/late.png")
        self.clean(self.scope, plan, 409)
        plan = self.preview(self.scope)
        self.b.assets = [MediaAsset(id="a", name="A", source_path=str(proxy))]
        storage.save_project(self.b)
        self.clean(self.scope, plan, 409)
        self.assertTrue(proxy.exists() and later.exists())

    def test_unlink_failure_does_not_count_bytes_or_clear_failed_url(self):
        proxy = self.file(self.root / self.a.id / "proxies/a.mp4", 1024 * 1024)
        thumb = self.file(self.root / self.a.id / "thumbs/a.jpg")
        url = f"/api/projects/{self.a.id}/files/"
        self.a.assets = [MediaAsset(id="a", name="A", source_path=str(self.file("raw.mp4")),
                                    proxy_url=url+"proxies/a.mp4", thumbnail_url=url+"thumbs/a.jpg")]
        storage.save_project(self.a)
        plan = self.preview(self.scope)
        unlink = Path.unlink

        def fail_one(path, *args, **kwargs):
            if path == proxy:
                raise PermissionError("模拟文件占用")
            return unlink(path, *args, **kwargs)

        with patch.object(Path, "unlink", fail_one):
            result = self.clean(self.scope, plan)
        self.assertEqual((result["removed_count"], result["failed_count"], result["freed_mb"]), (1, 1, 0))
        self.assertTrue(proxy.exists() and not thumb.exists())
        saved = storage.load_project(self.a.id).assets[0]
        self.assertEqual((saved.proxy_url, saved.thumbnail_url), (url+"proxies/a.mp4", None))
