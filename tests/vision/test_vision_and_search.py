"""
Tests for `backend/providers/local_provider.py` and `backend/vision/`:
  - Local offline Chinese-CLIP provider (`HF_HUB_OFFLINE=1`)
  - Calibrated confidence (distinct from raw cosine similarity)
  - `analyze_and_tag_segments`
  - `save_segment_embeddings`, `load_segment_embeddings`, and `search_segments_hybrid`
    returning `segment_id`, `[source_start, source_end]`, `review_status`, `source_type`,
    `calibrated_confidence`, and `raw_similarity`.
"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from tests.helpers import (
    add_local_asset_to_project,
    ensure_backend_on_path,
    generate_photo_png,
    isolated_project,
)

ensure_backend_on_path()

from inspection_schemas import (  # noqa: E402
    SceneSegment,
    TranscriptSegmentItem,
)
from media.keyframe import extract_adaptive_keyframes  # noqa: E402
from media.scene_detect import detect_scenes_for_asset  # noqa: E402
from providers.local_provider import (  # noqa: E402
    LocalChineseClipVisionProvider,
    _calibrate_category_scores,
)
from services.svip_ai import get_offline_models_status  # noqa: E402
from vision.embedding_index import (  # noqa: E402
    load_segment_embeddings,
    save_segment_embeddings,
    search_segments_hybrid,
)
from vision.scene_tagger import analyze_and_tag_segments  # noqa: E402


class TestVisionAndHybridSearch(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_vision_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.beach_png = generate_photo_png(cls.tmp / "beach_sunset.png", kind="beach")
        cls.food_png = generate_photo_png(cls.tmp / "restaurant_food.png", kind="food")
        cls.forest_png = generate_photo_png(cls.tmp / "mountain_forest.png", kind="forest")
        cls.portrait_png = generate_photo_png(cls.tmp / "talking_portrait.png", kind="portrait")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def test_calibration_separates_raw_cosine_from_confidence(self) -> None:
        # Flat near-equal cosine similarities (~0.24) must have low margin and never report 0.95
        flat_sims = np.array([0.241, 0.239, 0.238, 0.236, 0.235], dtype=np.float64)
        _, cal_flat, margin_flat = _calibrate_category_scores(flat_sims)
        self.assertLess(margin_flat, 0.15)
        self.assertTrue(all(0.15 <= c <= 0.95 for c in cal_flat))
        self.assertLess(float(cal_flat[0]), 0.50)

        # Sharp winner margin produces higher calibrated confidence, still capped <= 0.95
        sharp_sims = np.array([0.34, 0.22, 0.20, 0.19, 0.18], dtype=np.float64)
        _, cal_sharp, margin_sharp = _calibrate_category_scores(sharp_sims)
        self.assertGreater(margin_sharp, 0.90)
        self.assertGreater(float(cal_sharp[0]), float(cal_flat[0]))
        self.assertLessEqual(float(cal_sharp[0]), 0.95)
        # Never echoes raw cosine 0.34 directly
        self.assertNotAlmostEqual(float(cal_sharp[0]), float(sharp_sims[0]), places=2)

    def test_offline_cn_clip_provider_and_hybrid_search(self) -> None:
        prev_hf = os.environ.get("HF_HUB_OFFLINE")
        os.environ["HF_HUB_OFFLINE"] = "1"
        try:
            provider = LocalChineseClipVisionProvider(use_matting=False)
            clip_cached = bool(get_offline_models_status().get("cn_clip_cached", False))

            with Image.open(self.beach_png) as im_b, Image.open(self.food_png) as im_f:
                embs = provider.encode_images([im_b, im_f])
                t_emb = provider.encode_text("海边沙滩和美食")

            if clip_cached:
                self.assertTrue(provider.clip_available)
                self.assertEqual(provider.model_version, "local_cn_clip_v1")
                self.assertIsNotNone(embs)
                self.assertEqual(embs.shape[0], 2)
                self.assertGreater(embs.shape[1], 64)
                # Verify L2 normalization
                norms = np.linalg.norm(embs, axis=1)
                self.assertTrue(np.allclose(norms, 1.0, atol=1e-3))
                self.assertIsNotNone(t_emb)
                self.assertAlmostEqual(float(np.linalg.norm(t_emb)), 1.0, places=3)
            else:
                self.assertIn(provider.model_version, ("heuristic_fallback_v1", "local_cn_clip_v1"))

            with isolated_project("QA_VisionSearch") as (proj, _pdir, _extras):
                a_beach = add_local_asset_to_project(proj, self.beach_png, creation_time="2026-12-06T09:00:00")
                a_food = add_local_asset_to_project(proj, self.food_png, creation_time="2026-12-06T12:00:00")
                a_forest = add_local_asset_to_project(proj, self.forest_png, creation_time="2026-12-06T15:00:00")
                a_port = add_local_asset_to_project(proj, self.portrait_png, creation_time="2026-12-06T17:00:00")

                all_segs: list[SceneSegment] = []
                frames_by_seg = {}
                for asset in (a_beach, a_food, a_forest, a_port):
                    segs = detect_scenes_for_asset(proj.id, asset)
                    kf = extract_adaptive_keyframes(proj.id, asset, segs)
                    all_segs.extend(segs)
                    frames_by_seg.update(kf)

                # Mark one segment KEEP and attach transcript on portrait segment
                all_segs[0].review_status = "KEEP"
                all_segs[3].has_speech = True
                all_segs[3].transcript_snippet = "大家好今天我们在海边吃了一顿超棒的晚餐"

                tagged_segs, emb_map = analyze_and_tag_segments(
                    project_id=proj.id,
                    segments=all_segs,
                    frames_by_seg=frames_by_seg,
                    provider=provider,
                )

                for seg in tagged_segs:
                    self.assertEqual(seg.analysis_status, "done")
                    self.assertTrue(seg.summary.startswith(("推测为", "初步推测为")), f"Summary not hedged: {seg.summary}")
                    self.assertGreaterEqual(seg.confidence, 0.15)
                    self.assertLessEqual(seg.confidence, 0.95)
                    self.assertTrue(len(seg.tags) >= 1)

                # Save & reload embeddings round-trip
                saved_info = save_segment_embeddings(proj.id, emb_map, tagged_segs)
                reloaded = load_segment_embeddings(proj.id)
                if clip_cached:
                    self.assertEqual(saved_info["count"], len(tagged_segs))
                    self.assertEqual(set(reloaded.keys()), {s.segment_id for s in tagged_segs})

                # Hybrid search verifying all required fields
                transcripts = [
                    TranscriptSegmentItem(
                        transcript_id="tr_1",
                        asset_id=a_port.id,
                        segment_id=all_segs[3].segment_id,
                        start_us=0,
                        end_us=3_500_000,
                        start_time=0.0,
                        end_time=3.5,
                        text="大家好今天我们在海边吃了一顿超棒的晚餐",
                    )
                ]
                res = search_segments_hybrid(
                    project=proj,
                    segments=tagged_segs,
                    transcripts=transcripts,
                    query="海边",
                    top_k=10,
                )
                self.assertEqual(res["query"], "海边")
                self.assertGreaterEqual(len(res["hits"]), 1)
                for hit in res["hits"]:
                    self.assertIn("segment_id", hit)
                    self.assertIn("source_start", hit)
                    self.assertIn("source_end", hit)
                    self.assertIn("review_status", hit)
                    self.assertIn(hit["source_type"], ("visual", "tag", "transcript", "hybrid"))
                    self.assertIn("calibrated_confidence", hit)
                    self.assertIn("raw_similarity", hit)
                    self.assertGreaterEqual(hit["calibrated_confidence"], 0.05)
                    self.assertLessEqual(hit["calibrated_confidence"], 0.96)
                    if clip_cached and hit["raw_similarity"] is not None:
                        self.assertNotAlmostEqual(hit["calibrated_confidence"], hit["raw_similarity"], places=2)

                # Filter by review_status=["KEEP"] returns only KEEP segments
                keep_res = search_segments_hybrid(
                    project=proj,
                    segments=tagged_segs,
                    transcripts=transcripts,
                    query="海边",
                    review_status=["KEEP"],
                )
                for hit in keep_res["hits"]:
                    self.assertEqual(hit["review_status"], "KEEP")
        finally:
            if prev_hf is None:
                os.environ.pop("HF_HUB_OFFLINE", None)
            else:
                os.environ["HF_HUB_OFFLINE"] = prev_hf


if __name__ == "__main__":
    unittest.main()
