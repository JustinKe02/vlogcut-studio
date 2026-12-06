"""
End-to-end verification suite for VlogCut Studio SVIP Wave-2 features:
  1. RTX 4060 CUDA ONNX RobustVideoMatting (transparent Alpha-Packed + DSLR Bokeh + ProRes 4444)
  2. Speed Curve (Montage 6-point) + AI Portrait Beauty + Alpha-Packed V2 MP4 Export
  3. Jianying Draft Export with Speed Curve + ProRes 4444 Alpha Matting
  4. Offline Smart NG Retake Detector + Auto Bilibili / YouTube Chapters & Titles
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from config import FFMPEG_BIN  # noqa: E402
from models import (  # noqa: E402
    ColorSettings,
    ExportJianyingRequest,
    ExportMp4Request,
    MediaAsset,
    SpeedCurvePoint,
    SubtitleSegment,
    TimelineClip,
)
from services.jianying_export import export_to_jianying_draft  # noqa: E402
from services.matting import convert_alpha_packed_to_prores4444, run_portrait_matting  # noqa: E402
from services.media import _run_cmd, generate_proxy_and_assets, probe_media, render_export_mp4  # noqa: E402
from services.smart_script import detect_ng_retakes, generate_vlog_chapters  # noqa: E402
from services.storage import (  # noqa: E402
    clip_effective_duration,
    create_project,
    delete_project,
    project_dir,
    save_project,
)


def main():
    proj = create_project("_verify_svip_wave2", "16:9")
    pdir = project_dir(proj.id)
    try:
        # 1. Create a 3.0s 1280x720 synthetic test video with audio tone
        src_mp4 = pdir / "media" / "wave2_test_src.mp4"
        _run_cmd(
            [
                FFMPEG_BIN,
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=1280x720:rate=30:duration=3.0",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100:duration=3.0",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                str(src_mp4),
            ]
        )
        meta = probe_media(src_mp4)
        asset = MediaAsset(
            id="asset_w2_src",
            name="wave2_test_src.mp4",
            source_path=str(src_mp4.resolve()),
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type="dji_action5_log",
            device_label="Action 5 Pro",
            has_audio=True,
        )
        asset = generate_proxy_and_assets(proj.id, asset)
        proj.assets.append(asset)

        montage_pts = [
            SpeedCurvePoint(x=0.0, y=1.0),
            SpeedCurvePoint(x=0.2, y=2.8),
            SpeedCurvePoint(x=0.45, y=0.5),
            SpeedCurvePoint(x=0.75, y=0.5),
            SpeedCurvePoint(x=0.9, y=2.6),
            SpeedCurvePoint(x=1.0, y=1.0),
        ]
        v1_clip = TimelineClip(
            id="clip_w2_v1",
            asset_id=asset.id,
            track="V1",
            source_start=0.0,
            source_end=2.6,
            speed=1.0,
            speed_curve_preset="montage",
            speed_curve=montage_pts,
            color=ColorSettings(
                lut_enabled=False,
                beauty_smooth=0.55,
                beauty_whiten=0.30,
                beauty_rosy=0.20,
            ),
        )
        proj.clips.append(v1_clip)
        save_project(proj)

        eff_dur = clip_effective_duration(v1_clip)
        print(f"[1/5] Speed curve effective duration: {eff_dur:.2f}s (from 2.60s source)")
        assert 2.0 < eff_dur < 5.0

        # 2. Test CUDA ONNX RobustVideoMatting (transparent Alpha-Packed + bokeh + ProRes 4444)
        print("[2/5] Running RTX CUDA ONNX RobustVideoMatting (transparent alpha-packed)...")
        short_clip = TimelineClip(
            id="clip_short", asset_id=asset.id, track="V1", source_start=0.0, source_end=1.0
        )
        matte_mp4, is_packed = run_portrait_matting(
            proj.id,
            asset,
            short_clip,
            mode="transparent",
            progress_cb=lambda p, m: print(f"   matte {p:5.1f}% | {m}"),
        )
        assert is_packed and matte_mp4.exists()
        m_meta = probe_media(matte_mp4)
        print(f"   Alpha-packed MP4: {m_meta['width']}x{m_meta['height']} dur={m_meta['duration']:.2f}s")
        assert m_meta["height"] == m_meta["width"] * 9 // 16 * 2 or m_meta["height"] >= 720 * 2

        bokeh_mp4, is_packed_b = run_portrait_matting(
            proj.id, asset, short_clip, mode="bokeh", blur_strength=22
        )
        assert not is_packed_b and bokeh_mp4.exists()
        print(f"   DSLR Bokeh MP4 OK: {bokeh_mp4.name}")

        prores_mov = convert_alpha_packed_to_prores4444(
            matte_mp4, pdir / "exports" / "test_alpha4444.mov"
        )
        p_meta = probe_media(prores_mov)
        print(f"   ProRes 4444 Alpha MOV OK: {p_meta['pix_fmt']} {p_meta['width']}x{p_meta['height']}")
        assert "yuva" in p_meta["pix_fmt"]

        # Register Alpha-Packed asset & place on V2
        matte_asset = MediaAsset(
            id="asset_w2_matte",
            name=matte_mp4.name,
            source_path=str(matte_mp4.resolve()),
            duration=m_meta["duration"],
            width=m_meta["width"],
            height=m_meta["height"] // 2,
            fps=m_meta["fps"],
            has_audio=False,
            alpha_packed=True,
        )
        matte_asset = generate_proxy_and_assets(proj.id, matte_asset)
        proj.assets.append(matte_asset)
        proj.clips.append(
            TimelineClip(
                id="clip_w2_v2",
                asset_id=matte_asset.id,
                track="V2",
                source_start=0.0,
                source_end=matte_asset.duration,
                timeline_start=0.3,
                speed=1.0,
            )
        )

        # 3. Test Smart NG Retake Detection & Auto Bilibili/YouTube Chapters
        print("[3/5] Testing Smart NG Retake Detector & Auto Chapters...")
        proj.subtitles = [
            SubtitleSegment(
                id="sub_1", asset_id=asset.id, source_start=0.0, source_end=0.5, text="嗯啊呃"
            ),
            SubtitleSegment(
                id="sub_2", asset_id=asset.id, source_start=0.5, source_end=1.0, text="今天我们去海边"
            ),
            SubtitleSegment(
                id="sub_3",
                asset_id=asset.id,
                source_start=1.0,
                source_end=1.6,
                text="今天我们去海边看最美日落",
            ),
            SubtitleSegment(
                id="sub_4",
                asset_id=asset.id,
                source_start=1.6,
                source_end=2.1,
                text="接下来带大家逛夜市小吃",
            ),
            SubtitleSegment(
                id="sub_5",
                asset_id=asset.id,
                source_start=2.1,
                source_end=2.5,
                text="接下来带大家逛夜市小吃",
            ),
        ]
        save_project(proj)

        ng_res = detect_ng_retakes(proj)
        ng_ids = {c["sub_id"] for c in ng_res["candidates"]}
        print(f"   Detected NG candidates: {ng_ids} (saved {ng_res['total_saved_sec']}s)")
        assert {"sub_1", "sub_2", "sub_4"}.issubset(ng_ids)
        assert "sub_3" not in ng_ids and "sub_5" not in ng_ids

        ch_res = generate_vlog_chapters(proj, max_chapters=4)
        print(f"   Generated {len(ch_res['chapters'])} chapters:\n{ch_res['bilibili_text']}")
        assert len(ch_res["chapters"]) >= 2
        assert len(ch_res["title_suggestions"]) == 3

        # 4. Test Full MP4 Export (Speed Curve + Beauty + Alpha-Packed V2 overlay)
        print("[4/5] Testing MP4 Export with Speed Curve + Beauty + Alpha-Packed V2...")
        mp4_res = render_export_mp4(
            proj,
            ExportMp4Request(
                filename="wave2_verify_out.mp4",
                resolution="720p",
                fps=30,
                quality="medium",
                bit_depth=8,
                burn_subtitles=False,
                export_srt=True,
                use_hw_accel=True,
            ),
        )
        out_p = Path(mp4_res["mp4_path"])
        assert out_p.exists() and out_p.stat().st_size > 10_000
        out_m = probe_media(out_p)
        print(f"   Exported MP4 OK: {out_p.name} ({out_m['width']}x{out_m['height']}, dur={out_m['duration']:.2f}s)")

        # 5. Test Jianying Draft Export (Speed Curve + ProRes 4444 V2 alpha)
        print("[5/5] Testing Jianying Draft Export with Speed Curve + ProRes 4444 V2...")
        jy_tmp_root = pdir / "exports" / "jy_test_root"
        jy_res = export_to_jianying_draft(
            proj,
            ExportJianyingRequest(
                draft_name="Wave2VerifyDraft",
                draft_root_dir=str(jy_tmp_root),
                log_mode="raw_log",
                include_subtitles=True,
            ),
        )
        assert Path(jy_res["draft_dir"]).exists()
        print(f"   Jianying Draft OK: {jy_res['draft_dir']}")
        print("\n=== ALL SVIP WAVE-2 BACKEND CHECKS PASSED 100%! ===")
    finally:
        delete_project(proj.id)


if __name__ == "__main__":
    main()
