"""Offline duplicate matching regressions. The tests need no model or media files."""
import unittest

import numpy as np

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

from inspection.duplicate_detector import detect_duplicate_segments
from inspection_schemas import FrameAnalysis, SceneSegment


A = 0x5555555555555555
B = 0x3333333333333333
C = 0x0F0F0F0F0F0F0F0F
D = 0x00FF00FF00FF00FF
E = 0x0000FFFF0000FFFF


class TestDuplicateEvidence(unittest.TestCase):
    def setUp(self):
        self.segments = []
        self.frames = {}
        self.embeddings = {}

    def shot(self, hashes, *, asset="ride", media="video", duration=8, action="骑行", status="UNREVIEWED"):
        sid = str(len(self.segments))
        t = len(self.segments) * 10
        seg = SceneSegment(
            segment_id=sid, asset_id=asset, project_id="p", media_type=media,
            source_start=t, source_end=t + duration, source_start_us=t * 1_000_000,
            source_end_us=(t + duration) * 1_000_000, scene_type="路口", tags=["路口", "夜景"],
            actions=[action], review_status=status,
        )
        self.segments.append(seg)
        self.frames[sid] = [
            FrameAnalysis(
                asset_id=asset, segment_id=sid, frame_id=f"{sid}_{i}", timestamp=i,
                timestamp_us=i * 1_000_000, image_path="", phash=f"{value:016x}",
            ) for i, value in enumerate(hashes)
        ]
        # Even identical CLIP vectors must not suppress distinct takes.
        self.embeddings[sid] = np.array([1., 0.])
        return seg

    def detect(self):
        return detect_duplicate_segments("p", self.segments, self.frames, self.embeddings)

    def test_one_shared_boundary_or_one_reused_frame_does_not_match(self):
        self.shot([A, B, C])
        self.shot([C, D, E])
        self.shot([C, C, C])
        self.assertEqual(self.detect(), [])

    def test_order_matters_and_reversed_shot_is_distinct(self):
        self.shot([A, B, C])
        self.shot([C, B, A])
        self.assertEqual(self.detect(), [])

    def test_repeated_background_and_conflicting_actions_are_distinct(self):
        self.shot([A, B, C], action="骑行")
        self.shot([A, B, C], action="查看手机")
        self.assertEqual(self.detect(), [])

    def test_missing_or_blank_hashes_do_not_supply_video_evidence(self):
        self.shot([])
        self.shot([])
        self.shot([0, 0, 0])
        self.shot([0, 0, 0])
        self.shot([A])
        self.shot([A])
        self.assertEqual(self.detect(), [])

    def test_near_copy_with_one_dropped_frame_and_manual_keep(self):
        first = self.shot([A, B, C], status="MAYBE")
        second = self.shot([A ^ 3, C], asset="another", status="KEEP")
        self.frames[second.segment_id].reverse()  # storage order need not be chronological
        group, = self.detect()
        self.assertEqual(group.recommended_keep_segment, second.segment_id)
        self.assertEqual(group.segment_ids, [first.segment_id, second.segment_id])
        self.assertFalse(first.is_duplicate_recommended)
        self.assertTrue(second.is_duplicate_recommended)
        self.assertEqual(first.review_status, "MAYBE")
        self.assertEqual(second.review_status, "KEEP")
        self.frames[second.segment_id] = []
        self.assertEqual(self.detect(), [])
        self.assertIsNone(first.duplicate_group_id)
        self.assertFalse(second.is_duplicate_recommended)

    def test_chain_cannot_suppress_third_distinct_shot(self):
        # A-B differs by four bits, B-C by six, A-C by ten.
        self.shot([A, B, C])
        self.shot([x ^ 0xF for x in (A, B, C)])
        third = self.shot([x ^ 0x3FF for x in (A, B, C)])
        group, = self.detect()
        self.assertEqual(group.segment_ids, ["0", "1"])
        self.assertIsNone(third.duplicate_group_id)

    def test_true_three_way_duplicates_without_embeddings(self):
        for asset in ("a", "b", "c"):
            self.shot([A, B, C], asset=asset)
        self.embeddings.clear()
        group, = self.detect()
        self.assertEqual(len(group.segment_ids), 3)
        self.assertEqual(group.phash_similarity, 1)

    def test_burst_stills_and_short_shots_use_separate_evidence(self):
        self.shot([A], media="image", asset="still1")
        self.shot([A ^ 0xFF], media="image", asset="still2")
        self.shot([A], duration=2)
        self.shot([A ^ 3], duration=2)
        self.assertCountEqual([g.segment_ids for g in self.detect()], [["0", "1"], ["2", "3"]])


if __name__ == "__main__":
    unittest.main()
