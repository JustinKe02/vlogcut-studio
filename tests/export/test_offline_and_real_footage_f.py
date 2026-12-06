"""
QA Acceptance Tests for Use Case F (Strict Socket-Blocked Airplane Mode)
and Read-Only Real Footage End-to-End Acceptance:
  1. Strict Socket-Blocked Airplane-Mode Test:
     - Patches `socket.socket.connect` & `socket.create_connection` to raise
       `RuntimeError("OFFLINE_VIOLATION: ...")` on ANY non-loopback address.
     - Enables `set_strict_offline_mode(True)` (restoring original setting in `finally:`).
     - Runs full pipeline: import -> probe -> scene detect -> keyframes -> quality metrics ->
       offline Chinese-CLIP tagging & hybrid search -> duplicate detection -> 5-dim highlight
       scoring -> natural-language Agent intent -> ProjectCommand + UNDO -> EditPlan ->
       Selection Package export. Asserts ZERO external network attempts!
  2. Read-Only Real Footage Acceptance Test:
     - Uses real footage under `F:\\vlogcut-studio\\projects\\proj_20261206_110854_ca2ea0\\media\\`
       (picking the smallest real `.mp4`, e.g. `Stable_VID_20261128_170202_155600.mp4`).
     - Verifies original SHA-256 hash, byte size, and mtime BEFORE and AFTER.
     - Imports read-only into an isolated temp project (deleted in `finally:`), runs full
       `/inspection/run?sync=true`, marks KEEP, exports `stream_copy` Selection Package to
       tempdir, validates manifest + offline HTML + output MP4 via `ffprobe`, and proves
       the real footage file is 100% UNCHANGED!
"""
from __future__ import annotations

import json
import socket
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, List
from unittest import mock

from fastapi.testclient import TestClient

from tests.helpers import (
    REAL_FOOTAGE_DIR,
    add_local_asset_to_project,
    ensure_backend_on_path,
    ffprobe_json,
    generate_multi_scene_video,
    generate_photo_png,
    isolated_project,
    sha256_file,
)

ensure_backend_on_path()

import main as backend_main  # noqa: E402
from services.svip_ai import (  # noqa: E402
    download_offline_model,
    get_strict_offline_mode,
    set_strict_offline_mode,
)

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", ""}


def _extract_host(address: Any) -> str:
    if isinstance(address, tuple) and address:
        return str(address[0]).strip().lower()
    if isinstance(address, str):
        return address.strip().lower()
    return str(address)


@contextmanager
def strict_socket_airplane_mode() -> Iterator[List[str]]:
    """
    Block ALL non-loopback TCP/UDP socket connections while preserving loopback
    so FastAPI TestClient / local IPC works cleanly.
    """
    violations: List[str] = []
    orig_connect = socket.socket.connect
    orig_create_conn = socket.create_connection

    def _guarded_connect(self, address):
        host = _extract_host(address)
        if host not in _LOOPBACK_HOSTS:
            msg = f"OFFLINE_VIOLATION: socket.connect({address!r})"
            violations.append(msg)
            raise RuntimeError(msg)
        return orig_connect(self, address)

    def _guarded_create_connection(address, *args, **kwargs):
        host = _extract_host(address)
        if host not in _LOOPBACK_HOSTS:
            msg = f"OFFLINE_VIOLATION: socket.create_connection({address!r})"
            violations.append(msg)
            raise RuntimeError(msg)
        return orig_create_conn(address, *args, **kwargs)

    with mock.patch.object(socket.socket, "connect", _guarded_connect), mock.patch.object(
        socket, "create_connection", _guarded_create_connection
    ):
        yield violations


class TestOfflineAndRealFootageAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_off_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.client = TestClient(backend_main.app)

        cls.multi_mp4 = generate_multi_scene_video(cls.tmp / "offline_multi_scene.mp4")
        cls.photo_a = generate_photo_png(cls.tmp / "offline_beach_a.png", kind="beach")
        cls.photo_b = generate_photo_png(cls.tmp / "offline_beach_b.png", kind="duplicate_b")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def test_use_case_f_strict_socket_blocked_airplane_mode_full_pipeline(self) -> None:
        """Use Case F: Entire inspection -> search -> agent -> commands -> EditPlan -> export under socket block."""
        prev_strict = get_strict_offline_mode()
        try:
            set_strict_offline_mode(True)
            with strict_socket_airplane_mode() as violations:
                # Sanity check: verify the socket guard itself blocks external hosts!
                with self.assertRaises(RuntimeError) as ctx:
                    socket.create_connection(("example.com", 443), timeout=1)
                self.assertIn("OFFLINE_VIOLATION", str(ctx.exception))
                violations.clear()

                # Verify strict offline lock blocks model downloads cleanly
                with self.assertRaises(RuntimeError):
                    download_offline_model("cn_clip")

                # Verify offline status endpoint works offline and reports strict_offline=True
                st_resp = self.client.get("/api/models/offline-status")
                self.assertEqual(st_resp.status_code, 200)
                self.assertTrue(st_resp.json()["strict_offline"])

                with isolated_project("QA_UseCase_F_Airplane") as (proj, _pdir, _extras):
                    add_local_asset_to_project(proj, self.multi_mp4, creation_time="2026-12-06T09:00:00", extract_audio_wav=True)
                    add_local_asset_to_project(proj, self.photo_a, creation_time="2026-12-06T09:10:00")
                    add_local_asset_to_project(proj, self.photo_b, creation_time="2026-12-06T09:10:15")

                    # 1. Full inspection pipeline (probe + scene detect + keyframes + quality + offline CLIP + duplicates + 5-dim scoring)
                    r_insp = self.client.post(
                        f"/api/projects/{proj.id}/inspection/run?sync=true",
                        json={"vlog_mode": "travel"},
                    )
                    self.assertEqual(r_insp.status_code, 200, r_insp.text)
                    insp_data = r_insp.json()
                    self.assertTrue(insp_data["ok"])
                    self.assertGreaterEqual(insp_data["total_segments"], 5)
                    self.assertGreaterEqual(insp_data["duplicate_groups"], 1)

                    segs = self.client.get(f"/api/projects/{proj.id}/inspection/segments").json()["segments"]
                    first_seg = segs[0]

                    # 2. Hybrid semantic search offline
                    r_search = self.client.post(
                        f"/api/projects/{proj.id}/inspection/search",
                        json={"query": "海边风景", "top_k": 8},
                    )
                    self.assertEqual(r_search.status_code, 200, r_search.text)
                    self.assertGreaterEqual(len(r_search.json()["hits"]), 1)

                    # 3. Natural-language Agent intent offline (preview + auto_confirm)
                    r_intent_prev = self.client.post(
                        f"/api/projects/{proj.id}/agent/parse-intent",
                        json={"instruction": "把最好的两个海边镜头放到精选素材包前面", "auto_confirm": False},
                    )
                    self.assertEqual(r_intent_prev.status_code, 200, r_intent_prev.text)
                    self.assertFalse(r_intent_prev.json()["executed"])

                    r_intent_exec = self.client.post(
                        f"/api/projects/{proj.id}/agent/parse-intent",
                        json={"instruction": "把最好的两个海边镜头放到精选素材包前面", "auto_confirm": True},
                    )
                    self.assertEqual(r_intent_exec.status_code, 200, r_intent_exec.text)
                    self.assertTrue(r_intent_exec.json()["executed"])

                    # 4. Unified ProjectCommand + UNDO offline
                    r_cmd = self.client.post(
                        f"/api/projects/{proj.id}/commands",
                        json={
                            "type": "SET_SEGMENT_STATUS",
                            "payload": {"segment_ids": [first_seg["segment_id"]], "review_status": "KEEP"},
                        },
                    )
                    self.assertEqual(r_cmd.status_code, 200, r_cmd.text)
                    r_undo = self.client.post(
                        f"/api/projects/{proj.id}/commands",
                        json={"type": "UNDO", "payload": {}},
                    )
                    self.assertEqual(r_undo.status_code, 200, r_undo.text)
                    # Re-mark KEEP for export
                    self.client.post(
                        f"/api/projects/{proj.id}/commands",
                        json={
                            "type": "SET_SEGMENT_STATUS",
                            "payload": {"segment_ids": [first_seg["segment_id"]], "review_status": "KEEP"},
                        },
                    )

                    # 5. Declarative EditPlan offline
                    r_plan = self.client.post(
                        f"/api/projects/{proj.id}/planning/edit-plan",
                        json={"vlog_mode": "travel", "target_duration_sec": 20.0},
                    )
                    self.assertEqual(r_plan.status_code, 200, r_plan.text)
                    self.assertGreaterEqual(len(r_plan.json()["edit_plan"]["clips"]), 1)

                    # 6. Universal Selection Package export offline
                    out_dir = self.tmp / "offline_export"
                    r_exp = self.client.post(
                        f"/api/projects/{proj.id}/selection/export-package?sync=true",
                        json={
                            "output_dir": str(out_dir),
                            "package_name": "Offline_Airplane_Pkg",
                            "copy_mode": "stream_copy",
                            "include_maybe": True,
                            "include_photos": True,
                        },
                    )
                    self.assertEqual(r_exp.status_code, 200, r_exp.text)
                    exp_data = r_exp.json()
                    self.assertTrue(exp_data["ok"])
                    pkg_dir = Path(exp_data["package_dir"])
                    html_txt = (pkg_dir / "selection_report.html").read_text(encoding="utf-8")
                    self.assertNotIn("http://", html_txt.lower())
                    self.assertNotIn("https://", html_txt.lower())

                # FINAL AIRPLANE-MODE ASSERTION: ZERO external network attempts!
                self.assertEqual(violations, [], f"External network attempts detected in offline mode: {violations}")
        finally:
            set_strict_offline_mode(prev_strict)

    def test_real_footage_read_only_end_to_end_acceptance(self) -> None:
        """Read-only acceptance test on real Vlog footage under proj_20261206_110854_ca2ea0/media/."""
        if not REAL_FOOTAGE_DIR.is_dir():
            self.skipTest(f"Real footage dir not found: {REAL_FOOTAGE_DIR}")

        mp4s = sorted(
            [p for p in REAL_FOOTAGE_DIR.iterdir() if p.is_file() and p.suffix.lower() == ".mp4"],
            key=lambda p: p.stat().st_size,
        )
        # Pick the smallest valid ffprobe-readable real MP4 (skips incomplete/corrupt temp files)
        real_file = None
        for cand in mp4s:
            try:
                probe_info = ffprobe_json(cand)
                if any(s.get("codec_type") == "video" for s in probe_info.get("streams") or []):
                    real_file = cand
                    break
            except Exception:
                continue
        if real_file is None:
            self.skipTest(f"No valid readable .mp4 files under {REAL_FOOTAGE_DIR}")

        from media.probe import compute_file_hash

        stat_before = real_file.stat()
        hash_before = sha256_file(real_file)
        expected_manifest_hash = compute_file_hash(real_file)

        try:
            with isolated_project("QA_RealFootage_ReadOnly") as (proj, _pdir, _extras):
                asset = add_local_asset_to_project(proj, real_file, extract_audio_wav=True, add_v1_clip=True)

                r_insp = self.client.post(
                    f"/api/projects/{proj.id}/inspection/run?sync=true",
                    json={"vlog_mode": "daily"},
                )
                self.assertEqual(r_insp.status_code, 200, r_insp.text)
                insp = r_insp.json()
                self.assertTrue(insp["ok"])
                self.assertGreaterEqual(insp["total_segments"], 1)

                segs = self.client.get(
                    f"/api/projects/{proj.id}/inspection/segments",
                    params={"sort_by": "overall_score", "sort_desc": "true"},
                ).json()["segments"]
                self.assertGreaterEqual(len(segs), 1)

                top_seg = segs[0]
                self.assertEqual(top_seg["analysis_status"], "done")
                self.assertGreaterEqual(len(top_seg["keyframe_paths"]), 1)
                self.assertTrue(Path(top_seg["keyframe_paths"][0]).is_file())
                self.assertTrue(top_seg["summary"])
                self.assertGreaterEqual(len(top_seg["tags"]), 1)
                self.assertGreater(top_seg["score"]["overall"], 0.0)
                self.assertLessEqual(top_seg["score"]["overall"], 96.5)

                # Mark top segment KEEP via ProjectCommand API
                r_keep = self.client.post(
                    f"/api/projects/{proj.id}/commands",
                    json={
                        "type": "SET_SEGMENT_STATUS",
                        "payload": {"segment_ids": [top_seg["segment_id"]], "review_status": "KEEP", "is_favorite": True},
                    },
                )
                self.assertEqual(r_keep.status_code, 200, r_keep.text)

                # Export stream_copy Selection Package to tempdir
                exp_root = self.tmp / "real_footage_pkg"
                r_exp = self.client.post(
                    f"/api/projects/{proj.id}/selection/export-package?sync=true",
                    json={
                        "output_dir": str(exp_root),
                        "package_name": "RealFootage_Selection",
                        "copy_mode": "stream_copy",
                        "include_maybe": False,
                        "export_retained_audio": True,
                    },
                )
                self.assertEqual(r_exp.status_code, 200, r_exp.text)
                exp_data = r_exp.json()
                self.assertTrue(exp_data["ok"])
                pkg_dir = Path(exp_data["package_dir"])

                manifest = json.loads((pkg_dir / "selection_manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(len(manifest["entries"]), 1)
                entry = manifest["entries"][0]
                self.assertEqual(entry["file_hash"], expected_manifest_hash)

                html_txt = (pkg_dir / "selection_report.html").read_text(encoding="utf-8")
                self.assertNotIn("http://", html_txt.lower())
                self.assertNotIn("https://", html_txt.lower())

                out_vid = pkg_dir / entry["exported_rel_path"]
                self.assertTrue(out_vid.is_file())
                probe_out = ffprobe_json(out_vid)
                v_streams = [s for s in probe_out.get("streams", []) if s.get("codec_type") == "video"]
                self.assertGreaterEqual(len(v_streams), 1)
                out_dur = float((probe_out.get("format") or {}).get("duration") or 0.0)
                self.assertGreater(out_dur, 0.2)

                print(
                    f"\n[REAL_FOOTAGE_METRICS] file={real_file.name} size_mb={stat_before.st_size / (1024*1024):.2f} "
                    f"res={asset.width}x{asset.height} dur={asset.duration:.2f}s segments={len(segs)} "
                    f"keyframes={sum(len(s['keyframe_paths']) for s in segs)} model={top_seg['model_version']} "
                    f"top_scene={top_seg['scene_type']} top_tags={top_seg['tags']} top_score={top_seg['score']['overall']:.1f} "
                    f"exported_dur={out_dur:.2f}s exported_codec={v_streams[0].get('codec_name')}"
                )
        finally:
            # Verify original real file is 100% UNCHANGED (full SHA-256 hash, size, mtime_ns)
            stat_after = real_file.stat()
            hash_after = sha256_file(real_file)
            self.assertEqual(hash_after, hash_before, "CRITICAL: Real footage SHA-256 hash changed!")
            self.assertEqual(stat_after.st_size, stat_before.st_size, "CRITICAL: Real footage file size changed!")
            self.assertEqual(stat_after.st_mtime_ns, stat_before.st_mtime_ns, "CRITICAL: Real footage mtime changed!")


if __name__ == "__main__":
    unittest.main()
