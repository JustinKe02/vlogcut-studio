import unittest
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
import soundfile as sf
from PIL import Image
from fastapi.testclient import TestClient

from tests.helpers import add_local_asset_to_project, generate_talking_head_video, isolated_project
import main
from models import ExportJianyingRequest, ExportMp4Request, SubtitleSegment, TranscriptWord, TransitionSettings
from services.media import render_export_mp4
from services.export_check import inspect_export, render_tracks
from services.jianying_export import export_to_jianying_draft
from services.subtitle_stream import karaoke_steps, write_subtitle_stream
from services.storage import load_project, save_project, map_subtitles_to_timeline


class SubtitleDeliveryTests(unittest.TestCase):
    def test_caption_bundle_ranges_tracks_escaping_and_lyric_words(self):
        with isolated_project() as (p, d, _):
            p.name = "旅行 #1"
            p.subtitles = [
                SubtitleSegment(id="a", text="出发", timeline_start=.1, timeline_end=1, words=[
                    TranscriptWord(word="出", start=.1, end=.85), TranscriptWord(word="发", start=.85, end=1)]),
                SubtitleSegment(id="b", text="A & <B>", secondary_text="译文", track_index=1,
                    timeline_start=.5, timeline_end=3),
                SubtitleSegment(id="c", text="私密", track_index=2, timeline_start=0, timeline_end=1)]
            p.track_hidden["T3"] = True
            save_project(p)
            cue = next(c for c in map_subtitles_to_timeline(load_project(p.id)) if c["id"] == "a")
            self.assertEqual(list(karaoke_steps(cue["text"], cue["words"], .1,1)), [(.1,1),(.85,2)])
            client = TestClient(main.app)
            endpoint = f"/api/projects/{p.id}/export/captions"
            body = dict(formats=["srt","txt","vtt","lrc"], language="both",
                        split_tracks=True, range_start=.25, range_end=1.5)
            res = client.post(endpoint, json=body)
            self.assertEqual(res.status_code,200,res.text)
            batch = res.json()
            self.assertEqual((batch["count"], batch["missing_translations"],len(batch["files"])),(2,1,8))
            text = {}
            for item in batch["files"]:
                file = Path(item["path"])
                self.assertEqual(file.parent,d / "exports")
                self.assertEqual(client.get(item["url"]).content,file.read_bytes())
                text[item["track_index"],item["format"]] = file.read_text("utf-8-sig")
                self.assertNotIn("私密",text[item["track_index"],item["format"]])
            self.assertIn("[00:00.000]<00:00.000>出<00:00.600>发<00:00.750>",text[0,"lrc"])
            self.assertEqual(text[1,"txt"].strip(),"A & <B>\n译文")
            self.assertIn("00:00:00,250 --> 00:00:01,250",text[1,"srt"])
            self.assertIn("WEBVTT\n\n00:00:00.250 --> 00:00:01.250\nA &amp; &lt;B&gt;",text[1,"vtt"])
            second = client.post(endpoint,json={**body, "include_hidden":True, "track_index":2})
            self.assertEqual(second.json()["count"],1)
            self.assertEqual(len(second.json()["files"]),4)
            for invalid in [{"range_start":.2}, {"range_start":1.2,"range_end":.9}, {"track_index":2}]:
                self.assertEqual(client.post(endpoint,json=invalid).status_code,400)
            self.assertEqual(client.post(endpoint,json={"formats":["exe"]}).status_code,422)
            self.assertEqual(client.post(endpoint,json={"formats":[]}).status_code,422)

    def test_manual_lyric_emphasis_is_literal_and_survives_save_and_render(self):
        with isolated_project() as (project, directory, _extras):
            src = directory / "media" / "lyric.png"
            Image.new("RGB", (480, 270)).save(src)
            add_local_asset_to_project(project, src)
            project.subtitles = [SubtitleSegment(
                id="lyric", text="A+B     日落", timeline_start=0.1, timeline_end=0.8, track_index=1,
                style_override={"animation": "highlight", "highlight_terms": ["A+B"],
                                "highlight_color": "#FF0000", "font_size": 80},
            )]
            save_project(project)
            loaded = load_project(project.id)
            self.assertEqual(loaded.subtitles[0].style_override["highlight_terms"], ["A+B"])
            result = render_export_mp4(loaded, ExportMp4Request(
                filename="lyrics", resolution="720p", fps=24, use_hw_accel=False, range_start=0.2, range_end=0.5,
            ))
            with av.open(result["mp4_path"]) as reader:
                rgb = next(reader.decode(video=0)).to_ndarray(format="rgb24").astype(int)
            red = rgb[:, :, 0] - rgb[:, :, 1] > 80
            self.assertGreater(np.count_nonzero(red[:, :640]), 100)
            self.assertLess(np.count_nonzero(red[:, 640:]), 10)
            self.assertIn("A+B     日落", Path(result["srt_path"]).read_text(encoding="utf-8-sig"))

    def test_muted_subtitle_tracks_are_opt_in_for_separate_srt(self):
        with isolated_project() as (project, directory, _extras):
            add_local_asset_to_project(project, generate_talking_head_video(directory / "media" / "speech.mp4"))
            project.clips.append(project.clips[0].model_copy(update={"id": "hidden", "track": "V2"}))
            project.track_hidden["V2"] = True
            project.subtitles = [
                SubtitleSegment(id="a", text="公开", timeline_start=0, timeline_end=1),
                SubtitleSegment(id="b", text="私密", track_index=1, timeline_start=0, timeline_end=1),
            ]
            project.track_muted["T2"] = True
            save_project(project)
            client = TestClient(main.app)
            url = f"/api/projects/{project.id}/export/srt"
            self.assertEqual(client.post(url).json()["count"], 1)
            self.assertEqual(client.post(url + "?include_hidden=true").json()["count"], 2)
            rendered = render_tracks(load_project(project.id))
            self.assertEqual([s.id for s in rendered.subtitles], ["a"])
            checks = inspect_export(project, ExportMp4Request())
            self.assertEqual(set(checks["tracks"]), {"V1", "T1"})
            draft = export_to_jianying_draft(project, ExportJianyingRequest(
                draft_root_dir=str(directory / "draft"), register_in_jianying=False,
            ))
            self.assertEqual(draft["subtitle_count"], 1)
            self.assertNotIn("私密", Path(draft["srt_path"]).read_text(encoding="utf-8-sig"))
            self.assertEqual(len(project.clips), 2)
            self.assertEqual(len(load_project(project.id).subtitles), 2)

    def test_local_speaker_suggestions_are_optional_and_do_not_modify_labels(self):
        with isolated_project() as (project, directory, _extras):
            asset = add_local_asset_to_project(project, generate_talking_head_video(directory / "media" / "speech.mp4"))
            wav = directory / "speech.wav"
            t = np.arange(16000) / 16000
            samples = [np.sin(t * 2 * np.pi * hz) for hz in (110, 230, 112, 235, 110, 115)]
            sf.write(wav, np.concatenate(samples), 16000)
            asset.audio_wav_path = str(wav)
            project.subtitles = [
                SubtitleSegment(id=str(i), text="话", asset_id=asset.id, source_start=i, source_end=i+1,
                                speaker_id="本人" if i == 4 else "", is_silence=i == 5)
                for i in range(6)
            ]
            save_project(project)
            client = TestClient(main.app)
            url = f"/api/projects/{project.id}/subtitles/speaker-groups"
            result = client.post(url, json=[s.id for s in project.subtitles])
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(sorted(result.json()["groups"]), [["0", "2"], ["1", "3"]])
            self.assertEqual(result.json()["skipped"], 2)
            self.assertEqual(load_project(project.id).subtitles, project.subtitles)
            self.assertEqual(client.post(url, json=["4", "5"]).status_code, 400)

    def test_languages_keep_original_times_and_preview_settings(self):
        with isolated_project() as (project, _, _extras):
            project.subtitle_style.secondary_enabled = False
            project.subtitles = [
                SubtitleSegment(id="a", text="出发", timeline_start=0, timeline_end=1),
                SubtitleSegment(id="b", text="到达", secondary_text="Arrived", timeline_start=2, timeline_end=3),
                SubtitleSegment(id="c", text="删除", secondary_text="Gone", timeline_start=4, timeline_end=5, deleted=True),
            ]
            save_project(project)
            client = TestClient(main.app)
            url = f"/api/projects/{project.id}/export/srt"
            outputs = {}
            for lang in ("display", "primary", "secondary", "both"):
                response = client.post(url if lang == "display" else f"{url}?language={lang}")
                self.assertEqual(response.status_code, 200, response.text)
                data = response.json()
                outputs[lang] = Path(data["srt_path"]).read_text(encoding="utf-8-sig")
                self.assertNotIn("Gone", outputs[lang])
                self.assertEqual(data["missing_translations"], int(lang in ("secondary", "both")))
            self.assertEqual(outputs["display"], outputs["primary"])
            self.assertNotIn("Arrived", outputs["primary"])
            self.assertIn("到达\nArrived", outputs["both"])
            self.assertEqual(outputs["secondary"].strip(), "1\n00:00:02,000 --> 00:00:03,000\nArrived")
            self.assertFalse(load_project(project.id).subtitle_style.secondary_enabled)
            self.assertEqual(client.post(url + "?language=bad").status_code, 422)
            project.subtitles = project.subtitles[:1]
            save_project(project)
            self.assertEqual(client.post(url + "?language=secondary").status_code, 400)

    def test_sidecars_range_and_existing_files(self):
        with isolated_project() as (project, directory, _extras):
            src = generate_talking_head_video(directory / "media" / "scene.mp4", duration=2)
            add_local_asset_to_project(project, src)
            project.subtitles = [SubtitleSegment(id="a", text="到了", timeline_start=0.1, timeline_end=1)]
            previous = directory / "exports" / "out.srt"
            previous.parent.mkdir(exist_ok=True)
            previous.write_text("keep", encoding="utf-8")
            for fmt in ("mp4", "wav", "gif", "mp3"):
                result = render_export_mp4(project, ExportMp4Request(
                    filename="out", export_format=fmt, resolution="720p", fps=24,
                    use_hw_accel=False, range_start=0.5, range_end=1.25, burn_subtitles=False,
                ))
                self.assertTrue(Path(result["mp4_path"]).stat().st_size)
                text = Path(result["srt_path"]).read_text(encoding="utf-8-sig")
                self.assertIn("00:00:00,000 --> 00:00:00,500\n到了", text)
                self.assertEqual(previous.read_text(encoding="utf-8"), "keep")

    def test_long_bilingual_subtitles_keep_overrides_across_transition(self):
        with isolated_project() as (project, directory, _extras):
            src = directory / "media" / "blank.png"
            Image.new("RGB", (480, 270)).save(src)
            asset = add_local_asset_to_project(project, src)
            project.subtitle_track_styles = {"0": {"animation": "karaoke", "font_size": 104,
                                                   "highlight_color": "#ff0000", "secondary_color": "#00ff00"}}
            for count in (95, 96, 300):
                with self.subTest(count=count):
                    # Crossfade covers the middle cue. Each cue uses four of six
                    # frames so that the test also observes transparent gaps.
                    middle = count // 2
                    asset.duration = count * 0.25
                    project.clips[0].source_end = middle * 0.25 + 0.25
                    project.clips[1:] = [project.clips[0].model_copy(update={
                        "id": "next", "source_end": (count - middle) * 0.25 + 0.25,
                        "transition_in": TransitionSettings(type="fade", duration=0.5),
                    })]
                    project.subtitles = [
                        SubtitleSegment(id=str(i), text="MMMM", secondary_text="Vlog",
                                        timeline_start=i/4, timeline_end=i/4 + 4/24,
                                        style_override={"secondary_font_size": 98, "pos_y": 0.5})
                        for i in range(count)
                    ]
                    with patch("services.media._target_dimensions", return_value=(480, 270)):
                        result = render_export_mp4(project, ExportMp4Request(
                            filename=f"long{count}", fps=24, use_hw_accel=False, export_srt=False,
                        ))
                    self.assertIsNone(result["srt_path"])
                    self.assertNotIn("静态样式", str(result["warnings"]))
                    samples = {i * 6 + offset for i in (0, middle, count - 1) for offset in (0, 3, 5)}
                    stats = {}
                    with av.open(result["mp4_path"]) as reader:
                        for i, frame in enumerate(reader.decode(video=0)):
                            if i in samples:
                                r, g, b = np.moveaxis(frame.to_ndarray(format="rgb24").astype(int), 2, 0)
                                stats[i] = (np.count_nonzero((r - g > 70) & (r - b > 70)),
                                            np.count_nonzero((g - r > 70) & (g - b > 70)))
                    self.assertEqual(set(stats), samples)
                    for i in (0, middle, count - 1):
                        self.assertGreater(stats[i*6][0], 40)
                        self.assertGreater(stats[i*6 + 3][0], 2 * stats[i*6][0])
                        self.assertGreater(stats[i*6][1], 40)
                        self.assertEqual(stats[i*6 + 5], (0, 0))

    def test_karaoke_follows_word_starts_and_range_trim(self):
        with isolated_project() as (project, directory, _extras):
            src = directory / "media" / "blank.png"
            Image.new("RGB", (480, 270)).save(src)
            asset = add_local_asset_to_project(project, src)
            project.subtitles = [SubtitleSegment(
                id="spoken", text="MM MM", source_start=0, source_end=3, asset_id=asset.id,
                words=[TranscriptWord(word="MM", start=0.1, end=0.4),
                       TranscriptWord(word=" MM", start=2.5, end=3)],
            )]
            project.subtitle_style.animation = "karaoke"
            project.subtitle_style.highlight_color = "#ff0000"
            result = render_export_mp4(project, ExportMp4Request(
                filename="words", resolution="720p", fps=24, use_hw_accel=False,
                range_start=2, range_end=3, export_srt=False,
            ))
            with av.open(result["mp4_path"]) as reader:
                red = []
                for frame in reader.decode(video=0):
                    rgb = frame.to_ndarray(format="rgb24").astype(int)
                    red.append(np.count_nonzero(rgb[:, :, 0] - rgb[:, :, 1] > 80))
            self.assertEqual(len(red), 24)
            self.assertGreater(red[0], 60)
            self.assertLess(red[11], red[0] * 1.15)
            self.assertGreater(red[12], red[11] * 1.7)

    def test_subtitle_fallback_and_cancellation(self):
        steps = karaoke_steps("新文字", [{"word": "旧", "start": 0}], 0, 3)
        self.assertEqual(list(steps), [(0, 1), (1, 2), (2, 3)])
        with isolated_project() as (project, directory, _extras):
            with self.assertRaisesRegex(RuntimeError, "取消"):
                write_subtitle_stream(directory / "cancel.mov", [{}], project.subtitle_style,
                                      {}, 480, 270, 24, 0, 1, cancel_check=lambda: True)
