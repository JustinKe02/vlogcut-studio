"""
100% Local & Offline AI / Video Processing Services for VlogCut Studio:
  - Local Offline TTS:
      1. Sherpa-ONNX Neural TTS (VITS MeloTTS zh_en, cached once to F:\\vlogcut-studio\\models\\tts, 100% offline thereafter)
      2. Windows Built-in Local Offline Voices (OneCore / SAPI5 via comtypes: Yaoyao / Kangkang / Huihui / Zira / David — zero download, 100% offline)
      (Online cloud TTS services like edge-tts are strictly removed; no text ever leaves this PC.)
  - Local Offline Bilingual Translation:
      - HuggingFace Transformers local Seq2Seq models running on RTX 4060 CUDA (cached in F:\\vlogcut-studio\\models\\huggingface):
          en    -> Helsinki-NLP/opus-mt-zh-en
          zh-CN -> Helsinki-NLP/opus-mt-en-zh
          ja/ko -> facebook/nllb-200-distilled-600M
      - Always tries local_files_only=True first (works completely disconnected from internet once cached).
      - Strictly NO online translator fallback (no Google/MyMemory calls).
  - Local Video Processing:
      - Video Stabilization (FFmpeg deshake with configurable smoothing & crop indicator)
      - Video Reverse (FFmpeg reverse + areverse)
      - Shot Color Matching (RGB/luma/saturation/warmth statistical alignment between reference & target clips)
"""
import os
import re
import shutil
import subprocess
import tarfile
import threading
import urllib.request
import wave
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from config import FFMPEG_BIN, MODELS_DIR
from models import MediaAsset, SubtitleSegment, TimelineClip
from services.color_lut_baker import bake_color_settings_to_cube, needs_baked_color_lut
from services.media import _run_cmd, check_nvenc_support, convert_voiceover_to_wav, ff_filter_path
from services.presets import load_user_presets, save_user_presets
from services.storage import project_dir
from services.chinese_asr import (
    delete_sherpa_asr_model,
    download_sherpa_asr_model,
    get_chinese_asr_status,
)
from services.transcriber import WHISPER_REPOS, cached_whisper_path
from services.vram_manager import acquire_vram_slot, register_vram_model

TTS_MODELS_DIR = MODELS_DIR / "tts"
MELO_TAR_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2"
MELO_DIR = TTS_MODELS_DIR / "vits-melo-tts-zh_en"

_sherpa_tts_cache = None
_translator_cache: Dict[str, Tuple[object, object, str]] = {}
_offline_env_lock = threading.RLock()


def _unload_translator() -> None:
    _translator_cache.clear()


register_vram_model("translator", _unload_translator)


def get_strict_offline_mode() -> bool:
    presets = load_user_presets()
    enabled = bool(presets.get("strict_offline", False))
    os.environ["HF_HUB_OFFLINE"] = "1" if enabled else "0"
    os.environ["TRANSFORMERS_OFFLINE"] = "1" if enabled else "0"
    return enabled


def set_strict_offline_mode(enabled: bool) -> bool:
    presets = load_user_presets()
    presets["strict_offline"] = bool(enabled)
    save_user_presets(presets)
    os.environ["HF_HUB_OFFLINE"] = "1" if enabled else "0"
    os.environ["TRANSFORMERS_OFFLINE"] = "1" if enabled else "0"
    return bool(enabled)


def _enumerate_windows_local_voices() -> List[Dict[str, str]]:
    """Enumerate 100% offline local Windows OneCore & SAPI5 voices."""
    voices: List[Dict[str, str]] = []
    if os.name != "nt":
        return voices
    try:
        import comtypes
        import comtypes.client

        comtypes.CoInitialize()
        try:
            seen_names = set()
            roots = [
                r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech_OneCore\Voices",
                r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices",
            ]
            label_map = {
                "Microsoft Yaoyao": "本机离线 · 瑶瑶温柔女声（即用）",
                "Microsoft Kangkang": "本机离线 · 康康沉稳男声（即用）",
                "Microsoft Huihui": "本机离线 · 慧慧标准女声（即用）",
                "Microsoft Zira": "本机离线 · Zira 英文女声（即用）",
                "Microsoft David": "本机离线 · David 英文男声（即用）",
                "Microsoft Mark": "本机离线 · Mark 英文男声（即用）",
            }
            for reg_root in roots:
                try:
                    cat = comtypes.client.CreateObject("SAPI.SpObjectTokenCategory")
                    cat.SetId(reg_root, False)
                    tokens = cat.EnumerateTokens()
                    for i in range(tokens.Count):
                        tok = tokens.Item(i)
                        desc = tok.GetDescription()
                        short = desc.split(" - ")[0].replace(" Desktop", "").strip()
                        if short in seen_names:
                            continue
                        seen_names.add(short)
                        lang = "zh" if ("Chinese" in desc or any(k in short for k in ("Huihui", "Yaoyao", "Kangkang"))) else "en"
                        friendly = label_map.get(short, f"本机离线 · {desc}")
                        voices.append(
                            {
                                "id": f"win_local::{tok.Id}",
                                "name": friendly,
                                "lang": lang,
                                "engine": "windows_offline",
                            }
                        )
                except Exception:
                    continue
        finally:
            comtypes.CoUninitialize()
    except Exception:
        pass
    return voices


def list_local_tts_voices() -> List[Dict[str, str]]:
    """Return 100% local offline TTS voices (Sherpa-ONNX neural + Windows built-in)."""
    melo_ready = (MELO_DIR / "model.onnx").exists()
    voices: List[Dict[str, str]] = [
        {
            "id": "sherpa::melo-zh-en",
            "name": (
                "本地神经拟真女声 · MeloTTS 中英（已离线就绪）"
                if melo_ready
                else "本地神经拟真女声 · MeloTTS 中英（首次下载160MB至F盘）"
            ),
            "lang": "zh",
            "engine": "sherpa_onnx",
        }
    ]
    voices.extend(_enumerate_windows_local_voices())
    return voices


def _parse_rate_multiplier(rate: str) -> float:
    """Convert '+10%' / '-15%' / '+0%' into a float speed multiplier in [0.6, 1.6]."""
    try:
        m = re.match(r"^\s*([+-]?\d+)\s*%\s*$", rate or "+0%")
        if m:
            pct = int(m.group(1))
            return max(0.6, min(1.6, 1.0 + pct / 100.0))
    except Exception:
        pass
    return 1.0


def _ensure_melo_tts_model(
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Path:
    if (MELO_DIR / "model.onnx").exists():
        return MELO_DIR
    if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
        raise RuntimeError("严格离线模式已开启，本地尚未缓存 MeloTTS 模型，请先在模型中心下载或改用本机 Windows 离线语音。")
    TTS_MODELS_DIR.mkdir(parents=True, exist_ok=True)
    tar_path = TTS_MODELS_DIR / "vits-melo-tts-zh_en.tar.bz2.downloading"
    if progress_cb:
        progress_cb(8, "首次使用本地神经语音：正在下载 MeloTTS 模型 (~160MB)...")
    try:
        req = urllib.request.Request(MELO_TAR_URL, headers={"User-Agent": "VlogCut-Studio/2.0"})
        with urllib.request.urlopen(req, timeout=90) as resp:
            total = int(resp.headers.get("Content-Length") or 167_006_755)
            done = 0
            with tar_path.open("wb") as out:
                while True:
                    if cancel_check and cancel_check():
                        raise RuntimeError("任务已取消")
                    chunk = resp.read(512 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    if progress_cb and total > 0:
                        pct = 8.0 + min(65.0, (done / total) * 65.0)
                        progress_cb(pct, f"下载本地 MeloTTS 模型 {done / 1024 / 1024:.1f}/{total / 1024 / 1024:.1f} MB...")
        if progress_cb:
            progress_cb(76, "正在安全解压本地神经语音模型...")
        base_resolved = TTS_MODELS_DIR.resolve()
        with tarfile.open(str(tar_path), "r:bz2") as tf:
            for member in tf.getmembers():
                dest_m = (TTS_MODELS_DIR / member.name).resolve()
                if not str(dest_m).startswith(str(base_resolved)):
                    raise RuntimeError(f"压缩包包含非法路径: {member.name}")
            tf.extractall(str(TTS_MODELS_DIR))
    except Exception as exc:
        raise RuntimeError(
            f"本地神经语音模型尚未准备好且无法联网下载 ({exc})。"
            "可直接切换为「本机离线 · 瑶瑶/康康/慧慧」立即断网生成配音！"
        ) from exc
    finally:
        if tar_path.exists():
            try:
                tar_path.unlink()
            except Exception:
                pass
    if not (MELO_DIR / "model.onnx").exists():
        raise RuntimeError("MeloTTS 模型解压后未找到 model.onnx")
    return MELO_DIR


def _synthesize_sherpa_melo(text: str, speed: float, raw_wav: Path) -> None:
    global _sherpa_tts_cache
    import sherpa_onnx

    model_dir = _ensure_melo_tts_model()
    if _sherpa_tts_cache is None:
        vits_cfg = sherpa_onnx.OfflineTtsVitsModelConfig(
            model=str(model_dir / "model.onnx"),
            lexicon=str(model_dir / "lexicon.txt"),
            tokens=str(model_dir / "tokens.txt"),
            dict_dir=str(model_dir / "dict"),
        )
        model_cfg = sherpa_onnx.OfflineTtsModelConfig(
            vits=vits_cfg,
            num_threads=max(2, min(6, os.cpu_count() or 4)),
            debug=False,
            provider="cpu",
        )
        tts_cfg = sherpa_onnx.OfflineTtsConfig(
            model=model_cfg,
            rule_fsts=",".join(
                str(p)
                for p in (
                    model_dir / "number.fst",
                    model_dir / "phone.fst",
                    model_dir / "date.fst",
                )
                if p.exists()
            ),
            max_num_sentences=2,
        )
        _sherpa_tts_cache = sherpa_onnx.OfflineTts(tts_cfg)

    audio = _sherpa_tts_cache.generate(text.strip(), sid=0, speed=speed)
    samples = np.asarray(audio.samples, dtype=np.float32)
    if samples.size == 0:
        raise RuntimeError("本地神经配音未生成有效音频，请检查文案内容")
    pcm16 = np.clip(samples * 32767.0, -32768, 32767).astype(np.int16)
    with wave.open(str(raw_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(audio.sample_rate))
        wf.writeframes(pcm16.tobytes())


def _synthesize_windows_sapi(text: str, token_id: str, speed: float, raw_wav: Path) -> None:
    """100% offline local Windows OneCore / SAPI5 synthesis via comtypes."""
    import comtypes
    import comtypes.client

    comtypes.CoInitialize()
    try:
        voice = comtypes.client.CreateObject("SAPI.SpVoice")
        # Map multiplier [0.6..1.6] -> SAPI rate [-5..+5]
        sapi_rate = max(-6, min(6, int(round((speed - 1.0) * 10))))
        voice.Rate = sapi_rate
        voice.Volume = 100

        # Bind exact selected OneCore / SAPI5 token
        if token_id:
            tok = comtypes.client.CreateObject("SAPI.SpObjectToken")
            tok.SetId(token_id)
            voice.Voice = tok

        stream = comtypes.client.CreateObject("SAPI.SpFileStream")
        # SSFMCreateForWrite = 3
        stream.Open(str(raw_wav), 3, False)
        voice.AudioOutputStream = stream
        try:
            voice.Speak(text.strip(), 0)
        finally:
            stream.Close()
    finally:
        comtypes.CoUninitialize()


def synthesize_local_tts_wav(
    text: str,
    voice: str,
    rate: str,
    dst_wav: Path,
) -> float:
    """100% local offline TTS -> 44.1kHz stereo WAV (never uploads text to external services)."""
    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    tmp_raw = dst_wav.with_suffix(".raw.wav")
    speed = _parse_rate_multiplier(rate)

    try:
        if voice.startswith("sherpa::"):
            _synthesize_sherpa_melo(text, speed, tmp_raw)
        elif voice.startswith("win_local::"):
            token_id = voice.split("win_local::", 1)[1]
            _synthesize_windows_sapi(text, token_id, speed, tmp_raw)
        else:
            # Default cleanly to first available offline Windows voice
            avail = _enumerate_windows_local_voices()
            if not avail:
                raise RuntimeError("未找到本机可用的离线语音音色")
            token_id = avail[0]["id"].split("win_local::", 1)[1]
            _synthesize_windows_sapi(text, token_id, speed, tmp_raw)

        dur = convert_voiceover_to_wav(tmp_raw, dst_wav)
    finally:
        if tmp_raw.exists():
            try:
                tmp_raw.unlink()
            except Exception:
                pass
    return dur


# ---------------- 100% Local Offline Bilingual Subtitle Translation (GPU Transformers) ---------------- #
def _load_local_translator(
    target_lang: str,
    progress_cb: Optional[Callable[[float, str], None]] = None,
):
    """Load local Seq2Seq translation model strictly from local cache (local_files_only first, zero cloud APIs)."""
    if target_lang in _translator_cache:
        return _translator_cache[target_lang]

    acquire_vram_slot("translator", evict_others=True)
    import torch
    from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

    if target_lang == "en":
        model_id = "Helsinki-NLP/opus-mt-zh-en"
        kind = "marian"
    elif target_lang == "zh-CN":
        model_id = "Helsinki-NLP/opus-mt-en-zh"
        kind = "marian"
    else:
        model_id = "facebook/nllb-200-distilled-600M"
        kind = "nllb"

    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32

    if progress_cb:
        progress_cb(12, f"正在从本地加载离线翻译模型 ({model_id.split('/')[-1]})...")

    try:
        tok = AutoTokenizer.from_pretrained(model_id, local_files_only=True)
        mdl = AutoModelForSeq2SeqLM.from_pretrained(model_id, torch_dtype=dtype, local_files_only=True)
    except Exception as exc:
        if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
            raise RuntimeError(
                f"严格离线模式已开启，本地尚未缓存翻译模型 {model_id}。请先在模型中心下载。"
            ) from exc
        if progress_cb:
            progress_cb(16, f"首次准备本地离线翻译模型 {model_id.split('/')[-1]}（缓存后可永久断网运行）...")
        try:
            tok = AutoTokenizer.from_pretrained(model_id)
            mdl = AutoModelForSeq2SeqLM.from_pretrained(model_id, torch_dtype=dtype)
        except Exception as dl_exc:
            raise RuntimeError(
                f"本地离线翻译模型 {model_id} 尚未缓存，且当前无法联网下载 ({dl_exc})。"
                "为保护隐私，本程序不会自动回退到任何在线翻译接口。"
            ) from dl_exc

    mdl = mdl.to(device)
    mdl.eval()
    _translator_cache[target_lang] = (tok, mdl, kind)
    return tok, mdl, kind


def _detect_nllb_src_lang(texts: List[str]) -> str:
    joined = "".join(texts[:8])
    cjk = len(re.findall(r"[\u4e00-\u9fff]", joined))
    ja = len(re.findall(r"[\u3040-\u30ff]", joined))
    ko = len(re.findall(r"[\uac00-\ud7af]", joined))
    if ja > max(cjk, ko) and ja >= 3:
        return "jpn_Jpan"
    if ko > max(cjk, ja) and ko >= 3:
        return "kor_Hang"
    if cjk >= 2:
        return "zho_Hans"
    return "eng_Latn"


def translate_subtitles_offline(
    subtitles: List[SubtitleSegment],
    target_lang: str = "en",
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> List[SubtitleSegment]:
    """100% local offline GPU translation for bilingual Vlog subtitles (ZERO cloud calls)."""
    import torch

    targets = [s for s in subtitles if not s.is_silence and not s.deleted and s.text.strip()]
    if not targets:
        raise ValueError("当前没有可翻译的字幕，请先在「文本」页提取语音文字")

    tok, mdl, kind = _load_local_translator(target_lang, progress_cb=progress_cb)
    device = next(mdl.parameters()).device

    nllb_lang_map = {"ja": "jpn_Jpan", "ko": "kor_Hang", "en": "eng_Latn", "zh-CN": "zho_Hans"}
    forced_bos = None
    if kind == "nllb":
        tok.src_lang = _detect_nllb_src_lang([s.text for s in targets])
        tgt_code = nllb_lang_map.get(target_lang, "eng_Latn")
        forced_bos = tok.convert_tokens_to_ids(tgt_code)

    batch_size = 16
    for start in range(0, len(targets), batch_size):
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")
        chunk = targets[start : start + batch_size]
        if progress_cb:
            pct = 25.0 + (start / max(1, len(targets))) * 70.0
            progress_cb(pct, f"本地 GPU 离线翻译中 {min(len(targets), start + batch_size)}/{len(targets)}...")

        texts = [s.text.strip() for s in chunk]
        enc = tok(texts, return_tensors="pt", padding=True, truncation=True, max_length=256).to(device)
        gen_kwargs = {"max_new_tokens": 180, "num_beams": 2}
        if forced_bos is not None:
            gen_kwargs["forced_bos_token_id"] = forced_bos
        with torch.no_grad():
            out_ids = mdl.generate(**enc, **gen_kwargs)
        decoded = tok.batch_decode(out_ids, skip_special_tokens=True)
        for s, tr in zip(chunk, decoded):
            s.secondary_text = tr.strip()

    if progress_cb:
        progress_cb(100, f"本地离线双语翻译完成（共 {len(targets)} 条，全程未联网上传）")
    return subtitles


def _has_real_weights(root: Path, exts: Tuple[str, ...] = (".bin", ".safetensors", ".onnx", ".torchscript", ".ckpt", ".th", ".pt")) -> Tuple[bool, float]:
    if not root.exists():
        return False, 0.0
    total_b = 0
    found_weight = False
    for p in root.rglob("*"):
        if p.is_file():
            try:
                sz = p.stat().st_size
            except Exception:
                sz = 0
            total_b += sz
            if sz > 500_000 and (p.suffix.lower() in exts or "blobs" in p.parts):
                found_weight = True
    return found_weight, round(total_b / (1024 * 1024), 1)


def get_offline_models_status(*, speech_only: bool = False) -> Dict[str, object]:
    """Report real weight-verified local AI model readiness & sizes for the Offline Model Hub."""
    fw_dir = MODELS_DIR / "faster_whisper"
    hf_hub = MODELS_DIR / "huggingface" / "hub"
    mat_dir = MODELS_DIR / "matting"
    sep_dir = MODELS_DIR / "audio_separator"

    def whisper_status(size: str) -> Tuple[bool, float]:
        snapshot = cached_whisper_path(size, fw_dir)
        return _has_real_weights(snapshot) if snapshot else (False, 0.0)

    w_small_ok, w_small_mb = whisper_status("small")
    w_med_ok, w_med_mb = whisper_status("medium")
    w_large_ok, w_large_mb = whisper_status("large-v3-turbo")
    cn_asr = get_chinese_asr_status(MODELS_DIR)
    qwen_ok = bool(cn_asr["qwen3_asr_cached"])
    qwen_mb = float(cn_asr["qwen3_asr_mb"])
    sv_ok = bool(cn_asr["sensevoice_cached"])
    sv_mb = float(cn_asr["sensevoice_mb"])
    speech = {
        "qwen3_asr_cached": qwen_ok,
        "sensevoice_cached": sv_ok,
        "ten_vad_cached": bool(cn_asr["ten_vad_cached"]),
        "gtcrn_cached": bool(cn_asr["gtcrn_cached"]),
        "whisper_cached": w_small_ok or w_med_ok or w_large_ok or qwen_ok or sv_ok,
        "whisper_small_cached": w_small_ok,
        "whisper_medium_cached": w_med_ok,
        "whisper_large_cached": w_large_ok,
    }
    # Clip recognition doesn't need to scan unrelated models or enumerate Windows voices.
    if speech_only:
        return speech

    demucs_ok, demucs_mb = _has_real_weights(hf_hub / "models--adefossez--HTDemucs")
    bsr_path = sep_dir / "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
    bsr_ok = bsr_path.exists() and bsr_path.stat().st_size > 10_000_000
    bsr_mb = round(bsr_path.stat().st_size / (1024 * 1024), 1) if bsr_ok else 0.0

    rvm_ok = (mat_dir / "rvm_mobilenetv3_fp32.torchscript").exists() or (mat_dir / "rvm_mobilenetv3_fp32.onnx").exists()
    _, rvm_mb = _has_real_weights(mat_dir)
    clip_ok, clip_mb = _has_real_weights(hf_hub / "models--OFA-Sys--chinese-clip-vit-base-patch16")
    melo_ok = (MELO_DIR / "model.onnx").exists() and (MELO_DIR / "model.onnx").stat().st_size > 1_000_000
    _, melo_mb = _has_real_weights(MELO_DIR)
    win_tts_ok = len(_enumerate_windows_local_voices()) > 0
    zh_en_ok, zh_en_mb = _has_real_weights(hf_hub / "models--Helsinki-NLP--opus-mt-zh-en")
    en_zh_ok, en_zh_mb = _has_real_weights(hf_hub / "models--Helsinki-NLP--opus-mt-en-zh")
    nllb_ok, nllb_mb = _has_real_weights(hf_hub / "models--facebook--nllb-200-distilled-600M")

    models_list = [
        {"key": "qwen3_asr", "name": "Qwen3-ASR 0.6B (中文/方言高精度 · 推荐)", "category": "转写", "ready": qwen_ok, "size_mb": qwen_mb, "est_mb": 840},
        {"key": "sensevoice", "name": "SenseVoice (极速中英粤日韩 · 逐字时间)", "category": "转写", "ready": sv_ok, "size_mb": sv_mb, "est_mb": 160},
        {"key": "whisper_large", "name": "Faster-Whisper Large-v3-Turbo (多语种)", "category": "转写", "ready": w_large_ok, "size_mb": w_large_mb, "est_mb": 1550},
        {"key": "whisper_medium", "name": "Faster-Whisper Medium (多语种备选)", "category": "转写", "ready": w_med_ok, "size_mb": w_med_mb, "est_mb": 1450},
        {"key": "whisper_small", "name": "Faster-Whisper Small (轻量多语种)", "category": "转写", "ready": w_small_ok, "size_mb": w_small_mb, "est_mb": 465},
        {"key": "demucs", "name": "Demucs HTDemucs (极速人声/背景分离)", "category": "音频", "ready": demucs_ok, "size_mb": demucs_mb, "est_mb": 85},
        {"key": "bs_roformer", "name": "BS-RoFormer (高保真人声分离)", "category": "音频", "ready": bsr_ok, "size_mb": bsr_mb, "est_mb": 640},
        {"key": "rvm_matting", "name": "RobustVideoMatting (无绿幕抠像/追人)", "category": "视觉", "ready": rvm_ok, "size_mb": rvm_mb, "est_mb": 15},
        {"key": "cn_clip", "name": "Chinese-CLIP (本地中文语义搜镜头)", "category": "视觉", "ready": clip_ok, "size_mb": clip_mb, "est_mb": 720},
        {"key": "melo_tts", "name": "Sherpa-ONNX MeloTTS (本地神经配音)", "category": "配音", "ready": melo_ok, "size_mb": melo_mb, "est_mb": 165},
        {"key": "translate_zh_en", "name": "OPUS-MT 中→英 本地翻译", "category": "翻译", "ready": zh_en_ok, "size_mb": zh_en_mb, "est_mb": 300},
        {"key": "translate_en_zh", "name": "OPUS-MT 英→中 本地翻译", "category": "翻译", "ready": en_zh_ok, "size_mb": en_zh_mb, "est_mb": 300},
        {"key": "translate_nllb", "name": "NLLB-200 多语种本地翻译 (日/韩等)", "category": "翻译", "ready": nllb_ok, "size_mb": nllb_mb, "est_mb": 2400},
    ]

    return {
        **speech,
        "demucs_cached": demucs_ok,
        "bs_roformer_cached": bsr_ok,
        "rvm_matting_cached": rvm_ok,
        "cn_clip_cached": clip_ok,
        "melo_tts_cached": melo_ok,
        "windows_tts_ready": win_tts_ok,
        "translate_zh_en_cached": zh_en_ok,
        "translate_en_zh_cached": en_zh_ok,
        "translate_nllb_cached": nllb_ok,
        "strict_offline": get_strict_offline_mode(),
        "models": models_list,
    }


def download_offline_model(
    model_key: str,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, object]:
    """Pre-download a specific offline AI model into MODELS_DIR with progress reporting."""
    with _offline_env_lock:
        if get_strict_offline_mode():
            raise RuntimeError("严格离线锁已开启：为防止联网访问，已禁止模型下载。如需预先缓存模型请先关闭严格离线模式。")
        prev_offline = os.environ.get("HF_HUB_OFFLINE", "0")
        os.environ["HF_HUB_OFFLINE"] = "0"
        os.environ["TRANSFORMERS_OFFLINE"] = "0"
        try:
            if model_key in ("qwen3_asr", "sensevoice"):
                download_sherpa_asr_model(
                    model_key,
                    progress_cb=progress_cb,
                    cancel_check=cancel_check,
                    models_dir=MODELS_DIR,
                )
            elif model_key in ("whisper_small", "whisper_medium", "whisper_large"):
                sz_map = {"whisper_small": "small", "whisper_medium": "medium", "whisper_large": "large-v3-turbo"}
                sz = sz_map[model_key]
                if progress_cb:
                    progress_cb(15, f"正在下载 Faster-Whisper ({sz}) 到本地模型目录...")
                from faster_whisper import WhisperModel

                dl_root = MODELS_DIR / "faster_whisper"
                dl_root.mkdir(parents=True, exist_ok=True)
                m = WhisperModel(sz, device="cpu", compute_type="int8", download_root=str(dl_root))
                del m
            elif model_key == "melo_tts":
                _ensure_melo_tts_model(progress_cb=progress_cb, cancel_check=cancel_check)
            elif model_key == "rvm_matting":
                from services.matting import RVM_ONNX_PATH, RVM_ONNX_URL, RVM_TS_PATH, RVM_TS_URL, _download_file

                _download_file(RVM_TS_URL, RVM_TS_PATH, 10_000_000, "RVM CUDA 人像抠像模型", progress_cb)
                if not (RVM_ONNX_PATH.exists() and RVM_ONNX_PATH.stat().st_size > 10_000_000):
                    _download_file(RVM_ONNX_URL, RVM_ONNX_PATH, 10_000_000, "RVM CPU ONNX 备用模型", progress_cb)
            elif model_key == "demucs":
                if progress_cb:
                    progress_cb(20, "正在下载 Demucs HTDemucs 模型...")
                from demucs.pretrained import get_model

                m = get_model("htdemucs")
                del m
            elif model_key == "bs_roformer":
                if progress_cb:
                    progress_cb(15, "正在下载 BS-RoFormer 高保真分离模型 (~640MB)...")
                from audio_separator.separator import Separator

                sep_dir = MODELS_DIR / "audio_separator"
                sep_dir.mkdir(parents=True, exist_ok=True)
                sep = Separator(model_file_dir=str(sep_dir), output_dir=str(sep_dir))
                sep.load_model(model_filename="model_bs_roformer_ep_317_sdr_12.9755.ckpt")
            elif model_key == "cn_clip":
                if progress_cb:
                    progress_cb(15, "正在下载 Chinese-CLIP 视觉检索模型...")
                from transformers import ChineseCLIPModel, ChineseCLIPProcessor
                from services.vision_ai import CN_CLIP_MODEL_ID

                ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID)
                ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID)
            elif model_key in ("translate_zh_en", "translate_en_zh", "translate_nllb"):
                id_map = {
                    "translate_zh_en": "Helsinki-NLP/opus-mt-zh-en",
                    "translate_en_zh": "Helsinki-NLP/opus-mt-en-zh",
                    "translate_nllb": "facebook/nllb-200-distilled-600M",
                }
                mid = id_map[model_key]
                if progress_cb:
                    progress_cb(15, f"正在下载本地翻译模型 {mid.split('/')[-1]}...")
                from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

                AutoTokenizer.from_pretrained(mid)
                AutoModelForSeq2SeqLM.from_pretrained(mid)
            else:
                raise ValueError(f"未知模型标识: {model_key}")
        finally:
            os.environ["HF_HUB_OFFLINE"] = prev_offline
            os.environ["TRANSFORMERS_OFFLINE"] = prev_offline

    if progress_cb:
        progress_cb(100, f"模型 {model_key} 已准备就绪（可断网离线运行）")
    return get_offline_models_status()


def delete_offline_model(model_key: str) -> Dict[str, object]:
    """Delete a cached local AI model from MODELS_DIR to reclaim disk space."""
    fw_dir = MODELS_DIR / "faster_whisper"
    hf_hub = MODELS_DIR / "huggingface" / "hub"
    targets: Dict[str, List[Path]] = {
        "whisper_small": [fw_dir / name for name in WHISPER_REPOS["small"]],
        "whisper_medium": [fw_dir / name for name in WHISPER_REPOS["medium"]],
        "whisper_large": [fw_dir / name for name in WHISPER_REPOS["large-v3-turbo"]],
        "demucs": [hf_hub / "models--adefossez--HTDemucs"],
        "bs_roformer": [MODELS_DIR / "audio_separator" / "model_bs_roformer_ep_317_sdr_12.9755.ckpt"],
        "rvm_matting": [MODELS_DIR / "matting"],
        "cn_clip": [hf_hub / "models--OFA-Sys--chinese-clip-vit-base-patch16"],
        "melo_tts": [MELO_DIR],
        "translate_zh_en": [hf_hub / "models--Helsinki-NLP--opus-mt-zh-en"],
        "translate_en_zh": [hf_hub / "models--Helsinki-NLP--opus-mt-en-zh"],
        "translate_nllb": [hf_hub / "models--facebook--nllb-200-distilled-600M"],
    }
    if model_key in ("qwen3_asr", "sensevoice"):
        delete_sherpa_asr_model(model_key, models_dir=MODELS_DIR)
        return get_offline_models_status()
    if model_key not in targets:
        raise ValueError(f"未知模型标识: {model_key}")
    for p in targets[model_key]:
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        elif p.is_file():
            try:
                p.unlink()
            except Exception:
                pass
    return get_offline_models_status()


# ---------------- Local Video Processing: Stabilize, Reverse & Shot Color Match ---------------- #
def stabilize_clip_video(
    project_id: str,
    src_asset: MediaAsset,
    clip: TimelineClip,
    strength: str = "medium",
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
) -> Path:
    """Stabilize shaky handheld clip segment using FFmpeg deshake + NVENC acceleration."""
    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:28]
    out_mp4 = media_dir / f"Stable_{safe_stem}_{ts}.mp4"

    # FFmpeg deshake requires rx/ry multiples of 16
    cfg = {
        "mild": ("rx=16:ry=16:edge=mirror:blocksize=8", "iw*0.95:ih*0.95"),
        "medium": ("rx=32:ry=32:edge=mirror:blocksize=8", "iw*0.92:ih*0.92"),
        "strong": ("rx=48:ry=48:edge=mirror:blocksize=12", "iw*0.88:ih*0.88"),
    }.get(strength, ("rx=32:ry=32:edge=mirror:blocksize=8", "iw*0.92:ih*0.92"))

    deshake_args, crop_expr = cfg
    s = max(0.0, clip.source_start)
    dur = max(0.2, clip.source_end - clip.source_start)

    if progress_cb:
        progress_cb(18, f"正在对 {src_asset.name} 执行 FFmpeg deshake 传统滤镜防抖 ({strength})...")

    nvenc = check_nvenc_support()
    if src_asset.bit_depth >= 10 and nvenc.get("hevc_nvenc"):
        v_enc = ["-c:v", "hevc_nvenc", "-profile:v", "main10", "-preset", "p4", "-cq", "18", "-pix_fmt", "p010le"]
    elif nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "18", "-pix_fmt", "yuv420p"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"]

    vf = f"deshake={deshake_args},crop={crop_expr},scale={src_asset.width}:{src_asset.height}:flags=lanczos"
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-ss",
        f"{s:.4f}",
        "-t",
        f"{dur:.4f}",
        "-i",
        src_asset.source_path,
        "-vf",
        vf,
        *v_enc,
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        str(out_mp4),
    ]
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    if proc_cb:
        proc_cb(proc)
    _, err = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"视频防抖渲染失败: {err.decode('utf-8', errors='replace')[-400:]}")
    if progress_cb:
        progress_cb(90, "防抖渲染完成，正在生成代理与波形...")
    return out_mp4


def reverse_clip_video(
    project_id: str,
    src_asset: MediaAsset,
    clip: TimelineClip,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
) -> Path:
    """Create a reversed video+audio MP4 for a short clip segment (Section VII: 定格和倒放)."""
    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:26]
    out_mp4 = media_dir / f"Reverse_{safe_stem}_{ts}.mp4"

    s = max(0.0, clip.source_start)
    dur = min(35.0, max(0.2, clip.source_end - clip.source_start))
    if progress_cb:
        progress_cb(20, f"正在倒放渲染 {src_asset.name} ({dur:.1f}s)...")

    nvenc = check_nvenc_support()
    if nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "18", "-pix_fmt", "yuv420p"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]

    cmd = [
        FFMPEG_BIN,
        "-y",
        "-ss",
        f"{s:.4f}",
        "-t",
        f"{dur:.4f}",
        "-i",
        src_asset.source_path,
        "-vf",
        "reverse",
    ]
    if src_asset.has_audio:
        cmd += ["-af", "areverse", "-c:a", "aac", "-b:a", "192k"]
    else:
        cmd += ["-an"]
    cmd += [*v_enc, "-movflags", "+faststart", str(out_mp4)]

    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    if proc_cb:
        proc_cb(proc)
    _, err = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"视频倒放失败: {err.decode('utf-8', errors='replace')[-400:]}")
    if progress_cb:
        progress_cb(90, "倒放完成，正在生成代理与波形...")
    return out_mp4


def _sample_clip_rgb_stats(asset: MediaAsset, clip: TimelineClip, apply_grade: bool = False) -> Dict[str, float]:
    """Sample 3 representative 160x90 frames (25%, 50%, 75%) and optionally apply clip LUT/grade for accurate shot color matching."""
    import tempfile

    dur = max(0.2, clip.source_end - clip.source_start)
    sample_times = [clip.source_start + dur * frac for frac in (0.25, 0.5, 0.75)]
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    tmp_cube: Optional[Path] = None
    vf = "scale=160:90:flags=bilinear"
    try:
        if apply_grade and needs_baked_color_lut(clip.color):
            tmp_cube = Path(tempfile.gettempdir()) / f"vlogcut_cm_{os.getpid()}_{id(clip)}.cube"
            bake_color_settings_to_cube(clip.color, tmp_cube, size=17)
            vf = f"scale=160:90:flags=bilinear,format=gbrp10le,lut3d=file='{ff_filter_path(tmp_cube)}':interp=tetrahedral,format=rgb24"

        pixels_list: List[np.ndarray] = []
        for t in sample_times:
            proc = subprocess.run(
                [
                    FFMPEG_BIN, "-loglevel", "error",
                    "-ss", f"{max(0.0, t):.3f}", "-i", asset.source_path,
                    "-vframes", "1", "-vf", vf,
                    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=creationflags,
                check=False,
            )
            if proc.returncode == 0 and len(proc.stdout) >= 160 * 90 * 3:
                pixels_list.append(np.frombuffer(proc.stdout[: 160 * 90 * 3], dtype=np.uint8).reshape((-1, 3)))
        if not pixels_list:
            raise RuntimeError(f"无法采样素材帧: {asset.name}")
        arr = np.concatenate(pixels_list, axis=0).astype(np.float32) / 255.0
    finally:
        if tmp_cube and tmp_cube.exists():
            try:
                tmp_cube.unlink()
            except Exception:
                pass

    r, g, b = arr[:, 0], arr[:, 1], arr[:, 2]
    luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    maxc = np.max(arr, axis=1)
    minc = np.min(arr, axis=1)
    sat = np.where(maxc > 1e-4, (maxc - minc) / (maxc + 1e-4), 0.0)
    # YCbCr skin-tone cluster estimation for skin protection during color match
    cb = 128.0 + (-0.168736 * r - 0.331264 * g + 0.5 * b) * 255.0
    cr = 128.0 + (0.5 * r - 0.418688 * g - 0.081312 * b) * 255.0
    skin_mask = (cb >= 77.0) & (cb <= 127.0) & (cr >= 133.0) & (cr <= 173.0) & (luma > 0.15) & (luma < 0.90)
    return {
        "luma_mean": float(np.mean(luma)),
        "luma_std": float(np.std(luma)),
        "sat_mean": float(np.mean(sat)),
        "warmth": float(np.mean(r - b)),
        "tint": float(np.mean((r + b) * 0.5 - g)),
        "shadow_mean": float(np.percentile(luma, 15)),
        "highlight_mean": float(np.percentile(luma, 85)),
        "highlight_p95": float(np.percentile(luma, 95)),
        "skin_ratio": float(np.mean(skin_mask)),
    }


def compute_shot_color_match(
    ref_asset: MediaAsset,
    ref_clip: TimelineClip,
    tgt_asset: MediaAsset,
    tgt_clip: TimelineClip,
    strength: float = 0.85,
    protect_skin_highlights: bool = True,
) -> Dict[str, float]:
    """
    Compute editable ColorSettings deltas to align target clip (after its LUT) to reference clip's graded look.
    Supports configurable strength and skin-tone / highlight clipping protection.
    """
    strength = max(0.0, min(1.0, float(strength)))
    ref = _sample_clip_rgb_stats(ref_asset, ref_clip, apply_grade=True)
    tgt_lut_only = tgt_clip.model_copy(
        update={
            "color": tgt_clip.color.model_copy(
                update={"brightness": 0.0, "contrast": 1.0, "saturation": 1.0, "temperature": 0.0, "tint": 0.0, "shadows": 0.0, "highlights": 0.0}
            )
        }
    )
    tgt = _sample_clip_rgb_stats(tgt_asset, tgt_lut_only, apply_grade=bool(tgt_clip.color.lut_enabled and tgt_clip.color.lut_id))

    # Skin & highlight protection factors
    skin_damp = 1.0
    hi_cap = 0.5
    if protect_skin_highlights:
        skin_ratio = float(tgt.get("skin_ratio", 0.0))
        if skin_ratio > 0.06:
            # Dampen strong hue/temp/sat shifts when human faces/skin occupy meaningful area
            skin_damp = max(0.45, 1.0 - min(0.55, skin_ratio * 1.4))
        if float(tgt.get("highlight_p95", 0.0)) > 0.86:
            hi_cap = 0.12

    raw_brightness = max(-0.35, min(0.35, (ref["luma_mean"] - tgt["luma_mean"]) * 0.85))
    if protect_skin_highlights and raw_brightness > 0.0 and float(tgt.get("highlight_p95", 0.0)) > 0.88:
        raw_brightness *= 0.45
    brightness = round(raw_brightness * strength, 3)

    contrast_ratio = max(0.65, min(1.55, (ref["luma_std"] + 0.04) / (tgt["luma_std"] + 0.04)))
    contrast = round(1.0 + (contrast_ratio - 1.0) * strength, 2)

    sat_ratio = max(0.4, min(1.75, (ref["sat_mean"] + 0.06) / (tgt["sat_mean"] + 0.06)))
    saturation = round(1.0 + (sat_ratio - 1.0) * strength * skin_damp, 2)

    temperature = round(max(-0.8, min(0.8, (ref["warmth"] - tgt["warmth"]) * 2.4)) * strength * skin_damp, 2)
    tint = round(max(-0.6, min(0.6, (ref["tint"] - tgt["tint"]) * 2.2)) * strength * skin_damp, 2)
    shadows = round(max(-0.5, min(0.5, (ref["shadow_mean"] - tgt["shadow_mean"]) * 1.15)) * strength, 2)
    highlights = round(max(-0.5, min(hi_cap, (ref["highlight_mean"] - tgt["highlight_mean"]) * 1.15)) * strength, 2)

    return {
        "brightness": brightness,
        "contrast": contrast,
        "saturation": saturation,
        "temperature": temperature,
        "tint": tint,
        "shadows": shadows,
        "highlights": highlights,
    }
