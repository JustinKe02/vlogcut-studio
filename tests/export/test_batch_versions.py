import time
import unittest
from pathlib import Path
from unittest.mock import patch

import av
from fastapi.testclient import TestClient

from tests.helpers import isolated_project
from tests.export.test_publish import image
import main
from services.storage import load_project, save_project
from services.tasks import TaskManager


OPTIONS = dict(filename="旅行.MP4", resolution="480p", fps=25, use_hw_accel=False,
               burn_subtitles=False, export_srt=False)


class BatchVersionsTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(main, "task_manager", TaskManager()))
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        project, self.directory, _ = self.enterContext(isolated_project(name="周末"))
        project.normalize_loudness = False
        image(project, self.directory, "blue")
        project.sequences = []
        for sid, name, aspect, duration in [
            ("wide", "横版", "16:9", 0.4),
            ("square", "方版", "1:1", 0.48),
            ("vertical", "竖版", "4:5", 0.6),
        ]:
            project.active_sequence_id, project.active_sequence_name = sid, name
            project.aspect_ratio = aspect
            project.clips[0].source_end = duration
            project.sequences.append(project.snapshot_sequence())
        save_project(project)
        self.project = load_project(project.id)
        self.url = f"/api/projects/{project.id}/export"

    def preflight(self):
        return self.client.post(f"{self.url}/preflight-sequences", json={
            "project": self.project.model_dump(mode="json"), "options": OPTIONS,
        })

    def submit(self, ids):
        return self.client.post(f"{self.url}/batch-sequences", json={
            "sequence_ids": ids, "export_opts": OPTIONS,
        })

    def wait_for_task(self, job):
        url = f"/api/tasks/{job['id']}"
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200, response.text)
            task = response.json()
            if task["status"] not in ("queued", "running"):
                return task
            time.sleep(0.08)
        self.client.post(f"{url}/cancel")
        self.fail(f"批量导出超时 {job['id']}")

    def test_preflight_uses_live_edits_in_tab_order_without_saving(self):
        self.project.active_sequence_name = "竖版预览"
        self.project.aspect_ratio = "3:4"
        self.project.clips[0].source_end = 0.8
        response = self.preflight()
        self.assertEqual(response.status_code, 200, response.text)
        rows = response.json()
        self.assertEqual([
            (r["id"], r["sequence"], r["aspect"], r["dimensions"], r["duration"]) for r in rows
        ], [
            ("wide", "横版", "16:9", "854×480", 0.4),
            ("square", "方版", "1:1", "480×480", 0.48),
            ("vertical", "竖版预览", "3:4", "480×640", 0.8),
        ])
        for row in rows:
            self.assertEqual(row["errors"], [])
            self.assertGreater(row["estimated_bytes"], 0)
        saved = load_project(self.project.id)
        self.assertEqual((saved.active_sequence_name, saved.aspect_ratio, saved.clips[0].source_end),
                         ("竖版", "4:5", 0.6))

    def test_rejects_mismatched_project_and_unknown_sequence_before_queueing(self):
        self.project.id = "another_project"
        response = self.preflight()
        self.assertEqual(response.status_code, 400)
        self.assertIn("工程不匹配", response.json()["detail"])
        with patch.object(main.task_manager, "submit") as submit:
            response = self.submit(["wide", "unknown"])
            self.assertEqual(response.status_code, 400)
            self.assertIn("unknown", response.json()["detail"])
            submit.assert_not_called()

    def test_stale_revision_rejected_before_single_or_batch_export(self):
        revision = self.project.revision
        other = load_project(self.project.id)
        other.aspect_ratio = "1:1"
        self.assertGreater(save_project(other).revision, revision)
        for endpoint, body in [
            ("mp4", OPTIONS),
            ("batch-sequences", {"sequence_ids": ["vertical", "wide"], "export_opts": OPTIONS}),
        ]:
            with self.subTest(endpoint=endpoint), patch.object(main.task_manager, "submit") as submit:
                response = self.client.post(f"{self.url}/{endpoint}",
                                            params={"expected_revision": revision}, json=body)
                self.assertEqual(response.status_code, 409, response.text)
                submit.assert_not_called()

    def test_all_selected_versions_checked_before_first_render(self):
        self.project.sequences[1].clips[0].asset_id = "missing"
        save_project(self.project)
        with patch.object(main, "render_export_mp4") as render, patch("services.tasks.traceback.print_exc"):
            response = self.submit([])
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["title"], "批量导出 3 个序列")
            task = self.wait_for_task(response.json())
            self.assertEqual(task["status"], "error", task)
            self.assertIn("方版", task["error"])
            self.assertIn("原片缺失", task["error"])
            render.assert_not_called()

    def test_subset_preserves_first_selection_order_filenames_and_actual_frames(self):
        # A broken, unselected version must not block the two valid exports.
        self.project.sequences[0].clips[0].asset_id = "missing"
        save_project(self.project)
        original = self.directory / "exports" / "旅行_竖版.mp4"
        original.parent.mkdir(exist_ok=True)
        original.write_bytes(b"prior")
        rows = self.preflight().json()
        self.assertEqual([bool(r["errors"]) for r in rows], [True, False, False])
        self.assertTrue(any("旅行_竖版 (2).mp4" in w for w in rows[2]["warnings"]))
        response = self.submit(["vertical", "square", "vertical"])
        self.assertEqual(response.status_code, 200, response.text)
        job = response.json()
        self.assertEqual(job["title"], "批量导出 2 个序列")
        task = self.wait_for_task(job)
        self.assertEqual(task["status"], "done", task)
        self.assertEqual(task["progress"], 100)
        result = task["result"]
        self.assertEqual(result["count"], 2)
        self.assertTrue(any(w.startswith("竖版 · ") and "旅行_竖版 (2).mp4" in w
                            for w in result["warnings"]), result["warnings"])
        outputs = result["outputs"]
        self.assertEqual([(o["sequence_id"], o["sequence_name"]) for o in outputs],
                         [("vertical", "竖版"), ("square", "方版")])
        self.assertEqual(original.read_bytes(), b"prior")
        for out, filename, size, count in [
            (outputs[0], "旅行_竖版 (2).mp4", (480, 600), 15),
            (outputs[1], "旅行_方版.mp4", (480, 480), 12),
        ]:
            self.assertEqual(Path(out["mp4_path"]), original.parent / filename)
            with av.open(out["mp4_path"]) as movie:
                stream = movie.streams.video[0]
                self.assertEqual((stream.width, stream.height), size)
                self.assertEqual(stream.average_rate, 25)
                self.assertEqual(sum(1 for _ in movie.decode(video=0)), count)
