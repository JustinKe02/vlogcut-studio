"""Exercise the API, saved edit and command history together, without a GPU."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tests.helpers import isolated_project
from fastapi import FastAPI
from fastapi.testclient import TestClient

from inspection_schemas import EditPlan, GenerateEditPlanRequest, SceneSegment
from media.segment_store import SegmentStore
from models import MediaAsset, SubtitleSegment, TimelineMarker, TimelineSequence
from planning.edit_plan_schema import validate_edit_plan
from planning.timeline_planner import generate_edit_plan
from routers.commands import router
from services.storage import load_project, save_project


class TestStoryWorkflow(unittest.TestCase):
    def setUp(self):
        ctx = isolated_project("QA_StoryWorkflow", "9:16")
        self.project, path, _ = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        p = self.project
        self.url = f"/api/projects/{p.id}"
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        for name, width, height in [("h", 1920, 1080), ("v", 900, 1200)]:
            source = path / "media" / f"{name}.mp4"
            source.touch()
            p.assets.append(MediaAsset(id=name, name=name, source_path=str(source),
                                       duration=180, width=width, height=height))
        p.markers = [TimelineMarker(id="old", time=8, label="保留这条标记")]
        p.track_muted = {"V1": True}
        p.track_hidden = {"T2": True}
        p.track_locks = {"V1": True}
        p.subtitles = [
            SubtitleSegment(id="late", text="我们一起迎接，春天", source_start=20, source_end=23, asset_id="h"),
            SubtitleSegment(id="hidden", text="隐藏的一句", source_start=20, source_end=22, asset_id="h", track_index=1),
            SubtitleSegment(id="standalone", text="旧字幕", timeline_start=1, timeline_end=3),
        ]
        save_project(p)
        self.before = p.snapshot_sequence()
        self.segs = []
        for i, content in enumerate(["林荫道骑行", "穿过隧道", "夜间骑行", "手机和快递", "夜间骑行", "穿过隧道"]):
            self.segs.append(SceneSegment(
                segment_id=str(i), project_id=p.id, asset_id="v" if i==4 else "h",
                source_start=i*25, source_end=(i+1)*25,
                source_start_us=i*25_000_000, source_end_us=(i+1)*25_000_000,
                summary=content, caption_key="test", review_status="REJECT" if i==5 else "UNREVIEWED",
            ))
        self.store = SegmentStore(p.id)
        self.store.upsert_segments(self.segs)

    def plan(self, **kwargs):
        params = dict(story_mode=True, target_aspect="16:9", target_duration_sec=12)
        params.update(kwargs)
        response = self.client.post(self.url + "/planning/edit-plan", json=params)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["edit_plan"]

    def command(self, plan=None, expect=200, dry=False, **payload):
        if plan is not None:
            payload["edit_plan"] = plan
        result = self.client.post(self.url + "/commands", json={
            "type": "APPLY_EDIT_PLAN" if plan else "UNDO", "payload": payload, "dry_run": dry,
        })
        self.assertEqual(result.status_code, expect, result.text)
        return result.json()

    @patch("planning.story_subtitles._read_audio", return_value=bytes(32000))
    @patch("planning.story_subtitles._speech", return_value=[{"start": 8000, "end": 32000}])
    @patch("planning.story_subtitles._get_whisper_model")
    def test_transcribe_only_selected_ranges_and_apply(self, model, speech, read):
        word = SimpleNamespace(start=.1, end=1.1, word="准备下班", probability=.9)
        answer = SimpleNamespace(words=[word], no_speech_prob=.01, avg_logprob=-.1,
                                 text=word.word, compression_ratio=1.2)
        model.return_value.transcribe.return_value = ([answer], None)
        plan = self.plan(auto_subtitles=True, transition_style="cut_only")
        self.assertEqual(read.call_count, len(plan["clips"]))
        model.assert_called_once_with("small", local_only=True)
        for clip in plan["clips"]:
            sub, = clip["generated_subtitles"]
            self.assertEqual(sub["asset_id"], clip["asset_id"])
            self.assertAlmostEqual(sub["source_start"], clip["source_start"] + .6, places=3)
            self.assertIn(sub["id"], plan["subtitle_references"])
        self.command(plan, dry=True)
        self.assertEqual(load_project(self.project.id).snapshot_sequence(), self.before)
        sub["timeline_start"] = 0
        self.command(plan, expect=400)
        sub["timeline_start"] = None
        self.command(plan)
        saved = load_project(self.project.id)
        from services.storage import map_subtitles_to_timeline
        generated = [s for s in map_subtitles_to_timeline(saved) if s["text"] == word.word]
        self.assertEqual(len(generated), len(plan["clips"]))
        self.assertAlmostEqual(generated[0]["start"], .6, places=3)
        self.assertEqual(saved.for_sequence(self.before.id).snapshot_sequence(), self.before)

    @patch("planning.story_subtitles._read_audio", return_value=bytes(32000))
    @patch("planning.story_subtitles._speech", return_value=[{"start": 0, "end": 32000}])
    @patch("planning.story_subtitles._get_whisper_model", side_effect=RuntimeError("offline"))
    def test_subtitle_cache_unavailable_keeps_plan(self, model, speech, read):
        self.plan(auto_subtitles=False)
        read.assert_not_called()
        plan = self.plan(auto_subtitles=True)
        self.assertTrue(any("Faster-Whisper" in w for w in plan["warnings"]))
        self.assertTrue(all(not c["generated_subtitles"] for c in plan["clips"]))
        self.command(plan)

    def test_auto_subtitle_preserves_manual_dialogue(self):
        plan = self.plan(story_brief="台词提到“迎接春天”", auto_subtitles=True)
        self.assertIn("late", plan["subtitle_references"])
        self.command(plan)
        self.assertEqual([s.id for s in load_project(self.project.id).subtitles], ["late"])

    def test_intent_order_and_dry_run_to_new_sequence(self):
        result = self.client.post(self.url+"/agent/parse-intent", json={
            "instruction": "帮我粗剪12秒横版日常vlog，先夜骑，再穿过隧道，最后林荫道，避开手机和快递"
        }).json()
        self.assertFalse(result["executed"])
        plan = result["edit_plan"]
        self.assertEqual(plan["selected_segments"], ["2", "1", "0"])
        self.assertAlmostEqual(12, plan["estimated_duration_sec"], places=2)
        self.assertTrue(plan["clips"][0]["thumbnail_url"].startswith(self.url))
        self.command(plan, expect=400, create_new_sequence=False)
        self.command(plan, dry=True)
        self.assertEqual(load_project(self.project.id).revision, self.project.revision)
        self.command(plan)
        result = load_project(self.project.id)
        self.assertEqual(result.aspect_ratio, "16:9")
        self.assertEqual(result.markers, [])
        self.assertFalse(result.track_muted or result.track_locks)
        self.assertEqual(result.for_sequence(self.before.id).snapshot_sequence(), self.before)
        for actual, preview in zip(result.clips, plan["clips"]):
            self.assertEqual(actual.transform.fit_mode, "cover")
            self.assertAlmostEqual(actual.timeline_start, preview["timeline_start"], places=3)
        self.command()
        self.assertEqual(load_project(result.id).snapshot_sequence(), self.before)

    def test_dialogue_cut_contains_the_line_and_no_hidden_or_timeline_subs(self):
        plan = self.plan(story_brief="台词提到“迎接春天”", refine_moments=True)
        self.assertEqual(plan["selected_segments"], ["0"])
        self.assertEqual(plan["subtitle_references"], ["late"])
        clip = plan["clips"][0]
        self.assertLessEqual(clip["source_start"], 20)
        self.assertGreaterEqual(clip["source_end"], 23)
        self.command(plan)
        self.assertEqual([s.id for s in load_project(self.project.id).subtitles], ["late"])

    def test_quoted_words_never_invoke_undo_or_change_duration(self):
        phrase = "撤销刚才的60秒横版剪辑"
        self.project.subtitles[0].text = phrase
        save_project(self.project)
        result = self.client.post(self.url+"/agent/parse-intent", json={
            "instruction": f"粗剪台词提到“{phrase}”，12秒"
        }).json()
        self.assertEqual(result["intent"], "plan_rough_cut")
        self.assertEqual(result["edit_plan"]["target_duration_sec"], 12)
        self.assertEqual(result["edit_plan"]["selected_segments"], ["0"])
        self.assertEqual(result["edit_plan"]["project_settings"]["target_aspect"], "auto")

    def test_trim_blocks_a_line_and_is_not_silently_moved(self):
        s = self.segs[0]
        s.trim_start, s.trim_end = 1, 16
        s.review_status = "KEEP"
        s.transcript_snippet = "迎接春天"
        self.store.upsert_segment(s)
        self.assertFalse(self.plan(story_brief="台词提到“迎接春天”")["clips"])
        with patch("planning.moment_picker.pick_moment", side_effect=AssertionError):
            c = self.plan(only_reviewed_keep=True, refine_moments=True)["clips"][0]
        self.assertEqual((c["source_start"], c["source_end"]), (1, 16))

    def test_edited_plan_rechecks_audit_and_geometry(self):
        plan = self.plan()
        self.assertEqual(plan["selected_segments"], ["0", "1", "2", "3"])
        changed = EditPlan.model_validate(plan)
        changed.clips[-1].timeline_start += 10
        changed.clips[-1].timeline_end += 10
        self.command(changed.model_dump(), expect=400)
        s = self.segs[0]
        s.trim_end = 3
        self.store.upsert_segment(s)
        self.command(plan, expect=400)
        fresh = self.plan()
        save_project(load_project(self.project.id))
        self.command(fresh, expect=400)

    def test_undo_keeps_later_versions_and_refuses_modified_target(self):
        self.command(self.plan())
        p = load_project(self.project.id)
        p.sequences.append(TimelineSequence(id="newer", name="新建的时间线"))
        save_project(p)
        self.command()
        p = load_project(p.id)
        self.assertIn("newer", [s.id for s in p.sequences])
        self.command(self.plan())
        p = load_project(p.id)
        p.markers.append(TimelineMarker(id="user", time=2))
        save_project(p)
        self.command(expect=400)
        self.assertEqual(load_project(p.id).markers[0].id, "user")

    def test_unknown_or_other_project_has_no_fallback(self):
        self.assertFalse(self.plan(story_brief="只要海边")["clips"])
        self.assertFalse(self.plan(story_brief="只要手机", avoid_sensitive=True)["clips"])
        self.assertEqual(self.plan(story_brief="只要手机")["selected_segments"], ["3"])
        one = self.segs[0]
        plan = self.plan(story_brief="只要林荫道")
        one.project_id = "foreign"
        req = GenerateEditPlanRequest(story_mode=True)
        self.assertFalse(generate_edit_plan(self.project, [one], req).clips)
        self.assertTrue(validate_edit_plan(EditPlan.model_validate(plan), self.project, self.segs))

    def test_image_uses_user_in_out_even_below_pacing_floor(self):
        seg = self.segs[0]
        seg.media_type = self.project.assets[0].media_type = "image"
        seg.trim_start, seg.trim_end = 1, 1.6
        plan = generate_edit_plan(self.project, [seg], GenerateEditPlanRequest(story_mode=True))
        self.assertEqual((plan.clips[0].source_start, plan.clips[0].source_end), (1, 1.6))

    def test_regular_plan_still_uses_legacy_path(self):
        plan = self.plan(story_mode=False, target_aspect="auto")
        self.assertFalse(plan["project_settings"].get("story_mode"))
        self.assertTrue(plan["clips"])

    def test_content_duration_is_independent_of_previous_slider_value(self):
        a = self.plan(duration_mode="content", target_duration_sec=10)
        b = self.plan(duration_mode="content", target_duration_sec=900)
        self.assertEqual(a["clips"], b["clips"])
        self.assertGreater(a["estimated_duration_sec"], 10)
        self.assertLess(a["estimated_duration_sec"], 60)
        self.assertNotIn("短于目标", str(a["warnings"]))
        self.assertIn("3", a["selected_segments"])
        self.assertNotIn("5", a["selected_segments"])

    def test_content_limit_never_truncates_manual_ranges(self):
        self.project.assets[0].duration = 2000
        segments = [self.segs[0].model_copy(update={
            "segment_id": f"locked{i}", "source_start": i*300, "source_end": i*300+260,
            "source_start_us": i*300_000_000, "source_end_us": i*300_000_000+260_000_000,
            "trim_start": i*300, "trim_end": i*300+260, "review_status": "KEEP"
        }) for i in range(5)]
        req = GenerateEditPlanRequest(story_mode=True, transition_style="cut_only", music_id="none")
        plan = generate_edit_plan(self.project, segments, req)
        self.assertEqual(plan.estimated_duration_sec, 780)
        self.assertIn("15 分钟", str(plan.warnings))
        self.assertNotIn("music", plan.project_settings)

    def test_music_application_uses_library_and_new_duration(self):
        tracks = [dict(id=i*64, name=i, duration=d, bpm=bpm, audio_url="/music/"+i, file_path=i+".wav")
                  for i,d,bpm in [("a", 8, 84), ("b", 30, 90)]]
        with patch("routers.music.list_music", return_value=tracks):
            plan = self.plan(duration_mode="content")
        self.assertEqual(plan["project_settings"]["music"]["id"], "b"*64)
        plan["project_settings"]["music"]["file_path"] = "unreviewed.wav"
        with patch("routers.music._read", return_value=None):
            self.command(plan, expect=400)
        with patch("routers.music._read", return_value=tracks[1]):
            self.command(plan)
        bed = load_project(self.project.id).bgm_clips[0]
        self.assertTrue(bed.ducking_enabled)
        self.assertEqual(bed.file_path, "b.wav")
        self.assertAlmostEqual(bed.source_end, plan["estimated_duration_sec"], places=2)
        self.command()
        self.assertFalse(load_project(self.project.id).bgm_clips)

    def test_action_override_and_lut_retention(self):
        from planning.story_finish import ACTION_LUT, clip_color
        from models import TimelineClip, ColorSettings
        from services.media import _detect_device_and_log
        from pathlib import Path
        a = self.project.assets[0]
        a.device_type, a.device_label = _detect_device_and_log(
            Path("DJI_0001.mp4"), {"encoder":"DJI OsmoAction5 Pro"}, {}, 10)
        a.bit_depth = 10
        self.project.clips = [TimelineClip(id="graded", asset_id=a.id, source_start=3, source_end=8,
            color=ColorSettings(lut_id="existing.cube", lut_intensity=0.42))]
        with patch("planning.story_finish.official_lut_available", return_value=True):
            self.assertEqual(clip_color(self.project, a, 3, 7, True).lut_id, ACTION_LUT)
            a.bit_depth = 8
            self.assertEqual(clip_color(self.project, a, 3, 7, True).lut_intensity, 0.35)
            self.assertEqual(clip_color(self.project, a, 3, 7, False).lut_intensity, 0.42)
            self.assertEqual(clip_color(self.project, a, 3, 7, False).lut_id, "existing.cube")
            a.device_label = "DJI Pocket 3"
            self.assertIsNone(clip_color(self.project, a, 10, 15, True).lut_id)
