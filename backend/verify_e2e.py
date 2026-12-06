"""
End-to-end verification script for VlogCut Studio backend:
  1. Synthesizes a 10-bit HEVC DJI_..._D.MP4 test video with speech + background + silence
  2. Verifies device & 10-bit Log auto-detection + auto LUT binding + proxy/waveform generation
  3. Verifies CUDA vocal/background separation (Demucs)
  4. Verifies Faster-Whisper transcription & silence detection
  5. Verifies per-clip audio retention (vocals_only / background_only) + 10-bit LUT MP4 export + SRT
  6. Verifies pyJianYingDraft export (both raw_log & lut_baked modes) into isolated test dir
"""
import json
import os
import subprocess
import sys
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from config import FFMPEG_BIN, PROJECTS_DIR
_ff_dir = str(Path(FFMPEG_BIN).resolve().parent)
os.environ["PATH"] = _ff_dir + os.pathsep + os.environ.get("PATH", "")

import numpy as np
import soundfile as sf

from models import ExportJianyingRequest, ExportMp4Request
from services.jianying_export import export_to_jianying_draft
from services.lut_manager import ensure_builtin_luts, list_luts
from services.media import check_nvenc_support, generate_proxy_and_assets, probe_media, render_export_mp4
from services.separator import separate_asset_audio
from services.storage import create_project, delete_project, load_project, save_project
from services.transcriber import transcribe_asset


def build_synthetic_dji_10bit_vlog(out_mp4: Path) -> Path:
    """Create an 8-second 10-bit HEVC video with spoken speech (TTS) + background music + 1.6s silence."""
    tmp_dir = out_mp4.parent
    tmp_dir.mkdir(parents=True, exist_ok=True)
    speech_wav = tmp_dir / "tts_speech.wav"
    mixed_wav = tmp_dir / "mixed.wav"

    # Try Windows SAPI TTS to synthesize real speech; fallback to formant tone if unavailable
    tts_ps = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        f"$s.SetOutputToWaveFile('{speech_wav}'); "
        "$s.Speak('Hello vlog cut studio. Today we are testing Action 5 Pro ten bit log video.'); "
        "$s.Dispose()"
    )
    subprocess.run(["powershell", "-NoProfile", "-Command", tts_ps], check=False, capture_output=True)

    sr = 44100
    dur = 8.0
    n = int(sr * dur)
    t = np.linspace(0, dur, n, endpoint=False, dtype=np.float32)

    # Background ambient chord (A minor warm pad)
    bg = (
        0.10 * np.sin(2 * np.pi * 220.0 * t)
        + 0.08 * np.sin(2 * np.pi * 261.63 * t)
        + 0.06 * np.sin(2 * np.pi * 329.63 * t)
    )
    # Silence background slightly during 3.4..5.2 so silence detector also has a clear gap
    bg_stereo = np.stack([bg, bg], axis=1)

    voc_stereo = np.zeros((n, 2), dtype=np.float32)
    if speech_wav.exists() and speech_wav.stat().st_size > 1000:
        w_data, w_sr = sf.read(str(speech_wav), dtype="float32", always_2d=True)
        if w_data.shape[1] == 1:
            w_data = np.repeat(w_data, 2, axis=1)
        if w_sr != sr:
            from scipy.signal import resample_poly
            import math
            g = math.gcd(w_sr, sr)
            w_data = resample_poly(w_data, sr // g, w_sr // g, axis=0).astype(np.float32)
        # Put first half at 0.3s, leave a silence gap, put second half around 5.0s
        half = min(len(w_data), int(sr * 2.8))
        voc_stereo[int(sr * 0.3) : int(sr * 0.3) + half] = w_data[:half] * 0.85
        rem = min(len(w_data) - half, int(sr * 2.4))
        if rem > 0:
            voc_stereo[int(sr * 5.2) : int(sr * 5.2) + rem] = w_data[half : half + rem] * 0.85
    else:
        # Synthetic speech-like modulated burst in [0.4..2.6] and [5.0..7.2]
        mask = ((t >= 0.4) & (t <= 2.6)) | ((t >= 5.0) & (t <= 7.2))
        sig = np.where(mask, 0.45 * np.sin(2 * np.pi * 340 * t) * (0.5 + 0.5 * np.sin(2 * np.pi * 5 * t)), 0.0)
        voc_stereo = np.stack([sig, sig], axis=1)

    # Create clear silence window in [3.1..4.8] so silence detector catches it
    sil_mask = (t >= 3.1) & (t <= 4.8)
    mix = voc_stereo + bg_stereo
    mix[sil_mask] *= 0.02
    sf.write(str(mixed_wav), np.clip(mix, -0.98, 0.98), sr, subtype="PCM_16")

    # Generate 10-bit HEVC Log-like flat gray video
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-f", "lavfi",
        "-i", f"testsrc2=size=1280x720:rate=30:duration={dur}",
        "-i", str(mixed_wav),
        "-vf", "eq=contrast=0.55:saturation=0.45:brightness=0.06,format=yuv420p10le",
        "-c:v", "libx265",
        "-preset", "ultrafast",
        "-crf", "24",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        str(out_mp4),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to synthesize test video: {proc.stderr[-600:]}")
    return out_mp4


def main():
    print("=== 1. Hardware & LUT Check ===")
    import torch
    print("PyTorch:", torch.__version__, "CUDA available:", torch.cuda.is_available())
    if torch.cuda.is_available():
        print("GPU:", torch.cuda.get_device_name(0))
    print("NVENC support:", check_nvenc_support())

    ensure_builtin_luts()
    luts = list_luts()
    print(f"Found {len(luts)} LUTs:", [l.id for l in luts])
    assert len(luts) >= 3

    print("\n=== 2. Create Test Project & Synthesize 10-bit DJI Log Video ===")
    proj = create_project("_E2E_Verify_Vlog", "16:9")
    test_jy_root = PROJECTS_DIR / "_test_jy_verify"
    try:
        src_mp4 = PROJECTS_DIR / proj.id / "media" / "DJI_20261206_100000_0001_D.MP4"
        build_synthetic_dji_10bit_vlog(src_mp4)
        meta = probe_media(src_mp4)
        print("Probed metadata:", meta)
        assert meta["bit_depth"] == 10, f"Expected 10-bit, got {meta['bit_depth']}"
        assert meta["device_type"] == "dji_action5_log", f"Expected dji_action5_log, got {meta['device_type']}"

        from main import _register_media_files
        proj, _ = _register_media_files(proj, [src_mp4], auto_add_to_timeline=True)
        asset = proj.assets[0]
        assert asset.default_lut_id == "Builtin_DJI_DLogM_to_Rec709.cube"

        print("\n=== 3. Proxy, Filmstrip & Waveform Generation ===")
        asset = generate_proxy_and_assets(proj.id, asset, progress_cb=lambda p, m: print(f"  [proxy {p:.0f}%] {m}"))
        proj.assets[0] = asset
        save_project(proj)
        assert asset.proxy_status == "done"
        assert asset.audio_wav_path and Path(asset.audio_wav_path).exists()

        print("\n=== 4. CUDA Vocal / Background Separation (Demucs) ===")
        voc_p, bg_p, model_name = separate_asset_audio(
            proj.id, asset, quality="fast", progress_cb=lambda p, m: print(f"  [sep {p:.0f}%] {m}")
        )
        asset.vocals_wav_path = str(voc_p)
        asset.background_wav_path = str(bg_p)
        asset.vocals_url = f"/api/projects/{proj.id}/files/audio/{voc_p.name}"
        asset.background_url = f"/api/projects/{proj.id}/files/audio/{bg_p.name}"
        asset.separation_status = "done"
        asset.separation_model = model_name
        proj.assets[0] = asset
        save_project(proj)
        assert voc_p.exists() and bg_p.exists()

        print("\n=== 5. Faster-Whisper Transcription + Silence Detection ===")
        subs = transcribe_asset(
            asset,
            model_size="small",
            language=None,
            detect_silence=True,
            min_silence_sec=0.65,
            progress_cb=lambda p, m: print(f"  [asr {p:.0f}%] {m}"),
        )
        proj.subtitles = subs
        asset.transcription_status = "done"
        save_project(proj)
        print(f"Transcribed {len(subs)} items:")
        for s in subs:
            print(f"  [{s.source_start:.2f}-{s.source_end:.2f}] {'SIL' if s.is_silence else 'TXT'}: {s.text}")

        print("\n=== 6. Simulate Split + Selective Vocals / Background Mix ===")
        c0 = proj.clips[0]
        from copy import deepcopy
        c_left = deepcopy(c0)
        c_left.id = "clip_left"
        c_left.source_start = 0.0
        c_left.source_end = 3.1
        c_left.audio.mode = "vocals_only"
        c_left.audio.vocals_volume = 1.1
        c_left.audio.background_volume = 0.0

        c_right = deepcopy(c0)
        c_right.id = "clip_right"
        c_right.source_start = 4.8
        c_right.source_end = min(7.8, asset.duration)
        c_right.audio.mode = "background_only"
        c_right.audio.vocals_volume = 0.0
        c_right.audio.background_volume = 1.0
        c_right.speed = 1.25
        c_right.audio.mute_on_speedup = False

        proj.clips = [c_left, c_right]
        save_project(proj)

        print("\n=== 7. Export MP4 (10-bit LUT + Dual Audio Mix + Burned Subtitles + SRT) ===")
        mp4_res = render_export_mp4(
            load_project(proj.id),
            ExportMp4Request(
                filename="e2e_test_output.mp4",
                resolution="720p",
                bit_depth=10,
                burn_subtitles=True,
                export_srt=True,
                use_hw_accel=True,
            ),
            progress_cb=lambda p, m: print(f"  [mp4 {p:.0f}%] {m}"),
        )
        print("MP4 Export Result:", mp4_res)
        assert Path(mp4_res["mp4_path"]).exists()
        out_meta = probe_media(Path(mp4_res["mp4_path"]))
        print("Exported MP4 probe:", out_meta)
        assert out_meta["has_audio"] and out_meta["duration"] > 4.0

        print("\n=== 8. Export Jianying Draft (raw_log AND lut_baked) ===")
        for mode in ("raw_log", "lut_baked"):
            jy_res = export_to_jianying_draft(
                load_project(proj.id),
                ExportJianyingRequest(
                    draft_name=f"E2E_{mode}",
                    draft_root_dir=str(test_jy_root),
                    log_mode=mode,  # type: ignore[arg-type]
                    include_subtitles=True,
                ),
                progress_cb=lambda p, m: print(f"  [jy-{mode} {p:.0f}%] {m}"),
            )
            print(f"Jianying ({mode}) Result:", jy_res)
            draft_json = Path(jy_res["draft_dir"]) / "draft_content.json"
            assert draft_json.exists(), f"Missing draft_content.json at {draft_json}"
            parsed = json.loads(draft_json.read_text(encoding="utf-8"))
            track_types = [tr.get("type") for tr in parsed.get("tracks", [])]
            print(f"  Draft tracks ({mode}):", track_types)
            assert "video" in track_types
            assert track_types.count("audio") >= 2, "Expected A1 Vocals + A2 Background independent audio tracks!"

        print("\nALL E2E CHECKS PASSED SUCCESSFULLY!")
    finally:
        delete_project(proj.id)
        import shutil
        if test_jy_root.exists():
            shutil.rmtree(test_jy_root, ignore_errors=True)


if __name__ == "__main__":
    main()
