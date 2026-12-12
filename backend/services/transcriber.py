import math
import re
import subprocess
import threading
import uuid
from contextlib import closing
from pathlib import Path
from typing import Callable, List, Optional

import numpy as np

from config import FFMPEG_BIN, MODELS_DIR
from models import MediaAsset, SubtitleSegment, TranscriptWord
from services.presets import build_whisper_glossary_prompt, load_user_presets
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
_RATE = 16_000
_BLOCK_SEC = 120
_whisper_cache: dict = {}
_whisper_lock = threading.Lock()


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


def resolve_whisper_size(requested: str = "auto") -> str:
    """Match the editor's preference for fast local models, preserving explicit choices."""
    if requested != "auto":
        return requested
    for size in ("small", "large-v3-turbo", "medium"):
        if cached_whisper_path(size, MODELS_DIR / "faster_whisper"):
            return size
    raise ValueError("本机还没有可用的语音识别模型，请到模型中心下载 Small")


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


def _apply_glossary_replacements(text: str, replacements: List[dict]) -> str:
    out = text
    for item in replacements:
        wrong = (item.get("wrong") or "").strip()
        right = (item.get("right") or "").strip()
        if wrong and right and wrong in out:
            out = out.replace(wrong, right)
    return out


def _split_words_into_subtitles(
    asset_id: str,
    raw_words: List[TranscriptWord],
    max_chars: int = 22,
    max_gap: float = 0.75,
    replacements: Optional[List[dict]] = None,
) -> List[SubtitleSegment]:
    """Split word-level timestamps into readable Vlog subtitle chunks."""
    if not raw_words:
        return []

    punct_end = set("。！？!?；;…")
    punct_soft = set("，,、：:")
    segments: List[SubtitleSegment] = []
    buf: List[TranscriptWord] = []
    reps = replacements or []

    def flush() -> None:
        if not buf:
            return
        raw = "".join(w.word for w in buf)
        text = raw
        if reps:
            # Correct a phrase spanning several tokens once. Keep the word
            # editor in sync without changing its timing boundaries.
            text = _apply_glossary_replacements(raw, reps)
            if text != raw:
                offset = 0
                for w in buf:
                    stop = offset + len(w.word)
                    w.word = text[offset:stop] if len(raw) == len(text) else _apply_glossary_replacements(w.word, reps)
                    offset = stop
        text = re.sub(r"\s+", " ", text.strip())
        if text:
            segments.append(
                SubtitleSegment(
                    id=f"sub_{uuid.uuid4().hex[:8]}",
                    asset_id=asset_id,
                    source_start=round(buf[0].start, 3),
                    source_end=round(buf[-1].end, 3),
                    text=text,
                    words=list(buf),
                    is_silence=False,
                    deleted=False,
                )
            )
        buf.clear()

    for w in raw_words:
        if buf:
            gap = w.start - buf[-1].end
            cur_len = sum(len(x.word) for x in buf)
            prev_txt = buf[-1].word.strip()
            if gap >= max_gap:
                flush()
            elif prev_txt and prev_txt[-1] in punct_end:
                flush()
            elif cur_len >= max_chars:
                flush()
            elif cur_len >= int(max_chars * 0.65) and prev_txt and prev_txt[-1] in punct_soft:
                flush()
        buf.append(w)

    flush()
    return segments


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
    model_size = resolve_whisper_size(model_size)
    if progress_cb:
        progress_cb(2, f"正在准备本地 {model_size} 模型 · {asset.name} · {label}")
    model = _get_whisper_model(model_size)
    check_cancelled()
    cuda = getattr(getattr(model, "model", None), "device", None) == "cuda"
    device = "GPU" if cuda else "CPU"
    duration = end - start if end is not None else 0
    if progress_cb:
        length = f" {duration:.1f} 秒" if duration else ""
        progress_cb(8, f"{device} · 正在读取{label}{length}")

    lang = language if language and language != "auto" else None
    glossary_reps = load_user_presets().get("glossary_replacements") or []
    params = dict(
        language=lang, beam_size=5, word_timestamps=True, vad_filter=True,
        vad_parameters={"min_silence_duration_ms": int(min_silence_sec * 1000), "speech_pad_ms": 250},
        initial_prompt=build_whisper_glossary_prompt() if lang == "zh" else None,
        condition_on_previous_text=False, temperature=(0.0, 0.2),
    )
    speech_subs: List[SubtitleSegment] = []
    all_words: List[TranscriptWord] = []
    batch_size = (4 if model_size == "small" else 2) if cuda else 1
    last_reported = -1.0

    def report(at: float):
        nonlocal last_reported
        if progress_cb and at > last_reported:
            last_reported = at
            elapsed = at - start
            pct = 10 + 80 * min(1.0, elapsed / duration) if duration else 10
            total = f" / {duration:.1f}" if duration else ""
            progress_cb(pct, f"{device} · {model_size} · 正在识别{label} {elapsed:.1f}{total} 秒")

    def flush_words():
        for sub in _split_words_into_subtitles(asset.id, all_words, max_gap=min_silence_sec, replacements=glossary_reps):
            # Keep sub-frame trim boundaries exact after the splitter rounds to ms.
            sub.source_start, sub.source_end = sub.words[0].start, sub.words[-1].end
            if sub.source_end > sub.source_start:
                speech_subs.append(sub)
        all_words.clear()

    with closing(_audio_blocks(path, start, end)) as blocks:
        for offset, audio in blocks:
            check_cancelled()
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
                        # The batched pipeline does not apply Whisper's usual silence guard.
                        if (getattr(segment, "no_speech_prob", 0) > 0.6
                                and getattr(segment, "avg_logprob", 0) < -1.0):
                            continue
                        recognized.append(segment)
                    break
                except RuntimeError as exc:
                    if not batched or "out of memory" not in str(exc).lower():
                        raise
                    batch_size = 1
                    check_cancelled()

            for seg in recognized:
                for w in seg.words or ():
                    if not w.word.strip() or w.end <= 0 or w.end < w.start or offset + w.start >= stop:
                        continue
                    all_words.append(TranscriptWord(
                        word=w.word, start=min(stop, max(offset, round(offset + w.start, 3))),
                        end=min(stop, max(offset, round(offset + w.end, 3))),
                    ))
                if not seg.words and seg.text.strip():
                    a = max(offset, round(offset + seg.start, 3))
                    b = min(stop, round(offset + seg.end, 3))
                    if b > a:
                        flush_words()
                        speech_subs.append(SubtitleSegment(
                            id=f"sub_{uuid.uuid4().hex[:8]}", asset_id=asset.id, source_start=a, source_end=b,
                            text=_apply_glossary_replacements(seg.text.strip(), glossary_reps),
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
