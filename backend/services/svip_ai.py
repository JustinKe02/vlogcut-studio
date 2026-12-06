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
import subprocess
import tarfile
import urllib.request
import wave
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from config import FFMPEG_BIN, MODELS_DIR
from models import MediaAsset, SubtitleSegment, TimelineClip
from services.media import _run_cmd, check_nvenc_support, convert_voiceover_to_wav
from services.storage import project_dir

TTS_MODELS_DIR = MODELS_DIR / "tts"
MELO_TAR_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2"
MELO_DIR = TTS_MODELS_DIR / "vits-melo-tts-zh_en"

_sherpa_tts_cache = None
_translator_cache: Dict[str, Tuple[object, object, str]] = {}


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


def _ensure_melo_tts_model(progress_cb: Optional[Callable[[float, str], None]] = None) -> Path:
    if (MELO_DIR / "model.onnx").exists():
        return MELO_DIR
    TTS_MODELS_DIR.mkdir(parents=True, exist_ok=True)
    tar_path = TTS_MODELS_DIR / "vits-melo-tts-zh_en.tar.bz2.downloading"
    if progress_cb:
        progress_cb(8, "首次使用本地神经语音：正在下载 MeloTTS 模型 (~160MB 到 F 盘)...")
    try:
        req = urllib.request.Request(MELO_TAR_URL, headers={"User-Agent": "VlogCut-Studio/2.0"})
        with urllib.request.urlopen(req, timeout=90) as resp:
            total = int(resp.headers.get("Content-Length") or 167_006_755)
            done = 0
            with tar_path.open("wb") as out:
                while True:
                    chunk = resp.read(512 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    if progress_cb and total > 0:
                        pct = 8.0 + min(65.0, (done / total) * 65.0)
                        progress_cb(pct, f"下载本地 MeloTTS 模型 {done / 1024 / 1024:.1f}/{total / 1024 / 1024:.1f} MB...")
        if progress_cb:
            progress_cb(76, "正在解压本地神经语音模型到 F 盘...")
        with tarfile.open(str(tar_path), "r:bz2") as tf:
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
    """Load local Seq2Seq translation model strictly from F: drive (local_files_only first, zero cloud APIs)."""
    if target_lang in _translator_cache:
        return _translator_cache[target_lang]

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
        progress_cb(12, f"正在从本地 F 盘加载离线翻译模型 ({model_id.split('/')[-1]})...")

    # Try strict offline cache first so airplane-mode works with ZERO sockets!
    try:
        tok = AutoTokenizer.from_pretrained(model_id, local_files_only=True)
        mdl = AutoModelForSeq2SeqLM.from_pretrained(model_id, torch_dtype=dtype, local_files_only=True)
    except Exception:
        if progress_cb:
            progress_cb(16, f"首次准备本地离线翻译模型 {model_id.split('/')[-1]}（缓存至 F 盘后可永久断网运行）...")
        try:
            tok = AutoTokenizer.from_pretrained(model_id)
            mdl = AutoModelForSeq2SeqLM.from_pretrained(model_id, torch_dtype=dtype)
        except Exception as dl_exc:
            raise RuntimeError(
                f"本地离线翻译模型 {model_id} 尚未缓存到 F 盘，且当前无法联网下载 ({dl_exc})。"
                "为保护隐私，本程序不会自动回退到任何在线翻译接口。"
            ) from dl_exc

    mdl = mdl.to(device)
    mdl.eval()
    _translator_cache[target_lang] = (tok, mdl, kind)
    return tok, mdl, kind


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
        tok.src_lang = "zho_Hans"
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


def get_offline_models_status() -> Dict[str, bool]:
    """Report which local AI models are already cached on Drive F (airplane-mode ready)."""
    hf_hub = MODELS_DIR / "huggingface" / "hub"
    return {
        "whisper_cached": any((MODELS_DIR / "faster_whisper").glob("models--*"))
        if (MODELS_DIR / "faster_whisper").exists()
        else False,
        "rvm_matting_cached": (MODELS_DIR / "matting" / "rvm_mobilenetv3_fp32.torchscript").exists()
        or (MODELS_DIR / "matting" / "rvm_mobilenetv3_fp32.onnx").exists(),
        "melo_tts_cached": (MELO_DIR / "model.onnx").exists(),
        "windows_tts_ready": len(_enumerate_windows_local_voices()) > 0,
        "translate_zh_en_cached": (hf_hub / "models--Helsinki-NLP--opus-mt-zh-en").exists(),
        "translate_en_zh_cached": (hf_hub / "models--Helsinki-NLP--opus-mt-en-zh").exists(),
        "translate_nllb_cached": (hf_hub / "models--facebook--nllb-200-distilled-600M").exists(),
    }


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
        progress_cb(18, f"正在对 {src_asset.name} 执行本地视频防抖 ({strength})...")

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


def _sample_clip_rgb_stats(asset: MediaAsset, clip: TimelineClip) -> Dict[str, float]:
    """Sample a small 160x90 frame at midpoint of clip to measure luma, contrast, saturation & warmth."""
    mid = (clip.source_start + clip.source_end) * 0.5
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.run(
        [
            FFMPEG_BIN,
            "-loglevel",
            "error",
            "-ss",
            f"{max(0.0, mid):.3f}",
            "-i",
            asset.source_path,
            "-vframes",
            "1",
            "-vf",
            "scale=160:90:flags=bilinear",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
        check=True,
    )
    arr = np.frombuffer(proc.stdout, dtype=np.uint8).reshape((-1, 3)).astype(np.float32) / 255.0
    r, g, b = arr[:, 0], arr[:, 1], arr[:, 2]
    luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    maxc = np.max(arr, axis=1)
    minc = np.min(arr, axis=1)
    sat = np.where(maxc > 1e-4, (maxc - minc) / (maxc + 1e-4), 0.0)
    return {
        "luma_mean": float(np.mean(luma)),
        "luma_std": float(np.std(luma)),
        "sat_mean": float(np.mean(sat)),
        "warmth": float(np.mean(r - b)),
        "shadow_mean": float(np.percentile(luma, 15)),
        "highlight_mean": float(np.percentile(luma, 85)),
    }


def compute_shot_color_match(
    ref_asset: MediaAsset,
    ref_clip: TimelineClip,
    tgt_asset: MediaAsset,
    tgt_clip: TimelineClip,
) -> Dict[str, float]:
    """Compute editable ColorSettings deltas to align target clip's tone/color to reference clip."""
    ref = _sample_clip_rgb_stats(ref_asset, ref_clip)
    tgt = _sample_clip_rgb_stats(tgt_asset, tgt_clip)

    # Also factor in reference clip's existing grading offsets
    ref_b = ref_clip.color.brightness
    ref_c = ref_clip.color.contrast
    ref_s = ref_clip.color.saturation
    ref_t = ref_clip.color.temperature

    brightness = max(-0.35, min(0.35, round((ref["luma_mean"] - tgt["luma_mean"]) * 0.75 + ref_b, 3)))
    contrast_ratio = (ref["luma_std"] + 0.04) / (tgt["luma_std"] + 0.04)
    contrast = max(0.65, min(1.55, round(contrast_ratio * ref_c, 2)))
    sat_ratio = (ref["sat_mean"] + 0.06) / (tgt["sat_mean"] + 0.06)
    saturation = max(0.4, min(1.75, round(sat_ratio * ref_s, 2)))
    temperature = max(-0.8, min(0.8, round((ref["warmth"] - tgt["warmth"]) * 2.2 + ref_t, 2)))
    shadows = max(-0.5, min(0.5, round((ref["shadow_mean"] - tgt["shadow_mean"]) * 1.1, 2)))
    highlights = max(-0.5, min(0.5, round((ref["highlight_mean"] - tgt["highlight_mean"]) * 1.1, 2)))

    return {
        "brightness": brightness,
        "contrast": contrast,
        "saturation": saturation,
        "temperature": temperature,
        "shadows": shadows,
        "highlights": highlights,
    }
