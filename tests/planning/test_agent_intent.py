"""Natural-language controls must not leak into visual topics or quoted speech."""
import unittest
from unittest.mock import patch

from tests.helpers import isolated_project
from agent.runtime import _parse_target_duration_sec, handle_natural_intent
from inspection_schemas import AgentNaturalIntentRequest, SceneSegment
from media.segment_store import SegmentStore
from models import MediaAsset, SubtitleSegment
from services.storage import load_project, save_project


class TestRoughCutIntent(unittest.TestCase):
    def setUp(self):
        context = isolated_project("QA_AgentIntent", "16:9")
        self.project, directory, _ = context.__enter__()
        self.addCleanup(context.__exit__, None, None, None)
        project = self.project
        for key, width, height in [("wide", 1920, 1080), ("portrait", 1080, 1920)]:
            source = directory / "media" / (key + ".mp4")
            source.touch()
            project.assets.append(MediaAsset(id=key, name=key, source_path=str(source),
                                             duration=90, width=width, height=height))
        self.dialogue = "一分半，竖版，撤销，不要字幕和配乐"
        project.subtitles = [SubtitleSegment(id="spoken", text=self.dialogue, source_start=2,
                                            source_end=5, asset_id="wide")]
        save_project(project)
        scenes = [
            ("海边", "KEEP"), ("沙滩", "UNREVIEWED"), ("森林日落", "KEEP"),
            ("海边", "REJECT"), ("海边", "MAYBE"), ("森林", "UNREVIEWED"),
        ]
        SegmentStore(project.id).upsert_segments([
            SceneSegment(
                segment_id=str(i), project_id=project.id, asset_id="portrait" if i == 5 else "wide",
                source_start=i*12, source_end=(i+1)*12,
                source_start_us=i*12_000_000, source_end_us=(i+1)*12_000_000,
                summary=label, scene_type=label, caption_key="test", review_status=status,
            )
            for i, (label, status) in enumerate(scenes)
        ])
        # Real planning and command previews, without audio models or a personal music library.
        for target in ("planning.story_subtitles.caption_shots", "routers.music.list_music"):
            stub = patch(target, return_value=[])
            stub.start()
            self.addCleanup(stub.stop)

    def preview(self, instruction):
        result = handle_natural_intent(self.project.id, AgentNaturalIntentRequest(instruction=instruction))
        self.assertEqual(result["intent"], "plan_rough_cut")
        self.assertFalse(result["executed"])
        self.assertEqual(load_project(self.project.id).revision, self.project.revision)
        self.assertFalse(any("预演校验" in note for note in result["warnings"]), result["warnings"])
        return result["edit_plan"]

    def test_scene_and_duration_placement(self):
        for instruction, selected in (
            ("只用海边镜头，生成30秒的旅行粗剪", {"0", "1"}),
            ("只用海边镜头，生成旅行粗剪，时长30秒", {"0", "1"}),
            ("只用森林镜头，生成旅行粗剪，时长30秒", {"2", "5"}),
            ("做一条只用海边镜头的三十秒旅行vlog", {"0", "1"}),
        ):
            with self.subTest(instruction=instruction):
                plan = self.preview(instruction)
                self.assertEqual(plan["target_duration_sec"], 30)
                self.assertEqual(set(plan["selected_segments"]), selected)
                self.assertTrue(any("目标时长" in warning for warning in plan["warnings"]))

    def test_chinese_lengths_are_targets_and_not_scene_names(self):
        for length, seconds in (
            ("半分钟", 30), ("一分半", 90), ("一分三十秒", 90), ("两分钟", 120),
            ("1分20秒", 80), ("一分零五秒", 65), ("九十秒", 90), ("1.5 min", 90),
            ("45s", 45), ("一百二十秒", 120), ("一分钟半", 90), ("1分30", 90),
        ):
            with self.subTest(length=length):
                plan = self.preview(f"帮我剪成{length}，只用海边")
                self.assertEqual(plan["target_duration_sec"], seconds)
                self.assertEqual(plan["project_settings"]["duration_mode"], "target")
                self.assertEqual(plan["project_settings"]["story_brief"], "只用海边")

    def test_review_stays_in_force_even_with_a_matching_scene(self):
        plan = self.preview("只用已保留的海边镜头，生成30秒的旅行粗剪")
        self.assertEqual(plan["selected_segments"], ["0"])
        plan = self.preview("只用海边镜头，含待定，粗剪30秒")
        self.assertEqual(set(plan["selected_segments"]), {"0", "1", "4"})
        plan = self.preview("先海边，再森林，避开日落，剪成1分20秒")
        self.assertEqual(plan["selected_segments"][-1], "5")
        self.assertEqual(set(plan["selected_segments"]), {"0", "1", "5"})

    def test_unavailable_theme_never_executes_a_substitute(self):
        req = AgentNaturalIntentRequest(instruction="只用鲸鱼镜头，生成旅行粗剪，时长半分钟", auto_confirm=True)
        result = handle_natural_intent(self.project.id, req)
        self.assertFalse(result["executed"])
        self.assertEqual(result["proposed_commands"], [])
        self.assertEqual(result["matched_segments"], [])
        self.assertTrue(any("鲸鱼" in warning for warning in result["warnings"]))
        self.assertEqual(load_project(self.project.id).revision, self.project.revision)

    def test_pinned_window_over_a_hard_limit_is_preview_only(self):
        store = SegmentStore(self.project.id)
        shot = store.get_segment("0")
        shot.trim_start, shot.trim_end = 0.5, 11.5
        store.upsert_segment(shot)
        req = AgentNaturalIntentRequest(instruction="只用已保留的海边镜头，粗剪不超过十秒", auto_confirm=True)
        result = handle_natural_intent(self.project.id, req)
        self.assertEqual(result["edit_plan"]["estimated_duration_sec"], 11)
        self.assertFalse(result["executed"])
        self.assertEqual(result["proposed_commands"], [])
        self.assertTrue(any("上限" in warning for warning in result["warnings"]))
        self.assertEqual(load_project(self.project.id).revision, self.project.revision)

    def test_dialogue_is_not_an_edit_instruction(self):
        plan = self.preview(f"粗剪台词提到“{self.dialogue}”，12秒")
        self.assertEqual(plan["target_duration_sec"], 12)
        self.assertEqual(plan["project_settings"]["target_aspect"], "auto")
        self.assertIn(self.dialogue, plan["project_settings"]["story_brief"])
        self.assertEqual(plan["selected_segments"], ["0"])

    def test_ratio_alone_is_not_a_target_and_a_requested_limit_is_not_ignored(self):
        self.assertEqual(_parse_target_duration_sec("16:9横版，30fps", default=17), 17)
        self.assertEqual(_parse_target_duration_sec("生成一分镜故事vlog", default=17), 17)
        plan = self.preview("只用森林，生成9:16旅行粗剪")
        self.assertEqual(plan["project_settings"]["duration_mode"], "content")
        self.assertEqual(plan["selected_segments"], ["5"])
        plan = self.preview("只用森林，生成16:9旅行粗剪，不超过半分钟")
        self.assertEqual(plan["project_settings"]["duration_mode"], "target")
        self.assertEqual(plan["target_duration_sec"], 30)
        self.assertEqual(plan["selected_segments"], ["2"])
        plan = self.preview("剪成竖版 9:16 半分钟，只用森林")
        self.assertEqual(plan["target_duration_sec"], 30)
        self.assertEqual(plan["selected_segments"], ["5"])
