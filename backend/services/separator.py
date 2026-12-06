import gc
import math
import os
import shutil
import tempfile
from pathlib import Path
from typing import Callable, Optional, Tuple

import numpy as np
import soundfile as sf

from config import MODELS_DIR
from models import MediaAsset
from services.media import save_waveform_json
from services.storage import project_dir
from services.vram_manager import acquire_vram_slot


def _separate_with_demucs(
    audio_path: Path,
    vocals_out: Path,
    bg_out: Path,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> str:
    """
    Streaming low-RAM chunked Demucs htdemucs separation on CUDA.
    Uses preallocated float32 buffers instead of O(N^2) concatenation so 2-hour Vlogs stay lean!
    """
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    acquire_vram_slot("demucs", evict_others=True)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    if progress_cb:
        progress_cb(12, f"加载 Demucs (htdemucs) 模型 ({device.upper()})...")

    if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
        demucs_dirs = [
            MODELS_DIR / "torch" / "hub" / "checkpoints",
            MODELS_DIR / "huggingface" / "hub" / "models--adefossez--HTDemucs",
        ]
        has_local = any(
            d.exists() and any(f.is_file() and f.stat().st_size > 10_000_000 for f in d.rglob("*"))
            for d in demucs_dirs
        )
        if not has_local:
            raise RuntimeError("严格离线模式已开启，本地尚未缓存 Demucs (htdemucs) 模型，请先在模型中心下载。")

    model = get_model("htdemucs")
    model.to(device)
    model.eval()
    target_sr = model.samplerate  # 44100

    wav, sr = sf.read(str(audio_path), dtype="float32", always_2d=True)
    if wav.shape[1] == 1:
        wav = np.repeat(wav, 2, axis=1)
    elif wav.shape[1] > 2:
        wav = wav[:, :2]

    if sr != target_sr:
        from scipy.signal import resample_poly

        g = math.gcd(sr, target_sr)
        wav = resample_poly(wav, target_sr // g, sr // g, axis=0).astype(np.float32)
        sr = target_sr

    total_samples = len(wav)
    chunk_sec = 120  # 2 minutes per chunk -> tiny VRAM footprint on 8GB RTX 4060
    overlap_sec = 2
    chunk_len = chunk_sec * sr
    overlap_len = overlap_sec * sr
    step = max(1, chunk_len - overlap_len)

    starts = list(range(0, total_samples, step))
    if len(starts) > 1 and total_samples - starts[-1] < sr * 2:
        starts.pop()

    # Preallocate output buffers ONCE (O(N) memory, no repeated concat copies!)
    vocals_full = np.zeros((total_samples, 2), dtype=np.float32)
    bg_full = np.zeros((total_samples, 2), dtype=np.float32)
    vocals_idx = model.sources.index("vocals")

    try:
        with torch.no_grad():
            for i, st in enumerate(starts):
                if cancel_check and cancel_check():
                    raise RuntimeError("任务已取消")
                en = total_samples if i == len(starts) - 1 else min(total_samples, st + chunk_len)
                seg = wav[st:en]
                if progress_cb:
                    pct = 20.0 + (i / max(1, len(starts))) * 70.0
                    progress_cb(pct, f"人声/背景分离分段 {i + 1}/{len(starts)} ({device.upper()})...")

                tensor = torch.from_numpy(seg.T).unsqueeze(0).to(device)
                ref = tensor.mean(0)
                mean = ref.mean()
                std = ref.std() + 1e-8
                norm_in = (tensor - mean) / std
                estimates = apply_model(
                    model,
                    norm_in,
                    shifts=1,
                    split=True,
                    overlap=0.25,
                    progress=False,
                    device=device,
                )[0]
                estimates = estimates * std + mean

                voc_t = estimates[vocals_idx].cpu().numpy().T.astype(np.float32)
                bg_t = (estimates.sum(dim=0) - estimates[vocals_idx]).cpu().numpy().T.astype(np.float32)

                if i == 0:
                    vocals_full[st:en] = voc_t
                    bg_full[st:en] = bg_t
                else:
                    ov = min(overlap_len, len(voc_t), en - st)
                    fade_out = np.linspace(1.0, 0.0, ov, dtype=np.float32)[:, None]
                    fade_in = np.linspace(0.0, 1.0, ov, dtype=np.float32)[:, None]
                    vocals_full[st : st + ov] = vocals_full[st : st + ov] * fade_out + voc_t[:ov] * fade_in
                    bg_full[st : st + ov] = bg_full[st : st + ov] * fade_out + bg_t[:ov] * fade_in
                    if en > st + ov:
                        vocals_full[st + ov : en] = voc_t[ov:]
                        bg_full[st + ov : en] = bg_t[ov:]

                del tensor, norm_in, estimates, voc_t, bg_t
                if device == "cuda":
                    torch.cuda.empty_cache()

        sf.write(str(vocals_out), np.clip(vocals_full, -1.0, 1.0), sr, subtype="PCM_16")
        sf.write(str(bg_out), np.clip(bg_full, -1.0, 1.0), sr, subtype="PCM_16")
    finally:
        del model, wav, vocals_full, bg_full
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

    return f"htdemucs ({device})"


def _separate_with_audio_separator(
    audio_path: Path,
    vocals_out: Path,
    bg_out: Path,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> str:
    """High-fidelity BS-RoFormer vocal/background separation via python-audio-separator."""
    from audio_separator.separator import Separator

    acquire_vram_slot("bs_roformer", evict_others=True)
    model_dir = MODELS_DIR / "audio_separator"
    model_dir.mkdir(parents=True, exist_ok=True)
    model_name = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
    if os.environ.get("HF_HUB_OFFLINE", "0") == "1" and not (model_dir / model_name).exists():
        raise RuntimeError("严格离线模式已开启且未缓存 BS-RoFormer 模型，自动回退至本地 Demucs")

    tmp_dir = Path(tempfile.mkdtemp(prefix="vlogcut_sep_"))
    try:
        if progress_cb:
            progress_cb(15, "加载 BS-RoFormer 高保真分离模型...")
        sep = Separator(
            model_file_dir=str(model_dir),
            output_dir=str(tmp_dir),
            output_format="WAV",
            normalization_threshold=0.95,
        )
        sep.load_model(model_filename=model_name)
        if progress_cb:
            progress_cb(45, "正在使用 BS-RoFormer 高精度分离人声与背景音...")
        output_files = sep.separate(str(audio_path))
        voc_file = None
        bg_file = None
        for f in output_files:
            fp = Path(f)
            if not fp.is_absolute():
                fp = tmp_dir / fp
            low = fp.name.lower()
            if "(vocals)" in low or "vocal" in low:
                voc_file = fp
            else:
                bg_file = fp
        if not voc_file or not bg_file:
            raise RuntimeError(f"audio-separator 未输出完整双轨: {output_files}")
        shutil.copy2(voc_file, vocals_out)
        shutil.copy2(bg_file, bg_out)
        return "BS-RoFormer"
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        gc.collect()


def separate_asset_audio(
    project_id: str,
    asset: MediaAsset,
    quality: str = "fast",
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Tuple[Path, Path, str]:
    """Separate asset audio into independent vocals.wav and background.wav tracks."""
    if not asset.has_audio or not asset.audio_wav_path:
        raise ValueError(f"素材 {asset.name} 没有音轨")
    src_wav = Path(asset.audio_wav_path)
    if not src_wav.exists():
        raise FileNotFoundError(f"未找到提取的原始音频文件: {src_wav}")

    pdir = project_dir(project_id)
    audio_dir = pdir / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    vocals_out = audio_dir / f"{asset.id}_vocals.wav"
    bg_out = audio_dir / f"{asset.id}_background.wav"
    waveform_path = audio_dir / f"{asset.id}_waveform.json"

    used_model = ""
    if quality == "high":
        try:
            used_model = _separate_with_audio_separator(src_wav, vocals_out, bg_out, progress_cb)
        except Exception as exc:
            if cancel_check and cancel_check():
                raise
            if progress_cb:
                progress_cb(20, f"BS-RoFormer 不可用({exc})，自动切换 Demucs htdemucs...")
            used_model = _separate_with_demucs(src_wav, vocals_out, bg_out, progress_cb, cancel_check)
    else:
        used_model = _separate_with_demucs(src_wav, vocals_out, bg_out, progress_cb, cancel_check)

    if progress_cb:
        progress_cb(93, "正在更新人声/背景双轨波形数据...")
    save_waveform_json(
        waveform_path,
        asset.duration,
        original_wav=src_wav,
        vocals_wav=vocals_out,
        background_wav=bg_out,
    )
    if progress_cb:
        progress_cb(100, f"分离完成 ({used_model})")
    return vocals_out, bg_out, used_model
