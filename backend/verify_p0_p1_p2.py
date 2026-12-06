"""
Comprehensive isolated E2E verification for VlogCut Studio P0 + P1 + P2 Jianying Pro Parity:
  1. 8 Built-in Offline SFX WAV synthesis on F: drive
  2. Pure NumPy Offline Beat Detection (自动踩点) on synthetic rhythmic track
  3. Full FFmpeg MP4 export combining:
     - Non-magnetic V1 intentional black gap
     - Free Crop + 3-Way Color Wheels + V1 In/Out Animations
     - Expanded 12-transition xfade ('fadewhite')
     - V2 arbitrary Rotation (15°) + Blend Mode ('screen') + Slide Animation + Embedded Audio
     - Effects Track ('cinema_bars' + 'film_grain' + 'rgb_split')
     - Sticker Track (Emoji PNG alpha overlay with rotation)
     - Fancy Text Overlay ('neon', vertical)
     - Audio Speed (1.25x) + Audio EQ ('bass_boost') + Audio Volume Keyframes
  4. I/O Range Export (range_start=0.5, range_end=2.0)
  5. Audio-Only MP3 Export
  6. Animated GIF Export

Always cleans up its temporary project in finally: so real user projects remain 100% untouched.
"""
import math
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from config import FFMPEG_BIN
from models import (
    AudioKeyframe,
    BgmClip,
    ClipAnimation,
    ColorSettings,
    CropSettings,
    EffectClip,
    ExportMp4Request,
    MediaAsset,
    StickerClip,
    TextOverlay,
    TimelineClip,
    TransformSettings,
    TransitionSettings,
)
from services.audio_fx import detect_audio_beats, ensure_builtin_sfx_library
from services.media import probe_media, render_export_mp4
from services.storage import create_project, delete_project, project_dir, save_project


def _make_test_video(path: Path, color: str, freq: int, dur: float = 2.0) -> None:
    subprocess.run(
        [
            FFMPEG_BIN,
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=c={color}:s=640x360:r=30:d={dur}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency={freq}:sample_rate=44100:duration={dur}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            str(path),
        ],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def _make_beat_wav(path: Path, dur: float = 4.0, sr: int = 44100) -> None:
    t = np.linspace(0, dur, int(sr * dur), endpoint=False)
    sig = np.zeros_like(t)
    for bt in [0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5]:
        mask = t >= bt
        dt = t[mask] - bt
        kick = np.sin(2 * np.pi * (120 * np.exp(-dt * 12) + 45) * dt) * np.exp(-dt * 14)
        sig[mask] += kick * 0.9
    pcm = (np.clip(sig, -0.95, 0.95) * 32767).astype(np.int16)
    stereo = np.stack([pcm, pcm], axis=1).reshape(-1)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())


def main() -> None:
    # 1. Verify 8 Built-in Offline SFX WAVs
    sfx_items = ensure_builtin_sfx_library()
    assert len(sfx_items) == 8, f"Expected 8 SFX, got {len(sfx_items)}"
    for item in sfx_items:
        p = Path(item["file_path"])
        assert p.exists() and p.stat().st_size > 1000, f"SFX missing/empty: {item}"
    print(f"[1/6] PASS: 8 offline SFX WAVs verified ({[x['id'] for x in sfx_items]})")

    proj = create_project("_verify_p0_p1_p2_tmp", "16:9")
    try:
        pdir = project_dir(proj.id)
        v1_a = pdir / "media" / "clip_a.mp4"
        v1_b = pdir / "media" / "clip_b.mp4"
        v2_c = pdir / "media" / "clip_ov.mp4"
        beat_wav = pdir / "audio" / "beat_track.wav"

        _make_test_video(v1_a, "0x1d4ed8", 440, 2.0)
        _make_test_video(v1_b, "0x047857", 523, 2.0)
        _make_test_video(v2_c, "0xea580c", 659, 1.8)
        _make_beat_wav(beat_wav, 4.0)

        # 2. Verify Beat Detection
        beats = detect_audio_beats(beat_wav, sensitivity=0.6)
        assert len(beats) >= 4, f"Expected >= 4 beats, got {beats}"
        print(f"[2/6] PASS: Offline beat detection found {len(beats)} beats: {beats[:8]}")

        a1 = MediaAsset(id="a1", name="clip_a.mp4", source_path=str(v1_a), duration=2.0, width=640, height=360, fps=30.0)
        a2 = MediaAsset(id="a2", name="clip_b.mp4", source_path=str(v1_b), duration=2.0, width=640, height=360, fps=30.0)
        a3 = MediaAsset(id="a3", name="clip_ov.mp4", source_path=str(v2_c), duration=1.8, width=640, height=360, fps=30.0)

        proj.magnet_enabled = False
        proj.assets = [a1, a2, a3]
        proj.clips = [
            TimelineClip(
                id="c1",
                asset_id="a1",
                track="V1",
                source_start=0.0,
                source_end=1.6,
                timeline_start=0.0,
                color=ColorSettings(wheel_shadows_b=0.12, wheel_highs_r=0.1),
                transform=TransformSettings(
                    crop=CropSettings(top=0.05, bottom=0.05, left=0.05, right=0.05, ratio="free")
                ),
                animation=ClipAnimation(in_type="fade", in_duration=0.3, out_type="fade", out_duration=0.3),
            ),
            # Intentional 0.4s black gap before c2 (non-magnetic V1!)
            TimelineClip(
                id="c2",
                asset_id="a2",
                track="V1",
                source_start=0.0,
                source_end=1.6,
                timeline_start=2.0,
                transition_in=TransitionSettings(type="fadewhite", duration=0.3),
            ),
            # V2 Overlay with Rotation + Blend Mode (screen) + Slide Animation + Embedded Audio!
            TimelineClip(
                id="c_v2",
                asset_id="a3",
                track="V2",
                source_start=0.0,
                source_end=1.4,
                timeline_start=0.4,
                overlay_audio_enabled=True,
                transform=TransformSettings(scale=0.45, pos_x=0.3, pos_y=-0.2, rotation=15.0, blend_mode="screen"),
                animation=ClipAnimation(in_type="slide_left", in_duration=0.4, out_type="fade", out_duration=0.3),
            ),
        ]
        proj.effect_clips = [
            EffectClip(id="ef1", name="电影黑边", effect_type="cinema_bars", timeline_start=0.0, duration=3.0, intensity=0.7),
            EffectClip(id="ef2", name="胶片颗粒", effect_type="film_grain", timeline_start=0.3, duration=1.2, intensity=0.5),
            EffectClip(id="ef3", name="故障RGB", effect_type="rgb_split", timeline_start=1.8, duration=1.0, intensity=0.6),
        ]
        proj.sticker_clips = [
            StickerClip(id="stk1", name="闪耀星光", kind="emoji", content="✨", timeline_start=0.2, duration=2.2, pos_x=0.78, pos_y=0.25, scale=1.2, rotation=12.0),
        ]
        proj.text_overlays = [
            TextOverlay(id="ov1", text="深圳海边VLOG", subtext="P0+P1+P2", style="location_badge", font_preset="neon", vertical=True, scale=1.1, timeline_start=0.3, duration=2.0),
        ]
        proj.bgm_clips = [
            BgmClip(
                id="b1",
                name="beat_track.wav",
                file_path=str(beat_wav),
                audio_url="/api/dummy",
                duration=4.0,
                timeline_start=0.0,
                source_start=0.0,
                source_end=3.5,
                volume=0.5,
                speed=1.25,
                eq_preset="bass_boost",
                ducking_enabled=False,
                volume_keyframes=[
                    AudioKeyframe(id="ak1", time=0.0, volume=0.3),
                    AudioKeyframe(id="ak2", time=1.5, volume=0.9),
                ],
                beat_markers=beats,
            )
        ]
        save_project(proj)

        # 3. Full Parity MP4 Export
        res_mp4 = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="full_parity_test",
                resolution="720p",
                fps=30,
                quality="medium",
                bit_depth=8,
                burn_subtitles=False,
                export_srt=False,
                use_hw_accel=True,
                export_format="mp4",
            ),
        )
        out_mp4 = Path(res_mp4["mp4_path"])
        assert out_mp4.exists() and out_mp4.stat().st_size > 20000, f"MP4 invalid: {out_mp4}"
        meta = probe_media(out_mp4)
        assert meta["width"] == 1280 and meta["height"] == 720 and meta["has_audio"]
        print(f"[3/6] PASS: Full Parity MP4 rendered ({out_mp4.stat().st_size // 1024}KB, dur={meta['duration']:.2f}s, {meta['width']}x{meta['height']})")

        # 4. I/O Range Export (0.5s -> 2.0s => ~1.5s)
        res_io = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="io_range_test",
                resolution="720p",
                fps=30,
                quality="low",
                bit_depth=8,
                burn_subtitles=False,
                export_srt=False,
                use_hw_accel=True,
                export_format="mp4",
                range_start=0.5,
                range_end=2.0,
            ),
        )
        io_meta = probe_media(Path(res_io["mp4_path"]))
        assert 1.1 <= io_meta["duration"] <= 1.9, f"Unexpected I/O range dur: {io_meta['duration']}"
        print(f"[4/6] PASS: I/O Range MP4 rendered (dur={io_meta['duration']:.2f}s)")

        # 5. Audio-Only MP3 Export
        res_mp3 = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="audio_only_test",
                resolution="720p",
                fps=30,
                export_format="mp3",
                burn_subtitles=False,
                export_srt=False,
            ),
        )
        out_mp3 = Path(res_mp3["mp4_path"])
        assert out_mp3.exists() and out_mp3.suffix == ".mp3" and out_mp3.stat().st_size > 8000
        print(f"[5/6] PASS: Audio-Only MP3 rendered ({out_mp3.stat().st_size // 1024}KB)")

        # 6. Animated GIF Export
        res_gif = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="anim_gif_test",
                resolution="720p",
                fps=30,
                export_format="gif",
                burn_subtitles=False,
                export_srt=False,
                range_start=0.2,
                range_end=1.4,
            ),
        )
        out_gif = Path(res_gif["mp4_path"])
        assert out_gif.exists() and out_gif.suffix == ".gif" and out_gif.stat().st_size > 4000
        print(f"[6/6] PASS: Animated GIF rendered ({out_gif.stat().st_size // 1024}KB)")
        print("ALL_P0_P1_P2_BACKEND_VERIFIED_6_OF_6!")
    finally:
        delete_project(proj.id)


if __name__ == "__main__":
    main()
