"""CPU-only temporal refinement, using synthetic footage and isolated files."""
from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from tests.helpers import _encode_rgb_frames_to_mp4
from inspection_schemas import SceneSegment
from models import MediaAsset
from planning import moment_picker as picker


class MomentPickerTests(unittest.TestCase):
    def setUp(self):
        picker._scan.cache_clear()
        self.addCleanup(picker._scan.cache_clear)
        self.asset = MediaAsset(id="asset", name="source", source_path="source.mp4", duration=12, fps=25)
        self.segment = SceneSegment(
            project_id="p", segment_id="seg", asset_id=self.asset.id,
            source_start=0, source_end=12, source_start_us=0, source_end_us=12_000_000,
        )
        texture = np.random.default_rng(9).normal(122, 6, (108, 192)).astype(np.uint8)
        self.frames = np.tile(texture, (72, 1, 1))

    def _event(self, index):
        frames = self.frames.copy()
        for i in range(6):
            # A small region crosses the frame for one second.
            frames[index + i, 48:58, 74 + i * 7:84 + i * 7] = 211
        return frames

    def _pick(self, frames, start=5.0, end=7.0, query=""):
        with mock.patch.object(picker, "resolve_analysis_source", return_value=__file__), \
                mock.patch.object(picker, "_scan", return_value=picker._measure(frames)):
            return picker.pick_moment(self.asset, self.segment, start, end, query=query)

    def test_moves_toward_short_event_including_edges_without_changing_duration(self):
        for index in (2, 14, 53, 63):
            with self.subTest(index=index):
                start, end, why = self._pick(self._event(index), query="骑行途中路边的红车")
                self.assertLessEqual(start, (index + 2) / 6)
                self.assertGreaterEqual(end, (index + 4) / 6)
                self.assertTrue(0 <= start < end <= 12)
                self.assertAlmostEqual(end - start, 2.0)
                self.assertAlmostEqual(start * 25, round(start * 25))
                self.assertIn("局部变化", why)
                self.assertNotIn("红车", why)

    def test_static_or_brightness_flash_does_not_steal_focus(self):
        self.assertEqual(self._pick(self.frames), (5, 7, ""))
        self.frames[7:9] = 255
        self.assertEqual(self._pick(self.frames), (5, 7, ""))

    def test_avoids_blown_out_window_and_respects_absolute_time(self):
        self.asset.duration = 412
        self.segment.source_start_us, self.segment.source_end_us = 400_000_000, 412_000_000
        self.segment.source_start, self.segment.source_end = 400, 412
        self.frames[25:45] = 255
        start, end, why = self._pick(self.frames, 405, 407)
        self.assertTrue(400 <= start < end <= 412)
        self.assertTrue(end <= 404.25 or start >= 407.4)
        self.assertIn("曝光", why)

    def test_protections_and_invalid_proposals_skip_all_decode(self):
        with mock.patch.object(picker, "resolve_analysis_source", side_effect=AssertionError("no decode")):
            for change in [
                {"media_type": "image"}, {"has_speech": True}, {"transcript_snippet": "对白"},
                {"trim_start_us": 0}, {"trim_end": 10.0}, {"asset_id": "other"},
            ]:
                seg = self.segment.model_copy(update=change)
                self.assertEqual(picker.pick_moment(self.asset, seg, 5, 7), (5, 7, ""))
            for start, end in [(-1, 5), (1, 13), (5, 5), (0, 12), (5, 5.2)]:
                self.assertEqual(picker.pick_moment(self.asset, self.segment, start, end), (start, end, ""))
            long_seg = self.segment.model_copy(update={"source_end_us": 3_600_000_000})
            self.assertEqual(picker.pick_moment(self.asset, long_seg, 5, 7), (5, 7, ""))

    def test_missing_truncated_or_timed_out_proxy_keeps_original(self):
        with mock.patch.object(picker, "resolve_analysis_source", return_value=self.asset.source_path), \
                mock.patch.object(picker, "_scan", side_effect=AssertionError("must not open original")):
            self.assertEqual(picker.pick_moment(self.asset, self.segment, 5, 7), (5, 7, ""))
        with mock.patch.object(picker, "resolve_analysis_source", return_value=__file__), \
                mock.patch.object(subprocess, "check_output", side_effect=[b"", b"abc", subprocess.TimeoutExpired("ffmpeg", 4)]):
            for _ in range(3):
                self.assertEqual(picker.pick_moment(self.asset, self.segment, 5, 7), (5, 7, ""))

    def test_real_proxy_scan_once_for_different_lengths_and_reloads_on_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            proxy = Path(tmp) / "proxy.mp4"
            frames = self._event(53)
            _encode_rgb_frames_to_mp4([np.repeat(f[:, :, None], 3, axis=2) for f in frames], proxy, fps=6)
            with mock.patch.object(picker, "resolve_analysis_source", return_value=str(proxy)):
                for duration in (1.8, 2.5):
                    start, end, reason = picker.pick_moment(self.asset, self.segment, 5, 5 + duration)
                    self.assertTrue(start < 9.3 < end)
                    self.assertAlmostEqual(end - start, duration)
                    self.assertIn("局部变化", reason)
                self.assertEqual(picker._scan.cache_info().misses, 1)
                self.assertEqual(picker._scan.cache_info().hits, 1)
                proxy.write_bytes(b"broken")
                self.assertEqual(picker.pick_moment(self.asset, self.segment, 5, 7), (5, 7, ""))
                self.assertEqual(picker._scan.cache_info().misses, 2)


if __name__ == "__main__":
    unittest.main()
