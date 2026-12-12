"""Draft compatibility checks without reading from or registering in Jianying."""
from pathlib import Path
import unittest
from unittest.mock import patch

from PIL import Image

from tests.helpers import add_local_asset_to_project, isolated_project
from models import ExportJianyingRequest, ProjectState
from services.jianying_export import draft_compatibility, export_to_jianying_draft


def project(clips, **fields):
    return ProjectState(
        id="qa", name="草稿预检", created_at="", updated_at="", normalize_loudness=False,
        clips=[dict(id=str(index), asset_id="video", source_end=4) | clip
               for index, clip in enumerate(clips)],
        assets=[dict(id="video", name="video", source_path="video.mp4"),
                dict(id="photo", name="photo", source_path="photo.jpg", media_type="image"),
                dict(id="alpha", name="alpha", source_path="alpha.mp4", alpha_packed=True)],
        **fields,
    )


class TestJianyingHandoff(unittest.TestCase):
    def test_preflight_api_uses_local_edits_and_blocks_races_and_missing_sources(self):
        from fastapi.testclient import TestClient
        import main
        from services.storage import project_json_path

        with isolated_project() as (p, folder, _), TestClient(main.app) as client:
            source = folder / "image.png"
            Image.new("RGB", (128, 100), "blue").save(source)
            add_local_asset_to_project(p, source)
            p.clips[0].mask.type = "rect"
            current = project_json_path(p.id).read_bytes()
            url = f"/api/projects/{p.id}/export/jianying"
            payload = {"project": p.model_dump(), "options": {"include_subtitles": False}}
            check = client.post(url + "/preflight", json=payload)
            self.assertEqual(check.status_code, 200, check.text)
            self.assertEqual(check.json()["errors"], [])
            self.assertEqual(check.json()["clip_count"], 1)
            self.assertTrue(any("蒙版" in w for w in check.json()["warnings"]))
            self.assertEqual(project_json_path(p.id).read_bytes(), current)
            with patch.object(main.task_manager, "submit") as submit:
                self.assertEqual(client.post(url + "?expected_revision=999", json={}).status_code, 409)
                source.unlink()
                self.assertIn("原片缺失", client.post(url + "/preflight", json=payload).json()["errors"][0])
                self.assertEqual(client.post(url, json={}).status_code, 422)
                submit.assert_not_called()
            payload["project"]["id"] = "another"
            self.assertEqual(client.post(url + "/preflight", json=payload).status_code, 400)

    def test_raw_and_baked_modes_only_differ_for_bakeable_video(self):
        grade = {"lut_id": "local.cube", "brightness": .25}
        p = project([
            {"color": grade}, {"track": "V2", "color": grade},
            {"asset_id": "photo", "color": grade},
            {"track": "V3", "asset_id": "alpha", "color": grade},
            {"color": {"brightness": .15, "lut_enabled": False}},
            {"color": {"lut_enabled": False, "lut_id": "off.cube"}},
        ])
        serialized = p.model_dump_json()
        with patch.object(Path, "exists", side_effect=AssertionError("preflight accessed a file")):
            raw = draft_compatibility(p, False)
            baked = draft_compatibility(p, True)
        self.assertEqual(p.model_dump_json(), serialized)
        self.assertTrue(any(w.startswith("2 段视频的 LUT") for w in raw))
        self.assertEqual([w for w in raw if w not in baked], [raw[0]])
        self.assertEqual(len(baked), 1)
        self.assertIn("3 段调色", baked[0])

    def test_inactive_hidden_silent_and_camera_tracks_are_not_counted(self):
        effects = dict(mask={"type": "rect"}, keyframes=[{"id": "k", "time": 1}])
        sound = dict(audio={"pitch_semitones": 3, "deess_strength": .2})
        p = project([
            {}, {**effects, **sound, "disabled": True}, {**effects, **sound, "track": "V3"},
            {**sound, "track": "V2", "overlay_audio_enabled": False},
            {**sound, "track": "V4", "sync_master_id": "0"},
            {**sound, "asset_id": "photo"}, {**sound, "speed": 2},
        ], track_hidden={"V3": True, "STK": True}, adjustment_clips=[{"id": "a", "disabled": True}],
           effect_clips=[{"id": "f", "disabled": True}], sticker_clips=[{"id": "s"}])
        self.assertEqual(draft_compatibility(p, False), [])

    def test_compound_children_and_nontransferable_visual_layers(self):
        child = dict(id="child", asset_id="video", source_end=4, speed_curve_preset="custom",
                     speed_curve=[{"x": 0, "y": .5}, {"x": 1, "y": 1.2}],
                     mask={"type": "circle"}, keyframes=[{"id": "k", "time": .5}])
        p = project([dict(is_compound=True, compound_children=[child, dict(child, disabled=True)])],
                    adjustment_clips=[{"id": "a"}], effect_clips=[{"id": "f"}],
                    sticker_clips=[{"id": "s"}, {"id": "off", "disabled": True}],
                    subtitles=[dict(id="t", text="你好", secondary_text="Hello", source_end=1)])
        warnings = draft_compatibility(p, True)
        for term in ["1 段蒙版", "1 段关键帧", "平均速度", "1 个调节层", "1 段特效轨", "1 个贴纸", "双语排版"]:
            self.assertTrue(any(term in w for w in warnings), term)

    def test_voice_mix_and_music_effects(self):
        music = dict(id="m", name="music", file_path="", audio_url="", duration=4, loop=True)
        p = project([dict(audio={"pitch_semitones": 4, "voice_fx": "robot", "audio_trail_out": .4,
                                  "deess_strength": .4, "denoise_enabled": True}),
                     dict(audio={"pitch_semitones": -2})],
                    bgm_clips=[music, dict(music, disabled=True, id="m2")],
                    track_pans={"A1": .5})
        for bake in (False, True):
            warnings = " ".join(draft_compatibility(p, bake))
            for term in ["音高 2 段", "齿音抑制 1 段", "变声 1 段", "延后出声 1 段", "降噪 1 段",
                         "配乐循环 1 段", "人声避让 1 段", "声像", "WAV"]:
                self.assertIn(term, warnings)

    def test_real_draft_folder_returns_preflight_warnings_without_registration(self):
        with isolated_project() as (p, folder, _):
            source = folder / "still.png"
            Image.new("RGB", (100, 100), "blue").save(source)
            add_local_asset_to_project(p, source)
            p.clips[0].mask.type = "rect"
            p.clips[0].color.brightness = .15
            expected = draft_compatibility(p, False)
            self.assertEqual(len(expected), 2)
            output = folder / "test-drafts"
            result = export_to_jianying_draft(p, ExportJianyingRequest(
                draft_root_dir=str(output), register_in_jianying=False))
            self.assertEqual(result["warnings"], expected)
            self.assertFalse(result["registered_in_jianying"])
            self.assertTrue((Path(result["draft_dir"]) / "draft_content.json").is_file())
