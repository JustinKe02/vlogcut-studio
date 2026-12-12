"""Ephemeral, per-request acoustic grouping of already transcribed utterances."""
from collections import defaultdict
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
from scipy.cluster.hierarchy import cut_tree, linkage
from scipy.fft import dct
from scipy.signal import resample_poly

from models import ProjectState


def _features(audio: np.ndarray, sample_rate: int) -> Optional[np.ndarray]:
    """Estimate pitch and a coarse spectral envelope. No identity model or saved voiceprint."""
    mono = resample_poly(audio.mean(axis=1), 8000, sample_rate)
    if len(mono) < 3200 or not np.isfinite(mono).all():
        return None
    frames = np.lib.stride_tricks.sliding_window_view(mono, 320)[::160]
    frames = frames - frames.mean(axis=1, keepdims=True)
    power = np.mean(frames ** 2, axis=1)
    frames = frames[power >= max(1e-6, np.percentile(power, 60) * 0.1)]
    if len(frames) < 10:
        return None
    mag = np.abs(np.fft.rfft(frames * np.hanning(320), n=640)) ** 2
    ac = np.fft.irfft(mag)[:, :115]
    lag = 20 + np.argmax(ac[:, 20:], axis=1)
    voiced = ac[np.arange(len(lag)), lag] > ac[:, 0] * 0.32
    if voiced.sum() < 6:
        return None
    pitch = np.log2(8000.0 / lag[voiced])
    bands = mag[voiced, 1:].reshape(-1, 32, 10).mean(axis=2)
    coeff = dct(np.log(bands + 1e-8), axis=1, norm="ortho")[:, 1:11]
    return np.r_[np.median(pitch), np.median(coeff, axis=0)]


def suggest_groups(project: ProjectState, ids: list[str], count: int) -> dict:
    """Suggest groups only for selected unlabelled source lines. Never edit or save."""
    selected = set(ids)
    by_asset = defaultdict(list)
    for sub in project.subtitles:
        if sub.id in selected and not (sub.is_silence or sub.deleted or sub.speaker_id):
            by_asset[sub.asset_id].append(sub)
    features = []
    usable = []
    for asset in project.assets:
        if asset.id not in by_asset:
            continue
        source = next((p for p in (asset.vocals_wav_path, asset.audio_wav_path)
                       if p and Path(p).is_file()), None)
        if not source:
            continue
        try:
            with sf.SoundFile(source) as f:
                for sub in by_asset[asset.id]:
                    length = sub.source_end - sub.source_start
                    if length < 0.4 or sub.source_start < 0 or sub.source_start * f.samplerate >= len(f):
                        continue
                    f.seek(int(sub.source_start * f.samplerate))
                    wav = f.read(int(min(length, 4.0) * f.samplerate), dtype="float32", always_2d=True)
                    sample = _features(wav, f.samplerate)
                    if sample is not None:
                        features.append(sample)
                        usable.append(sub.id)
        except (OSError, sf.LibsndfileError):
            continue
    if len(usable) < count * 2:
        raise ValueError(f"可分析的未标注语句只有 {len(usable)} 条，请准备至少 {count*2} 条超过 0.4 秒的清晰人声，并检查本地音频代理。")
    x = np.stack(features)
    scale = np.maximum(x.std(axis=0), [0.12] + [1.5] * 10)
    x = (x - x.mean(axis=0)) / scale
    x[:, 0] *= 2
    if np.max(np.linalg.norm(x, axis=1)) < 0.25:
        raise ValueError("各句音色差异太小，请手动标注。")
    labels = cut_tree(linkage(x, method="ward"), n_clusters=count).ravel()
    return {"groups": [[uid for uid, tag in zip(usable, labels) if tag == k] for k in range(count)],
            "skipped": len(selected) - len(usable)}
