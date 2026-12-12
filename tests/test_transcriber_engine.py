"""Offline ASR regression tests. No model download, microphone or user footage."""
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
from models import MediaAsset
from services import svip_ai, transcriber as asr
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

    @patch.object(asr, "_get_whisper_model")
    def test_seek_only_selected_range_keep_absolute_coordinates(self, load):
        words = [SimpleNamespace(start=.75, end=.95, word="大"),
                 SimpleNamespace(start=.95, end=1.25, word="江")]
        model = load.return_value
        model.transcribe.return_value = ([segment("大江", .75, 1.25, words)], None)
        progress = []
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
