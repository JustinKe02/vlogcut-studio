import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

from inspection_schemas import SceneSegment
from media.analysis_source import resolve_analysis_source
from media.segment_store import SegmentStore
from models import MediaAsset, ProjectState
from services.media import _detect_device_and_log
from services.tasks import TaskCancelledError
from vision.deep_caption import clean_caption, describe_segments, selected_paths
from vision.embedding_index import search_segments_hybrid


def shot(i=0):
    return SceneSegment(segment_id=f"s{i}", project_id="proj", asset_id="clip",
                        source_start_us=i * 1000000, source_end_us=(i + 1) * 1000000,
                        source_start=i, source_end=i + 1)


class DeepInspectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        with patch("media.segment_store.project_dir", return_value=self.root):
            self.store = SegmentStore("proj")
        self.paths = []
        for i in range(8):
            path = self.root / f"{i}.jpg"
            Image.new("RGB", (24, 20), (10*i, 10*i, 30)).save(path)
            self.paths.append(str(path))
        self.seg = shot()
        self.seg.keyframe_paths = self.paths
        self.store.upsert_segment(self.seg)

    def test_order_and_endpoints(self):
        self.assertEqual(selected_paths(["missing", *self.paths]), [self.paths[i] for i in [0, 2, 5, 7]])
        self.assertEqual(clean_caption("12345"), "")
        self.assertNotIn("1234567", clean_caption("手机屏幕出现号码1234567。"))

    def test_result_cache_and_concurrent_review(self):
        @contextmanager
        def model():
            def infer(groups):
                latest = self.store.get_segment("s0")
                latest.review_status = "KEEP"
                self.store.upsert_segment(latest)
                return ["骑车经过隧道。"] * len(groups)
            yield infer

        with patch("vision.deep_caption.caption_session", side_effect=model) as new_model:
            self.assertEqual(describe_segments(self.store, ["s0"])["updated"], 1)
            self.assertEqual(describe_segments(self.store, ["s0"])["reused"], 1)
            new_model.assert_called_once()
            self.assertEqual(self.store.get_segment("s0").review_status, "KEEP")
            Image.new("RGB", (24, 20), "red").save(self.paths[0])
            self.assertEqual(describe_segments(self.store, ["s0"])["updated"], 1)
        self.store.delete_segment("s0")
        self.assertFalse(self.store.save_caption(self.seg, "key", "old"))

    def test_cancel_and_unavailable_model_preserve_data(self):
        with self.assertRaises(TaskCancelledError):
            describe_segments(self.store, ["s0"], cancel_check=lambda: True)
        with patch("vision.deep_caption.MODEL_DIR", self.root), self.assertRaises(RuntimeError):
            describe_segments(self.store, ["s0"])
        self.assertFalse(self.store.get_segment("s0").caption_key)
        with self.assertRaises(ValueError):
            describe_segments(self.store, [])

    def test_query_requires_subject_and_action_without_false_cosine_hits(self):
        project = ProjectState(id="proj", name="Test", created_at="", updated_at="")
        shots = [shot(i) for i in range(10)]
        for s in shots:
            s.caption_key = "deep"
            s.summary = "夜晚楼梯间。"
        shots[0].summary = "夜间骑行者进入隧道。"
        shots[1].summary = "白天骑行者在公园。"
        embeddings = {s.segment_id: np.array([0.39, 0.921]) for s in shots}
        with patch("vision.embedding_index.load_segment_embeddings", return_value=embeddings), \
             patch("vision.embedding_index.get_default_vision_provider") as provider:
            provider.return_value.encode_text.return_value = np.array([1., 0.])
            for q in ("海边", "吃饭", "天文台"):
                self.assertEqual(search_segments_hybrid(project, shots, [], q)["total_hits"], 0)
            for q in ("夜间骑行", "夜骑", "骑车经过隧道"):
                hits = search_segments_hybrid(project, shots, [], q)["hits"]
                self.assertEqual([h["segment_id"] for h in hits], ["s0"])

    def test_camera_alignment_and_color_not_inferred_from_bit_depth(self):
        source = self.root / "DJI_01.MP4"
        sidecar = source.with_suffix(".LRF")
        source.touch()
        sidecar.touch()
        asset = MediaAsset(id="a", name=source.name, source_path=str(source))
        orig = (0.75, 960., 0., "date", "DJI Osmo", "hevc")
        proxy = (0.75, 959.98, 0., "date", "DJI Osmo", "h264")
        with patch("media.analysis_source._probe", side_effect=[orig, proxy]):
            self.assertEqual(resolve_analysis_source(asset), str(sidecar))
        for invalid in ((1.33, *proxy[1:]), (0.75, 30., *proxy[2:]), (*proxy[:3], "other", *proxy[4:])):
            with patch("media.analysis_source._probe", side_effect=lambda p: orig if p == source else invalid):
                self.assertEqual(resolve_analysis_source(asset), str(source))
        for bits in (8, 10):
            self.assertEqual(_detect_device_and_log(source, {}, {}, bits)[0], "standard")
        self.assertEqual(_detect_device_and_log(source, {"profile": "D-Log M"}, {}, 10)[0], "dji_action5_log")
