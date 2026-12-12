"""Matched-level monitoring and post-encode loudness checks, local FFmpeg only."""
import base64
import io
import json
import math
from pathlib import Path
import subprocess
import wave

import numpy as np

from config import FFMPEG_BIN

_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_RATE = 44100


def measure_loudness(path: Path | None = None, *, pcm: bytes | None = None, proc_cb=None) -> dict:
    """Analyze the actual output. Only input_* metrics describe the signal we read."""
    inputs = ["-i", str(path)] if path else ["-f", "f32le", "-ar", str(_RATE), "-ac", "2", "-i", "-"]
    cmd = [FFMPEG_BIN, "-nostdin", "-hide_banner", "-nostats", *inputs, "-map", "0:a:0", "-vn",
           "-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE if pcm is not None else subprocess.DEVNULL,
                          stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, creationflags=_FLAGS) as process:
        if proc_cb:
            proc_cb(process)
        try:
            _, stderr = process.communicate(input=pcm, timeout=30 if pcm is not None else 3600)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise
    log = stderr.decode("utf-8", errors="replace")
    start = log.rfind("{")
    if process.returncode != 0 or start < 0:
        raise ValueError("未能读取响度数据")
    info = json.JSONDecoder().raw_decode(log[start:])[0]

    def metric(key):
        value = float(info[key])
        return value if math.isfinite(value) else None

    return {"integrated_lufs": metric("input_i"), "peak_dbtp": metric("input_tp"),
            "range_lu": metric("input_lra")}


def _wav(pcm: bytes, gain_db: float) -> str:
    samples = np.frombuffer(pcm, dtype="<f4")
    scaled = np.clip(samples * (10 ** (gain_db / 20)), -1, 1)
    with io.BytesIO() as output:
        with wave.open(output, "wb") as wav:
            wav.setnchannels(2)
            wav.setframerate(_RATE)
            wav.setsampwidth(2)
            wav.writeframes(np.rint(scaled * 32767).astype("<i2").tobytes())
        return base64.b64encode(output.getvalue()).decode("ascii")


def compare_voice(asset, audio, start: float, duration: float) -> dict:
    """A/B sample at source speed, after stem mix and before fades, track mixer and mastering."""
    from services.media import voice_processing_filters
    tracks = []
    if (audio.mode != "original" and asset.vocals_wav_path and asset.background_wav_path
            and Path(asset.vocals_wav_path).is_file() and Path(asset.background_wav_path).is_file()):
        if audio.mode != "background_only":
            tracks.append((asset.vocals_wav_path, audio.vocals_volume))
        if audio.mode != "vocals_only":
            tracks.append((asset.background_wav_path, audio.background_volume))
    else:
        tracks.append((asset.audio_wav_path if asset.audio_wav_path and Path(asset.audio_wav_path).is_file()
                       else asset.source_path, audio.vocals_volume if audio.mode == "original" else 1.0))

    def render(effects):
        args = [FFMPEG_BIN, "-v", "error", "-nostdin"]
        filters = []
        for i, (source, gain) in enumerate(tracks):
            args += ["-ss", str(start), "-t", str(duration), "-i", source]
            filters.append(f"[{i}:a:0]aformat=sample_rates=44100:channel_layouts=stereo,volume={gain}[t{i}]")
        mix = "[t0]" if len(tracks) == 1 else "[t0][t1]amix=inputs=2:normalize=0,"
        filters.append(mix + ",".join(effects or ["anull"]) + "[AB]")
        args += ["-filter_complex", ";".join(filters), "-map", "[AB]", "-ar", str(_RATE), "-ac", "2",
                 "-t", str(duration), "-f", "f32le", "-"]
        result = subprocess.run(args, capture_output=True, timeout=30, creationflags=_FLAGS)
        if result.returncode or not result.stdout:
            raise ValueError("试听失败，请检查音轨与片段起点")
        return result.stdout

    before = render([])
    after = render(voice_processing_filters(audio, duration))
    a, b = measure_loudness(pcm=before), measure_loudness(pcm=after)
    if any(m["integrated_lufs"] is None or m["peak_dbtp"] is None for m in (a, b)):
        raise ValueError("所选区间太短或太安静，请在有声段重新试听")
    # A linear trim preserves the relative dynamics and headroom on both tracks.
    target = min(-18.0, *(m["integrated_lufs"] - m["peak_dbtp"] - 1.5 for m in (a, b)))
    return {"before": _wav(before, target - a["integrated_lufs"]),
            "after": _wav(after, target - b["integrated_lufs"]),
            "target": round(target, 1), "raw": a, "processed": b}
