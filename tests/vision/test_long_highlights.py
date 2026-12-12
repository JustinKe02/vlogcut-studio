"""CPU-only tests for timeline highlights and PTS-based visual search."""
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from tests.helpers import FFMPEG_BIN, ensure_backend_on_path

ensure_backend_on_path()

from inspection_schemas import FrameAnalysis, SceneSegment
from media.segment_store import SegmentStore
from models import MediaAsset, ProjectState, SubtitleSegment, TimelineClip
from services import vision_ai as vision


def video(path, source, *options):
    subprocess.run(
        [FFMPEG_BIN, "-v", "error", "-f", "lavfi", "-i", source, "-an",
         "-c:v", "libx264", "-preset", "ultrafast", "-g", "4", *options, str(path)],
        check=True, timeout=20,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )


def asset(path, duration, **kwargs):
    return MediaAsset(id=path.stem, name=path.name, source_path=str(path), duration=duration, **kwargs)


class TestLongHighlights(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = ProjectState(id="test", name="test", created_at="", updated_at="")
        self.enterContext(patch.object(vision, "project_dir", return_value=self.root))
        self.enterContext(patch("media.segment_store.project_dir", return_value=self.root))
        self.enterContext(patch.object(vision, "_load_cn_clip"))
        self.encoder = self.enterContext(patch.object(vision, "LocalChineseClipVisionProvider")).return_value
        self.encoder.encode_text.return_value = np.array([1, 0], np.float32)
        self.encoder.encode_images.side_effect = lambda images: np.array(
            [[im.getpixel((0, 0))[0] / 255, 0] for im in images], np.float32)
        self.addCleanup(vision._measure_window.cache_clear)

    def segment(self, start, end, **kwargs):
        return SceneSegment(
            segment_id=f"seg_{start}", asset_id=self.project.assets[0].id, project_id=self.project.id,
            source_start=start, source_end=end, source_start_us=round(start * 1e6), source_end_us=round(end * 1e6),
            **kwargs,
        )

    def test_sparse_scan_then_refine_several_late_highlights(self):
        path = self.root / "long.mp4"
        video(path, "testsrc2=s=96x54:r=2:d=1200,"
              "drawbox=color=black:t=fill:enable='not(between(t,251,264)+between(t,690,705)+between(t,1186,1200))'")
        self.project.assets = [asset(path, 1200)]
        with patch.object(vision, "_sample_frames", wraps=vision._sample_frames) as sample:
            picks = vision.analyze_highlight_shots(self.project, max_shots=3)["highlights"]
            self.assertLessEqual(sample.call_count, 7)
            self.assertLessEqual(sample.call_args_list[0].args[3], 180)
            for call in sample.call_args_list[1:]:
                self.assertLessEqual(call.args[2] - call.args[1], 12)
            sample.reset_mock()
            self.assertEqual(picks, vision.analyze_highlight_shots(self.project, max_shots=3)["highlights"])
            sample.assert_not_called()
        self.assertEqual(len(picks), 3)
        for pick, (lo, hi) in zip(sorted(picks, key=lambda p: p["source_start"]),
                                  [(251, 265), (690, 706), (1186, 1200)]):
            self.assertGreaterEqual(pick["source_start"], lo - 0.5)
            self.assertLessEqual(pick["source_end"], hi)
            self.assertAlmostEqual(pick["source_end"] - pick["source_start"], 4)

    def test_speech_and_tag_changes_rescore_cached_frames_without_overlap(self):
        path = self.root / "plain.mp4"
        video(path, "color=s=64x36:r=3:d=15")
        source = asset(path, 15)
        self.project.assets = [source]
        original = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        source.tag = "highlight"
        self.project.subtitles = [SubtitleSegment(id="s", asset_id=source.id, source_start=13,
                                                  source_end=14, text="台词")]
        picks = vision.analyze_highlight_shots(self.project, clip_len_sec=3.5)["highlights"]
        self.assertGreater(picks[0]["score"], original["score"])
        self.assertIn("口播", picks[0]["reason"])
        self.assertIn("高光", picks[0]["reason"])
        self.assertGreater(picks[0]["source_end"], 13)
        by_time = sorted(picks, key=lambda p: p["source_start"])
        for left, right in zip(by_time, by_time[1:]):
            self.assertLessEqual(left["source_end"], right["source_start"])
        source.tag = "reject"
        self.assertEqual(vision.analyze_highlight_shots(self.project)["highlights"], [])
        self.assertFalse((self.root / "inspection.db").exists())

    def test_inspection_rescores_cached_pixels_and_respects_keep_reject_and_trim(self):
        path = self.root / "ride.mp4"
        video(path, "testsrc2=s=96x54:r=2:d=1200")
        self.project.assets = [asset(path, 1200)]
        store = SegmentStore(self.project.id)
        keep = self.segment(422, 424, summary="手机屏幕亮起", review_status="KEEP",
                            trim_start_us=422250000, trim_end_us=423750000)
        store.upsert_segments([self.segment(0, 422, review_status="REJECT"), keep,
                               self.segment(424, 1200, review_status="REJECT")])
        picks = vision.analyze_highlight_shots(self.project)["highlights"]
        self.assertEqual(len(picks), 1)
        self.assertEqual((picks[0]["source_start"], picks[0]["source_end"]), (422.25, 423.75))
        self.assertIn("已标保留", picks[0]["reason"])
        self.assertIn("复核", picks[0]["reason"])
        keep.review_status = "REJECT"
        store.upsert_segment(keep)
        with patch.object(vision, "_sample_frames", side_effect=AssertionError("unexpected decode")):
            self.assertEqual(vision.analyze_highlight_shots(self.project)["highlights"], [])

    def test_semantic_diversity_and_screen_penalty_at_both_scan_stages(self):
        path = self.root / "travel.mp4"
        video(path, "testsrc2=s=96x54:r=2:d=240")
        self.project.assets = [asset(path, 240)]
        store = SegmentStore(self.project.id)
        data = self.segment(0, 62, summary="视频通话，屏幕上出现收件人信息")
        store.upsert_segments([
            data, self.segment(62, 90, summary="重复翻找包裹", scene_type="快递站"),
            self.segment(90, 120, scene_type="海边", actions=["互动"]),
            self.segment(120, 160, scene_type="山林", summary="林间出现阳光"),
            self.segment(160, 195, tags=["手机"], actions=["查看手机"]),
            self.segment(195, 240, scene_type="餐厅", actions=["吃饭"]),
        ])
        picks = vision.analyze_highlight_shots(self.project, max_shots=3)["highlights"]
        self.assertEqual({p["reason"].split(" · ")[0] for p in picks}, {"餐厅", "山林", "海边"})
        self.assertTrue(all(p["source_start"] >= 90 and
                            (p["source_end"] <= 160 or p["source_start"] >= 195) for p in picks))
        data.review_status = "KEEP"
        store.upsert_segment(data)
        pick = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        self.assertIn("已标保留", pick["reason"])
        self.assertLessEqual(pick["source_end"], 62)

    def test_frame_level_sensitive_cue_and_changed_description(self):
        path = self.root / "walk.mp4"
        video(path, "color=c=yellow:s=64x36:r=3:d=12")
        self.project.assets = [asset(path, 12)]
        store = SegmentStore(self.project.id)
        start = self.segment(0, 6, summary="进入室内")
        end = self.segment(6, 12, summary="室内")
        store.upsert_segments([start, end])
        first = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        self.assertEqual(first["source_start"], 0)
        store.replace_frames_for_segment(start.segment_id, [
            FrameAnalysis(frame_id="f1", segment_id=start.segment_id, asset_id="walk",
                          timestamp_us=3000000, timestamp=3, objects=["手机"], image_path=""),
        ])
        second = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        self.assertGreaterEqual(second["source_start"], 4.5)
        store.replace_frames_for_segment(start.segment_id, [])
        start.summary = "手持快递单，上面能看到个人信息"
        store.upsert_segment(start)
        third = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        self.assertGreaterEqual(third["source_start"], 6)

    def test_persistent_lit_panel_can_outweigh_wrong_summary(self):
        path = self.root / "display.mp4"
        video(path, "color=c=black:s=240x136:r=5:d=16,"
              "drawbox=x=50:y=20:w=48:h=92:color=white:t=fill:enable='lt(t,8)'")
        self.project.assets = [asset(path, 16)]
        SegmentStore(self.project.id).upsert_segment(self.segment(0, 16, summary="一人骑行，前方有车辆"))
        result = vision.analyze_highlight_shots(self.project, max_shots=1)
        self.assertGreaterEqual(result["highlights"][0]["source_start"], 8.0)

    def test_transition_description_retains_specific_setting(self):
        path = self.root / "city.mp4"
        video(path, "color=c=blue:s=64x36:r=2:d=30")
        self.project.assets = [asset(path, 30)]
        SegmentStore(self.project.id).upsert_segments([
            self.segment(0, 15, scene_type="道路", actions=["骑行"]),
            self.segment(15, 30, scene_type="道路", actions=["骑行"], summary="从隧道中驶出进入城市道路"),
        ])
        result = vision.analyze_highlight_shots(self.project, max_shots=1)["highlights"][0]
        self.assertIn("隧道", result["reason"])
        self.assertIn("场景变化", result["reason"])

    def test_short_clips_photos_and_source_changes(self):
        short = self.root / "short.mp4"
        video(short, "color=c=blue:s=64x36:r=10:d=0.3")
        photo = self.root / "photo.png"
        Image.new("RGB", (64, 36), "red").save(photo)
        self.project.assets = [asset(short, 0.3), asset(photo, 5, media_type="image")]
        picks = vision.analyze_highlight_shots(self.project)["highlights"]
        self.assertEqual({p["asset_id"]: p["source_end"] for p in picks}, {"short": 0.3, "photo": 4})
        info = vision.index_project_visuals(self.project)
        self.assertEqual(info, {"indexed_frames": 3, "asset_count": 2})  # first + last video frame, one photo
        self.encoder.encode_images.reset_mock()
        self.assertEqual(vision.index_project_visuals(self.project), info)
        self.encoder.encode_images.assert_not_called()
        Image.new("RGB", (120, 120), "green").save(photo)
        stale = vision.search_project_visuals(self.project, "景色")
        self.assertEqual([r["asset_id"] for r in stale["hits"]], ["short"])
        vision.index_project_visuals(self.project)
        self.encoder.encode_images.assert_called_once()
        self.project.assets = []
        self.assertEqual(vision.search_project_visuals(self.project, "景色"), {"hits": [], "indexed": False})

    def test_broken_preview_falls_back_to_original_and_spreads_equally_good_windows(self):
        path = self.root / "plain.mp4"
        video(path, "color=c=blue:s=64x36:r=2:d=121")
        preview = self.root / "plain.LRF"
        preview.write_bytes(b"broken preview")
        self.project.assets = [asset(path, 121)]
        with patch.object(vision, "resolve_analysis_source", return_value=str(preview)):
            picks = vision.analyze_highlight_shots(self.project, max_shots=3)["highlights"]
            self.assertEqual(len(picks), 3)
            early, middle, late = sorted(p["source_start"] for p in picks)
            self.assertLess(early, 10)
            self.assertTrue(45 <= middle <= 75)
            self.assertGreater(late, 110)
            self.assertEqual(vision.index_project_visuals(self.project)["asset_count"], 1)

    def test_index_retains_real_frame_pts_and_speed_adjusted_timeline_offset(self):
        path = self.root / "last.mp4"
        video(path, "color=s=64x36:r=5:d=3.6,drawbox=color=red:t=fill:enable='gte(t,3.4)'",
              "-output_ts_offset", "8")
        self.project.assets = [asset(path, 3.6)]
        self.project.clips = [
            TimelineClip(id="before", asset_id="last", source_start=0, source_end=3.4, timeline_start=0),
            TimelineClip(id="after", asset_id="last", source_start=3.4, source_end=3.6, timeline_start=20, speed=2),
        ]
        vision.index_project_visuals(self.project)
        result = vision.search_project_visuals(self.project, "红色")
        self.assertTrue(result["indexed"])
        hit = result["hits"][0]
        self.assertGreater(hit["score"], 0.9)
        self.assertAlmostEqual(hit["source_time"], 3.4)
        self.assertAlmostEqual(hit["timeline_time"], 20)
        self.project.clips[1].source_start = 3.0
        hit = vision.search_project_visuals(self.project, "红色")["hits"][0]
        self.assertAlmostEqual(hit["timeline_time"], 20.2)

    def test_index_budget_tail_coverage_and_cancelled_rebuild(self):
        path = self.root / "long.mp4"
        video(path, "color=s=64x36:r=1:d=1800,drawbox=color=red:t=fill:enable='gte(t,1799)'")
        self.project.assets = [asset(path, 1800)]
        result = vision.index_project_visuals(self.project)
        self.assertLessEqual(result["indexed_frames"], 256)
        self.assertGreater(result["indexed_frames"], 100)
        self.assertTrue(all(len(c.args[0]) <= 16 for c in self.encoder.encode_images.call_args_list))
        self.assertEqual(vision.search_project_visuals(self.project, "红色")["hits"][0]["source_time"], 1799)
        meta = self.root / "visual_index_meta.json"
        before = meta.read_bytes()
        self.project.assets.append(asset(path.with_name("extra.mp4"), 60))
        self.project.assets[-1].source_path = str(path)
        with self.assertRaisesRegex(RuntimeError, "取消"):
            vision.index_project_visuals(self.project, cancel_check=iter([False, False, False, True]).__next__)
        self.assertEqual(meta.read_bytes(), before)
        meta.write_text(json.dumps([]))
        self.project.subtitles = [SubtitleSegment(id="s", asset_id="long", source_start=13,
                                                  source_end=14, text="台词")]
        hit = vision.search_project_visuals(self.project, "台词")
        self.assertFalse(hit["indexed"])
        self.assertEqual(hit["hits"][0]["source_time"], 13)


if __name__ == "__main__":
    unittest.main()
