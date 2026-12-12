"""Check edit boundaries in saved projects, actual rendered frames and isolated drafts."""
import asyncio
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
import soundfile as sf
from fastapi import HTTPException
from PIL import Image

from tests.helpers import add_local_asset_to_project, generate_talking_head_video, isolated_project
import main
from models import (
    ExportJianyingRequest, ExportMp4Request, ExtractAudioRequest, FreezeFrameRequest, SpeedCurvePoint,
    SubtitleSegment, TimelineClip, TransitionSettings, VoiceoverClip,
)
from services.export_check import inspect_export
from services.jianying_export import export_to_jianying_draft
from services.media import extract_clip_audio_to_wav, render_export_mp4
from services.publish_check import verify_file
from services.storage import (
    clip_effective_duration, expand_compound_clip, load_project, map_subtitles_to_timeline, save_project,
)


def still(project, directory, color):
    src = directory / "media" / f"{color}.png"
    Image.new("RGB", (160, 90), color).save(src)
    add_local_asset_to_project(project, src)
    return project.clips[-1]


def render(project, **kw):
    options = ExportMp4Request(resolution="720p", fps=30, use_hw_accel=False, **kw)
    with patch("services.media._target_dimensions", return_value=(320, 180)):
        return render_export_mp4(project, options)


def colors(output):
    with av.open(output["mp4_path"]) as movie:
        pixels = [frame.to_ndarray(format="rgb24")[90, 160] for frame in movie.decode(video=0)]
    return "".join("RGB"[c.argmax()] if c.max() > 80 else "-" for c in pixels)


class TimelineEditingTests(unittest.TestCase):
    def test_truncated_verification_response_retries_the_probe(self):
        req = ExportMp4Request(export_format="wav")
        response = json.dumps({"streams": [{"codec_type": "audio", "codec_name": "pcm_s16le", "duration": "1"}]})
        probes = [subprocess.CompletedProcess([], 0, stdout=data) for data in (response[:-1], response)]
        with patch("services.publish_check.subprocess.run", side_effect=probes) as probe:
            info, _ = verify_file(Path(__file__), req, 1, 0, 0)
        self.assertEqual(info["audio_seconds"], 1)
        self.assertEqual(probe.call_count, 2)

    def test_one_frame_head_gap_cut_middle_gap_overlay_tail_and_range(self):
        with isolated_project() as (p, d, _):
            a, b, overlay = [still(p, d, name) for name in ("red", "blue", "green")]
            p.magnet_enabled = False
            a.timeline_start, a.source_end = 1 / 30, 1 / 30
            b.timeline_start, b.source_end = 3 / 30, 3 / 30
            overlay.track, overlay.timeline_start, overlay.source_end = "V2", 6 / 30, 1 / 30
            save_project(p)
            p = load_project(p.id)
            self.assertEqual(colors(render(p)), "-R-BBBG")
            self.assertEqual(colors(render(p, range_start=1 / 30, range_end=2 / 30)), "R")
            p.clips[0].disabled = p.clips[1].disabled = True
            self.assertEqual(colors(render(p)), "------G")

    def test_nonmagnetic_transition_then_gap_survives_reload_mp4_and_draft(self):
        with isolated_project() as (p, d, _):
            a, b, c = [still(p, d, name) for name in ("red", "blue", "green")]
            p.magnet_enabled = False
            a.timeline_start, a.source_end = .1, .5
            b.timeline_start, b.source_end = .6, .5
            b.transition_in = TransitionSettings(type="fade", duration=.2)
            c.timeline_start, c.source_end = 1.1, .1
            p.subtitles = [SubtitleSegment(id="s", text="蓝", asset_id=b.asset_id, source_end=.2)]
            p.clips.reverse()
            save_project(p)
            p = load_project(p.id)
            self.assertEqual([clip.timeline_start for clip in p.clips], [1.1, .4, .1])
            self.assertEqual(map_subtitles_to_timeline(p)[0]["start"], .4)
            p.subtitles.clear()
            result = render(p)
            frames = colors(result)
            self.assertEqual(len(frames), 36)
            self.assertEqual(frames[:6], "---RRR")
            self.assertEqual(frames[-12:], "BBB------GGG")
            result = export_to_jianying_draft(p, ExportJianyingRequest(
                draft_root_dir=str(d / "drafts"), register_in_jianying=False,
            ))
            draft = json.loads((Path(result["draft_dir"]) / "draft_content.json").read_text(encoding="utf8"))
            self.assertEqual(draft["duration"], 1_200_000)
            self.assertEqual(draft["materials"]["transitions"][0]["duration"], 200_000)
            ranges = [x["target_timerange"] for x in draft["tracks"][0]["segments"]]
            self.assertEqual([v["start"] for v in ranges], [100_000, 500_000, 1_100_000])
            self.assertEqual(ranges[0]["duration"], 400_000)

    def test_compound_transition_skips_disabled_and_caps_short_clip_overlap(self):
        a = TimelineClip(id="a", asset_id="a", source_end=.1)
        b = TimelineClip(id="b", asset_id="b", source_end=1, transition_in=TransitionSettings(type="fade"))
        disabled = a.model_copy(update={"id": "off", "disabled": True})
        compound = TimelineClip(id="c", asset_id="c", timeline_start=2, is_compound=True,
                                compound_children=[c.model_dump() for c in (a, disabled, b)])
        self.assertEqual([c.timeline_start for c in expand_compound_clip(compound)], [2, 2.055])
        self.assertAlmostEqual(clip_effective_duration(compound), 1.055)

    def test_trimmed_curve_video_audio_and_extraction_have_the_same_length(self):
        with isolated_project() as (p, d, _):
            asset = add_local_asset_to_project(p, generate_talking_head_video(d / "media" / "a.mp4", duration=2, fps=30))
            clip = p.clips[0]
            clip.source_start, clip.source_end = .5, 1.3
            clip.speed_curve_preset = "custom"
            clip.speed_curve = [SpeedCurvePoint(x=0, y=.15), SpeedCurvePoint(x=.4, y=3), SpeedCurvePoint(x=1, y=.4)]
            clip.audio.mute_on_speedup = False
            duration = clip_effective_duration(clip)
            self.assertAlmostEqual(extract_clip_audio_to_wav(p.id, asset, clip)[1], duration, delta=.002)
            for track in ("V1", "V2"):
                clip.track = track
                result = render(p)["verified"]
                self.assertAlmostEqual(result["video_seconds"], duration, delta=1 / 60)
                self.assertAlmostEqual(result["audio_seconds"], duration, delta=.002)

    def test_zero_voiceover_out_uses_remaining_audio_and_zero_master_is_silent(self):
        with isolated_project() as (p, d, _):
            wav = d / "audio" / "vo.wav"
            samples = np.zeros(44100)
            samples[22050:] = .3 * np.sin(np.arange(22050) * .12)
            sf.write(wav, samples, 44100)
            p.normalize_loudness = False
            p.voiceover_clips = [VoiceoverClip(id="v", name="v", file_path=str(wav), audio_url="",
                                               duration=1, source_start=.5, source_end=0, speed=2)]
            self.assertEqual(inspect_export(p, ExportMp4Request())["duration"], .25)
            out, rate = sf.read(render(p, export_format="wav")["mp4_path"])
            self.assertAlmostEqual(len(out) / rate, .25, delta=.001)
            self.assertGreater(np.max(np.abs(out)), .1)
            p.master_volume = 0
            muted, _ = sf.read(render(p, export_format="wav")["mp4_path"])
            self.assertLess(np.max(np.abs(muted)), .001)

    def test_freeze_on_in_point_or_inside_preserves_order_and_only_one_transition(self):
        with isolated_project() as (p, d, _):
            a, b, c = [still(p, d, name) for name in ("red", "blue", "green")]
            p.magnet_enabled = False
            a.source_end = 1
            b.timeline_start, b.source_start, b.source_end, b.speed = 1, .5, 2.5, 2
            b.transition_in = TransitionSettings(type="fade", duration=.1)
            c.timeline_start, c.source_end = 2, 1
            for cut, expected, index in ((.5, [0, .9, 3.9, 4.9], 1),
                                         (1.5, [0, .9, 1.4, 4.4, 4.9], 2),
                                         (2.5, [0, .9, 1.9, 4.9], 2)):
                save_project(p)
                meta = p.assets[0].model_dump()
                meta["duration"] = 3
                with patch.object(main, "create_freeze_frame_video", return_value=d / "still.mp4"), \
                     patch.object(main, "probe_media", return_value=meta), \
                     patch.object(main, "generate_proxy_and_assets", side_effect=lambda pid, asset: asset):
                    result = asyncio.run(main.api_freeze_frame(p.id, FreezeFrameRequest(clip_id=b.id, source_time=cut)))
                clips = load_project(p.id).clips
                self.assertEqual([item.timeline_start for item in clips], expected)
                self.assertEqual(clips[index].id, result["freeze_clip_id"])
                self.assertEqual([i for i, item in enumerate(clips) if item.transition_in.type != "none"], [1])

    def test_source_and_destination_locks_are_checked_before_and_after_processing(self):
        with isolated_project() as (p, d, _):
            clip = still(p, d, "red")
            p.assets[0].has_audio = True
            p.track_locks["V1"] = True
            save_project(p)
            req = ExtractAudioRequest(track_index=1)
            with self.assertRaises(HTTPException) as error:
                asyncio.run(main.api_freeze_frame(p.id, FreezeFrameRequest(clip_id=clip.id, source_time=0)))
            self.assertEqual(error.exception.status_code, 409)
            for track in ("V1", "A2"):
                p.track_locks = {track: True}
                save_project(p)
                with self.assertRaises(HTTPException) as error:
                    asyncio.run(main.api_extract_clip_audio(p.id, clip.id, req))
                self.assertEqual(error.exception.status_code, 409)
            p.track_locks.clear()
            save_project(p)

            def lock_while_processing(*args):
                p.track_locks["A2"] = True
                save_project(p)
                return d / "audio.wav", 1, None

            with patch.object(main, "extract_clip_audio_to_wav", side_effect=lock_while_processing):
                with self.assertRaises(HTTPException):
                    asyncio.run(main.api_extract_clip_audio(p.id, clip.id, req))
            loaded = load_project(p.id)
            self.assertEqual(loaded.bgm_clips, [])
            self.assertEqual(loaded.clips[0].audio, clip.audio)
