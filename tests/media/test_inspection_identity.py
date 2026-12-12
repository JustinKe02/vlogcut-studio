"""Tests run against a temporary project root, including all SQLite data."""
from __future__ import annotations

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

from tests.helpers import ensure_backend_on_path, generate_multi_scene_video, generate_short_flash_video

ensure_backend_on_path()

from inspection_schemas import DuplicateGroup, RunInspectionRequest
from main import api_relink_missing_media
from media.inspection_identity import stale_assets
from media.probe import compute_file_hash
from media.segment_store import SegmentStore
from models import MediaAsset, ProjectState, RelinkAssetRequest
from routers.inspection import run_project_inspection_pipeline
from services.media import ensure_image_preview_file
from services.storage import load_project, save_project
from services.tasks import TaskCancelledError
from vision.embedding_index import load_segment_embeddings, save_segment_embeddings


class TestInspectionIdentity(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch("services.storage.PROJECTS_DIR", self.root))
        self.old = self.root / "frame.png"
        self.new = self.root / "replacement.png"
        Image.new("RGB", (100, 80), "red").save(self.old)
        Image.new("RGB", (80, 100), "blue").save(self.new)
        self.asset = MediaAsset(
            id="a", name="shot", source_path=str(self.old), media_type="image",
            proxy_status="done", proxy_url="previous", thumbnail_url="thumb",
            audio_wav_path="audio", vocals_url="vocals", tag="highlight", folder="keep",
        )
        self.project = ProjectState(id="test", name="test", created_at="", updated_at="", assets=[self.asset])
        self.pid = self.project.id
        self.req = RunInspectionRequest(
            run_vision_tagging=False, run_quality_analysis=False, run_duplicate_detect=False,
            run_highlight_scoring=False, run_scene_detect=False,
        )

    def _seed(self):
        save_project(self.project)
        run_project_inspection_pipeline(self.pid, self.req)
        self.store = SegmentStore(self.pid)
        seg, = self.store.list_segments()
        seg.review_status = "KEEP"
        seg.is_favorite = True
        seg.summary, seg.caption_key = "previous description", "previous key"
        seg.tags = ["previous tag"]
        self.store.upsert_segment(seg)
        self.sid = seg.segment_id

    def _relink(self, path: Path, *, folder=False):
        req = RelinkAssetRequest(new_path=str(path), asset_id=None if folder else self.asset.id)
        response = asyncio.run(api_relink_missing_media(self.pid, req))
        self.assertEqual(response["relinked"], 1)
        return response["project"]

    def test_no_project_or_no_metadata_does_not_create_database_or_read_media(self):
        with mock.patch("media.inspection_identity.compute_file_hash") as digest:
            self.assertEqual(stale_assets(self.project), set())
            self.assertFalse((self.root / self.pid).exists())
            save_project(self.project)
            self.assertEqual(stale_assets(self.project), set())
            self.assertFalse((self.root / self.pid / "inspection.db").exists())
            SegmentStore(self.pid)
            self.assertEqual(stale_assets(self.project), set())
            digest.assert_not_called()

    def test_move_by_directory_preserves_analysis_and_proxy_and_reuses_digest(self):
        self._seed()
        moved = self.root / "moved"
        moved.mkdir()
        self.old.rename(moved / self.old.name)
        with mock.patch("media.inspection_identity.compute_file_hash", wraps=compute_file_hash) as digest:
            proj = self._relink(moved, folder=True)
            self.assertEqual(proj.assets[0].proxy_url, "previous")
            for _ in range(3):
                self.assertEqual(stale_assets(proj), set())
            self.assertEqual(digest.call_count, 1)
        with mock.patch("routers.inspection.extract_adaptive_keyframes") as extract:
            run_project_inspection_pipeline(self.pid, self.req)
            extract.assert_not_called()
        self.assertEqual(self.store.get_segment(self.sid).caption_key, "previous key")

    def test_replacement_invalidates_old_media_analysis_and_keeps_reviews(self):
        self._seed()
        ensure_image_preview_file(self.pid, self.asset)
        save_segment_embeddings(self.pid, {self.sid: np.ones(5)}, self.store.list_segments())
        self.store.replace_duplicate_groups([
            DuplicateGroup(project_id=self.pid, duplicate_group_id="g", segment_ids=[self.sid, "other"])
        ])
        self.old.unlink()
        proj = self._relink(self.new)
        asset, = proj.assets
        self.assertEqual((asset.width, asset.height, asset.proxy_status), (80, 100, "pending"))
        self.assertFalse(any([asset.thumbnail_url, asset.proxy_url, asset.audio_wav_path, asset.vocals_url]))
        self.assertEqual((asset.tag, asset.folder), ("highlight", "keep"))
        with Image.open(ensure_image_preview_file(self.pid, asset)) as preview:
            self.assertEqual(preview.size, (80, 100))
        self.assertEqual(stale_assets(proj), {"a"})
        with self.assertRaisesRegex(ValueError, "重新初检"):
            run_project_inspection_pipeline(self.pid, RunInspectionRequest(deep_segment_ids=[self.sid]))
        run_project_inspection_pipeline(self.pid, self.req)
        self.assertEqual(stale_assets(proj), set())
        seg = self.store.get_segment(self.sid)
        self.assertEqual((seg.review_status, seg.is_favorite), ("KEEP", True))
        self.assertFalse(seg.caption_key or seg.summary or seg.tags)
        with Image.open(seg.keyframe_paths[0]) as frame:
            self.assertGreater(frame.getpixel((1, 1))[2], 240)
        self.assertNotIn(self.sid, load_segment_embeddings(self.pid))
        self.assertEqual(self.store.list_duplicate_groups(), [])

    def test_changed_bytes_at_same_path_and_cancelled_scan(self):
        self._seed()
        self.assertEqual(stale_assets(self.project), set())
        self.new.replace(self.old)
        self.assertEqual(stale_assets(self.project), {"a"})
        with mock.patch("routers.inspection.extract_adaptive_keyframes", side_effect=TaskCancelledError):
            with self.assertRaises(TaskCancelledError):
                run_project_inspection_pipeline(self.pid, self.req)
        self.assertEqual(stale_assets(self.project), {"a"})
        self.assertEqual(self.store.get_segment(self.sid).review_status, "KEEP")
        self.assertIsNone(load_project(self.pid).assets[0].proxy_url)
        run_project_inspection_pipeline(self.pid, self.req)
        self.assertEqual(stale_assets(self.project), set())

    def test_video_replacement_too_short_for_review_keeps_old_boundaries(self):
        self.asset.media_type = "video"
        self.asset.source_path = str(generate_multi_scene_video(self.root / "original.mp4"))
        save_project(self.project)
        run_project_inspection_pipeline(self.pid, self.req)
        store = SegmentStore(self.pid)
        seg = store.list_segments(sort_by="source_start_us")[-1]
        seg.review_status = "KEEP"
        seg.trim_start_us, seg.trim_end_us = 8_000_000, 9_000_000
        seg.trim_start, seg.trim_end = 8.0, 9.0
        store.upsert_segment(seg)
        proj = self._relink(generate_short_flash_video(self.root / "short.mp4"))
        self.assertAlmostEqual(proj.assets[0].duration, 6.5, delta=.1)
        with self.assertRaisesRegex(ValueError, "保留原审核范围"):
            run_project_inspection_pipeline(self.pid, self.req)
        self.assertEqual(stale_assets(proj), {"a"})
        self.assertEqual(store.get_segment(seg.segment_id), seg)

    def test_missing_source_keeps_previous_inspection(self):
        self._seed()
        self.old.unlink()
        with self.assertRaisesRegex(ValueError, "重连"):
            run_project_inspection_pipeline(self.pid, self.req)
        seg = self.store.get_segment(self.sid)
        self.assertEqual((seg.review_status, seg.caption_key), ("KEEP", "previous key"))
