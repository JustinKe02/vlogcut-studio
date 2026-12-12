"""Local multicamera and sound checks, with no user footage or model downloads."""
import base64
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from tests.helpers import isolated_project, add_local_asset_to_project
from config import FFMPEG_BIN
from main import app
from models import AudioClipSettings, ExportMp4Request, TimelineClip
from services.camera_sync import _decode, estimate_alignment
from services.media import render_export_mp4
from services.voice_review import measure_loudness


def _record(folder: Path, name: str, sound: np.ndarray, color: str) -> Path:
    wav = folder / f"{name}.wav"
    video = folder / f"{name}.mp4"
    sf.write(wav, sound, 16000)
    subprocess.run([FFMPEG_BIN, "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                    f"color={color}:s=160x90:r=24", "-i", str(wav), "-shortest", "-c:v", "libx264",
                    "-preset", "ultrafast", "-c:a", "aac", str(video)], check=True,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return video


class TestCameraAndVoice(unittest.TestCase):
    def test_ten_minute_drift_both_directions(self):
        sr = 2000
        master = np.random.default_rng(234).standard_normal(sr * 600).astype("float32")
        x = np.arange(len(master))
        for rate, offset in [(1.000125, -3.0), (0.99992, 3.0)]:
            secondary = np.interp((x - offset * sr) / rate, x, master, left=0, right=0)
            result = estimate_alignment(master, secondary.astype("float32"), sr)
            for t in (3.1, 596.9):
                self.assertLess(abs(t * rate + offset - t * result["rate"] - result["offset"]), 1/60)
            self.assertGreaterEqual(result["anchors"], 5)

    def test_no_match_for_silence_or_repeating_signal(self):
        noise = np.random.default_rng(73).standard_normal(20000)
        repeating = np.tile(noise[:1000], 20)
        for a, b in [(noise, np.zeros_like(noise)), (repeating, repeating), (noise, noise[::-1])]:
            with self.assertRaises(ValueError):
                estimate_alignment(a, b)

    def test_nine_camera_stream_shared_decode_partial_failure_and_limits(self):
        with isolated_project() as (project, folder, _):
            noise = np.random.default_rng(774).standard_normal(16000 * 10) * 0.1
            cameras = []
            for i, color in enumerate(["red", "lime", "blue", "white", "yellow", "cyan", "magenta", "gray", "black"]):
                video = _record(folder, f"angle{i}", noise[i*8000:], color)
                cameras.append(add_local_asset_to_project(project, video, add_v1_clip=i == 0))
            ids = [a.id for a in cameras[1:]]
            url = f"/api/projects/{project.id}/sound/sync-group"
            client = TestClient(app)

            def analyze(selected, reuse=False):
                return client.post(url, json={"master_id": cameras[0].id, "secondary_ids": selected, "reuse": reuse})

            with patch("services.camera_sync._decode", wraps=_decode) as decode:
                response = analyze(ids)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(decode.call_count, 9)
            rows = [json.loads(line) for line in response.text.splitlines()]
            self.assertEqual([row["id"] for row in rows], ids)
            for i, row in enumerate(rows, start=1):
                self.assertAlmostEqual(row["sync"]["offset"], -i * 0.5, delta=0.004)
                self.assertAlmostEqual(row["sync"]["first"], i * 0.5, delta=0.004)
            with patch("services.camera_sync._decode", wraps=_decode) as decode:
                repeated = [json.loads(line) for line in analyze(ids[::-1], True).text.splitlines()]
                self.assertEqual(decode.call_count, 0)
                self.assertEqual(repeated, [dict(r, cached=True) for r in reversed(rows)])
                Path(cameras[1].source_path).touch()
                updated = [json.loads(line) for line in analyze(ids, True).text.splitlines()]
                self.assertFalse(updated[0].get("cached"))
                self.assertTrue(all(r.get("cached") for r in updated[1:]))
                self.assertEqual(decode.call_count, 2)
            # Check each adjacent cut, including A before and after the other angles.
            req = ExportMp4Request(filename="angles", export_format="mp4", resolution="720p", fps=24,
                                   range_start=4.75, range_end=7.25, use_hw_accel=False)
            for i, row in enumerate(rows):
                start, rate = 5 + i * 0.25, row["sync"]["rate"]
                source = start * rate + row["sync"]["offset"]
                clip = TimelineClip(id=f"cut{i}", track="V2", sync_master_id=project.clips[0].id,
                                    asset_id=row["id"], timeline_start=start, source_start=source,
                                    source_end=source + 0.25 * rate, speed=rate, overlay_audio_enabled=False)
                clip.transform.fit_mode = "cover"
                project.clips.append(clip)
            rendered = render_export_mp4(project, req)
            rgb = subprocess.check_output(
                [FFMPEG_BIN, "-v", "error", "-i", rendered["mp4_path"], "-vf", "scale=8:8",
                 "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            centers = np.frombuffer(rgb, dtype=np.uint8).reshape(-1, 8, 8, 3)[3:60:6, 4, 4]
            expected = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255]*3, [255, 255, 0],
                        [0, 255, 255], [255, 0, 255], [128]*3, [0]*3, [255, 0, 0]]
            np.testing.assert_allclose(centers, expected, atol=12)
            bad = _record(folder, "silent", np.zeros(16000*5), "red")
            silent = add_local_asset_to_project(project, bad, add_v1_clip=False)
            response = analyze([ids[0], "missing", silent.id, ids[-1]])
            rows = [json.loads(line) for line in response.text.splitlines()]
            self.assertEqual(["sync" in row for row in rows], [True, False, False, True])
            self.assertIn("error", rows[1])
            self.assertIn("error", rows[2])
            self.assertEqual(analyze([ids[0], ids[0]]).status_code, 400)
            self.assertEqual(analyze([cameras[0].id]).status_code, 400)
            self.assertEqual(analyze(ids + [silent.id]).status_code, 422)
            self.assertEqual(analyze([]).status_code, 422)
            with patch("services.camera_sync._decode", side_effect=ValueError("no audio")):
                self.assertIn("fatal", analyze(ids).json())

    def test_camera_api_silent_overlay_and_measured_wav(self):
        with isolated_project() as (project, folder, _):
            noise = np.random.default_rng(72).standard_normal(16000 * 8) * 0.1
            a = add_local_asset_to_project(project, _record(folder, "a", noise, "red"))
            b = add_local_asset_to_project(project, _record(folder, "b", noise[16000*3:], "blue"), add_v1_clip=False)
            result = TestClient(app).post(f"/api/projects/{project.id}/sound/sync",
                                           json={"master_id": a.id, "secondary_id": b.id})
            self.assertEqual(result.status_code, 200, result.text)
            self.assertAlmostEqual(result.json()["offset"], -3, delta=0.005)
            req = ExportMp4Request(filename="master", export_format="wav", use_hw_accel=False)
            master = render_export_mp4(project, req)
            self.assertIsNotNone(master["loudness"]["integrated_lufs"])
            cut = TimelineClip(id="cut", asset_id=b.id, track="V2", sync_master_id=project.clips[0].id,
                               timeline_start=3, source_start=0, source_end=4, overlay_audio_enabled=False)
            project.clips.append(cut)
            switched = render_export_mp4(project, req.model_copy(update={"filename": "switched"}))
            self.assertEqual(Path(master["mp4_path"]).read_bytes(), Path(switched["mp4_path"]).read_bytes())
            # Simulate an audio paste onto B; camera cuts must still keep the master sound.
            cut.overlay_audio_enabled = True
            cut.transform.fit_mode = "cover"
            project.aspect_ratio = "9:16"
            video = render_export_mp4(project, req.model_copy(update={
                "filename": "vertical", "export_format": "mp4", "resolution": "720p", "fps": 24,
                "range_start": 2.5, "range_end": 3.5,
            }))
            rgb = subprocess.check_output(
                [FFMPEG_BIN, "-v", "error", "-i", video["mp4_path"], "-vf", "scale=18:32",
                 "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            frames = np.frombuffer(rgb, dtype=np.uint8).reshape(-1, 32, 18, 3)
            self.assertGreater(int(frames[3, 16, 9, 0]), 200)
            self.assertGreater(int(frames[-3, :, :, 2].min()), 200)

    def test_wind_reduction_and_matched_monitoring(self):
        with isolated_project() as (project, folder, _):
            x = np.arange(48000) / 16000
            sound = 0.24 * np.sin(2*np.pi*45*x) + 0.11 * np.sin(2*np.pi*640*x)
            a = add_local_asset_to_project(project, _record(folder, "wind", sound, "red"))
            settings = AudioClipSettings(wind_reduction=0.95, voice_enhance=True,
                                         voice_enhance_strength=0.68, denoise_enabled=True)
            res = TestClient(app).post(f"/api/projects/{project.id}/sound/compare", json={
                "asset_id": a.id, "audio": settings.model_dump(), "start": 0.1, "duration": 2.5,
            })
            self.assertEqual(res.status_code, 200, res.text)
            levels, ratios = [], []
            for side in ("before", "after"):
                path = folder / f"{side}.wav"
                path.write_bytes(base64.b64decode(res.json()[side]))
                levels.append(measure_loudness(path)["integrated_lufs"])
                waveform, sr = sf.read(path)
                mag = np.abs(np.fft.rfft(waveform[:, 0]))
                frequencies = np.fft.rfftfreq(len(waveform), 1/sr)
                ratios.append(mag[frequencies < 85].max() / mag[frequencies > 500].max())
            self.assertLess(abs(levels[0]-levels[1]), 0.25)
            self.assertLess(ratios[1], ratios[0] * 0.25)
