"""Offline ASR regression tests. No model download, microphone or user footage."""
import tempfile
import threading
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
from models import MediaAsset
from services import presets, svip_ai, transcriber as asr
from services.tasks import TaskCancelledError


def segment(text, start, end, words=()):
    return SimpleNamespace(text=text, start=start, end=end, words=words)


class TranscriberEngineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.wav = self.root / "合成音频.wav"
        with wave.open(str(self.wav), "wb") as f:
            f.setparams((2, 2, 44100, 0, "NONE", ""))
            # The level changes at every second so a wrongly positioned seek is observable.
            f.writeframes(np.repeat(np.arange(1, 7, dtype="<i2") * 1000, 2 * 44100).tobytes())
        self.asset = MediaAsset(id="a", name="合成", duration=6, source_path=str(self.wav))

    def test_partial_download_is_not_ready_or_fetched_during_asr(self):
        wh = self.root / "faster_whisper"
        folder = wh / asr.WHISPER_REPOS["medium"][0]
        (folder / "blobs").mkdir(parents=True)
        (folder / "blobs" / "partial.incomplete").write_bytes(b"x" * 600_000)
        snapshot = folder / "snapshots" / "example"
        snapshot.mkdir(parents=True)
        for name in ("tokenizer.json", "config.json", "vocabulary.json"):
            (snapshot / name).write_text("{}")
        with patch.object(asr, "MODELS_DIR", self.root), patch.object(svip_ai, "MODELS_DIR", self.root), \
                patch.object(svip_ai, "_enumerate_windows_local_voices", return_value=[]), \
                patch.object(svip_ai, "get_strict_offline_mode", return_value=False), \
                patch.object(asr, "acquire_vram_slot") as gpu:
            self.assertFalse(svip_ai.get_offline_models_status()["whisper_medium_cached"])
            with self.assertRaisesRegex(RuntimeError, "尚未下载完整"):
                asr.transcribe_asset(self.asset, model_size="medium")
            with self.assertRaisesRegex(ValueError, "下载 Small"):
                asr.transcribe_asset(self.asset)
            gpu.assert_not_called()
            (snapshot / "model.bin").write_bytes(b"x" * 600_000)
            self.assertTrue(svip_ai.get_offline_models_status()["whisper_medium_cached"])
            self.assertEqual(asr.resolve_whisper_size(), "medium")
            self.assertEqual(asr.cached_whisper_path("medium", wh), snapshot)
            (snapshot / "tokenizer.json").unlink()
            self.assertFalse(svip_ai.get_offline_models_status()["whisper_medium_cached"])

    def test_model_priority_does_not_override_explicit_choice(self):
        for ready, expected in [({"medium", "small"}, "medium"), ({"small"}, "small"),
                                ({"small", "large-v3-turbo", "medium"}, "large-v3-turbo")]:
            with patch.object(asr, "MODELS_DIR", self.root), \
                    patch.object(asr, "cached_whisper_path", side_effect=lambda key, root: key in ready):
                self.assertEqual(asr.resolve_whisper_size(), expected)
                self.assertEqual(asr.resolve_whisper_size("small"), "small")

    def test_chinese_asr_priority_and_whisper_teleport_repair(self):
        with patch.object(asr, "MODELS_DIR", self.root), \
                patch.object(asr, "cached_qwen3_asr_dir", return_value=self.root / "qw"), \
                patch.object(asr, "cached_sensevoice_dir", return_value=self.root / "sv"), \
                patch.object(asr, "cached_whisper_path", return_value=self.root / "wh"):
            self.assertEqual(asr.resolve_whisper_size("auto", "zh"), "qwen3-asr")
            self.assertEqual(asr.resolve_whisper_size("sensevoice", "zh"), "sensevoice")
        with patch.object(asr, "MODELS_DIR", self.root), \
                patch.object(asr, "cached_qwen3_asr_dir", return_value=None), \
                patch.object(asr, "cached_sensevoice_dir", return_value=self.root / "sv"), \
                patch.object(asr, "cached_whisper_path", return_value=self.root / "wh"):
            self.assertEqual(asr.resolve_whisper_size("auto", "zh"), "sensevoice")
            self.assertEqual(asr.resolve_whisper_size("auto", "en"), "large-v3-turbo")

        # Verify the 50s BatchedInferencePipeline leading-word teleportation repair
        from models import TranscriptWord
        teleported = [
            TranscriptWord(word="加", start=0.97, end=1.79),
            TranscriptWord(word="一个", start=49.61, end=50.10),
            TranscriptWord(word="水煮蛋", start=50.10, end=50.87),
        ]
        repaired = asr._sanitize_whisper_words(teleported)
        self.assertGreater(repaired[0].start, 49.0)
        self.assertEqual(repaired[0].end, 49.61)

    @unittest.skipUnless(asr._asr_worker is not None, "Windows inference thread")
    @patch.object(asr, "_get_whisper_model")
    def test_task_and_direct_caller_share_one_recognition_thread(self, load):
        threads = []

        def decode(*args, **kwargs):
            threads.append(threading.current_thread())
            return [segment("你好", .2, .9)], None

        load.return_value.transcribe.side_effect = decode
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(asr.transcribe_asset, self.asset, model_size="small").result(timeout=8)
        asr.transcribe_asset(self.asset, model_size="small")
        self.assertEqual(len(threads), 2)
        self.assertIs(threads[0], threads[1])
        self.assertIsNot(threads[0], threading.main_thread())

    def test_weak_speech_gain_is_bounded_and_silence_is_not_amplified(self):
        quiet = np.array([0.0002, -0.0002], dtype=np.float32)
        np.testing.assert_allclose(asr._prepare_speech(quiet), quiet * 32)
        for level in [0, 1e-7, .05, 1]:
            audio = np.full(512, level, dtype=np.float32)
            np.testing.assert_array_equal(asr._prepare_speech(audio), audio)
        peaks = np.zeros(16000, dtype=np.float32)
        peaks[123] = .55
        self.assertAlmostEqual(float(asr._prepare_speech(peaks).max()), .95, places=5)

    def test_mixed_language_names_are_not_treated_as_noise(self):
        def phrase(text):
            return segment(text, 0, 1, [SimpleNamespace(probability=.60)])
        for text in ("去 Apple Park", "New York", "Action 5 Pro", "深圳湾"):
            self.assertTrue(asr._credible_speech(phrase(text), None, "zh"))
        self.assertTrue(asr._credible_speech(phrase("go home"), None, "en"))
        self.assertTrue(asr._credible_speech(phrase("go home"), "go home", "zh"))
        self.assertFalse(asr._credible_speech(phrase("go home"), None, "zh"))

    @patch.object(asr, "_get_whisper_model")
    def test_old_example_glossary_is_not_dictated_and_real_terms_are_respected(self, load):
        path = self.root / "presets.json"
        model = load.return_value
        model.transcribe.return_value = ([segment("大江东去", .4, 2.2)], None)
        with patch.object(presets, "PRESETS_PATH", path):
            presets.save_user_presets(dict(presets._OLD_GLOSSARY_EXAMPLES))
            original = path.read_bytes()
            rows = asr.transcribe_asset(self.asset, model_size="small", detect_silence=False)
            self.assertEqual(path.read_bytes(), original)
            self.assertEqual(rows[0].text, "大江东去")
            args = model.transcribe.call_args.kwargs
            self.assertIsNone(args["hotwords"])
            self.assertNotRegex(args["initial_prompt"] or "", r"[\w]")
            self.assertGreaterEqual(args["vad_parameters"]["min_speech_duration_ms"], 120)
            presets.update_glossary(["深圳湾", "小林", "深圳湾"], [])
            asr.transcribe_asset(self.asset, model_size="small")
            self.assertEqual(model.transcribe.call_args.kwargs["hotwords"], "深圳湾、小林")
            asr.transcribe_asset(self.asset, model_size="small", language="en")
            self.assertIsNone(model.transcribe.call_args.kwargs["hotwords"])

    @patch.object(asr, "_get_whisper_model")
    def test_low_confidence_and_glossary_echo_do_not_become_captions(self, load):
        noise = segment("噪音", .1, .5, [SimpleNamespace(word="噪音", start=.1, end=.5, probability=.15)])
        noise.avg_logprob = -1.4
        good = segment("小林", 2., 3., [SimpleNamespace(word="小林", start=2., end=3., probability=.9)])
        load.return_value.transcribe.return_value = ([
            noise, segment("小林、深圳湾。", .6, 1.3), segment("字幕by某某", 1.4, 1.9), good
        ], None)
        with patch.object(asr, "load_user_presets", return_value={"glossary_terms": ["小林", "深圳湾"]}):
            rows = asr.transcribe_asset(self.asset, model_size="small", detect_silence=False)
        self.assertEqual([(s.text, s.source_start, s.source_end) for s in rows], [("小林", 2., 3.)])

    @unittest.skipUnless(asr._chinese_converter() is not None, "Optional Chinese conversion package")
    @patch.object(asr, "_get_whisper_model")
    def test_simplify_phrases_before_glossary_with_matching_word_times(self, load):
        words = [SimpleNamespace(word=w, start=i * .4, end=(i + 1) * .4) for i, w in enumerate("開車去濱江?")]
        load.return_value.transcribe.return_value = ([segment("開車去濱江?", 0, 2.4, words)], None)
        with patch.object(asr, "load_user_presets", return_value={
                "glossary_replacements": [{"wrong": "滨江", "right": "滨江大道"}]}):
            rows = asr.transcribe_asset(self.asset, model_size="small", detect_silence=False)
        self.assertEqual(rows[0].text, "开车去滨江大道？")
        self.assertEqual("".join(w.word for w in rows[0].words), rows[0].text)
        self.assertEqual((rows[0].words[3].start, rows[0].words[3].end), (1.2, 2.0))

    @patch.object(asr, "_get_whisper_model")
    def test_seek_only_selected_range_keep_absolute_coordinates(self, load):
        words = [SimpleNamespace(start=.75, end=.95, word="大"),
                 SimpleNamespace(start=.95, end=1.25, word="江")]
        model = load.return_value
        model.transcribe.return_value = ([segment("大江", .75, 1.25, words)], None)
        progress = []
        with patch.object(asr, "load_user_presets", return_value={
                "glossary_replacements": [{"wrong": "大江", "right": "大疆"}]}):
            rows = asr.transcribe_asset(self.asset, model_size="small", source_start=2, source_end=4,
                                        progress_cb=lambda pct, msg: progress.append(pct))
        audio = model.transcribe.call_args.args[0]
        self.assertEqual(audio.shape, (32000,))
        self.assertAlmostEqual(float(audio[3000]), 3000 / 32768, places=4)
        self.assertAlmostEqual(float(audio[-3000]), 4000 / 32768, places=4)
        self.assertEqual([(s.source_start, s.source_end) for s in rows], [(2, 2.75), (2.75, 3.25), (3.25, 4)])
        self.assertEqual([s.is_silence for s in rows], [True, False, True])
        self.assertEqual(rows[1].text, "大疆")
        self.assertEqual("".join(w.word for w in rows[1].words), "大疆")
        self.assertEqual([(w.start, w.end) for w in rows[1].words], [(2.75, 2.95), (2.95, 3.25)])
        self.assertEqual(progress, sorted(progress))
        self.assertEqual(progress[-1], 100)

    @patch.object(asr, "_get_whisper_model")
    def test_subframe_bounds_mixed_text_and_words_and_no_double_replacement(self, load):
        model = load.return_value
        word = SimpleNamespace(start=-.1, end=.4, word="车")
        model.transcribe.return_value = ([segment("车", 0, .4, [word]), segment("第二句", .8, 3)], None)
        with patch.object(asr, "load_user_presets", return_value={
                "glossary_replacements": [{"wrong": "车", "right": "汽车"}]}):
            rows = asr.transcribe_asset(self.asset, model_size="small", source_start=1.0004, source_end=2.9996, language="en")
        self.assertEqual([s.text for s in rows], ["汽车", "第二句"])
        self.assertEqual(rows[0].words[0].word, "汽车")
        self.assertEqual(rows[0].words[0].start, 1.0004)
        self.assertEqual(rows[0].source_start, 1.0004)
        self.assertEqual(rows[1].source_end, 2.9996)
        self.assertIsNone(model.transcribe.call_args.kwargs["initial_prompt"])

    def test_long_decode_preserves_every_sample_and_offset(self):
        full = list(asr._audio_blocks(self.wav, .25, 5.5))[0][1]
        with patch.object(asr, "_BLOCK_SEC", 3):
            pieces = list(asr._audio_blocks(self.wav, .25, 5.5))
        self.assertGreater(len(pieces), 1)
        position = 0
        for start, samples in pieces:
            self.assertAlmostEqual(start, .25 + position / 16000)
            position += len(samples)
        np.testing.assert_array_equal(full, np.concatenate([samples for _, samples in pieces]))

    @patch.object(asr, "_get_whisper_model")
    def test_cancel_during_decode_and_before_loading(self, load):
        with self.assertRaises(TaskCancelledError):
            asr.transcribe_asset(self.asset, cancel_check=lambda: True)
        load.assert_not_called()
        cancelled = False

        def stream():
            nonlocal cancelled
            cancelled = True
            yield segment("不应写入", .2, .5)

        load.return_value.transcribe.return_value = (stream(), None)
        with self.assertRaises(TaskCancelledError):
            asr.transcribe_asset(self.asset, model_size="small", cancel_check=lambda: cancelled)

    @patch.object(asr, "_get_whisper_model")
    def test_gpu_batch_oom_retries_without_duplicate_subtitles(self, load):
        def interrupted():
            yield segment("重复", .5, 1.5)
            raise RuntimeError("CUDA out of memory")

        fake_whisper = MagicMock()
        fake_whisper.BatchedInferencePipeline.return_value.transcribe.return_value = (interrupted(), None)
        load.return_value.model.device = "cuda"
        load.return_value.transcribe.return_value = ([segment("最终版", .5, 1.5)], None)
        blocks = ((0, np.zeros(31 * 16000, dtype=np.float32)) for _ in range(1))
        self.asset.duration = 31
        with patch.dict("sys.modules", {"faster_whisper": fake_whisper}), \
                patch.object(asr, "_audio_blocks", return_value=blocks):
            rows = asr.transcribe_asset(self.asset, model_size="small", detect_silence=False)
        self.assertEqual([s.text for s in rows], ["最终版"])
        load.return_value.transcribe.assert_called_once()


if __name__ == "__main__":
    unittest.main()
