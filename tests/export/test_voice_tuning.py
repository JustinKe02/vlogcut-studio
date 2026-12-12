"""Offline audio checks. All source media are synthetic and local to the test."""
import base64
import io
from pathlib import Path
import subprocess
import unittest

import numpy as np
import soundfile as sf
from pydantic import ValidationError

from tests.helpers import add_local_asset_to_project, isolated_project
from config import FFMPEG_BIN
from models import AudioClipSettings, ExportMp4Request
from services.media import render_export_mp4, voice_processing_filters
from services.storage import load_project, save_project
from services.voice_review import compare_voice, measure_loudness

RATE = 44100


def tone(hz, seconds=1):
    return 0.25 * np.sin(2 * np.pi * hz * np.arange(round(RATE * seconds)) / RATE)


def render(pcm, **settings):
    chain = voice_processing_filters(AudioClipSettings(**settings), len(pcm) / RATE)
    result = subprocess.run(
        [FFMPEG_BIN, "-v", "error", "-nostdin", "-f", "f32le", "-ar", str(RATE),
         "-ac", "1", "-i", "-", "-af", ",".join(chain), "-f", "f32le", "-"],
        input=pcm.astype("<f4").tobytes(), capture_output=True, timeout=15,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise AssertionError(result.stderr.decode(errors="replace"))
    return np.frombuffer(result.stdout, dtype="<f4")


def peak_hz(pcm, sample_rate=RATE):
    spectrum = np.fft.rfft(pcm * np.hanning(len(pcm)))
    return np.argmax(abs(spectrum)) * sample_rate / len(pcm)


class TestVoiceTuning(unittest.TestCase):
    def test_defaults_legacy_and_validation(self):
        self.assertEqual(voice_processing_filters(AudioClipSettings()), [])
        old = AudioClipSettings(voice_fx="radio")
        self.assertEqual(voice_processing_filters(old), voice_processing_filters(
            AudioClipSettings(voice_fx="radio", deess_strength=0, pitch_semitones=0)))
        for bad in ({"pitch_semitones": 13}, {"pitch_semitones": -13}, {"pitch_semitones": 1.5},
                    {"deess_strength": -0.01}, {"deess_strength": 1.01}):
            with self.assertRaises(ValidationError):
                AudioClipSettings(**bad)

    def test_deesser_suppresses_high_band_and_preserves_low_tone(self):
        pcm = np.concatenate([tone(500), tone(8000)])
        light = render(pcm, deess_strength=0.25)
        full = render(pcm, deess_strength=1)
        self.assertEqual(len(full), len(pcm))
        low_gain = np.linalg.norm(full[:RATE]) / np.linalg.norm(pcm[:RATE])
        self.assertAlmostEqual(low_gain, 1, delta=.02)
        self.assertLess(np.linalg.norm(full[RATE:]), .55 * np.linalg.norm(pcm[RATE:]))
        self.assertLess(np.linalg.norm(full[RATE:]), np.linalg.norm(light[RATE:]))

    def test_pitch_transposes_both_directions_without_duration_drift(self):
        for half_steps in [-12, -3, 1, 7, 12]:
            with self.subTest(steps=half_steps):
                pcm = tone(440, 1.37)
                out = render(pcm, pitch_semitones=half_steps)
                self.assertEqual(len(out), len(pcm))
                self.assertAlmostEqual(peak_hz(out), 440 * 2 ** (half_steps / 12), delta=2)
        short = tone(550, 0.04)
        out = render(short, pitch_semitones=12, voice_fx="radio")
        self.assertEqual(len(out), len(short))
        self.assertGreater(np.max(abs(out)), 0.03)

    def test_saved_clip_ab_preview_and_wav_export_agree(self):
        with isolated_project() as (project, folder, _):
            source = folder / "source.wav"
            sf.write(source, np.concatenate([tone(440), tone(8000)]), RATE)
            asset = add_local_asset_to_project(project, source)
            project.normalize_loudness = False
            project.clips[0].audio = AudioClipSettings(pitch_semitones=-12, deess_strength=.95)
            save_project(project)
            project = load_project(project.id)
            settings = project.clips[0].audio
            self.assertEqual((settings.pitch_semitones, settings.deess_strength), (-12, .95))
            ab = compare_voice(asset, settings, 0, 2)
            levels, waveforms = [], []
            for side in ["before", "after"]:
                wav = base64.b64decode(ab[side])
                pcm, rate = sf.read(io.BytesIO(wav), always_2d=True)
                self.assertEqual(len(pcm), 2 * rate)
                levels.append(measure_loudness(pcm=pcm.astype("<f4").tobytes())["integrated_lufs"])
                waveforms.append((pcm[:, 0], rate))
            self.assertAlmostEqual(*levels, delta=.25)
            self.assertAlmostEqual(peak_hz(waveforms[0][0][:RATE]), 440, delta=2)
            output = render_export_mp4(project, ExportMp4Request(
                filename="tuned", export_format="wav", use_hw_accel=False))
            path = Path(output["mp4_path"])
            pcm, rate = sf.read(path, always_2d=True)
            self.assertAlmostEqual(len(pcm) / rate, 2, delta=.001)
            for data, rate in (waveforms[1], (pcm[:, 0], rate)):
                low = data[rate // 5:4 * rate // 5]
                high = data[6 * rate // 5:9 * rate // 5]
                self.assertAlmostEqual(peak_hz(low, rate), 220, delta=2)
                self.assertAlmostEqual(peak_hz(high, rate), 4000, delta=3)
                self.assertLess(np.linalg.norm(high), .7 * np.linalg.norm(low))

    def test_mp4_retains_adjacent_clip_boundary_and_pitch_settings(self):
        # Independently transposed 48 kHz source clips must not move the edit.
        with isolated_project() as (project, folder, _):
            src = folder / "two-tones.mp4"
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.run([
                FFMPEG_BIN, "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                "color=gray:s=160x90:r=24:d=2", "-f", "lavfi", "-i",
                "sine=frequency=440:sample_rate=48000:duration=2",
                "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(src),
            ], check=True, creationflags=flags, timeout=15)
            add_local_asset_to_project(project, src)
            project.normalize_loudness = False
            first = project.clips[0]
            first.source_end = 1
            first.audio = AudioClipSettings(pitch_semitones=12, deess_strength=.4)
            project.clips.append(first.model_copy(update={
                "id": "second", "timeline_start": 1, "source_start": 1, "source_end": 2,
                "audio": AudioClipSettings(pitch_semitones=-12),
            }))
            result = render_export_mp4(project, ExportMp4Request(
                filename="adjacent", resolution="720p", fps=24, use_hw_accel=False))
            decoded = subprocess.check_output([
                FFMPEG_BIN, "-v", "error", "-nostdin", "-i", result["mp4_path"],
                "-map", "0:a:0", "-ar", str(RATE), "-ac", "1", "-f", "f32le", "-",
            ], creationflags=flags, timeout=15)
            audio = np.frombuffer(decoded, dtype="<f4")
            self.assertAlmostEqual(len(audio) / RATE, 2, delta=1 / 24)
            self.assertAlmostEqual(peak_hz(audio[:RATE]), 880, delta=2)
            self.assertAlmostEqual(peak_hz(audio[RATE:2*RATE]), 220, delta=2)
