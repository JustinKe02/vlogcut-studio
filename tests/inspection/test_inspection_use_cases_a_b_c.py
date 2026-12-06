"""
QA Acceptance Tests for Use Cases A, B, C + Wave 0 Bug Fixes + Wave 4a VIP Audio/Color Upgrades:
  - Use Case A: Mixed video + photo batch via FastAPI TestClient -> `/inspection/run?sync=true`,
    chronological sorting, summaries/tags, preset filters, detail & boundary adjustments.
  - Use Case B: 5-dim scoring (all 6 Vlog modes + custom weights, zero 0.99 saturation),
    explainable reasons, DuplicateGroup detection, smooth pan vs shaky & blur/overexposed/
    underexposed/shaky/noisy_audio warnings, KEEP/MAYBE/REJECT triage, untouched original hashes.
  - Use Case C: Talking-head NG/retake/filler/silence candidates with Faster-Whisper word-level
    timestamps -> breath padding (`padded_start`/`padded_end`) + strict `ambient_protected=True` protection.
  - Wave 0 fixes: `agent_bridge` `list_projects`, `api_delete_asset` with dict compound children,
    `api_rebuild_proxies` without `proxy_path`.
  - Wave 4a: `compute_shot_color_match` skin/highlight protection, `resolve_audio_denoise_filter`,
    `build_voice_enhance_filter`.
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from tests.helpers import (
    add_local_asset_to_project,
    ensure_backend_on_path,
    generate_defective_video,
    generate_multi_scene_video,
    generate_photo_png,
    generate_smooth_pan_video,
    generate_talking_head_video,
    isolated_project,
    sha256_file,
)

ensure_backend_on_path()

import main as backend_main  # noqa: E402
from config import FFMPEG_BIN  # noqa: E402
from inspection.highlight_scorer import VLOG_MODE_WEIGHTS, score_segments  # noqa: E402
from inspection.quality_metrics import analyze_segment_quality  # noqa: E402
from inspection_schemas import ScoreWeights  # noqa: E402
from media.keyframe import extract_adaptive_keyframes  # noqa: E402
from media.scene_detect import detect_scenes_for_asset  # noqa: E402
from media.segment_store import SegmentStore  # noqa: E402
from models import (  # noqa: E402
    AgentExecuteRequest,
    SubtitleSegment,
    TimelineClip,
    TranscriptWord,
)
from services.agent_bridge import execute_agent_request  # noqa: E402
from services.media import (  # noqa: E402
    build_voice_enhance_filter,
    resolve_audio_denoise_filter,
)
from services.storage import load_project, save_project  # noqa: E402
from services.svip_ai import compute_shot_color_match  # noqa: E402


class TestInspectionUseCasesABCAndWaves(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_insp_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.client = TestClient(backend_main.app)

        cls.multi_mp4 = generate_multi_scene_video(cls.tmp / "01_multi_scene.mp4")
        cls.pan_mp4 = generate_smooth_pan_video(cls.tmp / "02_smooth_pan.mp4")
        cls.shaky_mp4 = generate_defective_video(cls.tmp / "03_shaky_only.mp4", mode="shaky")
        cls.blur_over_mp4 = generate_defective_video(cls.tmp / "04_blur_over.mp4", mode="blur_overexposed")
        cls.under_mp4 = generate_defective_video(cls.tmp / "05_underexposed.mp4", mode="underexposed")
        cls.noisy_mp4 = generate_defective_video(cls.tmp / "06_noisy_audio.mp4", mode="noisy_audio")
        cls.talk_mp4 = generate_talking_head_video(cls.tmp / "07_talking_head.mp4")

        cls.photo_beach_a = generate_photo_png(cls.tmp / "08_beach_a.png", kind="beach")
        cls.photo_beach_b = generate_photo_png(cls.tmp / "09_beach_b.png", kind="duplicate_b")
        cls.photo_food = generate_photo_png(cls.tmp / "10_food.png", kind="food")
        cls.photo_portrait = generate_photo_png(cls.tmp / "11_portrait.png", kind="portrait")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def test_use_case_a_mixed_batch_inspection_sorting_and_filters(self) -> None:
        """Use Case A: Mixed video + photo batch via FastAPI `/inspection/run?sync=true`."""
        with isolated_project("QA_UseCase_A") as (proj, _pdir, _extras):
            # Import out of chronological order to prove chronological sort works
            add_local_asset_to_project(proj, self.photo_food, creation_time="2026-12-06T12:30:00")
            a_multi = add_local_asset_to_project(proj, self.multi_mp4, creation_time="2026-12-06T08:15:00", extract_audio_wav=True)
            add_local_asset_to_project(proj, self.photo_beach_a, creation_time="2026-12-06T10:00:00")
            a_talk = add_local_asset_to_project(proj, self.talk_mp4, creation_time="2026-12-06T15:45:00", extract_audio_wav=True)

            # Attach a speech subtitle to talking-head asset so has_speech filter triggers
            proj = load_project(proj.id)
            proj.subtitles.append(
                SubtitleSegment(
                    id="sub_a1",
                    asset_id=a_talk.id,
                    source_start=0.3,
                    source_end=2.0,
                    text="大家好今天分享一段旅行日常",
                )
            )
            save_project(proj)

            resp = self.client.post(
                f"/api/projects/{proj.id}/inspection/run?sync=true",
                json={"vlog_mode": "mixed"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            self.assertTrue(data["ok"])
            self.assertEqual(data["processed_assets"], 4)
            self.assertGreaterEqual(data["total_segments"], 6)

            # Chronological sort via GET /inspection/segments?sort_by=capture_time
            list_resp = self.client.get(
                f"/api/projects/{proj.id}/inspection/segments",
                params={"sort_by": "capture_time", "sort_desc": "false"},
            )
            self.assertEqual(list_resp.status_code, 200)
            segs = list_resp.json()["segments"]
            self.assertEqual(len(segs), data["total_segments"])
            cap_times = [s["capture_time"] for s in segs]
            self.assertEqual(cap_times, sorted(cap_times), "Segments must be sorted chronologically")

            # Every segment has non-empty summary, tags, and valid 5-dim score
            for s in segs:
                self.assertEqual(s["analysis_status"], "done")
                self.assertTrue(s["summary"])
                self.assertGreaterEqual(len(s["tags"]), 1)
                self.assertGreater(s["score"]["overall"], 0.0)
                self.assertLess(s["score"]["overall"], 97.0)

            # Speech filter
            speech_resp = self.client.get(
                f"/api/projects/{proj.id}/inspection/segments",
                params={"has_speech": "true"},
            )
            self.assertEqual(speech_resp.status_code, 200)
            speech_segs = speech_resp.json()["segments"]
            self.assertGreaterEqual(len(speech_segs), 1)
            self.assertTrue(all(s["has_speech"] for s in speech_segs))

            # Unreviewed filter & Summary endpoint
            unrev_resp = self.client.get(
                f"/api/projects/{proj.id}/inspection/segments",
                params={"only_unreviewed": "true"},
            )
            self.assertEqual(unrev_resp.json()["total"], len(segs))

            sum_resp = self.client.get(f"/api/projects/{proj.id}/inspection/summary")
            self.assertEqual(sum_resp.status_code, 200)
            summary = sum_resp.json()
            self.assertEqual(summary["asset_count"], 4)
            self.assertEqual(summary["total_segments"], len(segs))
            self.assertEqual(summary["speech_segment_count"], len(speech_segs))

            # Detail endpoint returns segment, frames, transcripts, feedback
            first_id = segs[0]["segment_id"]
            det_resp = self.client.get(f"/api/projects/{proj.id}/inspection/segments/{first_id}")
            self.assertEqual(det_resp.status_code, 200)
            det = det_resp.json()
            self.assertEqual(det["segment"]["segment_id"], first_id)
            self.assertGreaterEqual(len(det["frames"]), 1)

            # Manual boundary split + merge_next on a multi-scene video segment
            vid_seg = next(s for s in segs if s["asset_id"] == a_multi.id and (s["source_end"] - s["source_start"]) >= 2.0)
            mid_t = round((vid_seg["source_start"] + vid_seg["source_end"]) * 0.5, 2)
            split_resp = self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/{vid_seg['segment_id']}/boundary",
                json={"action": "split", "split_time": mid_t},
            )
            self.assertEqual(split_resp.status_code, 200, split_resp.text)
            split_parts = split_resp.json()["segments"]
            self.assertEqual(len(split_parts), 2)

            merge_resp = self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/{split_parts[0]['segment_id']}/boundary",
                json={"action": "merge_next"},
            )
            self.assertEqual(merge_resp.status_code, 200, merge_resp.text)
            merged_seg = merge_resp.json()["segment"]
            self.assertAlmostEqual(merged_seg["source_start"], vid_seg["source_start"], places=2)
            self.assertAlmostEqual(merged_seg["source_end"], vid_seg["source_end"], places=2)

    def test_use_case_b_scoring_duplicates_quality_warnings_and_non_destructive_triage(self) -> None:
        """Use Case B: 5-dim scoring (6 modes + custom), duplicates, defect flags, KEEP/MAYBE/REJECT, untouched hashes."""
        source_files = [
            self.pan_mp4,
            self.shaky_mp4,
            self.blur_over_mp4,
            self.under_mp4,
            self.noisy_mp4,
            self.photo_beach_a,
            self.photo_beach_b,
        ]
        hashes_before = {str(p): sha256_file(p) for p in source_files}

        with isolated_project("QA_UseCase_B") as (proj, _pdir, _extras):
            a_pan = add_local_asset_to_project(proj, self.pan_mp4, creation_time="2026-12-06T10:00:00")
            a_shaky = add_local_asset_to_project(proj, self.shaky_mp4, creation_time="2026-12-06T10:01:00")
            a_blur_over = add_local_asset_to_project(proj, self.blur_over_mp4, creation_time="2026-12-06T10:02:00")
            a_under = add_local_asset_to_project(proj, self.under_mp4, creation_time="2026-12-06T10:03:00")
            a_noisy = add_local_asset_to_project(
                proj, self.noisy_mp4, creation_time="2026-12-06T10:04:00", extract_audio_wav=True
            )
            a_dup1 = add_local_asset_to_project(proj, self.photo_beach_a, creation_time="2026-12-06T10:05:00")
            a_dup2 = add_local_asset_to_project(proj, self.photo_beach_b, creation_time="2026-12-06T10:05:10")

            resp = self.client.post(
                f"/api/projects/{proj.id}/inspection/run?sync=true",
                json={"vlog_mode": "travel"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)

            store = SegmentStore(proj.id)
            segs = store.list_segments()
            by_asset = {s.asset_id: s for s in segs}

            # 1. Verify technical quality warnings distinguish smooth pan vs shaky and detect all 5 defect types
            pan_q = by_asset[a_pan.id].quality
            shaky_q = by_asset[a_shaky.id].quality
            blur_over_q = by_asset[a_blur_over.id].quality
            under_q = by_asset[a_under.id].quality
            noisy_q = by_asset[a_noisy.id].quality

            self.assertNotIn("shaky", pan_q.issues, f"Smooth pan falsely flagged shaky: {pan_q}")
            self.assertGreater(pan_q.stability_score, shaky_q.stability_score)
            self.assertIn("shaky", shaky_q.issues, f"Shaky clip missing 'shaky' issue: {shaky_q}")
            self.assertIn("blur", blur_over_q.issues, f"Blurred clip missing 'blur': {blur_over_q}")
            self.assertIn("overexposed", blur_over_q.issues, f"Overexposed clip missing 'overexposed': {blur_over_q}")
            self.assertIn("underexposed", under_q.issues, f"Underexposed clip missing 'underexposed': {under_q}")
            self.assertIn("noisy_audio", noisy_q.issues, f"Noisy audio clip missing 'noisy_audio': {noisy_q}")

            # 2. Verify DuplicateGroup detection clusters near-duplicate burst photos cleanly
            dup_resp = self.client.get(f"/api/projects/{proj.id}/inspection/duplicates")
            self.assertEqual(dup_resp.status_code, 200)
            groups = dup_resp.json()["groups"]
            self.assertGreaterEqual(len(groups), 1, "Expected duplicate group for near-identical beach photos")
            dup_seg_ids = {by_asset[a_dup1.id].segment_id, by_asset[a_dup2.id].segment_id}
            matched_grp = next((g for g in groups if dup_seg_ids.issubset(set(g["segment_ids"]))), None)
            self.assertIsNotNone(matched_grp, f"Burst duplicates not clustered together: {groups}")
            self.assertIn(matched_grp["recommended_keep_segment"], dup_seg_ids)

            # 3. Verify 5-dim scoring across ALL 6 Vlog modes + custom weights with ZERO 0.99 saturation
            mode_score_maps = {}
            for mode in ("mixed", "daily", "travel", "walk", "talking_head", "food"):
                r = self.client.post(
                    f"/api/projects/{proj.id}/inspection/rescore",
                    json={"vlog_mode": mode},
                )
                self.assertEqual(r.status_code, 200, r.text)
                scored_segs = r.json()["segments"]
                mode_score_maps[mode] = {s["segment_id"]: s["score"]["overall"] for s in scored_segs}
                for s in scored_segs:
                    sc = s["score"]
                    self.assertLessEqual(sc["overall"], 96.5, f"Score saturated near 99-100: {sc}")
                    self.assertGreaterEqual(len(sc["reasons"]), 2, f"Expected >=2 explainable reasons: {sc}")
                    for dim in ("quality", "content", "visual", "audio", "editing_fit"):
                        self.assertGreaterEqual(sc[dim], 0.0)
                        self.assertLessEqual(sc[dim], 96.5)

            # Custom weights rescore (audio-heavy vs quality-heavy must shift relative scores)
            r_custom = self.client.post(
                f"/api/projects/{proj.id}/inspection/rescore",
                json={
                    "vlog_mode": "mixed",
                    "weights": {"quality": 0.70, "content": 0.10, "visual": 0.10, "audio": 0.05, "editing_fit": 0.05},
                },
            )
            self.assertEqual(r_custom.status_code, 200)
            custom_by_id = {s["segment_id"]: s["score"]["overall"] for s in r_custom.json()["segments"]}
            self.assertGreater(
                custom_by_id[by_asset[a_pan.id].segment_id],
                custom_by_id[by_asset[a_blur_over.id].segment_id],
            )

            # 4. KEEP / MAYBE / REJECT triage via single & batch endpoints + feedback logging
            keep_id = by_asset[a_pan.id].segment_id
            maybe_id = by_asset[a_shaky.id].segment_id
            reject_id = by_asset[a_blur_over.id].segment_id

            rv1 = self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/{keep_id}/review",
                json={"review_status": "KEEP", "is_favorite": True, "note": "运镜平稳保留"},
            )
            self.assertEqual(rv1.status_code, 200)
            self.assertEqual(rv1.json()["segment"]["review_status"], "KEEP")
            self.assertTrue(rv1.json()["segment"]["is_favorite"])

            rv_batch = self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/batch-review",
                json={"segment_ids": [maybe_id], "review_status": "MAYBE", "note": "待复核"},
            )
            self.assertEqual(rv_batch.status_code, 200)
            self.assertEqual(rv_batch.json()["updated_count"], 1)

            rv_rej = self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/{reject_id}/review",
                json={"review_status": "REJECT", "note": "模糊且过曝"},
            )
            self.assertEqual(rv_rej.status_code, 200)
            self.assertEqual(rv_rej.json()["segment"]["review_status"], "REJECT")

            # Verify feedback history recorded on detail endpoint
            det = self.client.get(f"/api/projects/{proj.id}/inspection/segments/{keep_id}").json()
            self.assertGreaterEqual(len(det["feedback"]), 1)

        # 5. Original source files MUST be 100% untouched (identical SHA-256)
        for path_str, old_hash in hashes_before.items():
            self.assertEqual(sha256_file(path_str), old_hash, f"Source file was mutated: {path_str}")

    def test_use_case_c_talking_head_candidates_breath_padding_and_ambient_protection(self) -> None:
        """Use Case C: Faster-Whisper subtitles -> NG/filler/silence candidates with breath padding & ambient protection."""
        with isolated_project("QA_UseCase_C") as (proj, _pdir, _extras):
            a_talk = add_local_asset_to_project(proj, self.talk_mp4, creation_time="2026-12-06T11:00:00", extract_audio_wav=True)
            a_ambient = add_local_asset_to_project(
                proj,
                self.pan_mp4,
                creation_time="2026-12-06T11:05:00",
                ambient_protected=True,
            )

            # Populate Faster-Whisper word-level subtitles:
            # - retake pair ("今天我们去..." -> "今天我们去海边散步")
            # - pure filler ("嗯那个")
            # - 1.8s silence gap on talking-head asset (cuttable with breath padding)
            # - 2.2s silence gap on ambient_protected asset (MUST be protected, padded_start == padded_end)
            proj = load_project(proj.id)
            proj.subtitles = [
                SubtitleSegment(
                    id="sub_retake_bad",
                    asset_id=a_talk.id,
                    source_start=0.20,
                    source_end=1.10,
                    text="今天我们去海边",
                    words=[
                        TranscriptWord(word="今天", start=0.20, end=0.50),
                        TranscriptWord(word="我们去", start=0.50, end=0.80),
                        TranscriptWord(word="海边", start=0.80, end=1.10),
                    ],
                ),
                SubtitleSegment(
                    id="sub_retake_good",
                    asset_id=a_talk.id,
                    source_start=1.40,
                    source_end=2.50,
                    text="今天我们去海边看日落",
                    words=[
                        TranscriptWord(word="今天", start=1.40, end=1.65),
                        TranscriptWord(word="我们去", start=1.65, end=1.95),
                        TranscriptWord(word="海边看日落", start=1.95, end=2.50),
                    ],
                ),
                SubtitleSegment(
                    id="sub_silence_talk",
                    asset_id=a_talk.id,
                    source_start=2.50,
                    source_end=4.30,
                    text="",
                    is_silence=True,
                ),
                SubtitleSegment(
                    id="sub_filler",
                    asset_id=a_talk.id,
                    source_start=4.35,
                    source_end=4.95,
                    text="嗯那个",
                    words=[
                        TranscriptWord(word="嗯", start=4.35, end=4.60),
                        TranscriptWord(word="那个", start=4.60, end=4.95),
                    ],
                ),
                SubtitleSegment(
                    id="sub_silence_ambient",
                    asset_id=a_ambient.id,
                    source_start=0.50,
                    source_end=2.70,
                    text="",
                    is_silence=True,
                ),
            ]
            save_project(proj)

            # Run inspection so segments exist and link to transcripts
            r_run = self.client.post(
                f"/api/projects/{proj.id}/inspection/run?sync=true",
                json={"vlog_mode": "talking_head"},
            )
            self.assertEqual(r_run.status_code, 200, r_run.text)

            pad_sec = 0.15
            r_tc = self.client.get(
                f"/api/projects/{proj.id}/inspection/talk-cuts",
                params={"pad_sec": pad_sec},
            )
            self.assertEqual(r_tc.status_code, 200, r_tc.text)
            cands = r_tc.json()["candidates"]
            self.assertGreaterEqual(len(cands), 3)

            # Check talking-head silence candidate shrunk inward by pad_sec
            talk_sil = next((c for c in cands if c["subtitle_id"] == "sub_silence_talk"), None)
            self.assertIsNotNone(talk_sil, f"Missing talking-head silence candidate in {cands}")
            self.assertFalse(talk_sil["ambient_protected"])
            self.assertAlmostEqual(talk_sil["padded_start"], 2.50 + pad_sec, places=2)
            self.assertAlmostEqual(talk_sil["padded_end"], 4.30 - pad_sec, places=2)
            self.assertGreater(talk_sil["padded_end"], talk_sil["padded_start"])

            # Check retake / filler candidates detected
            kinds = {c["kind"] for c in cands if c["asset_id"] == a_talk.id}
            self.assertIn("silence", kinds)
            self.assertTrue(bool(kinds & {"retake", "false_start", "filler"}), f"Expected retake/filler in {kinds}")

            # Check ambient_protected asset is strictly protected (zero cut span!)
            amb_sil = next((c for c in cands if c["subtitle_id"] == "sub_silence_ambient"), None)
            self.assertIsNotNone(amb_sil, "Expected protected silence entry for ambient asset")
            self.assertTrue(amb_sil["ambient_protected"])
            self.assertEqual(amb_sil["padded_start"], amb_sil["padded_end"], "Ambient protected segment must have 0 cut span!")

    def test_wave0_bug_fixes_agent_bridge_delete_asset_and_rebuild_proxies(self) -> None:
        """Verify Wave 0 fixes: agent_bridge list_projects, compound dict delete_asset, rebuild_proxies."""
        with isolated_project("QA_Wave0") as (proj, _pdir, _extras):
            a1 = add_local_asset_to_project(proj, self.photo_beach_a, add_v1_clip=False)
            a2 = add_local_asset_to_project(proj, self.photo_food, add_v1_clip=False)

            # 1. agent_bridge list_projects handles dict items cleanly (direct + HTTP)
            res = execute_agent_request(AgentExecuteRequest(project_id=proj.id, action="list_projects", source="qa_test"))
            self.assertTrue(res["ok"])
            self.assertIsInstance(res["results"][0]["projects"], list)
            self.assertTrue(any(p["id"] == proj.id for p in res["results"][0]["projects"]))
            http_res = self.client.post("/api/agent/execute", json={"action": "list_projects", "source": "qa_test"})
            self.assertEqual(http_res.status_code, 200, http_res.text)
            self.assertTrue(http_res.json()["ok"])

            # 2. api_delete_asset with compound clip containing dict compound_children
            proj = load_project(proj.id)
            comp = TimelineClip(
                id="clip_comp_1",
                asset_id=a1.id,
                track="V1",
                source_start=0.0,
                source_end=8.0,
                timeline_start=0.0,
                is_compound=True,
                compound_label="Compound Test",
                compound_children=[
                    {"id": "ch_1", "asset_id": a1.id, "track": "V1", "source_start": 0.0, "source_end": 4.0},
                    {"id": "ch_2", "asset_id": a2.id, "track": "V1", "source_start": 0.0, "source_end": 4.0},
                ],
            )
            proj.clips = [comp]
            save_project(proj)

            del_resp = self.client.delete(f"/api/projects/{proj.id}/assets/{a1.id}")
            self.assertEqual(del_resp.status_code, 200, del_resp.text)
            updated_proj = del_resp.json()["project"]
            self.assertEqual([a["id"] for a in updated_proj["assets"]], [a2.id])
            self.assertEqual(len(updated_proj["clips"]), 1)
            remaining_children = updated_proj["clips"][0]["compound_children"]
            self.assertEqual(len(remaining_children), 1)
            self.assertEqual(remaining_children[0]["asset_id"], a2.id)

            # 3. api_rebuild_proxies uses proxy_url (not nonexistent proxy_path)
            with mock.patch("main._submit_proxy_task", return_value={"id": "mock_task", "status": "queued"}):
                reb_resp = self.client.post(
                    f"/api/projects/{proj.id}/assets/rebuild-proxies",
                    json={"asset_ids": [a2.id], "force": True},
                )
            self.assertEqual(reb_resp.status_code, 200, reb_resp.text)
            self.assertEqual(reb_resp.json()["rebuilt"], 1)

    def test_wave4a_color_match_skin_protection_and_audio_filters(self) -> None:
        """Verify Wave 4a VIP upgrades: color match skin/highlight protection & audio denoise/voice enhance."""
        with isolated_project("QA_Wave4a") as (proj, _pdir, _extras):
            ref_asset = add_local_asset_to_project(proj, self.blur_over_mp4, add_v1_clip=True)
            tgt_asset = add_local_asset_to_project(proj, self.talk_mp4, add_v1_clip=True)
            proj = load_project(proj.id)
            ref_clip = next(c for c in proj.clips if c.asset_id == ref_asset.id)
            tgt_clip = next(c for c in proj.clips if c.asset_id == tgt_asset.id)

            # Color match with skin/highlight protection vs without
            patch_prot = compute_shot_color_match(
                ref_asset, ref_clip, tgt_asset, tgt_clip, strength=1.0, protect_skin_highlights=True
            )
            patch_raw = compute_shot_color_match(
                ref_asset, ref_clip, tgt_asset, tgt_clip, strength=1.0, protect_skin_highlights=False
            )
            patch_half = compute_shot_color_match(
                ref_asset, ref_clip, tgt_asset, tgt_clip, strength=0.5, protect_skin_highlights=True
            )
            for k in ("brightness", "contrast", "saturation", "temperature", "tint", "shadows", "highlights"):
                self.assertIn(k, patch_prot)
            # Skin tone present in portrait talking-head -> temperature/saturation shift damped when protected
            self.assertLessEqual(abs(patch_prot["temperature"]), abs(patch_raw["temperature"]) + 1e-6)
            self.assertLessEqual(abs(patch_half["brightness"]), abs(patch_prot["brightness"]) + 1e-6)

            # resolve_audio_denoise_filter honest reporting
            filt_str, algo = resolve_audio_denoise_filter(0.6, algorithm="auto")
            self.assertIn(algo, ("rnnoise_arnndn", "spectral_afftdn"))
            self.assertTrue("highpass=" in filt_str)
            filt_spec, algo_spec = resolve_audio_denoise_filter(0.6, algorithm="spectral")
            self.assertEqual(algo_spec, "spectral_afftdn")
            self.assertIn("afftdn=", filt_spec)

            # build_voice_enhance_filter configurable strength + real FFmpeg filtergraph syntax check
            ve_low = build_voice_enhance_filter(0.3)
            ve_high = build_voice_enhance_filter(0.9)
            self.assertNotEqual(ve_low, ve_high)
            self.assertIn("acompressor=", ve_high)
            self.assertIn("alimiter=", ve_high)

            # Verify FFmpeg actually accepts both audio filter chains without error
            creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            combined_af = f"{filt_spec},{ve_high}"
            proc = subprocess.run(
                [FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-i", str(self.talk_mp4), "-vn", "-af", combined_af, "-f", "null", "-"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=creationflags,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, f"FFmpeg rejected Wave 4a audio chain: {proc.stderr.decode('utf-8', errors='replace')}")


if __name__ == "__main__":
    unittest.main()
