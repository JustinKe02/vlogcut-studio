"""Long takes: keep the whole time span, filter camera motion and respect proxy timing."""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

from tests.helpers import FFMPEG_BIN, _encode_rgb_frames_to_mp4, add_local_asset_to_project, isolated_project
from inspection_schemas import SceneSegment, sec_to_us
from media import keyframe, scene_detect
from media.probe import probe_asset_extended
from services.tasks import TaskCancelledError


def _shot(name, start, end, **kwargs):
    return SceneSegment(
        segment_id=name, asset_id="a", project_id="p", source_start=start, source_end=end,
        source_start_us=sec_to_us(start), source_end_us=sec_to_us(end),
        start_pts=240 + round(90000 * start), end_pts=240 + round(90000 * end),
        time_base="1/90000", **kwargs,
    )


class LongInspectionTests(unittest.TestCase):
    def test_reanalysis_anchors_edits_and_refreshes_unreviewed_gaps(self):
        old = [
            _shot("keep", 5, 11, review_status="KEEP", is_favorite=True, selection_order=0,
                  trim_start_us=sec_to_us(6.25), trim_end_us=sec_to_us(10.5), tags=["obsolete"]),
            _shot("maybe", 11, 13, review_status="MAYBE"),
            _shot("unseen", 13, 22),
            _shot("reject", 22, 26, review_status="REJECT"),
            _shot("trim", 26, 30, trim_start_us=sec_to_us(27)),
        ]
        detected = [
            _shot("a", 0, 4.95), _shot("b", 4.95, 7), _shot("c", 7, 9),
            _shot("d", 9, 17), _shot("e", 17, 24), _shot("f", 24, 30),
        ]
        result = scene_detect.preserve_reviewed_boundaries(detected, old)
        self.assertEqual([s.source_start for s in result], [0, 5, 11, 13, 17, 22, 26])
        self.assertEqual([s.segment_id for s in result], ["a", "keep", "maybe", "d", "e", "reject", "trim"])
        self.assertEqual([s.review_status for s in result[1:3]], ["KEEP", "MAYBE"])
        self.assertTrue(result[1].is_favorite)
        self.assertEqual(result[1].selection_order, 0)
        self.assertEqual(result[1].tags, [])
        self.assertEqual((result[1].trim_start, result[1].trim_end), (6.25, 10.5))
        self.assertEqual((result[-1].trim_start, result[-1].trim_end), (27, 30))
        self.assertEqual(result[-2].review_status, "REJECT")
        self.assertEqual(result[1].start_pts, 240 + 5 * 90000)
        for a, b in zip(result, result[1:]):
            self.assertEqual(a.source_end_us, b.source_start_us)
            self.assertEqual(a.end_pts, b.start_pts)
        self.assertEqual(detected[0].source_end, 4.95)
        again = scene_detect.preserve_reviewed_boundaries(detected, result)
        self.assertEqual(again, result)

    def test_reanalysis_of_single_take_keeps_unique_ids_and_clamps_ranges(self):
        old = [
            _shot("star", 3, 5, is_favorite=True),
            _shot("order", 10, 12, selection_order=2),
            _shot("clamped", 11, 20, review_status="KEEP", trim_start_us=sec_to_us(11), trim_end_us=sec_to_us(18)),
        ]
        segs = scene_detect.preserve_reviewed_boundaries([_shot("s", 0, 15)], old)
        self.assertEqual([(s.source_start, s.source_end) for s in segs], [(0, 3), (3, 5), (5, 10), (10, 12), (12, 15)])
        self.assertEqual(len({s.segment_id for s in segs}), len(segs))
        self.assertEqual(segs[1].segment_id, "star")
        self.assertEqual(segs[3].segment_id, "order")
        self.assertEqual((segs[-1].trim_start, segs[-1].trim_end), (12, 15))

    def test_context_suppresses_persistent_motion_but_preserves_jump(self):
        features = [mock.Mock(t=i / 2, mean_y=0.5, p90_y=0.7) for i in range(60)]
        steps = [0.0] + [0.30] * 59
        steps[11] = 0.69
        steps[36] = 0.75
        with mock.patch.object(scene_detect, "_frame_distance", side_effect=lambda a, b: (
            steps[int(2 * b.t)] if b.t - a.t == 0.5 else 0.25, 0.25, 0.3,
        )):
            cuts, raw = scene_detect._detect_cuts_from_features(features, 2.0, 1.2, 0.28)
        self.assertEqual(cuts, [5.5, 18.0])
        self.assertEqual(raw, steps)

    def test_weak_sustained_change_is_recovered_but_single_flash_is_not(self):
        # Each view is stable on its own and just below the fixed threshold.
        features = [mock.Mock(t=i / 2, mean_y=0.5, p90_y=0.7) for i in range(60)]
        def distance(a, b):
            def view(f):
                return f.t == 4 or f.t >= 12
            return (0.22 if view(a) != view(b) else 0, 0.20, 0.24)

        with mock.patch.object(scene_detect, "_frame_distance", side_effect=distance):
            cuts, _ = scene_detect._detect_cuts_from_features(features, 2.0, 1.2, 0.28)
        self.assertEqual(cuts, [12.0])

    def test_rotated_half_rate_proxy_reaches_late_scene_and_preserves_source_pts(self):
        with tempfile.TemporaryDirectory() as tmp, isolated_project("LongInspection") as (proj, _, _):
            root = Path(tmp)
            red = np.full((48, 80, 3), [224, 22, 24], dtype=np.uint8)
            blue = np.full_like(red, [24, 22, 224])
            # A real boundary after two minutes, falling between integer seconds.
            high = _encode_rgb_frames_to_mp4([red] * 1044 + [blue] * 108, root / "high.mp4", fps=8)
            low = _encode_rgb_frames_to_mp4([red] * 522 + [blue] * 54, root / "low.mp4", fps=4)
            source, proxy = root / "source.mp4", root / "proxy.mp4"
            for src, dst in ((high, source), (low, proxy)):
                subprocess.run([
                    FFMPEG_BIN, "-v", "error", "-display_rotation:v:0", "-90", "-i", str(src), "-c", "copy", str(dst),
                ], check=True, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)

            asset = add_local_asset_to_project(proj, source)
            meta = probe_asset_extended(proj.id, asset)
            meta.start_pts = 150
            meta.time_base = "1/90000"
            with mock.patch.object(scene_detect, "resolve_analysis_source", return_value=str(proxy)):
                segs = scene_detect.detect_scenes_for_asset(proj.id, asset, meta=meta)
            self.assertEqual(segs[0].start_pts, 150)
            self.assertEqual(segs[-1].end_pts, 150 + 144 * 90000)
            self.assertEqual(segs[-1].source_start, 130.5)
            self.assertTrue(all(1.2 <= s.source_end - s.source_start <= 25 for s in segs))
            for a, b in zip(segs, segs[1:]):
                self.assertEqual(a.end_pts, b.start_pts)
                self.assertEqual(a.source_end_us, b.source_start_us)

            with mock.patch.object(keyframe, "resolve_analysis_source", return_value=str(proxy)), \
                    mock.patch.object(keyframe, "_extract_video_frame_pil", side_effect=AssertionError("slow path")):
                status = keyframe.extract_adaptive_keyframes(proj.id, asset, segs)
            for seg in segs:
                frames = status[seg.segment_id]
                self.assertLessEqual(len(frames), 8)
                self.assertLess(frames[0].timestamp - seg.source_start, 2.25)
                self.assertLess(seg.source_end - frames[-1].timestamp, 2.25)
                for frame in frames:
                    self.assertGreaterEqual(frame.timestamp_us, seg.source_start_us)
                    self.assertLess(frame.timestamp_us, seg.source_end_us)
                    self.assertEqual(frame.timestamp_us % 250000, 0)
                    with Image.open(frame.image_path) as im:
                        self.assertEqual(im.size, (48, 80))
                        r, _, b = im.getpixel((24, 40))
                        self.assertEqual(b > r, seg.source_start >= 130.5)
            with self.assertRaises(TaskCancelledError):
                keyframe.extract_adaptive_keyframes(proj.id, asset, segs, cancel_check=lambda: True)

    def test_invalid_proxy_cannot_silently_remove_later_shots(self):
        with tempfile.TemporaryDirectory() as tmp, isolated_project("LongProxyRetry") as (proj, _, _):
            red = np.full((48, 80, 3), [224, 22, 24], dtype=np.uint8)
            blue = np.full_like(red, [24, 22, 224])
            path = _encode_rgb_frames_to_mp4([red] * 24 + [blue] * 24, Path(tmp) / "src.mp4", fps=4)
            asset = add_local_asset_to_project(proj, path)
            with mock.patch.object(scene_detect, "resolve_analysis_source", return_value=str(path) + ".missing"), \
                    mock.patch.object(scene_detect, "_try_pyscenedetect_cuts", return_value=None):
                segs = scene_detect.detect_scenes_for_asset(proj.id, asset)
            self.assertEqual([s.source_start for s in segs], [0.0, 6.0])
            with mock.patch.object(keyframe, "resolve_analysis_source", return_value=str(path) + ".missing"):
                frames = keyframe.extract_adaptive_keyframes(proj.id, asset, segs)
            self.assertTrue(all(frames[seg.segment_id] for seg in segs))


if __name__ == "__main__":
    unittest.main()
