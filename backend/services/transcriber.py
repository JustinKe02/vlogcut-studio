import gc
import re
import uuid
import wave
from pathlib import Path
from typing import Callable, List, Optional, Tuple

import numpy as np

from config import MODELS_DIR
from models import MediaAsset, SubtitleSegment, TranscriptWord
from services.presets import build_whisper_glossary_prompt

_whisper_cache: dict = {}


def _detect_cuda_available() -> bool:
    try:
        import torch

        return bool(torch.cuda.is_available())
    except Exception:
        return False


def _get_whisper_model(model_size: str):
    key = model_size
    if key in _whisper_cache:
        return _whisper_cache[key]

    from faster_whisper import WhisperModel

    download_root = MODELS_DIR / "faster_whisper"
    download_root.mkdir(parents=True, exist_ok=True)

    use_cuda = _detect_cuda_available()
    device = "cuda" if use_cuda else "cpu"
    compute_type = "float16" if use_cuda else "int8"

    try:
        model = WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
            download_root=str(download_root),
        )
    except Exception:
        # Fallback cleanly to CPU int8 if CUDA CTranslate2 dll missing
        model = WhisperModel(
            model_size,
            device="cpu",
            compute_type="int8",
            download_root=str(download_root),
        )

    _whisper_cache.clear()
    _whisper_cache[key] = model
    return model


def _split_words_into_subtitles(
    asset_id: str,
    raw_words: List[TranscriptWord],
    max_chars: int = 22,
    max_gap: float = 0.75,
) -> List[SubtitleSegment]:
    """Split word-level timestamps into readable Vlog subtitle chunks."""
    if not raw_words:
        return []

    punct_end = set("。！？!?；;…")
    punct_soft = set("，,、：:")
    segments: List[SubtitleSegment] = []
    buf: List[TranscriptWord] = []

    def flush() -> None:
        if not buf:
            return
        text = "".join(w.word for w in buf).strip()
        text = re.sub(r"\s+", " ", text)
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


def detect_silence_gaps_from_wav(
    wav_path: Path,
    min_silence_sec: float = 0.65,
    silence_db: float = -36.0,
) -> List[Tuple[float, float]]:
    """Detect quiet intervals directly from WAV RMS energy (great even without speech)."""
    if not wav_path.exists():
        return []
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())

    if sw != 2 or not raw:
        return []
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        samples = samples.reshape(-1, ch).mean(axis=1)

    win_sec = 0.05  # 50ms frame
    win = max(1, int(sr * win_sec))
    n_frames = len(samples) // win
    if n_frames == 0:
        return []
    frames = samples[: n_frames * win].reshape(n_frames, win)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    db = 20.0 * np.log10(rms)
    is_quiet = db < silence_db

    gaps: List[Tuple[float, float]] = []
    start_idx: Optional[int] = None
    for i, q in enumerate(is_quiet):
        if q and start_idx is None:
            start_idx = i
        elif not q and start_idx is not None:
            dur = (i - start_idx) * win_sec
            if dur >= min_silence_sec:
                gaps.append((round(start_idx * win_sec, 3), round(i * win_sec, 3)))
            start_idx = None
    if start_idx is not None:
        dur = (n_frames - start_idx) * win_sec
        if dur >= min_silence_sec:
            gaps.append((round(start_idx * win_sec, 3), round(n_frames * win_sec, 3)))
    return gaps


def transcribe_asset(
    asset: MediaAsset,
    model_size: str = "medium",
    language: Optional[str] = "zh",
    detect_silence: bool = True,
    min_silence_sec: float = 0.65,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> List[SubtitleSegment]:
    """Transcribe asset (preferring separated vocals.wav for much higher Vlog accuracy)."""
    if not asset.has_audio:
        return []

    # Pro Vlog pipeline: prefer clean separated vocals track when available!
    wav_path: Optional[Path] = None
    used_vocals = False
    if asset.vocals_wav_path and Path(asset.vocals_wav_path).exists():
        wav_path = Path(asset.vocals_wav_path)
        used_vocals = True
    elif asset.audio_wav_path and Path(asset.audio_wav_path).exists():
        wav_path = Path(asset.audio_wav_path)

    if not wav_path:
        raise FileNotFoundError(f"素材 {asset.name} 尚未提取音频 WAV")

    src_label = "纯人声轨" if used_vocals else "原声轨"
    if progress_cb:
        progress_cb(10, f"加载 Faster-Whisper ({model_size}) 识别 {src_label}...")

    model = _get_whisper_model(model_size)
    lang_arg = language if (language and language != "auto") else None

    if progress_cb:
        progress_cb(22, f"正在对 {asset.name} ({src_label}) 进行逐词语音识别...")

    glossary_prompt = build_whisper_glossary_prompt()
    segments_iter, info = model.transcribe(
        str(wav_path),
        language=lang_arg,
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": int(min_silence_sec * 1000)},
        initial_prompt=glossary_prompt,
    )

    speech_subs: List[SubtitleSegment] = []
    all_words: List[TranscriptWord] = []
    total_dur = max(asset.duration, getattr(info, "duration", 0.0) or 1.0)

    for seg in segments_iter:
        if progress_cb:
            pct = 22.0 + min(66.0, (seg.end / total_dur) * 66.0)
            progress_cb(pct, f"识别中 {seg.end:.1f}s / {total_dur:.1f}s ...")

        if seg.words:
            for w in seg.words:
                txt = (w.word or "").strip()
                if txt:
                    all_words.append(
                        TranscriptWord(
                            word=w.word,
                            start=round(float(w.start), 3),
                            end=round(float(w.end), 3),
                            deleted=False,
                        )
                    )
        else:
            txt = (seg.text or "").strip()
            if txt:
                speech_subs.append(
                    SubtitleSegment(
                        id=f"sub_{uuid.uuid4().hex[:8]}",
                        asset_id=asset.id,
                        source_start=round(float(seg.start), 3),
                        source_end=round(float(seg.end), 3),
                        text=txt,
                        words=[],
                        is_silence=False,
                        deleted=False,
                    )
                )

    if all_words:
        speech_subs = _split_words_into_subtitles(asset.id, all_words, max_chars=22, max_gap=min_silence_sec)

    # Insert explicit silence markers ONLY between actual speech segments (never mark pure scenery/ambient clips as silence to delete!)
    final_items: List[SubtitleSegment] = []
    if detect_silence and speech_subs and not getattr(asset, "ambient_protected", False):
        if progress_cb:
            progress_cb(92, "正在标记口播段内的静音/气口停顿区间...")
        cursor = 0.0
        for s in speech_subs:
            if s.source_start - cursor >= min_silence_sec:
                final_items.append(
                    SubtitleSegment(
                        id=f"sil_{uuid.uuid4().hex[:8]}",
                        asset_id=asset.id,
                        source_start=round(cursor, 3),
                        source_end=round(s.source_start, 3),
                        text=f"[静音停顿 {s.source_start - cursor:.1f}s]",
                        words=[],
                        is_silence=True,
                        deleted=False,
                    )
                )
            final_items.append(s)
            cursor = max(cursor, s.source_end)
        if asset.duration - cursor >= min_silence_sec:
            final_items.append(
                SubtitleSegment(
                    id=f"sil_{uuid.uuid4().hex[:8]}",
                    asset_id=asset.id,
                    source_start=round(cursor, 3),
                    source_end=round(asset.duration, 3),
                    text=f"[静音停顿 {asset.duration - cursor:.1f}s]",
                    words=[],
                    is_silence=True,
                    deleted=False,
                )
            )
    else:
        final_items = speech_subs

    gc.collect()
    if progress_cb:
        speech_cnt = sum(1 for x in final_items if not x.is_silence)
        sil_cnt = sum(1 for x in final_items if x.is_silence)
        progress_cb(100, f"转写完成：{speech_cnt} 句台词，{sil_cnt} 处静音停顿")
    return final_items
