"""High-accuracy 100% local offline Chinese/Multilingual ASR engine built on sherpa-onnx.

Provides:
  - Qwen3-ASR 0.6B (int8 ONNX): SOTA colloquial Chinese / 22 dialects / outdoor noise + native hotwords
  - SenseVoice-Small (int8 ONNX): ultra-fast (~100x RT) zh/en/yue/ja/ko + punctuation + ITN + char timestamps
  - TEN-VAD (0.3 MB) with Silero VAD fallback: strict speech-window slicing (eliminates 50s timestamp drift)
  - GTCRN (0.5 MB): optional neural speech enhancement for windy/noisy outdoor Vlog footage
  - Hybrid Qwen3-ASR + SenseVoice acoustic timestamp alignment & anti-hotword-hallucination guard
"""
from __future__ import annotations

import os
import re
import shutil
import tarfile
import threading
import urllib.request
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from config import MODELS_DIR
from models import TranscriptWord
from services.subtitle_postprocess import (
    align_text_to_reference_words,
    normalize_for_alignment,
)
from services.tasks import TaskCancelledError
from services.vram_manager import register_vram_model

RATE = 16_000

ASR_MODEL_URLS = {
    "qwen3_asr": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2",
    "sensevoice": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
    "ten_vad": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/ten-vad.onnx",
    "gtcrn": "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx",
}

_PUNCT_ONLY_RE = re.compile(r"^[\s，,。\.！？!?、；;：:…—–~～\"'“”‘’（）()《》【】\[\]\-]+$")
_TAG_RE = re.compile(r"<\|[^|>]+\|>|<\s*sil\s*>|/sil", re.I)

_lock = threading.RLock()
_recognizer_cache: Dict[tuple, object] = {}
_denoiser_cache: Dict[str, object] = {}


def _asr_root(models_dir: Optional[Path] = None) -> Path:
    return (models_dir or MODELS_DIR) / "asr"


def _unload_chinese_asr() -> None:
    with _lock:
        _recognizer_cache.clear()
        _denoiser_cache.clear()


register_vram_model("chinese_asr", _unload_chinese_asr)


def _find_one(root: Path, *patterns: str) -> Optional[Path]:
    if not root.is_dir():
        return None
    for pat in patterns:
        for p in sorted(root.rglob(pat)):
            if p.is_file():
                return p
    return None


def cached_sensevoice_dir(models_dir: Optional[Path] = None) -> Optional[Path]:
    root = _asr_root(models_dir) / "sensevoice"
    model = _find_one(root, "model.int8.onnx", "model.onnx", "*.onnx")
    tokens = _find_one(root, "tokens.txt")
    try:
        if model and tokens and model.stat().st_size > 10_000_000 and tokens.stat().st_size > 100:
            return model.parent
    except OSError:
        return None
    return None


def cached_qwen3_asr_dir(models_dir: Optional[Path] = None) -> Optional[Path]:
    root = _asr_root(models_dir) / "qwen3-asr"
    conv = _find_one(root, "conv_frontend*.onnx")
    enc = _find_one(root, "encoder*.onnx")
    dec = _find_one(root, "decoder*.onnx")
    vocab = _find_one(root, "vocab.json")
    try:
        if (
            conv
            and enc
            and dec
            and vocab
            and conv.stat().st_size > 5_000_000
            and enc.stat().st_size > 10_000_000
            and dec.stat().st_size > 50_000_000
            and vocab.stat().st_size > 1000
        ):
            return conv.parent
    except OSError:
        return None
    return None


def cached_ten_vad_path(models_dir: Optional[Path] = None) -> Optional[Path]:
    p = _asr_root(models_dir) / "ten-vad.onnx"
    try:
        if p.is_file() and p.stat().st_size > 50_000:
            return p
    except OSError:
        pass
    return None


def cached_gtcrn_path(models_dir: Optional[Path] = None) -> Optional[Path]:
    p = _asr_root(models_dir) / "gtcrn_simple.onnx"
    try:
        if p.is_file() and p.stat().st_size > 50_000:
            return p
    except OSError:
        pass
    return None


def _dir_size_mb(root: Optional[Path]) -> float:
    if not root or not root.exists():
        return 0.0
    total = 0
    for p in root.rglob("*"):
        if p.is_file():
            try:
                total += p.stat().st_size
            except OSError:
                pass
    return round(total / (1024 * 1024), 1)


def get_chinese_asr_status(models_dir: Optional[Path] = None) -> Dict[str, object]:
    qw = cached_qwen3_asr_dir(models_dir)
    sv = cached_sensevoice_dir(models_dir)
    vad = cached_ten_vad_path(models_dir)
    gt = cached_gtcrn_path(models_dir)
    return {
        "qwen3_asr_cached": qw is not None,
        "qwen3_asr_mb": _dir_size_mb(qw),
        "sensevoice_cached": sv is not None,
        "sensevoice_mb": _dir_size_mb(sv),
        "ten_vad_cached": vad is not None,
        "gtcrn_cached": gt is not None,
    }


def _download_file(
    url: str,
    dest: Path,
    label: str,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    pct_start: float = 5.0,
    pct_span: float = 70.0,
) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".downloading")
    req = urllib.request.Request(url, headers={"User-Agent": "VlogCut-Studio/2.0"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            total = int(resp.headers.get("Content-Length") or 0)
            done = 0
            with tmp.open("wb") as out:
                while True:
                    if cancel_check and cancel_check():
                        raise TaskCancelledError("任务已取消")
                    chunk = resp.read(512 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    if progress_cb and total > 0:
                        pct = pct_start + min(pct_span, (done / total) * pct_span)
                        progress_cb(
                            pct,
                            f"正在下载 {label} ({done / 1024 / 1024:.1f} / {total / 1024 / 1024:.1f} MB)…",
                        )
        tmp.replace(dest)
        return dest
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _extract_asr_archive(
    archive: Path,
    target_dir: Path,
    *,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> None:
    staging = target_dir.parent / (target_dir.name + ".staging")
    if staging.exists():
        shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True, exist_ok=True)
    base_resolved = staging.resolve()
    try:
        with tarfile.open(str(archive), "r:bz2") as tf:
            members = tf.getmembers()
            for m in members:
                if cancel_check and cancel_check():
                    raise TaskCancelledError("任务已取消")
                parts = Path(m.name).parts
                if "test_wavs" in parts or m.name.endswith(".wav"):
                    continue
                if m.issym() or m.islnk():
                    continue
                # Strip single top-level archive folder so files land cleanly inside target_dir
                rel = Path(*parts[1:]) if len(parts) > 1 else Path(m.name)
                if not rel.parts:
                    continue
                dest = (staging / rel).resolve()
                if not str(dest).startswith(str(base_resolved)):
                    raise RuntimeError(f"压缩包包含非法路径: {m.name}")
                if m.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                elif m.isfile():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    src_f = tf.extractfile(m)
                    if src_f is not None:
                        with src_f, dest.open("wb") as out_f:
                            shutil.copyfileobj(src_f, out_f)
        if target_dir.exists():
            shutil.rmtree(target_dir, ignore_errors=True)
        staging.replace(target_dir)
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)


def ensure_asr_aux_models(
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    models_dir: Optional[Path] = None,
) -> None:
    """Download tiny (<1MB total) TEN-VAD and GTCRN speech denoiser helpers if missing."""
    root = _asr_root(models_dir)
    if not cached_ten_vad_path(models_dir):
        try:
            _download_file(
                ASR_MODEL_URLS["ten_vad"],
                root / "ten-vad.onnx",
                "TEN-VAD 语音活动检测 (0.3 MB)",
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                pct_start=2.0,
                pct_span=4.0,
            )
        except TaskCancelledError:
            raise
        except Exception:
            pass
    if not cached_gtcrn_path(models_dir):
        try:
            _download_file(
                ASR_MODEL_URLS["gtcrn"],
                root / "gtcrn_simple.onnx",
                "GTCRN 神经人声降噪 (0.5 MB)",
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                pct_start=6.0,
                pct_span=4.0,
            )
        except TaskCancelledError:
            raise
        except Exception:
            pass


def download_sherpa_asr_model(
    model_key: str,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    models_dir: Optional[Path] = None,
) -> None:
    if model_key not in ("qwen3_asr", "sensevoice"):
        raise ValueError(f"未知本地中文 ASR 模型: {model_key}")
    if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
        raise RuntimeError("严格离线模式已开启，禁止下载模型权重。请先关闭严格离线锁后再下载。")

    root = _asr_root(models_dir)
    root.mkdir(parents=True, exist_ok=True)
    ensure_asr_aux_models(progress_cb=progress_cb, cancel_check=cancel_check, models_dir=models_dir)

    label = "Qwen3-ASR 0.6B 中文高精度模型" if model_key == "qwen3_asr" else "SenseVoice 极速中英粤日韩模型"
    target_dir = root / ("qwen3-asr" if model_key == "qwen3_asr" else "sensevoice")
    arc = root / f"{model_key}.tar.bz2"
    try:
        _download_file(
            ASR_MODEL_URLS[model_key],
            arc,
            label,
            progress_cb=progress_cb,
            cancel_check=cancel_check,
            pct_start=10.0,
            pct_span=72.0,
        )
        if progress_cb:
            progress_cb(84.0, f"正在解压 {label}…")
        _extract_asr_archive(arc, target_dir, cancel_check=cancel_check)
    finally:
        if arc.exists():
            try:
                arc.unlink()
            except OSError:
                pass
    if model_key == "qwen3_asr" and not cached_qwen3_asr_dir(models_dir):
        raise RuntimeError("Qwen3-ASR 模型解压后校验失败，请重试下载")
    if model_key == "sensevoice" and not cached_sensevoice_dir(models_dir):
        raise RuntimeError("SenseVoice 模型解压后校验失败，请重试下载")


def delete_sherpa_asr_model(model_key: str, models_dir: Optional[Path] = None) -> None:
    _unload_chinese_asr()
    root = _asr_root(models_dir)
    folder = root / ("qwen3-asr" if model_key == "qwen3_asr" else "sensevoice")
    if folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)


def _num_threads() -> int:
    return max(2, min(6, (os.cpu_count() or 4)))


def denoise_speech_audio(audio: np.ndarray, models_dir: Optional[Path] = None) -> np.ndarray:
    """Apply lightweight GTCRN neural speech denoising (0.5 MB ONNX) in 30s chunks."""
    if audio.size == 0:
        return audio
    gt_path = cached_gtcrn_path(models_dir)
    if not gt_path:
        return audio
    try:
        import sherpa_onnx
    except ImportError:
        return audio
    key = str(gt_path)
    with _lock:
        denoiser = _denoiser_cache.get(key)
        if denoiser is None:
            cfg = sherpa_onnx.OfflineSpeechDenoiserConfig(
                model=sherpa_onnx.OfflineSpeechDenoiserModelConfig(
                    gtcrn=sherpa_onnx.OfflineSpeechDenoiserGtcrnModelConfig(model=key),
                    num_threads=_num_threads(),
                    provider="cpu",
                )
            )
            denoiser = sherpa_onnx.OfflineSpeechDenoiser(cfg)
            _denoiser_cache[key] = denoiser

    chunks: List[np.ndarray] = []
    step = 30 * RATE
    for i in range(0, len(audio), step):
        seg = np.ascontiguousarray(audio[i : i + step], dtype=np.float32)
        res = denoiser(seg, RATE)
        arr = np.asarray(res.samples, dtype=np.float32)
        if len(arr) > len(seg):
            arr = arr[: len(seg)]
        elif len(arr) < len(seg):
            arr = np.pad(arr, (0, len(seg) - len(arr)))
        chunks.append(arr)
    return np.concatenate(chunks) if chunks else audio


def detect_speech_regions(
    audio: np.ndarray,
    *,
    min_silence_sec: float = 0.50,
    min_speech_sec: float = 0.18,
    max_speech_sec: float = 15.0,
    pad_sec: float = 0.18,
    models_dir: Optional[Path] = None,
) -> List[Tuple[int, int]]:
    """Slice mono 16kHz audio into bounded speech intervals [(start_sample, end_sample), ...].

    Prefers TEN-VAD (0.3 MB, sherpa-onnx), falls back to Silero VAD (faster_whisper), and finally
    energy windows so transcription never silently crashes or stretches timestamps across silence.
    """
    n = len(audio)
    if n == 0:
        return []
    sil = max(0.25, min(0.60, float(min_silence_sec) * 0.75))
    pad = int(pad_sec * RATE)
    raw_segs: List[Tuple[int, int]] = []

    vad_path = cached_ten_vad_path(models_dir)
    if vad_path:
        try:
            import sherpa_onnx

            cfg = sherpa_onnx.VadModelConfig(
                ten_vad=sherpa_onnx.TenVadModelConfig(
                    model=str(vad_path),
                    threshold=0.38,
                    min_silence_duration=sil,
                    min_speech_duration=min_speech_sec,
                    window_size=256,
                    max_speech_duration=max_speech_sec,
                ),
                sample_rate=RATE,
                num_threads=2,
                provider="cpu",
            )
            vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=120)
            win = 256
            for i in range(0, n, win):
                chunk = audio[i : i + win]
                if len(chunk) < win:
                    chunk = np.pad(chunk, (0, win - len(chunk)))
                vad.accept_waveform(chunk)
                while not vad.empty():
                    seg = vad.front
                    s = max(0, int(seg.start) - pad)
                    e = min(n, int(seg.start) + len(seg.samples) + pad)
                    if e > s:
                        raw_segs.append((s, e))
                    vad.pop()
            vad.flush()
            while not vad.empty():
                seg = vad.front
                s = max(0, int(seg.start) - pad)
                e = min(n, int(seg.start) + len(seg.samples) + pad)
                if e > s:
                    raw_segs.append((s, e))
                vad.pop()
        except Exception:
            raw_segs = []
            vad_path = None

    if not vad_path:
        try:
            from faster_whisper.vad import VadOptions, get_speech_timestamps

            hits = get_speech_timestamps(
                audio,
                VadOptions(
                    threshold=0.38,
                    min_speech_duration_ms=int(min_speech_sec * 1000),
                    min_silence_duration_ms=int(sil * 1000),
                    speech_pad_ms=int(pad_sec * 1000),
                    max_speech_duration_s=max_speech_sec,
                ),
            )
            for h in hits:
                s = max(0, int(h["start"]))
                e = min(n, int(h["end"]))
                if e > s:
                    raw_segs.append((s, e))
        except Exception:
            # Pure numpy fallback for environments without either VAD binary
            rms = float(np.sqrt(np.mean(audio * audio)))
            if rms > 1e-4:
                step = int(max_speech_sec * RATE)
                raw_segs = [(i, min(n, i + step)) for i in range(0, n, step)]

    if not raw_segs:
        return []

    # Merge touching/overlapping padded windows while keeping every window <= 18s
    max_merged = int(min(18.0, max_speech_sec + 3.0) * RATE)
    merged: List[Tuple[int, int]] = []
    for s, e in sorted(raw_segs):
        if merged and s <= merged[-1][1] and (e - merged[-1][0]) <= max_merged:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return merged


def _get_sensevoice(language: Optional[str], models_dir: Optional[Path] = None):
    sv_dir = cached_sensevoice_dir(models_dir)
    if not sv_dir:
        raise RuntimeError("本机 SenseVoice 模型尚未下载完整，请到「模型与缓存」中心下载。")
    lang_map = {"zh": "zh", "en": "en", "yue": "yue", "ja": "ja", "ko": "ko"}
    sv_lang = lang_map.get((language or "").lower(), "auto")
    key = ("sensevoice", str(sv_dir), sv_lang)
    with _lock:
        if key in _recognizer_cache:
            return _recognizer_cache[key]
        import sherpa_onnx

        model = _find_one(sv_dir, "model.int8.onnx", "model.onnx", "*.onnx")
        tokens = _find_one(sv_dir, "tokens.txt")
        rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(model),
            tokens=str(tokens),
            num_threads=_num_threads(),
            language=sv_lang,
            use_itn=True,
        )
        # Keep cache bounded
        for k in [k for k in _recognizer_cache if k[0] == "sensevoice"]:
            _recognizer_cache.pop(k, None)
        _recognizer_cache[key] = rec
        return rec


def _get_qwen3_asr(hotwords: str = "", models_dir: Optional[Path] = None):
    qw_dir = cached_qwen3_asr_dir(models_dir)
    if not qw_dir:
        raise RuntimeError("本机 Qwen3-ASR 0.6B 模型尚未下载完整，请到「模型与缓存」中心下载。")
    hw = (hotwords or "").strip()
    key = ("qwen3-asr", str(qw_dir), hw)
    with _lock:
        if key in _recognizer_cache:
            return _recognizer_cache[key]
        import sherpa_onnx

        conv = _find_one(qw_dir, "conv_frontend*.onnx")
        enc = _find_one(qw_dir, "encoder*.onnx")
        dec = _find_one(qw_dir, "decoder*.onnx")
        vocab = _find_one(qw_dir, "vocab.json")
        rec = sherpa_onnx.OfflineRecognizer.from_qwen3_asr(
            conv_frontend=str(conv),
            encoder=str(enc),
            decoder=str(dec),
            tokenizer=str(vocab.parent),
            num_threads=_num_threads(),
            hotwords=hw,
        )
        # Keep at most 2 Qwen3 instances (with hotwords + without hotwords for hallucination re-check)
        qw_keys = [k for k in _recognizer_cache if k[0] == "qwen3-asr"]
        if len(qw_keys) >= 2:
            _recognizer_cache.pop(qw_keys[0], None)
        _recognizer_cache[key] = rec
        return rec


def _clean_asr_text(text: str) -> str:
    txt = _TAG_RE.sub("", text or "").strip()
    txt = re.sub(r"\s+", " ", txt)
    if not txt or _PUNCT_ONLY_RE.match(txt):
        return ""
    return txt


def _sensevoice_result_to_words(
    result,
    seg_start: float,
    seg_end: float,
) -> Tuple[str, List[TranscriptWord]]:
    """Convert SenseVoice tokens + timestamps into clean TranscriptWords clamped to [seg_start, seg_end]."""
    text = _clean_asr_text(getattr(result, "text", ""))
    if not text:
        return "", []
    tokens = list(getattr(result, "tokens", None) or [])
    timestamps = list(getattr(result, "timestamps", None) or [])
    if not tokens or len(tokens) != len(timestamps):
        return text, align_text_to_reference_words(text, [], seg_start, seg_end)

    # Filter control tokens and group subword Latin tokens cleanly
    raw_items: List[Tuple[str, float]] = []
    for tok, ts in zip(tokens, timestamps):
        clean_tok = _TAG_RE.sub("", tok or "").replace("\u2581", " ")
        if not clean_tok.strip():
            continue
        t_abs = min(seg_end, max(seg_start, seg_start + float(ts)))
        raw_items.append((clean_tok, t_abs))

    if not raw_items:
        return text, align_text_to_reference_words(text, [], seg_start, seg_end)

    # Merge consecutive ASCII letter fragments into whole English words when no leading space.
    # Cap every spoken token duration and NEVER extend a word's end time to a distant trailing
    # punctuation token emitted at the end of a VAD window.
    merged: List[Tuple[str, float, float]] = []
    for i, (tok, t0) in enumerate(raw_items):
        stripped = tok.strip()
        if len(stripped) == 1 and stripped in "，,。！？!?、；;：:….":
            if merged:
                prev_tok, prev_s, prev_e = merged[-1]
                merged[-1] = (prev_tok + stripped, prev_s, prev_e)
            continue
        max_tok_dur = min(0.65, 0.22 + 0.08 * len(stripped))
        next_t = raw_items[i + 1][1] if i + 1 < len(raw_items) else min(seg_end, t0 + max_tok_dur)
        t1 = min(seg_end, next_t, t0 + max_tok_dur)
        t1 = max(t0 + 0.04, t1)
        if (
            merged
            and not tok.startswith(" ")
            and stripped.isascii()
            and stripped.isalnum()
            and merged[-1][0].strip().isascii()
            and merged[-1][0].strip().isalnum()
        ):
            prev_tok, prev_s, _ = merged[-1]
            merged[-1] = (prev_tok + stripped, prev_s, t1)
        else:
            merged.append((stripped, t0, t1))

    words = [
        TranscriptWord(word=w, start=round(s, 3), end=round(max(s + 0.02, e), 3))
        for w, s, e in merged
        if w
    ]
    return text, words


def _is_hotword_hallucination(
    qw_text: str,
    hotword_terms: List[str],
    sv_text: str,
    seg_audio: np.ndarray,
) -> bool:
    """Catch LLM-ASR parroting a configured hotword on non-speech wind/traffic noise."""
    if not hotword_terms or not qw_text:
        return False
    norm_qw = normalize_for_alignment(qw_text)
    if not norm_qw:
        return True
    norm_terms = [normalize_for_alignment(t) for t in hotword_terms if normalize_for_alignment(t)]
    norm_joined = "".join(norm_terms)
    matches_hotword_only = (norm_qw in norm_terms) or (len(norm_terms) > 1 and norm_qw == norm_joined)
    if not matches_hotword_only:
        return False
    # If SenseVoice is available, check whether SenseVoice heard anything remotely overlapping
    if sv_text:
        norm_sv = normalize_for_alignment(sv_text)
        overlap = sum(1 for ch in norm_qw if ch in norm_sv)
        if overlap == 0:
            return True
    else:
        # Without SenseVoice, check very short low-energy noise bursts
        rms = float(np.sqrt(np.mean(seg_audio * seg_audio))) if seg_audio.size else 0.0
        if rms < 0.025 and len(seg_audio) < int(2.2 * RATE):
            return True
    return False


def transcribe_audio_sherpa(
    audio: np.ndarray,
    *,
    offset: float,
    model_size: str,
    language: Optional[str] = "zh",
    min_silence_sec: float = 0.65,
    hotword_terms: Optional[List[str]] = None,
    denoise: bool = False,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    models_dir: Optional[Path] = None,
) -> List[TranscriptWord]:
    """Decode one mono 16kHz float32 audio block via Qwen3-ASR or SenseVoice with strict VAD bounds."""
    if audio.size == 0:
        return []

    def check_cancelled():
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")

    check_cancelled()
    work_audio = denoise_speech_audio(audio, models_dir=models_dir) if denoise else audio
    regions = detect_speech_regions(
        work_audio,
        min_silence_sec=min_silence_sec,
        models_dir=models_dir,
    )
    if not regions:
        return []

    terms = [t.strip() for t in (hotword_terms or []) if t and t.strip()]
    hw_str = " ".join(terms[:20]) if (model_size == "qwen3-asr" and terms) else ""

    if model_size == "sensevoice":
        rec_sv = _get_sensevoice(language, models_dir=models_dir)
        rec_qw = None
        rec_qw_plain = None
    elif model_size == "qwen3-asr":
        rec_qw = _get_qwen3_asr(hw_str, models_dir=models_dir)
        rec_qw_plain = None
        # Opportunistically load SenseVoice (155MB, ~1s) for acoustic millisecond timestamp alignment
        rec_sv = _get_sensevoice(language, models_dir=models_dir) if cached_sensevoice_dir(models_dir) else None
    else:
        raise ValueError(f"不支持的本地中文 ASR 模型: {model_size}")

    all_words: List[TranscriptWord] = []
    total_regions = len(regions)

    for idx, (s_idx, e_idx) in enumerate(regions):
        check_cancelled()
        seg_audio = np.ascontiguousarray(work_audio[s_idx:e_idx], dtype=np.float32)
        seg_start = offset + s_idx / RATE
        seg_end = offset + e_idx / RATE
        if seg_end <= seg_start + 0.04:
            continue

        if progress_cb:
            progress_cb((idx + 0.5) / total_regions, f"正在识别第 {idx + 1}/{total_regions} 段人声")

        if model_size == "sensevoice":
            st = rec_sv.create_stream()
            st.accept_waveform(RATE, seg_audio)
            rec_sv.decode_stream(st)
            text, words = _sensevoice_result_to_words(st.result, seg_start, seg_end)
            if text and words:
                all_words.extend(words)
            continue

        # Qwen3-ASR 0.6B path (+ optional SenseVoice acoustic timing & anti-hallucination verification)
        sv_text = ""
        sv_words: List[TranscriptWord] = []
        if rec_sv is not None:
            st_sv = rec_sv.create_stream()
            st_sv.accept_waveform(RATE, seg_audio)
            rec_sv.decode_stream(st_sv)
            sv_text, sv_words = _sensevoice_result_to_words(st_sv.result, seg_start, seg_end)

        st_qw = rec_qw.create_stream()
        st_qw.accept_waveform(RATE, seg_audio)
        rec_qw.decode_stream(st_qw)
        qw_text = _clean_asr_text(getattr(st_qw.result, "text", ""))

        # Guard against hotword echo hallucination on pure noise segments
        if hw_str and _is_hotword_hallucination(qw_text, terms, sv_text, seg_audio):
            if rec_qw_plain is None:
                rec_qw_plain = _get_qwen3_asr("", models_dir=models_dir)
            st_plain = rec_qw_plain.create_stream()
            st_plain.accept_waveform(RATE, seg_audio)
            rec_qw_plain.decode_stream(st_plain)
            qw_text = _clean_asr_text(getattr(st_plain.result, "text", ""))

        if not qw_text:
            continue

        if sv_words:
            aligned = align_text_to_reference_words(qw_text, sv_words, seg_start, seg_end)
        else:
            aligned = align_text_to_reference_words(qw_text, [], seg_start, seg_end)
        if aligned:
            all_words.extend(aligned)

    return all_words
