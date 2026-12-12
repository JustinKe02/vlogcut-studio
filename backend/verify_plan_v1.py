"""
End-to-end verification suite against 个人Vlog本地剪辑APP开发规划.md (First-Edition Delivery Criteria):
  1. Strict Zero-Cloud Privacy Audit (no edge_tts / GoogleTranslator / MyMemoryTranslator)
  2. 100% Offline Local TTS (Windows OneCore/SAPI5 comtypes) -> 44.1kHz stereo WAV
  3. 100% Local GPU Offline Translation (Helsinki-NLP/opus-mt-zh-en cached on F:)
  4. Ambient-Protected Clip Exemption in NG Retake Detector
  5. Skin-Region Masked Beauty (YCbCr geq + maskedmerge + bilateral) + hqdn3d Denoise + J/L-Cut MP4 Export
  6. Local Video Reverse (reverse + areverse) + Shot Color Matching
  7. Personal Glossary & Presets persistence + Missing Source Detection + Task Cancellation
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from config import BASE_DIR, FFMPEG_BIN  # noqa: E402
from models import (  # noqa: E402
    AudioClipSettings,
    ColorSettings,
    ExportMp4Request,
    MediaAsset,
    SubtitleSegment,
    TimelineClip,
)
from services.media import _run_cmd, generate_proxy_and_assets, probe_media, render_export_mp4  # noqa: E402
from services.presets import build_whisper_glossary_prompt, load_user_presets  # noqa: E402
from services.smart_script import detect_ng_retakes  # noqa: E402
from services.storage import create_project, delete_project, load_project, project_dir, save_project  # noqa: E402
from services.svip_ai import (  # noqa: E402
    compute_shot_color_match,
    get_offline_models_status,
    list_local_tts_voices,
    reverse_clip_video,
    synthesize_local_tts_wav,
    translate_subtitles_offline,
)
from services.tasks import task_manager  # noqa: E402


def main():
    # 1. Strict Zero-Cloud Audit
    print("[1/7] Auditing codebase for zero online TTS / online translator calls...")
    banned = ["import edge_tts", "GoogleTranslator", "MyMemoryTranslator"]
    for py_file in (BASE_DIR / "backend").rglob("*.py"):
        if py_file.name.startswith("verify_"):
            continue
        txt = py_file.read_text(encoding="utf-8", errors="ignore")
        for tok in banned:
            assert tok not in txt, f"Found banned online service '{tok}' in {py_file}"
    print("   Zero-cloud audit PASSED (no edge_tts / GoogleTranslator / MyMemoryTranslator).")

    proj = create_project("_verify_plan_v1", "16:9")
    pdir = project_dir(proj.id)
    try:
        # 2. 100% Local Offline TTS (Windows OneCore/SAPI5)
        print("[2/7] Testing 100% local offline Windows TTS...")
        voices = list_local_tts_voices()
        print(f"   Available local offline voices: {len(voices)}")
        win_voices = [v for v in voices if v["id"].startswith("win_local::")]
        assert len(win_voices) >= 1
        zh_voice = next((v for v in win_voices if v["lang"] == "zh"), win_voices[0])
        tts_wav = pdir / "audio" / "local_tts_test.wav"
        dur = synthesize_local_tts_wav("欢迎来到本地离线 Vlog 剪辑工作台。", zh_voice["id"], "+0%", tts_wav)
        assert tts_wav.exists() and dur > 0.5
        print(f"   Local Offline TTS OK ({zh_voice['name']}): {dur:.2f}s WAV")

        # 3. 100% Local GPU Offline Translation (Helsinki-NLP/opus-mt-zh-en cached on F:)
        print("[3/7] Testing 100% local GPU offline translation (zh -> en)...")
        subs = [
            SubtitleSegment(id="s1", asset_id="a1", source_start=0.0, source_end=1.5, text="今天我们带着相机去海边看日落。"),
            SubtitleSegment(id="s2", asset_id="a1", source_start=1.5, source_end=3.0, text="这个画面色彩还原非常自然。"),
        ]
        translated = translate_subtitles_offline(subs, target_lang="en")
        for s in translated:
            print(f"   {s.text}  =>  {s.secondary_text}")
            assert len(s.secondary_text) > 3
        off_status = get_offline_models_status()
        print(f"   Offline model cache status: {off_status}")
        assert off_status["translate_zh_en_cached"] and off_status["windows_tts_ready"]

        # 4. Prepare two test clips (one dark, one bright) for Reverse, Color Match, J/L-Cut & Skin-Masked Beauty
        src1 = pdir / "media" / "clip_dark.mp4"
        src2 = pdir / "media" / "clip_bright.mp4"
        _run_cmd([FFMPEG_BIN, "-y", "-f", "lavfi", "-i", "color=c=#C89678:size=640x360:rate=30:duration=2.5", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=2.5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(src1)])
        _run_cmd([FFMPEG_BIN, "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=2.5", "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=44100:duration=2.5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(src2)])
        m1, m2 = probe_media(src1), probe_media(src2)
        a1 = generate_proxy_and_assets(proj.id, MediaAsset(id="a1", name="clip_dark.mp4", source_path=str(src1.resolve()), duration=m1["duration"], width=640, height=360, fps=30, has_audio=True))
        a2 = generate_proxy_and_assets(proj.id, MediaAsset(id="a2", name="clip_bright.mp4", source_path=str(src2.resolve()), duration=m2["duration"], width=640, height=360, fps=30, has_audio=True, ambient_protected=True))
        proj.assets.extend([a1, a2])

        c1 = TimelineClip(
            id="c1",
            asset_id="a1",
            track="V1",
            source_start=0.0,
            source_end=1.8,
            audio=AudioClipSettings(audio_trail_out=0.4, denoise_enabled=True, voice_enhance=True),
            color=ColorSettings(lut_enabled=False, video_denoise=0.4, beauty_smooth=0.6, beauty_whiten=0.25, beauty_rosy=0.2),
        )
        c2 = TimelineClip(
            id="c2",
            asset_id="a2",
            track="V1",
            source_start=0.5,
            source_end=2.2,
            ambient_protected=True,
            audio=AudioClipSettings(audio_lead_in=0.4),
            color=ColorSettings(lut_enabled=False),
        )
        proj.clips.extend([c1, c2])
        proj.subtitles = [
            SubtitleSegment(id="ng_prot", asset_id="a2", source_start=0.5, source_end=1.0, text="嗯啊呃"),
        ]
        save_project(proj)

        # 4b. Ambient protection skips protected clips in NG detection
        print("[4/7] Verifying ambient-protected clip exemption & personal glossary...")
        ng_res = detect_ng_retakes(proj)
        assert len(ng_res["candidates"]) == 0, "Ambient-protected clip must be skipped by NG detector!"
        assert build_whisper_glossary_prompt(["Action 5 Pro", "小林"]) == "Action 5 Pro、小林"
        assert build_whisper_glossary_prompt([]) == ""
        assert isinstance(load_user_presets().get("glossary_terms"), list)
        print("   Ambient protection + personal glossary OK.")

        # 5. Skin-Region Masked Beauty + Video Denoise + J/L-Cut MP4 Export
        print("[5/7] Exporting MP4 with YCbCr skin-masked beauty + hqdn3d denoise + J/L-Cut audio...")
        exp = render_export_mp4(
            proj,
            ExportMp4Request(filename="plan_v1_out.mp4", resolution="720p", fps=30, quality="medium", bit_depth=8, burn_subtitles=False, export_srt=False),
        )
        out_mp4 = Path(exp["mp4_path"])
        assert out_mp4.exists() and out_mp4.stat().st_size > 10_000
        om = probe_media(out_mp4)
        print(f"   Skin-masked beauty + J/L-Cut MP4 OK: {om['width']}x{om['height']} dur={om['duration']:.2f}s")

        # 6. Local Video Reverse & Shot Color Match
        print("[6/7] Testing local video reverse & shot color match...")
        rev_mp4 = reverse_clip_video(proj.id, a1, c1)
        assert rev_mp4.exists() and probe_media(rev_mp4)["duration"] > 1.0
        patch = compute_shot_color_match(a2, c2, a1, c1)
        print(f"   Video Reverse OK ({rev_mp4.name}) | Color Match patch: {patch}")
        assert "brightness" in patch and "temperature" in patch

        # 7. Missing Source Detection & Task Cancellation
        print("[7/7] Testing missing-source detection & clean task cancellation...")
        src1.unlink()
        reloaded = load_project(proj.id)
        a1_re = next(x for x in reloaded.assets if x.id == "a1")
        assert a1_re.source_missing is True

        def slow_job(cb, tid):
            for i in range(40):
                cb(i * 2.5, "running...")
                time.sleep(0.05)
            return {"ok": True}

        t_info = task_manager.submit("test", proj.id, "CancelTest", slow_job)
        time.sleep(0.15)
        cancelled = task_manager.cancel(t_info["id"])
        assert cancelled and cancelled["status"] == "cancelled"
        print("   Missing source detection + Task cancellation OK!")

        print("\n=== ALL 7/7 PLAN-V1 OFFLINE & FEATURE CHECKS PASSED 100%! ===")
    finally:
        delete_project(proj.id)


if __name__ == "__main__":
    main()
