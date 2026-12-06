"""
QA Acceptance Tests for Use Cases D & E:
  - Use Case D: Selection board trim + reorder + reduction ratio + full Selection Package
    export (`01_精选视频/`, `02_待定视频/`, `03_精选照片/`, `04_保留音频/`, `05_缩略图/`,
    `selection_manifest.json`, `selection_report.html`, `selection_list.csv`, `README.txt`)
    across `reference_only`, `stream_copy`, and `standard_mp4`, verifying SHA-256 hashes,
    untouched originals, 100% offline HTML (zero `http://`/`https://`), and project reload persistence.
  - Use Case E: Stable chronological & custom numbering (`001_YYYYMMDD_...`), standard MP4
    ffprobe validation (`h264`/`aac`), Jianying draft export success path (into isolated tempdir),
    AND fault-injected Jianying adapter failure verifying universal package still succeeds
    cleanly (`ok: True`, `jianying_handoff.ok: False`).
"""
from __future__ import annotations

import csv
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from tests.helpers import (
    add_local_asset_to_project,
    ensure_backend_on_path,
    ffprobe_json,
    generate_multi_scene_video,
    generate_photo_png,
    generate_talking_head_video,
    isolated_project,
    sha256_file,
)

ensure_backend_on_path()

import main as backend_main  # noqa: E402
from media.segment_store import SegmentStore  # noqa: E402
from services.storage import load_project  # noqa: E402


class TestSelectionAndExportUseCasesDE(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_sel_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.client = TestClient(backend_main.app)

        cls.vid_a = generate_multi_scene_video(cls.tmp / "clip_morning_beach.mp4")
        cls.vid_b = generate_talking_head_video(cls.tmp / "clip_afternoon_talk.mp4")
        cls.photo_c = generate_photo_png(cls.tmp / "photo_lunch_food.png", kind="food")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def _setup_curated_project(self, proj):
        """Import mixed assets, run inspection, mark KEEP/MAYBE/REJECT, trim, and reorder."""
        a1 = add_local_asset_to_project(proj, self.vid_a, creation_time="2026-12-06T08:00:00", extract_audio_wav=True)
        a2 = add_local_asset_to_project(proj, self.vid_b, creation_time="2026-12-06T14:00:00", extract_audio_wav=True)
        a3 = add_local_asset_to_project(proj, self.photo_c, creation_time="2026-12-06T12:00:00")

        r_run = self.client.post(
            f"/api/projects/{proj.id}/inspection/run?sync=true",
            json={"vlog_mode": "mixed", "run_vision_tagging": False},
        )
        self.assertEqual(r_run.status_code, 200, r_run.text)

        segs = self.client.get(f"/api/projects/{proj.id}/inspection/segments").json()["segments"]
        segs_a1 = [s for s in segs if s["asset_id"] == a1.id]
        seg_a2 = next(s for s in segs if s["asset_id"] == a2.id)
        seg_a3 = next(s for s in segs if s["asset_id"] == a3.id)

        # KEEP first segment of vid_a (trimmed!) + KEEP photo_c; MAYBE seg_a2; REJECT remaining vid_a segs
        keep_vid_seg = segs_a1[0]
        trim_s = round(keep_vid_seg["source_start"] + 0.3, 2)
        trim_e = round(min(keep_vid_seg["source_end"], trim_s + 1.8), 2)

        r1 = self.client.post(
            f"/api/projects/{proj.id}/inspection/segments/{keep_vid_seg['segment_id']}/review",
            json={"review_status": "KEEP", "is_favorite": True, "trim_start": trim_s, "trim_end": trim_e, "note": "精选片头"},
        )
        self.assertEqual(r1.status_code, 200, r1.text)

        r2 = self.client.post(
            f"/api/projects/{proj.id}/inspection/segments/{seg_a3['segment_id']}/review",
            json={"review_status": "KEEP", "note": "美食照片"},
        )
        self.assertEqual(r2.status_code, 200)

        r3 = self.client.post(
            f"/api/projects/{proj.id}/inspection/segments/{seg_a2['segment_id']}/review",
            json={"review_status": "MAYBE", "note": "口播待定"},
        )
        self.assertEqual(r3.status_code, 200)

        for extra_seg in segs_a1[1:]:
            self.client.post(
                f"/api/projects/{proj.id}/inspection/segments/{extra_seg['segment_id']}/review",
                json={"review_status": "REJECT", "note": "冗余片段"},
            )

        return keep_vid_seg["segment_id"], seg_a3["segment_id"], seg_a2["segment_id"]

    def test_use_case_d_selection_board_three_copy_modes_offline_html_and_reload(self) -> None:
        """Use Case D: Trim, reorder, reduction ratio, 3 export copy modes, SHA-256, offline HTML, reload."""
        orig_hashes = {
            str(self.vid_a): sha256_file(self.vid_a),
            str(self.vid_b): sha256_file(self.vid_b),
            str(self.photo_c): sha256_file(self.photo_c),
        }

        with isolated_project("QA_UseCase_D") as (proj, _pdir, _extras):
            keep_vid_id, keep_photo_id, maybe_vid_id = self._setup_curated_project(proj)

            # Reorder selection board: put photo first, then keep_vid, then maybe_vid
            r_reord = self.client.post(
                f"/api/projects/{proj.id}/selection/reorder",
                json={"segment_ids": [keep_photo_id, keep_vid_id, maybe_vid_id]},
            )
            self.assertEqual(r_reord.status_code, 200, r_reord.text)
            sel_summary = r_reord.json()["summary"]
            self.assertEqual([it["segment_id"] for it in sel_summary["items"]], [keep_photo_id, keep_vid_id, maybe_vid_id])
            self.assertEqual(sel_summary["keep_count"], 2)
            self.assertEqual(sel_summary["maybe_count"], 1)
            self.assertGreater(sel_summary["reduction_ratio"], 0.0)
            self.assertLess(sel_summary["selected_keep_duration"], sel_summary["original_total_duration"])

            # Verify GET /selection matches & reload persistence holds across fresh SegmentStore instance
            r_sel = self.client.get(f"/api/projects/{proj.id}/selection", params={"include_maybe": "true", "order_mode": "custom"})
            self.assertEqual(r_sel.status_code, 200)
            self.assertEqual([it["segment_id"] for it in r_sel.json()["items"]], [keep_photo_id, keep_vid_id, maybe_vid_id])

            reloaded_proj = load_project(proj.id)
            reloaded_store = SegmentStore(reloaded_proj.id)
            reloaded_kv = reloaded_store.get_segment(keep_vid_id)
            self.assertEqual(reloaded_kv.review_status, "KEEP")
            self.assertIsNotNone(reloaded_kv.trim_start)
            self.assertEqual(reloaded_kv.selection_order, 1)

            export_root = self.tmp / "exports_d"
            export_root.mkdir(exist_ok=True)

            # ---- Mode 1: reference_only ----
            r_ref = self.client.post(
                f"/api/projects/{proj.id}/selection/export-package?sync=true",
                json={
                    "output_dir": str(export_root),
                    "package_name": "Pkg_RefOnly",
                    "copy_mode": "reference_only",
                    "order_mode": "custom",
                    "include_maybe": True,
                    "include_photos": True,
                    "export_retained_audio": True,
                },
            )
            self.assertEqual(r_ref.status_code, 200, r_ref.text)
            ref_data = r_ref.json()
            self.assertTrue(ref_data["ok"])
            ref_dir = Path(ref_data["package_dir"])
            for sub in ("01_精选视频", "02_待定视频", "03_精选照片", "04_保留音频", "05_缩略图"):
                self.assertTrue((ref_dir / sub).is_dir())
            self.assertEqual(list((ref_dir / "01_精选视频").iterdir()), [])
            self.assertEqual(list((ref_dir / "02_待定视频").iterdir()), [])
            self.assertEqual(list((ref_dir / "03_精选照片").iterdir()), [])
            self.assertGreaterEqual(len(list((ref_dir / "05_缩略图").iterdir())), 3)

            # ---- Mode 2: stream_copy ----
            r_sc = self.client.post(
                f"/api/projects/{proj.id}/selection/export-package?sync=true",
                json={
                    "output_dir": str(export_root),
                    "package_name": "Pkg_StreamCopy",
                    "copy_mode": "stream_copy",
                    "order_mode": "custom",
                    "include_maybe": True,
                    "include_photos": True,
                    "export_retained_audio": True,
                },
            )
            self.assertEqual(r_sc.status_code, 200, r_sc.text)
            sc_data = r_sc.json()
            self.assertTrue(sc_data["ok"])
            sc_dir = Path(sc_data["package_dir"])
            self.assertEqual(len(list((sc_dir / "01_精选视频").iterdir())), 1)
            self.assertEqual(len(list((sc_dir / "02_待定视频").iterdir())), 1)
            self.assertEqual(len(list((sc_dir / "03_精选照片").iterdir())), 1)
            self.assertEqual(len(list((sc_dir / "04_保留音频").iterdir())), 1)
            self.assertEqual(len(list((sc_dir / "05_缩略图").iterdir())), 3)

            manifest_path = sc_dir / "selection_manifest.json"
            html_path = sc_dir / "selection_report.html"
            csv_path = sc_dir / "selection_list.csv"
            readme_path = sc_dir / "README.txt"
            for f in (manifest_path, html_path, csv_path, readme_path):
                self.assertTrue(f.is_file(), f"Missing deliverable file: {f}")

            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(len(manifest["entries"]), 3)
            for entry in manifest["entries"]:
                self.assertEqual(entry["file_hash"], orig_hashes[entry["original_path"]])
                self.assertTrue((sc_dir / entry["exported_rel_path"]).is_file())
                self.assertTrue((sc_dir / entry["thumbnail_rel_path"]).is_file())

            # Verify 100% offline HTML (zero external http:// or https:// links)
            html_text = html_path.read_text(encoding="utf-8")
            self.assertNotIn("http://", html_text.lower(), "HTML report must be 100% offline (found http://)")
            self.assertNotIn("https://", html_text.lower(), "HTML report must be 100% offline (found https://)")
            self.assertIn("05_", html_text)

            # Verify CSV row count matches entries
            with csv_path.open("r", encoding="utf-8-sig", newline="") as cf:
                rows = list(csv.reader(cf))
            self.assertEqual(len(rows), 1 + len(manifest["entries"]))

            # ---- Mode 3: standard_mp4 ----
            r_mp4 = self.client.post(
                f"/api/projects/{proj.id}/selection/export-package?sync=true",
                json={
                    "output_dir": str(export_root),
                    "package_name": "Pkg_StandardMp4",
                    "copy_mode": "standard_mp4",
                    "order_mode": "capture_time",
                    "include_maybe": True,
                    "include_photos": True,
                    "export_retained_audio": True,
                },
            )
            self.assertEqual(r_mp4.status_code, 200, r_mp4.text)
            mp4_dir = Path(r_mp4.json()["package_dir"])
            keep_mp4s = list((mp4_dir / "01_精选视频").glob("*.mp4"))
            self.assertEqual(len(keep_mp4s), 1)
            probe = ffprobe_json(keep_mp4s[0])
            codecs = {s.get("codec_type"): s.get("codec_name") for s in probe.get("streams", [])}
            self.assertEqual(codecs.get("video"), "h264")
            self.assertEqual(codecs.get("audio"), "aac")

        # Verify original source files are 100% untouched
        for p_str, expected_hash in orig_hashes.items():
            self.assertEqual(sha256_file(p_str), expected_hash)

    def test_use_case_e_numbering_jianying_success_and_fault_injected_fallback(self) -> None:
        """Use Case E: Stable numbering + Jianying success path + fault-injected adapter failure fallback."""
        with isolated_project("QA_UseCase_E") as (proj, _pdir, _extras):
            keep_vid_id, keep_photo_id, maybe_vid_id = self._setup_curated_project(proj)
            export_root = self.tmp / "exports_e"
            jy_root = self.tmp / "fake_jianying_drafts"
            export_root.mkdir(exist_ok=True)
            jy_root.mkdir(exist_ok=True)

            # 1. Chronological numbering + Jianying draft success path (into isolated jy_root!)
            r_ok = self.client.post(
                f"/api/projects/{proj.id}/selection/export-package?sync=true",
                json={
                    "output_dir": str(export_root),
                    "package_name": "Pkg_E_JianyingOK",
                    "copy_mode": "stream_copy",
                    "order_mode": "capture_time",
                    "include_maybe": True,
                    "include_photos": True,
                    "also_export_jianying_draft": True,
                    "jianying_draft_name": "QA_Test_JY_Draft",
                    "jianying_draft_root_dir": str(jy_root),
                    "register_in_jianying": False,
                },
            )
            self.assertEqual(r_ok.status_code, 200, r_ok.text)
            ok_data = r_ok.json()
            self.assertTrue(ok_data["ok"])
            pkg_ok_dir = Path(ok_data["package_dir"])
            manifest_ok = json.loads((pkg_ok_dir / "selection_manifest.json").read_text(encoding="utf-8"))

            # Verify stable chronological 001_YYYYMMDD_... numbering (08:00 video -> 12:00 photo -> 14:00 talk)
            rel_paths = [e["exported_rel_path"] for e in manifest_ok["entries"]]
            self.assertTrue(Path(rel_paths[0]).name.startswith("001_20261206_"))
            self.assertTrue(Path(rel_paths[1]).name.startswith("002_20261206_"))
            self.assertTrue(Path(rel_paths[2]).name.startswith("003_20261206_"))
            self.assertEqual(manifest_ok["entries"][0]["segment_id"], keep_vid_id)
            self.assertEqual(manifest_ok["entries"][1]["segment_id"], keep_photo_id)
            self.assertEqual(manifest_ok["entries"][2]["segment_id"], maybe_vid_id)

            # Verify Jianying handoff succeeded cleanly
            handoff_ok = ok_data["jianying_handoff"]
            self.assertIsNotNone(handoff_ok)
            self.assertTrue(handoff_ok["ok"], f"Expected Jianying draft handoff to succeed, got: {handoff_ok}")
            draft_dir = Path(handoff_ok["draft_path"])
            self.assertTrue(draft_dir.is_dir())
            self.assertTrue((draft_dir / "draft_content.json").is_file())

            # 2. Fault-injected Jianying adapter failure -> universal Selection Package STILL succeeds cleanly!
            with mock.patch(
                "services.jianying_export.export_to_jianying_draft",
                side_effect=RuntimeError("SIMULATED_JIANYING_SCHEMA_INCOMPATIBLE"),
            ):
                r_fail_jy = self.client.post(
                    f"/api/projects/{proj.id}/selection/export-package?sync=true",
                    json={
                        "output_dir": str(export_root),
                        "package_name": "Pkg_E_JianyingFault",
                        "copy_mode": "stream_copy",
                        "order_mode": "custom",
                        "include_maybe": True,
                        "include_photos": True,
                        "also_export_jianying_draft": True,
                        "jianying_draft_name": "QA_Test_JY_Fail",
                        "jianying_draft_root_dir": str(jy_root),
                        "register_in_jianying": False,
                    },
                )
            self.assertEqual(r_fail_jy.status_code, 200, r_fail_jy.text)
            fail_data = r_fail_jy.json()
            self.assertTrue(fail_data["ok"], "Universal Selection Package MUST succeed even when Jianying adapter fails!")
            self.assertFalse(fail_data["jianying_handoff"]["ok"])
            self.assertIn("SIMULATED_JIANYING_SCHEMA_INCOMPATIBLE", fail_data["jianying_handoff"]["error"])

            # Verify universal deliverables are 100% intact despite Jianying failure
            fault_dir = Path(fail_data["package_dir"])
            self.assertTrue((fault_dir / "selection_manifest.json").is_file())
            self.assertTrue((fault_dir / "selection_report.html").is_file())
            self.assertTrue((fault_dir / "selection_list.csv").is_file())
            self.assertTrue((fault_dir / "README.txt").is_file())
            self.assertEqual(len(list((fault_dir / "01_精选视频").iterdir())), 1)


if __name__ == "__main__":
    unittest.main()
