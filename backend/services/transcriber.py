import math
import re
import subprocess
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import lru_cache, wraps
from pathlib import Path
from typing import Callable, List, Optional

import numpy as np

from config import FFMPEG_BIN, MODELS_DIR
from models import MediaAsset, SubtitleSegment, TranscriptWord
from services.chinese_asr import (
    cached_qwen3_asr_dir,
    cached_sensevoice_dir,
    denoise_speech_audio,
    transcribe_audio_sherpa,
)
from services.presets import build_whisper_glossary_prompt, load_user_presets
from services.subtitle_postprocess import (
    PunctuationMode,
    _glossary_rules,
    apply_glossary_replacements as _apply_glossary_replacements,
    correct_glossary_words as _correct_glossary_words,
    split_words_into_subtitles as _split_words_into_subtitles,
)
from services.tasks import TaskCancelledError
from services.vram_manager import acquire_vram_slot, register_vram_model

WHISPER_REPOS = {
    "small": ("models--Systran--faster-whisper-small",),
    "medium": ("models--Systran--faster-whisper-medium",),
    "large-v3-turbo": (
        "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo",
        "models--deepdml--faster-whisper-large-v3-turbo-ct2",
    ),
}
SHERPA_ASR_MODELS = ("qwen3-asr", "sensevoice")
ALL_ASR_MODELS = ("qwen3-asr", "sensevoice", "large-v3-turbo", "medium", "small")
ASR_MODEL_LABELS = {
    "qwen3-asr": "Qwen3-ASR 0.6B (中文高精度)",
    "sensevoice": "SenseVoice (极速中英粤日韩)",
    "large-v3-turbo": "Whisper Large-v3 Turbo",
    "medium": "Whisper Medium",
    "small": "Whisper Small",
}

_RATE = 16_000
_BLOCK_SEC = 120
_whisper_cache: dict = {}
_whisper_lock = threading.Lock()
# Windows can fail at process exit (0xC0000409) after the cached CUDA model
# is called first from a task thread and then directly from the main thread.
# Keep decoding on the same worker for both the editor and direct callers.
_asr_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="vlogcut-asr") if sys.platform == "win32" else None


def _on_recognition_thread(fn):
    @wraps(fn)
    def run(*args, **kwargs):
        if _asr_worker is None:
            return fn(*args, **kwargs)
        return _asr_worker.submit(fn, *args, **kwargs).result()
    return run


def cached_whisper_path(model_size: str, root: Path) -> Optional[Path]:
    """Find a usable local snapshot, never a partial download in blobs/."""
    for repo in WHISPER_REPOS.get(model_size, ()):
        snapshots = root / repo / "snapshots"
        try:
            candidates = sorted(snapshots.glob("*"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            continue
        for path in candidates:
            try:
                if ((path / "model.bin").stat().st_size > 500_000
                        and all((path / name).stat().st_size for name in ("config.json", "tokenizer.json"))
                        and any(v.is_file() and v.stat().st_size for v in
                                (path / "vocabulary.json", path / "vocabulary.txt"))):
                    return path
            except OSError:
                continue
    return None


def _is_model_ready(model_size: str) -> bool:
    if model_size == "qwen3-asr":
        return bool(cached_qwen3_asr_dir(MODELS_DIR))
    if model_size == "sensevoice":
        return bool(cached_sensevoice_dir(MODELS_DIR))
    return bool(cached_whisper_path(model_size, MODELS_DIR / "faster_whisper"))


def resolve_whisper_size(requested: str = "auto", language: Optional[str] = "zh") -> str:
    """Prefer the most accurate cached local model for the requested language."""
    if requested != "auto":
        return requested
    lang = (language or "zh").lower()
    if lang == "en":
        order = ("qwen3-asr", "large-v3-turbo", "sensevoice", "medium", "small")
    else:
        order = ("qwen3-asr", "sensevoice", "large-v3-turbo", "medium", "small")
    for size in order:
        if _is_model_ready(size):
            return size
    raise ValueError("本机还没有可用的语音识别模型，请到模型中心下载 Qwen3-ASR / SenseVoice 或下载 Small")


resolve_speech_model = resolve_whisper_size


def _unload_whisper() -> None:
    with _whisper_lock:
        _whisper_cache.clear()


register_vram_model("whisper", _unload_whisper)


def _detect_cuda_available() -> bool:
    try:
        import ctranslate2

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def _get_whisper_model(model_size: str, *, local_only: bool = True):
    # Downloads belong to the model hub. Never hold the GPU queue while fetching weights.
    path = cached_whisper_path(model_size, MODELS_DIR / "faster_whisper")
    if not path:
        raise RuntimeError(
            f"本机 Faster-Whisper ({model_size}) 模型尚未下载完整。"
            "请切换到已缓存的模型，或先在「离线/缓存」模型中心下载。"
        )
    with _whisper_lock:
        if path in _whisper_cache:
            return _whisper_cache[path]

    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise RuntimeError("本机尚未安装 Faster-Whisper，请先安装语音识别依赖。") from exc

    use_cuda = _detect_cuda_available()
    if use_cuda:
        acquire_vram_slot("whisper", evict_others=True)
    with _whisper_lock:
        if path in _whisper_cache:
            return _whisper_cache[path]
        _whisper_cache.clear()
        try:
            model = WhisperModel(str(path), device="cuda" if use_cuda else "cpu",
                                 compute_type="float16" if use_cuda else "int8", local_files_only=True)
        except RuntimeError:
            if not use_cuda:
                raise
            model = WhisperModel(str(path), device="cpu", compute_type="int8", local_files_only=True)
        _whisper_cache[path] = model
        return model


@lru_cache(maxsize=1)
def _chinese_converter():
    try:
        from opencc import OpenCC
    except ImportError:
        return None  # Keep older offline installations usable until their next dependency update.
    return OpenCC("t2s")


def _simplify_chinese(text: str) -> str:
    if not re.search(r"[\u3400-\u9fff]", text):
        return text
    converter = _chinese_converter()
    if converter:
        text = converter.convert(text)
    return re.sub(r"(?<=[\u3400-\u9fff])([,?!])", lambda m: {",": "，", "?": "？", "!": "！"}[m[1]], text)


def _normalize_words(words: List[TranscriptWord]) -> None:
    # Convert whole phrases before matching the user's simplified-Chinese spellings.
    raw = "".join(w.word for w in words)
    converted = _simplify_chinese(raw)
    if converted == raw:
        return
    cursor = 0
    for word in words:
        end = cursor + len(word.word)
        word.word = converted[cursor:end] if len(raw) == len(converted) else _simplify_chinese(word.word)
        cursor = end


def _prepare_speech(audio: np.ndarray) -> np.ndarray:
    """Recover quiet dialogue before voice detection without clipping or amplifying digital silence."""
    rms = float(np.sqrt(np.mean(audio * audio))) if audio.size else 0
    if 1e-5 <= rms < .01:
        peak = float(np.max(np.abs(audio)))
        if peak < .95:
            return audio * min(32., .04 / rms, .95 / peak)
    return audio


def _credible_speech(segment, hotwords: Optional[str], language: Optional[str]) -> bool:
    # Batch decoding bypasses Whisper's no-speech and repetition checks.
    logprob = getattr(segment, "avg_logprob", 0)
    if getattr(segment, "no_speech_prob", 0) > .6 and logprob < -1:
        return False
    text = segment.text.strip()
    if not re.search(r"\w", text) or re.search(r"字幕\s*(?:by|组提供)|优优独播剧场|(.{1,4})\1{5,}", text, re.I):
        return False
    if hotwords and "、" in hotwords and text.rstrip("。.!！") == hotwords:
        return False
    probs = [w.probability for w in segment.words or () if hasattr(w, "probability")]
    if probs:
        confidence = sum(probs) / len(probs)
        if confidence < .25 or (logprob < -1 and confidence < .50):
            return False
        # Short bursts of background noise can decode as an unrelated foreign
        # sentence. Preserve names, model numbers and mixed-language dialogue.
        if (language == "zh" and confidence < .7 and not text.istitle()
                and re.fullmatch(r"[a-zA-Z]+(?:[, ]+[a-zA-Z]+)+[.!?,]?", text)
                and not any(term.casefold() in text.casefold() for term in (hotwords or "").split("、") if term)):
            return False
    return True


def _sanitize_whisper_words(raw_words: List[TranscriptWord]) -> List[TranscriptWord]:
    """Repair Whisper BatchedInferencePipeline DTW boundary teleportation across silence gaps.

    When faster-whisper concatenates VAD speech chunks, its first word token can occasionally
    stretch 10-50s back to the previous silence boundary (e.g. '加' at 0.97s before '一个水煮蛋'
    at 49.61s). Pull any isolated single-token outlier tightly against its own sentence.
    """
    if len(raw_words) < 2:
        return raw_words
    fixed = list(raw_words)
    # Fix leading single-word teleportation: word[0] sits > 3.0s before word[1] inside one segment
    if len(fixed) >= 2 and fixed[1].start - fixed[0].end > 3.0 and len(fixed[0].word.strip()) <= 3:
        dur = min(0.35, max(0.08, fixed[0].end - fixed[0].start))
        new_end = fixed[1].start
        new_start = max(0.0, new_end - dur)
        fixed[0] = fixed[0].model_copy(update={"start": round(new_start, 3), "end": round(new_end, 3)})
    # Fix trailing single-word teleportation: last word sits > 3.0s after prev word inside one segment
    if len(fixed) >= 2 and fixed[-1].start - fixed[-2].end > 3.0 and len(fixed[-1].word.strip()) <= 3:
        dur = min(0.35, max(0.08, fixed[-1].end - fixed[-1].start))
        new_start = fixed[-2].end
        fixed[-1] = fixed[-1].model_copy(update={"start": round(new_start, 3), "end": round(new_start + dur, 3)})
    return fixed


class AudioDecodeError(RuntimeError):
    """A particular source range could not be read. Other cuts can still run."""


def _audio_blocks(path: Path, start: float, end: Optional[float]):
    """Decode one bounded, mono 16-kHz stream, including for long original movies."""
    command = [FFMPEG_BIN, "-nostdin", "-v", "error", "-ss", str(start), "-i", str(path)]
    if end is not None:
        command += ["-t", str(end - start)]
    command += ["-map", "0:a:0", "-vn", "-ac", "1", "-ar", str(_RATE), "-f", "s16le", "pipe:1"]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=flags) as proc:
        try:
            pending = b""
            position = 0
            block_bytes = _BLOCK_SEC * _RATE * 2
            while True:
                data = pending + proc.stdout.read(block_bytes + 2 - len(pending))
                if not data:
                    break
                audio = np.frombuffer(data, dtype="<i2").astype(np.float32)
                audio /= 32768
                pending = b""
                if len(data) > block_bytes:
                    audio = audio[:-1]
                    # Prefer a quiet 100 ms interval at a block boundary. Carry the
                    # remainder forward exactly once, with sample-based offsets.
                    window = _RATE // 10
                    levels = np.mean(np.abs(audio[-2 * _RATE:]).reshape(-1, window), axis=1)
                    cut = len(audio) - 2 * _RATE + int(levels.argmin()) * window + window // 2
                    pending = data[cut * 2:]
                    audio = audio[:cut]
                yield start + position / _RATE, audio
                position += len(audio)
            if proc.wait() or not position:
                raise AudioDecodeError(f"无法读取「{path.name}」选定区间的音频，请检查音轨或源文件")
        finally:
            if proc.poll() is None:
                proc.kill()


@_on_recognition_thread
def transcribe_asset(
    asset: MediaAsset,
    model_size: str = "auto",
    language: Optional[str] = "zh",
    detect_silence: bool = True,
    min_silence_sec: float = 0.65,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    *,
    source_start: float = 0.0,
    source_end: Optional[float] = None,
    max_chars: Optional[int] = None,
    punctuation_mode: PunctuationMode = "keep",
    remove_fillers: bool = False,
    denoise: bool = False,
    smart_breaks: bool = False,
) -> List[SubtitleSegment]:
    """Recognize just the requested audio. Return absolute source times, including words and pauses."""
    if not asset.has_audio:
        return []
    start = source_start
    end = source_end
    if asset.duration > 0:
        end = min(end, asset.duration) if end is not None else asset.duration
    if not math.isfinite(start) or start < 0 or (end is not None and (not math.isfinite(end) or end <= start)):
        raise ValueError("字幕识别区间无效，请检查片段入点和出点")

    paths = (asset.vocals_wav_path, asset.audio_wav_path, asset.source_path)
    path = next((Path(p) for p in paths if p and Path(p).is_file()), None)
    if not path:
        raise FileNotFoundError(f"素材 {asset.name} 尚未提取音频 WAV 且源文件不可用")
    label = "纯人声轨" if str(path) == asset.vocals_wav_path else "原声轨"

    def check_cancelled():
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")

    check_cancelled()
    model_size = resolve_whisper_size(model_size, language=language)
    is_sherpa = model_size in SHERPA_ASR_MODELS
    model_label = ASR_MODEL_LABELS.get(model_size, model_size)

    if progress_cb:
        progress_cb(2, f"正在准备本地 {model_label} · {asset.name} · {label}")

    model = None
    device = "CPU"
    if not is_sherpa:
        model = _get_whisper_model(model_size)
        check_cancelled()
        cuda = getattr(getattr(model, "model", None), "device", None) == "cuda"
        device = "GPU" if cuda else "CPU"
    else:
        check_cancelled()
        device = "本地中文引擎"

    duration = end - start if end is not None else 0
    if progress_cb:
        length = f" {duration:.1f} 秒" if duration else ""
        den_tag = " · 降噪增强" if denoise else ""
        progress_cb(8, f"{device} · 正在读取{label}{length}{den_tag}")

    lang = language if language and language != "auto" else None
    presets = load_user_presets()
    glossary_terms = presets.get("glossary_terms") or []
    glossary_reps = presets.get("glossary_replacements") or []
    hotwords = build_whisper_glossary_prompt(glossary_terms) if lang == "zh" else None

    effective_max_chars = max_chars if max_chars is not None else (18 if smart_breaks else 22)
    speech_subs: List[SubtitleSegment] = []
    all_words: List[TranscriptWord] = []
    last_reported = -1.0
    stop = start

    def report(at: float, detail: str = ""):
        nonlocal last_reported
        if progress_cb and at > last_reported:
            last_reported = at
            elapsed = at - start
            pct = 10 + 80 * min(1.0, elapsed / duration) if duration else 10
            total = f" / {duration:.1f}" if duration else ""
            suffix = f" · {detail}" if detail else ""
            progress_cb(pct, f"{device} · {model_size} · 正在识别{label} {elapsed:.1f}{total} 秒{suffix}")

    def flush_words():
        if lang in ("zh", "yue", None):
            _normalize_words(all_words)
        for sub in _split_words_into_subtitles(
            asset.id,
            all_words,
            max_chars=effective_max_chars,
            max_gap=min_silence_sec,
            replacements=glossary_reps,
            punctuation_mode=punctuation_mode,
            remove_fillers=remove_fillers,
            smart_breaks=smart_breaks,
        ):
            # Keep sub-frame trim boundaries exact after the splitter rounds to ms.
            sub.source_start, sub.source_end = sub.words[0].start, sub.words[-1].end
            if sub.source_end > sub.source_start:
                speech_subs.append(sub)
        all_words.clear()

    if is_sherpa:
        with closing(_audio_blocks(path, start, end)) as blocks:
            for offset, audio in blocks:
                check_cancelled()
                audio = _prepare_speech(audio)
                block_dur = len(audio) / _RATE
                stop = offset + block_dur
                if end is not None and stop >= end - 1 / _RATE:
                    stop = end
                report(offset)

                def _block_prog(frac: float, msg: str):
                    report(min(stop, offset + frac * block_dur), msg)

                block_words = transcribe_audio_sherpa(
                    audio,
                    offset=offset,
                    model_size=model_size,
                    language=lang,
                    min_silence_sec=min_silence_sec,
                    hotword_terms=glossary_terms if lang in ("zh", "yue", None) else None,
                    denoise=denoise,
                    progress_cb=_block_prog,
                    cancel_check=cancel_check,
                    models_dir=MODELS_DIR,
                )
                for w in block_words:
                    ws = min(stop, max(offset, w.start))
                    we = min(stop, max(ws + 0.01, w.end))
                    if ws < stop:
                        all_words.append(w.model_copy(update={"start": round(ws, 3), "end": round(we, 3)}))
                report(stop)
    else:
        cuda = device == "GPU"
        params = dict(
            language=lang, beam_size=5, word_timestamps=True, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": int(min_silence_sec * 1000),
                            "min_speech_duration_ms": 180, "speech_pad_ms": 250},
            # Punctuation alone encourages sentence boundaries without providing words to parrot.
            initial_prompt="，。" if lang == "zh" and not hotwords else None, hotwords=hotwords or None,
            condition_on_previous_text=False, temperature=0.0,
        )
        batch_size = (4 if model_size == "small" else 2) if cuda else 1

        with closing(_audio_blocks(path, start, end)) as blocks:
            for offset, audio in blocks:
                check_cancelled()
                audio = _prepare_speech(audio)
                if denoise:
                    audio = denoise_speech_audio(audio, models_dir=MODELS_DIR)
                stop = offset + len(audio) / _RATE
                if end is not None and stop >= end - 1 / _RATE:
                    stop = end

                report(offset)
                # Long recordings can share one GPU forward pass across several
                # windows. A failed batch is retried before appending any results.
                while True:
                    batched = batch_size > 1 and len(audio) > 30 * _RATE
                    try:
                        if batched:
                            from faster_whisper import BatchedInferencePipeline
                            segments, _ = BatchedInferencePipeline(model).transcribe(audio, batch_size=batch_size, **params)
                        else:
                            segments, _ = model.transcribe(audio, **params)
                        recognized = []
                        for segment in segments:
                            check_cancelled()
                            report(min(stop, offset + segment.end))
                            if _credible_speech(segment, hotwords, lang):
                                recognized.append(segment)
                        break
                    except RuntimeError as exc:
                        if not batched or "out of memory" not in str(exc).lower():
                            raise
                        batch_size = 1
                        check_cancelled()

                for seg in recognized:
                    seg_words: List[TranscriptWord] = []
                    for w in seg.words or ():
                        if not w.word.strip() or w.end <= 0 or w.end < w.start or offset + w.start >= stop:
                            continue
                        seg_words.append(TranscriptWord(
                            word=w.word, start=min(stop, max(offset, round(offset + w.start, 3))),
                            end=min(stop, max(offset, round(offset + w.end, 3))),
                        ))
                    if seg_words:
                        all_words.extend(_sanitize_whisper_words(seg_words))
                    elif seg.text.strip():
                        a = max(offset, round(offset + seg.start, 3))
                        b = min(stop, round(offset + seg.end, 3))
                        if b > a:
                            flush_words()
                            speech_subs.append(SubtitleSegment(
                                id=f"sub_{uuid.uuid4().hex[:8]}", asset_id=asset.id, source_start=a, source_end=b,
                                text=_apply_glossary_replacements(
                                    _simplify_chinese(seg.text.strip()) if lang == "zh" else seg.text.strip(), glossary_reps),
                            ))
                report(stop)

    check_cancelled()
    flush_words()
    speech_subs.sort(key=lambda s: s.source_start)

    if detect_silence and speech_subs and not asset.ambient_protected:
        if progress_cb:
            progress_cb(92, "正在标记口播段内的静音停顿")
        cursor = start
        silences = []
        for sub in [*speech_subs, None]:
            boundary = sub.source_start if sub else (end if end is not None else stop)
            if boundary - cursor >= min_silence_sec:
                silences.append(SubtitleSegment(
                    id=f"sil_{uuid.uuid4().hex[:8]}", asset_id=asset.id,
                    source_start=cursor, source_end=boundary,
                    text=f"[静音停顿 {boundary - cursor:.1f}s]", is_silence=True,
                ))
            if sub:
                cursor = max(cursor, sub.source_end)
        final_items = sorted(speech_subs + silences, key=lambda s: s.source_start)
    else:
        final_items = speech_subs

    check_cancelled()
    if progress_cb:
        speech_cnt = len(speech_subs)
        progress_cb(100, f"转写完成，{speech_cnt} 句台词，{len(final_items) - speech_cnt} 处静音停顿")
    return final_items
