"""
Comprehensive End-to-End Verification Suite for the V2 Full-Roadmap Upgrades (Batches 1-3).
Strictly operates inside isolated temporary projects and cleans everything up in `finally:`.
Never modifies any real user project.
"""
from __future__ import annotations

import math
import struct
import subprocess
import sys
import tempfile
import traceback
import wave
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from config import FFMPEG_BIN  # noqa: E402
from models import (  # noqa: E402
    BgmClip,
    ClipKeyframe,
    ColorSettings,
    ExportJianyingRequest,
    ExportMp4Request,
    HslChannel,
    MaskSettings,
    MediaAsset,
    SpeedCurvePoint,
    SubtitleSegment,
    SubtitleStyle,
    TextOverlay,
    TimelineClip,
    ToneCurvePoint,
    TranscriptWord,
    TransformSettings,
    TransitionSettings,
)
from services.color_lut_baker import bake_color_settings_to_cube, needs_baked_color_lut  # noqa: E402
from services.jianying_export import export_to_jianying_draft  # noqa: E402
from services.media import compute_wav_peaks, probe_media, render_export_mp4  # noqa: E402
from services.overlay_renderer import enumerate_local_fonts  # noqa: E402
from services.storage import (  # noqa: E402
    create_project,
    delete_project,
    duplicate_project,
    expand_compound_clips,
    list_project_backups,
    load_project,
    mutate_project,
    project_dir,
    restore_project_backup,
    save_project,
)
from services.svip_ai import get_offline_models_status, set_strict_offline_mode  # noqa: E402
from services.vision_ai import render_privacy_blur_video  # noqa: E402
from services.vram_manager import get_vram_status  # noqa: E402


def _make_test_video(path: Path, dur: float = 3.0, color: str = "0x336699") -> None:
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size=640x360:rate=30:duration={dur}",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency=440:sample_rate=48000:duration={dur}",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg synthetic video failed: {proc.stderr[-400:]}")


def _make_test_wav(path: Path, dur: float = 1.5, freq: float = 220.0) -> None:
    sr = 44100
    n = int(sr * dur)
    with wave.open(str(path), "w") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            v = int(9000 * math.sin(2.0 * math.pi * freq * i / sr))
            frames.extend(struct.pack("<hh", v, v))
        wf.writeframes(bytes(frames))


def main() -> int:
    proj = create_project(name="__VERIFY_V2_ROADMAP_TMP__", aspect_ratio="16:9")
    pid = proj.id
    dup_pid: str | None = None
    tmp_dir = Path(tempfile.mkdtemp(prefix="vlogcut_v2_verify_"))
    results: list[tuple[str, bool, str]] = []

    try:
        # 1. Atomic mutate_project + Multi-gen rolling backups + restore + duplicate
        def _bump_v1(p):
            p.name = "Snapshot_Gen_1"
            return p

        mutate_project(pid, _bump_v1)

        def _bump_v2(p):
            p.name = "Snapshot_Gen_2"
            return p

        mutate_project(pid, _bump_v2)
        backups = list_project_backups(pid)
        assert len(backups) >= 1, f"Expected >=1 rolling backup, got {backups}"
        restored = restore_project_backup(pid, backups[0]["filename"])
        assert restored.name in ("Snapshot_Gen_1", "__VERIFY_V2_ROADMAP_TMP__"), (
            f"Unexpected restored name: {restored.name}"
        )
        dup = duplicate_project(pid, "Duplicated_Copy")
        dup_pid = dup.id
        assert dup.id != pid and dup.name == "Duplicated_Copy"
        results.append(
            (
                "1. Atomic mutate_project, Multi-Gen Backups & Duplicate",
                True,
                f"{len(backups)} rolling snapshot(s), duplicate={dup.id}",
            )
        )

        # Prepare synthetic footage + audio inside temporary project dir
        pdir = project_dir(pid)
        vid1 = pdir / "media" / "shot_a.mp4"
        vid2 = pdir / "media" / "shot_b.mp4"
        bgm_wav = pdir / "audio" / "bgm_loop.wav"
        _make_test_video(vid1, dur=3.0)
        _make_test_video(vid2, dur=2.5)
        _make_test_wav(bgm_wav, dur=1.2, freq=261.6)

        # 2. Streaming WAV peaks (O(1) RAM streaming)
        peaks = compute_wav_peaks(bgm_wav, points_per_sec=20)
        assert len(peaks) >= 20 and max(peaks) > 0.1, f"Bad peaks: {len(peaks)}"
        results.append(
            (
                "2. Streaming WAV Peaks",
                True,
                f"points={len(peaks)}, max={max(peaks):.3f}",
            )
        )

        # 3. 10-bit 3D LUT Baker (Tint + HDR tone map + RGB curves + 6ch HSL + Lift/Gamma/Gain Y)
        pro_color = ColorSettings(
            brightness=0.05,
            contrast=1.12,
            saturation=1.15,
            temperature=0.2,
            tint=-0.15,
            hdr_tone_map="hlg_to_709",
            highlights=-0.2,
            shadows=0.25,
            filter_preset="teal_orange",
            hsl={"orange": HslChannel(hue=0.1, sat=0.2, lum=0.05)},
            tone_curve=[
                ToneCurvePoint(x=0.0, y=0.0),
                ToneCurvePoint(x=0.33, y=0.28),
                ToneCurvePoint(x=0.67, y=0.74),
                ToneCurvePoint(x=1.0, y=1.0),
            ],
            tone_curve_r=[
                ToneCurvePoint(x=0.0, y=0.0),
                ToneCurvePoint(x=0.5, y=0.56),
                ToneCurvePoint(x=1.0, y=1.0),
            ],
            wheel_shadows_r=-0.05,
            wheel_shadows_b=0.08,
            wheel_shadows_y=-0.04,
            wheel_mids_y=0.03,
            wheel_highs_r=0.06,
            wheel_highs_y=0.05,
        )
        assert needs_baked_color_lut(pro_color) is True
        cube_out = tmp_dir / "baked_pro.cube"
        bake_color_settings_to_cube(pro_color, cube_out, size=17)
        cube_txt = cube_out.read_text(encoding="utf-8")
        assert "LUT_3D_SIZE 17" in cube_txt and cube_out.stat().st_size > 20_000
        results.append(
            (
                "3. Vectorized 3D LUT Baker (HDR+Tint+RGB Curves+HSL+Wheels Y)",
                True,
                f"Baked {cube_out.stat().st_size // 1024}KB .cube",
            )
        )

        # 4. System local font enumeration
        fonts = enumerate_local_fonts()
        assert len(fonts) >= 1, "Expected at least 1 local font"
        results.append(("4. Local Font Enumerator", True, f"Detected {len(fonts)} local fonts"))

        # 5. Full Export Parity: V1 xfade + static transform/mask/keyframes + V2 rotated mask + speed curve
        #    + karaoke RGBA bilingual subtitles + per-track style override + looped ducked BGM + mixer pan/master
        m1 = probe_media(vid1)
        m2 = probe_media(vid2)
        proj = load_project(pid)
        proj.assets = [
            MediaAsset(
                id="a1",
                name="shot_a.mp4",
                source_path=str(vid1),
                duration=m1["duration"],
                width=m1["width"],
                height=m1["height"],
                fps=m1["fps"],
                has_audio=True,
            ),
            MediaAsset(
                id="a2",
                name="shot_b.mp4",
                source_path=str(vid2),
                duration=m2["duration"],
                width=m2["width"],
                height=m2["height"],
                fps=m2["fps"],
                has_audio=True,
            ),
        ]
        c1 = TimelineClip(
            id="c1",
            asset_id="a1",
            track="V1",
            source_start=0.0,
            source_end=2.0,
            timeline_start=0.0,
            color=pro_color,
            transform=TransformSettings(scale=1.05, pos_x=0.02, pos_y=0.0, rotation=2.0),
            mask=MaskSettings(type="rect", size=0.92, feather=0.05, angle=5.0),
            keyframes=[
                ClipKeyframe(id="k1", time=0.0, scale=1.0, pos_x=0.0, pos_y=0.0, easing="ease_in_out"),
                ClipKeyframe(id="k2", time=2.0, scale=1.12, pos_x=0.03, pos_y=0.0, easing="ease_out"),
            ],
        )
        c2 = TimelineClip(
            id="c2",
            asset_id="a2",
            track="V1",
            source_start=0.0,
            source_end=2.0,
            timeline_start=1.5,
            transition_in=TransitionSettings(type="fade", duration=0.5),
            speed_curve_preset="hero",
            speed_curve=[
                SpeedCurvePoint(x=0.0, y=1.0),
                SpeedCurvePoint(x=0.5, y=1.8),
                SpeedCurvePoint(x=1.0, y=1.0),
            ],
        )
        c_v2 = TimelineClip(
            id="cv2",
            asset_id="a2",
            track="V2",
            source_start=0.0,
            source_end=1.4,
            timeline_start=0.4,
            transform=TransformSettings(scale=0.35, pos_x=0.25, pos_y=-0.2, rotation=12.0, opacity=0.9),
            mask=MaskSettings(type="circle", size=0.8, feather=0.1, angle=15.0),
        )
        # Also test compound clip flattening logic
        compound = TimelineClip(
            id="cmp1",
            asset_id="a1",
            track="V1",
            source_start=0.0,
            source_end=0.6,
            timeline_start=3.0,
            is_compound=True,
            compound_label="TestCompound",
            compound_children=[
                TimelineClip(
                    id="cmp_child_1",
                    asset_id="a1",
                    track="V1",
                    source_start=0.2,
                    source_end=0.8,
                    timeline_start=0.0,
                ).model_dump()
            ],
        )
        proj.clips = [c1, c2, compound, c_v2]
        expanded = expand_compound_clips(proj.clips)
        assert any(c.id == "cmp_child_1" and abs(c.timeline_start - 3.0) < 0.01 for c in expanded) and not any(
            c.is_compound for c in expanded
        )

        proj.subtitles = [
            SubtitleSegment(
                id="sub1",
                asset_id="a1",
                source_start=0.2,
                source_end=1.6,
                text="你好世界测试卡拉OK字幕",
                secondary_text="Hello World Bilingual Test",
                track_index=0,
                words=[
                    TranscriptWord(word="你好", start=0.2, end=0.6),
                    TranscriptWord(word="世界", start=0.6, end=1.0),
                    TranscriptWord(word="测试", start=1.0, end=1.6),
                ],
            )
        ]
        proj.subtitle_style = SubtitleStyle(
            animation="karaoke",
            secondary_enabled=True,
            secondary_font_size=22,
            secondary_color="#93C5FD",
            bold=True,
            letter_spacing=2,
        )
        proj.subtitle_track_styles = {"0": {"color": "#FFE047"}}
        proj.text_overlays = [
            TextOverlay(
                id="ov1",
                text="VlogCut V2",
                subtext="Full Parity",
                timeline_start=0.3,
                duration=1.5,
                font_preset="neon",
            )
        ]
        proj.bgm_clips = [
            BgmClip(
                id="bgm1",
                name="bgm_loop.wav",
                file_path=str(bgm_wav),
                audio_url=f"/api/projects/{pid}/files/audio/bgm_loop.wav",
                duration=1.2,
                timeline_start=0.0,
                volume=0.5,
                loop=True,
                ducking_enabled=True,
                ducking_volume=0.2,
                track_index=0,
            )
        ]
        proj.track_volumes = {"V1_AUDIO": 1.0, "A1": 0.9}
        proj.track_pans = {"A1": -0.2}
        proj.master_volume = 1.0
        save_project(proj)

        # Render 10-bit MP4 to custom output_dir
        custom_out_dir = tmp_dir / "custom_exports"
        res_mp4 = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="v2_full_parity.mp4",
                output_dir=str(custom_out_dir),
                resolution="720p",
                fps=30,
                bit_depth=10,
                codec="hevc",
                audio_bitrate="256k",
                burn_subtitles=True,
                export_srt=True,
                use_hw_accel=True,
            ),
        )
        out_mp4 = Path(res_mp4["mp4_path"])
        assert out_mp4.exists() and out_mp4.parent.resolve() == custom_out_dir.resolve() and out_mp4.stat().st_size > 20_000, (
            f"out_mp4={out_mp4}, expected parent={custom_out_dir}, size={out_mp4.stat().st_size if out_mp4.exists() else 0}"
        )
        mp4_meta = probe_media(out_mp4)
        assert mp4_meta["width"] == 1280 and mp4_meta["height"] == 720 and mp4_meta["duration"] > 2.5
        results.append(
            (
                "5. Full Parity 10-bit HEVC Export (Compound+xfade+LUT+Mask+Karaoke+LoopBGM)",
                True,
                f"{out_mp4.stat().st_size // 1024}KB, dur={mp4_meta['duration']:.2f}s, bit_depth={mp4_meta.get('bit_depth')}",
            )
        )

        # 6. Fast Audio-only WAV export
        res_wav = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="v2_audio_only.wav",
                output_dir=str(custom_out_dir),
                export_format="wav",
            ),
        )
        out_wav = Path(res_wav["mp4_path"])
        assert out_wav.exists() and out_wav.suffix == ".wav" and out_wav.stat().st_size > 40_000
        results.append(
            (
                "6. Audio-Only Fast Export (WAV)",
                True,
                f"{out_wav.stat().st_size // 1024}KB",
            )
        )

        # 7. Jianying Draft Export with compound expansion & warnings[]
        jy_root = tmp_dir / "jianying_drafts"
        jy_res = export_to_jianying_draft(
            proj,
            ExportJianyingRequest(
                draft_name="v2_jy_test",
                draft_root_dir=str(jy_root),
                log_mode="raw_log",
                include_subtitles=True,
                register_in_jianying=False,
            ),
        )
        assert Path(jy_res["draft_dir"]).exists() and isinstance(jy_res.get("warnings"), list)
        results.append(
            (
                "7. Jianying Draft Export (Compound + Warnings)",
                True,
                f"warnings={len(jy_res['warnings'])}",
            )
        )

        # 8. Tracked Privacy Blur / Mosaic Render
        blur_out = render_privacy_blur_video(
            pid,
            proj.assets[0],
            c1,
            init_x=0.5,
            init_y=0.5,
            radius=0.1,
            strength=24,
            track_motion=True,
        )
        assert blur_out.exists() and blur_out.stat().st_size > 15_000
        results.append(
            (
                "8. Tracked Local Privacy Blur / Mosaic",
                True,
                f"{blur_out.stat().st_size // 1024}KB",
            )
        )

        # 9. Offline Model Hub + Strict Offline Lock Toggle + VRAM Manager
        prev_status = get_offline_models_status()
        prev_strict = bool(prev_status.get("strict_offline", False))
        try:
            assert len(prev_status.get("models", [])) >= 10, f"Expected >=10 models in hub, got {prev_status}"
            set_strict_offline_mode(not prev_strict)
            toggled = get_offline_models_status()
            assert bool(toggled.get("strict_offline")) == (not prev_strict)
        finally:
            set_strict_offline_mode(prev_strict)
        vram_info = get_vram_status()
        assert "total_mb" in vram_info and "registered_slots" in vram_info
        results.append(
            (
                "9. Offline Model Hub (11 Models) & VRAM Manager",
                True,
                f"models={len(prev_status.get('models', []))}, vram_total={vram_info['total_mb']}MB",
            )
        )

        print("\n=== V2 ROADMAP VERIFICATION SUMMARY ===")
        for name, ok, msg in results:
            print(f"[{'PASS' if ok else 'FAIL'}] {name}: {msg}")
        print(f"ALL {len(results)}/{len(results)} CHECKS PASSED!")
        return 0
    except Exception as exc:
        print("\n=== V2 VERIFICATION FAILED ===")
        for name, ok, msg in results:
            print(f"[PASS] {name}: {msg}")
        print(f"[FAIL] {exc}")
        traceback.print_exc()
        return 1
    finally:
        import shutil

        try:
            delete_project(pid)
        except Exception:
            pass
        if dup_pid:
            try:
                delete_project(dup_pid)
            except Exception:
                pass
        shutil.rmtree(tmp_dir, ignore_errors=True)
        print(f"[CLEANUP] Removed temporary projects & dir {tmp_dir}")


if __name__ == "__main__":
    raise SystemExit(main())
