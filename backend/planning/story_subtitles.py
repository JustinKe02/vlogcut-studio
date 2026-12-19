"""Draft captions for retained source ranges only. Never transcribe the music mix."""
import logging
import re
import subprocess
import wave
from pathlib import Path

import numpy as np

from config import FFMPEG_BIN, MODELS_DIR
from models import TranscriptWord
from services.chinese_asr import cached_qwen3_asr_dir, cached_sensevoice_dir, transcribe_audio_sherpa
from services.presets import load_user_presets
from services.transcriber import _get_whisper_model, _normalize_words, _split_words_into_subtitles

RATE = 16000
log = logging.getLogger(__name__)


def _read_audio(asset, start, end):
    wav = Path(asset.audio_wav_path or "")
    if wav.is_file():
        try:
            from scipy.signal import resample_poly
            with wave.open(str(wav), "rb") as f:
                if f.getsampwidth() == 2:
                    rate = f.getframerate()
                    f.setpos(round(start * rate))
                    data = f.readframes(round((end - start) * rate))
                    mono = np.frombuffer(data, "<i2").reshape(-1, f.getnchannels()).mean(1, dtype=np.float32)
                    return resample_poly(mono / 32768, RATE, rate)
        except (ImportError, wave.Error, OSError, EOFError):
            pass
    source = wav if wav.is_file() else Path(asset.source_path)
    if not source.is_file():
        raise FileNotFoundError(source)
    pcm = subprocess.run([
        FFMPEG_BIN, "-nostdin", "-v", "error", "-ss", str(start), "-t", str(end-start),
        "-i", str(source), "-vn", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "pipe:1",
    ], check=True, capture_output=True, timeout=60)
    return np.frombuffer(pcm.stdout, "<f4")


def _speech(audio):
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    return get_speech_timestamps(audio, VadOptions(
        threshold=0.38, min_speech_duration_ms=200, min_silence_duration_ms=450,
        speech_pad_ms=180, max_speech_duration_s=14,
    ))


def _recognize(model, audio, asset_id, offset, end, replacements):
    segments, _ = model.transcribe(
        audio, language="zh", beam_size=5, word_timestamps=True,
        condition_on_previous_text=False, vad_filter=False, initial_prompt="简体中文。", temperature=0,
    )
    for segment in segments:
        if (not segment.words or segment.no_speech_prob > .55 or segment.avg_logprob < -.9
                or segment.compression_ratio > 2.4
                or sum(w.probability for w in segment.words) / len(segment.words) < .44
                or re.search(r"字幕\s*(?:by|组|提供)|优优独播|简体中文|(.{1,4})\1{4,}", segment.text, re.I)):
            continue
        words = []
        for w in segment.words:
            start = max(offset, round(offset + w.start, 3))
            stop = min(end, round(offset + w.end, 3))
            if w.word.strip() and stop > start:
                words.append(TranscriptWord(word=w.word, start=start, end=stop))
        for sub in _split_words_into_subtitles(asset_id, words, max_chars=16, replacements=replacements):
            # The splitter rounds to milliseconds. Clip boundaries can be finer.
            sub.source_start, sub.source_end = sub.words[0].start, sub.words[-1].end
            if (sub.source_end - sub.source_start >= .18
                    and len(re.sub(r"[\W_]", "", sub.text)) >= 2):
                yield sub


def _preferred_story_chinese_model() -> str | None:
    if cached_qwen3_asr_dir(MODELS_DIR):
        return "qwen3-asr"
    if cached_sensevoice_dir(MODELS_DIR):
        return "sensevoice"
    return None


def caption_shots(project, clips, warnings):
    assets = {a.id: a for a in project.assets}
    model = None
    presets = load_user_presets()
    replacements = presets.get("glossary_replacements") or []
    glossary_terms = presets.get("glossary_terms") or []
    # Respect existing edits (including hidden/deleted dialogue). An independent
    # title on the old timeline cannot be used to time speech in the new edit.
    occupied = [s for s in project.subtitles if s.asset_id and not s.is_silence
                and s.timeline_start is None and s.timeline_end is None]
    failed = 0
    for c in clips:
        asset = assets[c.asset_id]
        if (c.track != "V1" or c.audio_policy == "mute_broll" or not asset.has_audio
                or asset.media_type != "video"):
            continue
        if any(s.asset_id == c.asset_id and s.source_start <= c.source_start
               and c.source_end <= s.source_end for s in occupied):
            continue
        try:
            audio = _read_audio(asset, c.source_start, c.source_end)
            if not len(audio):
                raise ValueError("empty audio")
            preferred = _preferred_story_chinese_model() if isinstance(audio, np.ndarray) else None
            if preferred:
                words = transcribe_audio_sherpa(
                    audio,
                    offset=c.source_start,
                    model_size=preferred,
                    language="zh",
                    min_silence_sec=0.55,
                    hotword_terms=glossary_terms,
                    models_dir=MODELS_DIR,
                )
                _normalize_words(words)
                generated = _split_words_into_subtitles(
                    c.asset_id,
                    words,
                    max_chars=16,
                    max_gap=0.55,
                    replacements=replacements,
                    punctuation_mode="clean",
                    remove_fillers=True,
                    smart_breaks=True,
                )
                for sub in generated:
                    sub.source_start, sub.source_end = sub.words[0].start, sub.words[-1].end
                    if (sub.source_end - sub.source_start >= .18
                            and len(re.sub(r"[\W_]", "", sub.text)) >= 2
                            and not any(s.asset_id == c.asset_id and s.source_start < sub.source_end
                                        and sub.source_start < s.source_end for s in occupied)):
                        occupied.append(sub)
                        c.generated_subtitles.append(sub)
                        c.subtitle_ids.append(sub.id)
                continue
            # Fallback to local Whisper when Chinese ASR models are not installed
            for region in _speech(audio):
                a, b = region["start"], region["end"]
                start = c.source_start + a / RATE
                stop = min(c.source_end, c.source_start + b / RATE)
                if model is None:
                    try:
                        model = _get_whisper_model("small", local_only=True)
                    except Exception:
                        log.warning("Local speech model unavailable", exc_info=True)
                        warnings.append("自动字幕未完成。请在模型中心检查 Qwen3-ASR / SenseVoice 或 Faster-Whisper 本机缓存，已有字幕仍保留。")
                        return
                for sub in _recognize(model, audio[a:b], c.asset_id, start, stop, replacements):
                    if not any(s.asset_id == c.asset_id and s.source_start < sub.source_end
                               and sub.source_start < s.source_end for s in occupied):
                        occupied.append(sub)
                        c.generated_subtitles.append(sub)
                        c.subtitle_ids.append(sub.id)
        except Exception:
            failed += 1
            log.warning("Cannot caption shot %s", c.segment_id, exc_info=True)
    if failed:
        warnings.append(f"{failed} 个镜头未完成自动字幕，请检查原声音频和本机识别环境。")
    elif not any(c.subtitle_ids for c in clips):
        warnings.append("入选片段未识别到清晰对白，字幕轨为空。")
