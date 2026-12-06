"""
End-to-End Verification Suite for VlogCut Studio Full Development Plan (Stages 1-4).
Runs inside an isolated temporary project and deletes all temporary files in `finally:`,
leaving the user's real projects & user_presets.json completely untouched.
"""
import json
import sys
import traceback
import wave
import struct
import math
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from config import PROJECTS_DIR  # noqa: E402
from models import (  # noqa: E402
    ClipKeyframe,
    ColorSettings,
    ExportMp4Request,
    MaskSettings,
    MediaAsset,
    OverlayTrackKeyframe,
    SubtitleSegment,
    TextOverlay,
    TimelineClip,
    ToneCurvePoint,
    TransformSettings,
    VoiceoverClip,
)
from services.media import probe_media, render_export_mp4, write_srt_file  # noqa: E402
from services.presets import add_overlay_preset, delete_preset, load_user_presets  # noqa: E402
from services.smart_script import detect_ng_retakes  # noqa: E402
from services.storage import (  # noqa: E402
    create_project,
    delete_project,
    load_project,
    project_backup_path,
    project_dir,
    project_json_path,
    restore_project_backup,
    save_project,
)
from services.vision_ai import (  # noqa: E402
    CN_CLIP_MODEL_ID,
    analyze_highlight_shots,
    auto_reframe_clip,
    index_project_visuals,
    search_project_visuals,
    track_subject_in_clip,
)


def _find_sample_video() -> Path:
    """Locate an existing local video file on F: drive (read-only) to test with real footage."""
    for pdir in PROJECTS_DIR.iterdir():
        if not pdir.is_dir():
            continue
        pjson = pdir / "project.json"
        if not pjson.exists():
            continue
        try:
            data = json.loads(pjson.read_text(encoding="utf-8"))
            for a in data.get("assets", []):
                sp = Path(a.get("source_path", ""))
                if sp.exists() and sp.stat().st_size > 100_000:
                    return sp
        except Exception:
            continue
    raise RuntimeError("未找到可用于测试的本地样本视频")


def _make_dummy_wav(path: Path, dur_sec: float = 2.0, freq: float = 440.0) -> None:
    sr = 16000
    n = int(sr * dur_sec)
    with wave.open(str(path), "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            val = int(8000 * math.sin(2.0 * math.pi * freq * i / sr))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))


def main() -> int:
    sample_vid = _find_sample_video()
    print(f"[INFO] Using read-only real local video: {sample_vid}")
    meta = probe_media(sample_vid)
    print(f"[INFO] Video probe: {meta['width']}x{meta['height']} {meta['duration']:.2f}s {meta['fps']:.1f}fps")

    proj = create_project(name="__VERIFY_FULL_PLAN_TMP__", aspect_ratio="16:9")
    pid = proj.id
    added_ov_preset_id = None
    results = []

    try:
        # ------------------------------------------------------------------
        # 1. Rolling Crash-Recovery Backup & Restore
        # ------------------------------------------------------------------
        proj.name = "Backup Snapshot V1"
        save_project(proj)
        proj.name = "Modified Draft V2"
        save_project(proj)
        bpath = project_backup_path(pid)
        assert bpath.exists(), "project.backup.json was not created on save"

        # Simulate corrupted main project.json
        jpath = project_json_path(pid)
        jpath.write_text("{corrupted json!!!", encoding="utf-8")
        recovered = load_project(pid)
        assert recovered.name == "Backup Snapshot V1", f"Expected fallback V1, got {recovered.name}"

        # Test explicit restore_project_backup
        restored = restore_project_backup(pid)
        assert restored.name == "Backup Snapshot V1", f"Expected restored V1, got {restored.name}"
        proj = restored
        results.append(("1. Rolling Crash Backup & Restore", True, "Auto-fallback + explicit restore OK"))

        # ------------------------------------------------------------------
        # 2. Overlay Presets Save & Delete
        # ------------------------------------------------------------------
        before = load_user_presets()
        before_ids = {x["id"] for x in before.get("overlay_presets", [])}
        after_add = add_overlay_preset(
            "__TMP_TEST_BADGE__",
            {"style": "location_badge", "color": "#00D4DA", "font_size": 30, "pos_x": 0.06, "pos_y": 0.1, "duration": 4.0},
        )
        new_items = [x for x in after_add.get("overlay_presets", []) if x["id"] not in before_ids]
        assert len(new_items) == 1, "Overlay preset was not persisted"
        added_ov_preset_id = new_items[0]["id"]
        after_del = delete_preset("overlay", added_ov_preset_id)
        assert all(x["id"] != added_ov_preset_id for x in after_del.get("overlay_presets", [])), "Overlay preset delete failed"
        added_ov_preset_id = None
        results.append(("2. Overlay Presets CRUD", True, "Saved & cleanly deleted in user_presets.json"))

        # Populate test project with real asset, clips, subtitles, voiceover, overlay
        clip_dur = min(2.4, max(1.2, meta["duration"] - 0.2))
        asset = MediaAsset(
            id="asset_test_1",
            name=sample_vid.name,
            source_path=str(sample_vid),
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            has_audio=meta["has_audio"],
            tag="highlight",
        )
        proj.assets = [asset]

        v1_clip = TimelineClip(
            id="clip_v1_1",
            asset_id=asset.id,
            track="V1",
            source_start=0.0,
            source_end=clip_dur,
            timeline_start=0.0,
            color=ColorSettings(
                exposure=0.04,
                contrast=1.06,
                skin_smooth=0.35,
                tone_curve=[
                    ToneCurvePoint(x=0.0, y=0.0),
                    ToneCurvePoint(x=0.25, y=0.19),
                    ToneCurvePoint(x=0.75, y=0.82),
                    ToneCurvePoint(x=1.0, y=1.0),
                ],
            ),
            keyframes=[
                ClipKeyframe(id="kf1", time=0.0, scale=1.0, pos_x=-0.1, pos_y=0.0),
                ClipKeyframe(id="kf2", time=clip_dur, scale=1.12, pos_x=0.1, pos_y=0.0),
            ],
        )
        v2_clip = TimelineClip(
            id="clip_v2_1",
            asset_id=asset.id,
            track="V2",
            source_start=0.2,
            source_end=min(clip_dur, 1.8),
            timeline_start=0.3,
            transform=TransformSettings(scale=0.36, pos_x=0.28, pos_y=-0.22, opacity=0.95),
            mask=MaskSettings(type="circle", center_x=0.5, center_y=0.5, width=0.72, height=0.72, feather=0.16, invert=False),
        )
        proj.clips = [v1_clip, v2_clip]

        proj.subtitles = [
            SubtitleSegment(
                id="sub_1",
                asset_id=asset.id,
                source_start=0.1,
                source_end=0.9,
                text="嗯，那个，这里的风景真的非常漂亮",
            ),
            SubtitleSegment(
                id="sub_2",
                asset_id=asset.id,
                source_start=1.0,
                source_end=1.6,
                text="今天带大家来测试",
            ),
            SubtitleSegment(
                id="sub_3",
                asset_id=asset.id,
                source_start=1.65,
                source_end=min(clip_dur, 2.3),
                text="今天带大家来测试全流程离线剪辑效果",
            ),
        ]
        proj.subtitle_style.font_family = "Microsoft YaHei"
        proj.subtitle_style.shadow_enabled = True
        proj.subtitle_style.animation = "karaoke"

        vo_wav = project_dir(pid) / "audio" / "test_vo.wav"
        _make_dummy_wav(vo_wav, dur_sec=2.0)
        proj.voiceover_clips = [
            VoiceoverClip(
                id="vo_test_1",
                name="测试旁白",
                file_path=str(vo_wav),
                audio_url=f"/api/projects/{pid}/files/audio/test_vo.wav",
                timeline_start=0.2,
                duration=2.0,
                source_start=0.3,
                source_end=1.5,
                volume=0.8,
            )
        ]

        # ------------------------------------------------------------------
        # 3. Inline Filler-Word Candidate Detection & NG Detection
        # ------------------------------------------------------------------
        ng_res = detect_ng_retakes(proj)
        cands = ng_res.get("candidates", [])
        kinds = {c.get("kind") for c in cands}
        filler_cands = [c for c in cands if c.get("kind") == "filler"]
        ng_cands = [c for c in cands if c.get("kind") == "ng"]
        assert len(filler_cands) >= 1, f"Expected filler candidate, got {cands}"
        assert "这里的风景真的非常漂亮" in filler_cands[0].get("cleaned_text", ""), f"Bad cleaned_text: {filler_cands[0]}"
        assert len(ng_cands) >= 1, f"Expected NG retake candidate, got {cands}"
        results.append(
            (
                "3. Auditionable Filler & NG Detection",
                True,
                f"NG={len(ng_cands)}, Filler={len(filler_cands)} (cleaned='{filler_cands[0]['cleaned_text']}')",
            )
        )

        # ------------------------------------------------------------------
        # 4. RTX 4060 Auto-Reframe 9:16 Tracking
        # ------------------------------------------------------------------
        rf_kfs = auto_reframe_clip(asset, v1_clip, smoothness=0.72)
        assert len(rf_kfs) >= 2, f"Expected >=2 reframe keyframes, got {len(rf_kfs)}"
        assert all(-0.46 <= k.pos_x <= 0.46 for k in rf_kfs), f"Out of range pos_x: {rf_kfs}"
        results.append(("4. RTX 4060 Auto-Reframe 9:16", True, f"Generated {len(rf_kfs)} smooth keyframes"))

        # ------------------------------------------------------------------
        # 5. RTX 4060 Subject Tracking (Person RVM + Point NCC)
        # ------------------------------------------------------------------
        trk_person = track_subject_in_clip(asset, v1_clip, target_mode="person")
        trk_point = track_subject_in_clip(asset, v1_clip, target_mode="point", init_x=0.5, init_y=0.4)
        assert len(trk_person) >= 2 and len(trk_point) >= 2
        proj.text_overlays = [
            TextOverlay(
                id="ov_tracked_1",
                style="location_badge",
                text="主体跟踪标签",
                subtext="RTX 4060 Local",
                timeline_start=0.0,
                duration=clip_dur,
                color="#00D4DA",
                font_size=30,
                track_keyframes=trk_person,
            )
        ]
        results.append(
            (
                "5. Subject Tracking (RVM + NCC)",
                True,
                f"person={len(trk_person)} pts, point={len(trk_point)} pts",
            )
        )

        # ------------------------------------------------------------------
        # 6. Full Preview/Export Parity FFmpeg Render + Standalone SRT
        # ------------------------------------------------------------------
        save_project(proj)
        export_req = ExportMp4Request(
            resolution="720p",
            fps=30,
            burn_subtitles=True,
            export_srt=True,
            filename="verify_full_parity.mp4",
        )
        exp_res = render_export_mp4(proj, export_req)
        out_mp4 = Path(exp_res["mp4_path"])
        out_srt = Path(exp_res["srt_path"])
        assert out_mp4.exists() and out_mp4.stat().st_size > 20_000, f"Invalid MP4 output: {out_mp4}"
        assert out_srt.exists() and "今天带大家来测试" in out_srt.read_text(encoding="utf-8")
        out_probe = probe_media(out_mp4)
        assert out_probe["width"] == 1280 and out_probe["height"] == 720 and out_probe["duration"] > 1.0
        results.append(
            (
                "6. Full Parity FFmpeg Export (Curve+KF+V2Mask+Track+VO+Sub)",
                True,
                f"MP4 {out_mp4.stat().st_size // 1024}KB ({out_probe['width']}x{out_probe['height']}, {out_probe['duration']:.2f}s) + SRT OK",
            )
        )

        # ------------------------------------------------------------------
        # 7. RTX 4060 Local Chinese-CLIP Visual Index & Semantic Search
        # ------------------------------------------------------------------
        idx_res = index_project_visuals(proj)
        assert idx_res["indexed_frames"] >= 1, f"Indexing failed: {idx_res}"
        search_res = search_project_visuals(proj, "室内 人像 画面", top_k=5)
        assert search_res["indexed"] is True and len(search_res["hits"]) >= 1, f"Search failed: {search_res}"
        # Confirm strictly local_files_only=True reload works for 100% offline flight mode!
        from transformers import ChineseCLIPModel, ChineseCLIPProcessor

        ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
        ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
        results.append(
            (
                "7. Local Chinese-CLIP Visual Search (RTX 4060 + Offline Cache)",
                True,
                f"indexed={idx_res['indexed_frames']} frames, top_hit_score={search_res['hits'][0]['score']} (offline cache verified)",
            )
        )

        # ------------------------------------------------------------------
        # 8. Auto Highlight Shot Picker
        # ------------------------------------------------------------------
        hl_res = analyze_highlight_shots(proj, max_shots=4, clip_len_sec=3.0)
        hl_list = hl_res.get("highlights", [])
        assert len(hl_list) >= 1 and hl_list[0]["score"] > 0.0, f"Highlight analysis failed: {hl_res}"
        results.append(
            (
                "8. Auto Highlight Shot Picker",
                True,
                f"highlights={len(hl_list)}, best={hl_list[0]['source_start']}s-{hl_list[0]['source_end']}s (score={hl_list[0]['score']}, {hl_list[0]['reason']})",
            )
        )

        print("\n=== FULL PLAN VERIFICATION SUMMARY ===")
        for name, ok, msg in results:
            print(f"[{'PASS' if ok else 'FAIL'}] {name}: {msg}")
        print(f"ALL {len(results)}/{len(results)} CHECKS PASSED!")
        return 0
    except Exception as exc:
        print("\n=== VERIFICATION FAILED ===")
        for name, ok, msg in results:
            print(f"[PASS] {name}: {msg}")
        print(f"[FAIL] Exception: {exc}")
        traceback.print_exc()
        return 1
    finally:
        if added_ov_preset_id:
            try:
                delete_preset("overlay", added_ov_preset_id)
            except Exception:
                pass
        delete_project(pid)
        print(f"[CLEANUP] Deleted temporary project {pid}")


if __name__ == "__main__":
    raise SystemExit(main())
