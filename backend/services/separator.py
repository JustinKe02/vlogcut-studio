import gc
import math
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


def _crossfade_concat(chunks: list[np.ndarray], overlap_samples: int) -> np.ndarray:
    """Seamlessly stitch overlapping audio chunks with linear crossfade."""
    if not chunks:
        return np.zeros((0, 2), dtype=np.float32)
    if len(chunks) == 1:
        return chunks[0]

    out = chunks[0].copy()
    for nxt in chunks[1:]:
        ov = min(overlap_samples, len(out), len(nxt))
        if ov <= 0:
            out = np.concatenate([out, nxt], axis=0)
            continue
        fade_out = np.linspace(1.0, 0.0, ov, dtype=np.float32)[:, None]
        fade_in = np.linspace(0.0, 1.0, ov, dtype=np.float32)[:, None]
        blended = out[-ov:] * fade_out + nxt[:ov] * fade_in
        out = np.concatenate([out[:-ov], blended, nxt[ov:]], axis=0)
    return out


def _separate_with_demucs(
    audio_path: Path,
    vocals_out: Path,
    bg_out: Path,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> str:
    """Chunked Demucs htdemucs separation on CUDA (safe for 8GB VRAM on 2-hour vlogs)."""
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if progress_cb:
        progress_cb(12, f"加载 Demucs (htdemucs) 模型 ({device.upper()})...")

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
    chunk_sec = 180  # 3 minutes per chunk -> tiny VRAM footprint on RTX 4060
    overlap_sec = 2
    chunk_len = chunk_sec * sr
    overlap_len = overlap_sec * sr
    step = max(1, chunk_len - overlap_len)

    starts = list(range(0, total_samples, step))
    if len(starts) > 1 and total_samples - starts[-1] < sr * 2:
        starts.pop()

    voc_chunks: list[np.ndarray] = []
    bg_chunks: list[np.ndarray] = []
    vocals_idx = model.sources.index("vocals")

    with torch.no_grad():
        for i, st in enumerate(starts):
            en = min(total_samples, st + chunk_len)
            if i == len(starts) - 1:
                en = total_samples
            seg = wav[st:en]
            if progress_cb:
                pct = 20.0 + (i / max(1, len(starts))) * 70.0
                progress_cb(pct, f"人声/背景分离分段 {i + 1}/{len(starts)} ({device.upper()})...")

            tensor = torch.from_numpy(seg.T).unsqueeze(0).to(device)  # [1, 2, T]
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
            )[0]  # [sources, 2, T]
            estimates = estimates * std + mean

            voc_t = estimates[vocals_idx].cpu().numpy().T  # [T, 2]
            bg_t = (
                estimates.sum(dim=0) - estimates[vocals_idx]
            ).cpu().numpy().T  # drums+bass+other = full background/ambient!
            voc_chunks.append(voc_t.astype(np.float32))
            bg_chunks.append(bg_t.astype(np.float32))
            del tensor, norm_in, estimates
            if device == "cuda":
                torch.cuda.empty_cache()

    vocals_full = _crossfade_concat(voc_chunks, overlap_len)[:total_samples]
    bg_full = _crossfade_concat(bg_chunks, overlap_len)[:total_samples]

    sf.write(str(vocals_out), np.clip(vocals_full, -1.0, 1.0), sr, subtype="PCM_16")
    sf.write(str(bg_out), np.clip(bg_full, -1.0, 1.0), sr, subtype="PCM_16")

    del model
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

    model_dir = MODELS_DIR / "audio_separator"
    model_dir.mkdir(parents=True, exist_ok=True)
    model_name = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"

    tmp_dir = Path(tempfile.mkdtemp(prefix="vlogcut_sep_"))
    try:
        if progress_cb:
            progress_cb(15, "加载 BS-RoFormer 高保真分离模型（首次需下载权重至 F 盘）...")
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


def separate_asset_audio(
    project_id: str,
    asset: MediaAsset,
    quality: str = "fast",
    progress_cb: Optional[Callable[[float, str], None]] = None,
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
            if progress_cb:
                progress_cb(20, f"BS-RoFormer 不可用({exc})，自动切换 Demucs htdemucs...")
            used_model = _separate_with_demucs(src_wav, vocals_out, bg_out, progress_cb)
    else:
        used_model = _separate_with_demucs(src_wav, vocals_out, bg_out, progress_cb)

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
