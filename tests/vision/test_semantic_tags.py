"""Regression cases for the offline tagger, independent of model downloads and GPU availability."""
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

from inspection_schemas import SceneSegment
from providers.local_provider import LocalChineseClipVisionProvider, _classify_frame
from vision.scene_tagger import analyze_and_tag_segments, build_segment_summary


def frame():
    image = Image.new("RGB", (120, 180), "skyblue")
    image.paste("darkgreen", (0, 90, 120, 180))
    return image


def segment(**kwargs):
    return SceneSegment(
        segment_id="s1", project_id="p", asset_id="a", source_start=0,
        source_end=3, source_start_us=0, source_end_us=3_000_000, **kwargs,
    )


class TestSemanticTags(unittest.TestCase):
    def setUp(self):
        self.provider = LocalChineseClipVisionProvider(use_matting=False)
        # Unit basis vectors select columns of prompt scores for three frames.
        self.bank = {
            "scene_type": (["路口", "楼道", "山林"], np.array([[.48, .49, .33], [.33, .3, .49], [.33, .31, .35]])),
            "subjects": (["自行车", "人物", "手机"], np.array([[.46, .44, .3], [.35, .35, .47], [.35, .34, .31]])),
            "actions": (["骑行", "交谈", "静止观赏"], np.array([[.46, .47, .3], [.36, .32, .47], [.34, .33, .34]])),
            "shot_scale": (["wide", "medium"], np.array([[.42, .43, .3], [.31, .32, .45]])),
            "lighting": (["夜景", "白天"], np.array([[.44, .43, .31], [.34, .34, .45]])),
        }

    def test_frame_votes_distinguish_setting_action_and_lighting(self):
        with patch.object(self.provider, "_get_prompt_bank", return_value=self.bank):
            result = self.provider.analyze_frames([frame()] * 3, precomputed_embeddings=np.eye(3))
        self.assertEqual(result["scene_type"], "路口")
        self.assertEqual(result["actions"], ["骑行"])
        self.assertEqual(result["subjects"], ["自行车"])
        self.assertIn("夜景", result["tags"])
        self.assertNotIn("人物", result["tags"])
        self.assertEqual(result["frame_results"][2]["objects"], ["人物"])
        self.assertEqual(result["frame_results"][2]["persons"]["area_ratio"], 0.0)
        self.assertEqual(result["frame_results"][0]["actions"], ["骑行"])
        self.assertEqual(set(result["tags"]), set(result["tag_confidences"]))

    def test_uniform_frames_ignore_even_strong_embedding(self):
        with patch.object(self.provider, "_get_prompt_bank", return_value=self.bank):
            result = self.provider.analyze_frames(
                [Image.new("RGB", (140, 70), "black")], precomputed_embeddings=np.eye(3)[2:],
            )
        self.assertEqual(result["scene_type"], "unknown")
        self.assertEqual(result["tags"], ["暗场"])
        self.assertEqual(result["actions"], [])
        self.assertEqual(result["frame_results"][0]["objects"], [])

    def test_parked_bicycle_is_not_riding_and_distractors_are_never_tags(self):
        parked = _classify_frame({
            "subjects": {"自行车": .45, "人物": .31},
            "actions": {"骑行": .423, "_parked": .464, "移动": .3},
        }, None, ["横屏画面"])
        self.assertEqual(parked["objects"], ["自行车"])
        self.assertFalse(parked["actions"])
        self.assertNotIn("_parked", parked["caption"])

    def test_a_shot_can_span_different_types_of_street(self):
        self.bank["scene_type"] = (["路口", "道路", "楼道"], np.eye(3))
        with patch.object(self.provider, "_get_prompt_bank", return_value=self.bank):
            result = self.provider.analyze_frames([frame()] * 3, precomputed_embeddings=np.eye(3))
        self.assertEqual(result["scene_type"], "街道")
        self.assertIn("街道", result["tag_confidences"])
        self.assertNotIn("楼道", result["tags"])

    def test_near_ties_abstain_and_camera_motion_is_not_an_action(self):
        with patch.object(self.provider, "_get_prompt_bank", return_value=self.bank):
            result = self.provider.analyze_frames(
                [frame()], motion_stats={"pan_speed": 0.8}, precomputed_embeddings=np.zeros((1, 3)),
            )
        self.assertEqual(result["scene_type"], "unknown")
        self.assertEqual(result["actions"], [])
        self.assertEqual(result["subjects"], [])
        self.assertEqual(result["shot_scale"], "unknown")
        self.assertLess(result["confidence"], .3)
        tie = _classify_frame({
            "scene_type": {"餐厅": .445, "海边": .444, "街道": .443},
            "subjects": {"人物": .432, "宠物": .43},
            "actions": {"交谈": .463, "拍摄": .441},
        }, None, ["横屏画面"])
        self.assertEqual(tie["scene"], "unknown")
        self.assertEqual(tie["objects"], [])
        self.assertEqual(tie["actions"], [])

    def test_missing_weights_never_derives_a_scene_or_person_from_colour(self):
        with patch.object(self.provider, "_get_prompt_bank", return_value=None):
            result = self.provider.analyze_frames([frame(), frame()])
        self.assertEqual(result["model_version"], "heuristic_fallback_v1")
        self.assertEqual(result["scene_type"], "unknown")
        self.assertEqual(result["subjects"], [])
        self.assertEqual(result["actions"], [])
        self.assertEqual(result["persons"]["area_ratio"], 0.0)
        self.assertTrue(result["tags"])

    def test_failed_reanalysis_does_not_preserve_old_semantics(self):
        seg = segment(scene_type="餐厅", subjects=["人物"], actions=["吃饭"], tags=["人物", "餐厅"])
        analyze_and_tag_segments("p", [seg], {}, self.provider)
        self.assertEqual(seg.analysis_status, "error")
        self.assertEqual(seg.scene_type, "unknown")
        self.assertFalse(seg.tags or seg.subjects or seg.actions)

    def test_summary_does_not_infer_speech_to_camera(self):
        seg = segment(scene_type="路口", actions=["骑行"], subjects=["自行车"], has_speech=True, tags=["夜景"])
        summary = build_segment_summary(seg)
        self.assertIn("夜间路口", summary)
        self.assertIn("骑行", summary)
        self.assertIn("语音", summary)
        self.assertNotIn("口播", summary)


if __name__ == "__main__":
    unittest.main()
