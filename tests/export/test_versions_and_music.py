import io
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient
from PIL import Image

from tests.helpers import add_local_asset_to_project, ffprobe_json, isolated_project
import main
from models import BgmClip, ExportMp4Request, StickerClip, SubtitleSegment, VoiceoverClip
from routers import music
from services.export_check import inspect_export, render_tracks
from services.media import render_export_mp4
from services.storage import load_project, save_project


def settings(**kw):
    return ExportMp4Request(filename="旅行", resolution="720p", fps=24, use_hw_accel=False, **kw)


class TimelineDelivery(unittest.TestCase):
    def test_short_music_loops_to_tail_after_trim_speed_and_range(self):
        with isolated_project() as (p,d,_):
            p.normalize_loudness = False
            p.text_overlays = []
            img = d/"media"/"bg.png"
            Image.new("RGB",(128,72),"blue").save(img)
            add_local_asset_to_project(p,img)
            p.clips[0].source_end = 14
            src = d/"media"/"music.wav"
            # Only the cut at 0.25..0.75s contains music. At 2x the loop is 0.25s.
            tone = np.zeros(48000)
            tone[12000:24000] = .38*np.sin(2*np.pi*440*np.arange(12000)/48000)
            sf.write(str(src),tone,48000)
            p.bgm_clips = [BgmClip(id="music",name="music",file_path=str(src),audio_url="",
                timeline_start=.5,source_start=.25,source_end=.75,duration=1,speed=2,
                loop=True,ducking_enabled=False,fade_in=0,fade_out=0,volume=1)]
            result = render_export_mp4(p,settings(export_format="wav",range_start=12.5,range_end=14))
            pcm,rate = sf.read(result["mp4_path"])
            self.assertEqual(rate,48000)
            self.assertAlmostEqual(len(pcm)/rate,1.5,delta=.002)
            # The last six repeats should have distinct loud and silent halves.
            for cycle in range(6):
                start = cycle*12000
                self.assertGreater(np.std(pcm[start+1000:start+3900]),.15)
                self.assertLess(np.std(pcm[start+8200:start+11000]),.01)
            p.bgm_clips[0].loop = False
            result = render_export_mp4(p,settings(export_format="wav",range_start=12.5,range_end=14))
            pcm,_ = sf.read(result["mp4_path"])
            self.assertLess(np.std(pcm),.001)

    def test_switch_during_translation_and_protect_intervening_edits(self):
        with isolated_project() as (p, d, _):
            p.subtitles = [SubtitleSegment(id=str(i), timeline_start=i, timeline_end=i+0.8, text=f"台词{i}") for i in range(3)]
            save_project(p)
            with patch.object(main.task_manager, "submit", side_effect=lambda **kw: kw["fn"]):
                worker = main.api_translate_subtitles(p.id, main.TranslateSubtitlesRequest(target_lang="en"))
            p.subtitles[1].text = "修订"
            p.subtitles[2].secondary_text = "manual"
            p.sequences = [p.snapshot_sequence()]
            p.active_sequence_id, p.active_sequence_name = "v", "竖版"
            p.aspect_ratio = "9:16"
            save_project(p)
            def translate(lines, **kw):
                return [s.model_copy(update={"secondary_text": "translated"}) for s in lines]
            with patch.object(main, "translate_subtitles_offline", side_effect=translate):
                result = worker(lambda *args: None, "job")
            self.assertEqual(result, {"translated": 1, "skipped": 2})
            saved = load_project(p.id)
            self.assertEqual(saved.active_sequence_id, "v")
            self.assertFalse(saved.subtitles[0].secondary_text)
            subs = saved.for_sequence("seq_main").subtitles
            self.assertEqual(subs[0].secondary_text, "translated")
            self.assertFalse(subs[1].secondary_text)
            self.assertEqual(subs[2].secondary_text, "manual")
            with TestClient(main.app) as client:
                url = f"/api/projects/{p.id}?expected_revision={p.revision}"
                self.assertIn("conflict", client.put(url, json=p.model_dump(mode="json")).json())
                self.assertEqual(load_project(p.id).revision, saved.revision)
                url = f"/api/projects/{p.id}?expected_revision={saved.revision}"
                self.assertEqual(client.put(url, json=saved.model_dump(mode="json")).json()["revision"], saved.revision + 1)

    def test_dub_finishes_on_original_tab_or_fails_if_removed(self):
        import asyncio
        from services.storage import mutate_sequence
        with isolated_project() as (p, d, _):
            save_project(p)
            def switch(*args):
                current = load_project(p.id)
                current.sequences = [current.snapshot_sequence()]
                current.active_sequence_id = "v"
                save_project(current)
                return 1.5
            with patch.object(main, "synthesize_local_tts_wav", side_effect=switch):
                asyncio.run(main.api_generate_tts(p.id, main.TtsRequest(text="测试")))
            fresh = load_project(p.id)
            self.assertEqual(fresh.voiceover_clips, [])
            self.assertEqual(len(fresh.for_sequence("seq_main").voiceover_clips), 1)
            with self.assertRaises(ValueError):
                mutate_sequence(p.id, "missing", lambda cur: cur.clips.clear())
            self.assertEqual(load_project(p.id).revision, fresh.revision)

    def test_independent_renders_and_name_collision(self):
        with isolated_project() as (p, d, _):
            file = d / "media" / "sample.png"
            Image.new("RGB", (80, 60), "blue").save(file)
            add_local_asset_to_project(p, file)
            p.clips[0].source_end = 0.6
            p.subtitle_style.pos_y = 0.9
            p.track_volumes = {"A1": 0.25}
            p.subtitles = [SubtitleSegment(id="s", timeline_start=0, timeline_end=0.5, text="横版")]
            p.sequences = [p.snapshot_sequence()]
            p.active_sequence_id, p.active_sequence_name = "vertical", "竖版"
            p.aspect_ratio = "9:16"
            p.subtitle_style.pos_y = 0.7
            p.subtitles[0].text = "竖版"
            p.track_volumes["A1"] = 0.9
            p.sticker_clips = [StickerClip(id="st", duration=0.35, disabled=True)]
            save_project(p)
            p = load_project(p.id)
            self.assertEqual(len(p.sequences), 2)
            h = p.for_sequence("seq_main")
            self.assertEqual((h.aspect_ratio, h.subtitle_style.pos_y, h.track_volumes["A1"], len(h.sticker_clips)),
                             ("16:9", 0.9, 0.25, 0))
            self.assertEqual(p.track_volumes["A1"], 0.9)
            self.assertEqual(p.subtitle_style.pos_y, 0.7)
            self.assertEqual(len(p.sticker_clips), 1)
            for sid, wh, txt in (("seq_main", (1280, 720), "横版"), ("vertical", (720, 1280), "竖版")):
                res = render_export_mp4(p, settings(sequence_id=sid))
                video = next(s for s in ffprobe_json(res["mp4_path"])["streams"] if s["codec_type"] == "video")
                self.assertEqual((video["width"], video["height"]), wh)
                self.assertIn(txt, Path(res["srt_path"]).read_text(encoding="utf-8-sig"))
            self.assertEqual(len(list((d / "exports").glob("旅行*.mp4"))), 2)
            self.assertTrue(any("同名" in w for w in res["warnings"]))
            with self.assertRaises(ValueError):
                render_export_mp4(p, settings(sequence_id="missing"))

    def test_hidden_media_and_audible_tail(self):
        with isolated_project() as (p, d, _):
            file = d / "media" / "sample.png"
            Image.new("RGB", (80, 60), "green").save(file)
            add_local_asset_to_project(p, file)
            p.clips[0].source_end = 0.4
            p.clips.append(p.clips[0].model_copy(update={"track":"V2", "asset_id":"lost", "id":"overlay"}))
            wav = d / "audio" / "voice.wav"
            sf.write(wav, np.sin(np.arange(44100) * 0.12) * 0.3, 44100)
            p.voiceover_clips = [
                VoiceoverClip(id="v", name="v", duration=1, audio_url="", file_path=str(wav), timeline_start=0.5),
                VoiceoverClip(id="lost", name="m", duration=5, audio_url="", file_path="missing.wav", track_index=3),
            ]
            req = settings()
            self.assertEqual(len(inspect_export(p, req)["errors"]), 2)
            p.track_hidden = {"V2":True}
            p.track_solo = {"A2": True}
            res = TestClient(main.app).post(f"/api/projects/{p.id}/export/preflight",
                                            json={"project":p.model_dump(), "options":req.model_dump()})
            self.assertEqual(res.status_code, 200, res.text)
            self.assertEqual(res.json()["errors"], [])
            self.assertEqual(res.json()["duration"], 1.5)
            self.assertEqual([v.id for v in render_tracks(p).voiceover_clips], ["v"])
            self.assertEqual(len(p.voiceover_clips), 2)
            p.normalize_loudness = False
            out = render_export_mp4(p, settings(export_format="wav"))
            y, sr = sf.read(out["mp4_path"])
            self.assertAlmostEqual(len(y)/sr, 1.5, delta=0.045)
            self.assertGreater(np.max(np.abs(y[sr:])), 0.1)
            video = render_export_mp4(p, req)
            self.assertAlmostEqual(float(ffprobe_json(video["mp4_path"])["format"]["duration"]), 1.5, delta=0.08)

    def test_song_import_is_local_deduplicated_and_playable(self):
        client = TestClient(main.app)
        with isolated_project() as (p, d, _), patch.object(music, "ROOT", d / "music"):
            buf = io.BytesIO()
            samples = np.zeros(44100*6)
            for i in range(0, len(samples), 22050):
                samples[i:i+2205] = np.sin(np.arange(2205) * 0.12)*0.4
            sf.write(buf, samples, 44100, format="WAV")
            for name in ("我的节拍.wav", "duplicate.wav"):
                response = client.post("/api/music", files={"file":(name, buf.getvalue(), "audio/wav")})
                self.assertEqual(response.status_code, 200, response.text)
            songs = client.get("/api/music").json()
            self.assertEqual(len(songs), 1)
            self.assertAlmostEqual(songs[0]["bpm"], 120, delta=5)
            self.assertEqual(client.get(songs[0]["audio_url"]).content, buf.getvalue())
            self.assertEqual(client.post("/api/music", files={"file":("bad.wav", b"junk")}).status_code, 400)
