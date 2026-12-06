"""
Tests for Auto Rough-Cut Planning (`backend/planning/`), Unified ProjectCommand API
(`POST /api/projects/{pid}/commands`), Local Offline Natural-Language Agent (`backend/agent/`),
Tool Registry Safety Guardrails, MCP Server Tool Registration, and CLI Subcommands.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from fastapi.testclient import TestClient

from tests.helpers import (
    REPO_ROOT,
    add_local_asset_to_project,
    ensure_backend_on_path,
    generate_photo_png,
    generate_talking_head_video,
    isolated_project,
)

ensure_backend_on_path()

import main as backend_main  # noqa: E402
import mcp_server  # noqa: E402
from agent.tool_registry import (  # noqa: E402
    FORBIDDEN_AGENT_CAPABILITIES,
    dispatch_agent_tool,
    get_agent_tool_registry,
)
from inspection_schemas import (  # noqa: E402
    DuplicateGroup,
    EditPlan,
    HighlightScoreBreakdown,
    PlannedClipEntry,
    QualityMetrics,
    SceneSegment,
    sec_to_us,
)
from media.segment_store import SegmentStore  # noqa: E402
from planning.edit_plan_schema import split_validation_issues, validate_edit_plan  # noqa: E402
from services.storage import load_project  # noqa: E402


class TestPlanningCommandsAndAgent(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_plan_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.client = TestClient(backend_main.app)

        cls.talk_mp4 = generate_talking_head_video(cls.tmp / "talk_clip.mp4", duration=6.0)
        cls.beach_png = generate_photo_png(cls.tmp / "beach_1.png", kind="beach")
        cls.food_png = generate_photo_png(cls.tmp / "food_1.png", kind="food")
        cls.forest_png = generate_photo_png(cls.tmp / "forest_1.png", kind="forest")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def _seed_rich_inspection_project(self, proj):
        """Populate a rich multi-scene inspection database with known tags, scores, duplicates, and defects."""
        today = datetime.now().strftime("%Y-%m-%d")
        a_talk = add_local_asset_to_project(proj, self.talk_mp4, creation_time=f"{today}T09:00:00")
        a_beach = add_local_asset_to_project(proj, self.beach_png, creation_time=f"{today}T10:00:00")
        a_food = add_local_asset_to_project(proj, self.food_png, creation_time=f"{today}T12:30:00")
        a_forest = add_local_asset_to_project(proj, self.forest_png, creation_time=f"{today}T15:00:00")

        store = SegmentStore(proj.id)
        segs = [
            SceneSegment(
                segment_id="seg_beach_best",
                project_id=proj.id,
                asset_id=a_beach.id,
                asset_name=a_beach.name,
                media_type="image",
                capture_time=f"{today}T10:00:00",
                source_start_us=0,
                source_end_us=sec_to_us(4.0),
                source_start=0.0,
                source_end=4.0,
                scene_type="海边",
                subjects=["自然景物"],
                actions=["静止观赏"],
                shot_scale="wide",
                summary="推测为海边自然风景远景",
                tags=["海边", "自然景物", "日落"],
                review_status="KEEP",
                is_favorite=True,
                duplicate_group_id="dup_beach",
                is_duplicate_recommended=True,
                quality=QualityMetrics(blur_score=90.0, exposure_score=88.0, stability_score=95.0, issues=[]),
                score=HighlightScoreBreakdown(overall=91.0, quality=90.0, content=89.0, visual=92.0, audio=75.0, editing_fit=88.0, suggested_role="opener", reasons=["海边风景画面清晰"]),
                analysis_status="done",
            ),
            SceneSegment(
                segment_id="seg_beach_dup_nonrec",
                project_id=proj.id,
                asset_id=a_beach.id,
                asset_name="beach_dup.png",
                media_type="image",
                capture_time=f"{today}T10:00:10",
                source_start_us=0,
                source_end_us=sec_to_us(4.0),
                source_start=0.0,
                source_end=4.0,
                scene_type="海边",
                subjects=["自然景物"],
                actions=["静止观赏"],
                shot_scale="wide",
                summary="推测为海边自然风景远景（连拍重复）",
                tags=["海边", "自然景物"],
                review_status="UNREVIEWED",
                duplicate_group_id="dup_beach",
                is_duplicate_recommended=False,
                quality=QualityMetrics(blur_score=78.0, exposure_score=82.0, stability_score=90.0, issues=[]),
                score=HighlightScoreBreakdown(overall=79.0, quality=78.0, content=80.0, visual=81.0, audio=70.0, editing_fit=70.0, reasons=["重复连拍备选"]),
                analysis_status="done",
            ),
            SceneSegment(
                segment_id="seg_beach_blurry",
                project_id=proj.id,
                asset_id=a_beach.id,
                asset_name="beach_blur.png",
                media_type="image",
                capture_time=f"{today}T10:05:00",
                source_start_us=0,
                source_end_us=sec_to_us(4.0),
                source_start=0.0,
                source_end=4.0,
                scene_type="海边",
                subjects=["自然景物"],
                actions=["行走"],
                shot_scale="medium",
                summary="推测为海边中景画面（偏模糊）",
                tags=["海边", "沙滩"],
                review_status="UNREVIEWED",
                quality=QualityMetrics(blur_score=32.0, exposure_score=76.0, stability_score=70.0, issues=["blur"]),
                score=HighlightScoreBreakdown(overall=62.0, quality=35.0, content=76.0, visual=60.0, audio=65.0, editing_fit=72.0, reasons=["检测到轻度模糊"]),
                analysis_status="done",
            ),
            SceneSegment(
                segment_id="seg_food_clean",
                project_id=proj.id,
                asset_id=a_food.id,
                asset_name=a_food.name,
                media_type="image",
                capture_time=f"{today}T12:30:00",
                source_start_us=0,
                source_end_us=sec_to_us(4.0),
                source_start=0.0,
                source_end=4.0,
                scene_type="餐厅",
                subjects=["食物"],
                actions=["吃饭"],
                shot_scale="close_up",
                summary="推测为餐厅美食特写画面",
                tags=["餐厅", "食物", "吃饭", "美食"],
                review_status="UNREVIEWED",
                quality=QualityMetrics(blur_score=88.0, exposure_score=86.0, stability_score=95.0, issues=[]),
                score=HighlightScoreBreakdown(overall=85.5, quality=87.0, content=86.0, visual=88.0, audio=68.0, editing_fit=84.0, suggested_role="broll", reasons=["贴合美食主题"]),
                analysis_status="done",
            ),
            SceneSegment(
                segment_id="seg_people_talk",
                project_id=proj.id,
                asset_id=a_talk.id,
                asset_name=a_talk.name,
                media_type="video",
                capture_time=f"{today}T09:00:00",
                source_start_us=0,
                source_end_us=sec_to_us(5.8),
                source_start=0.0,
                source_end=5.8,
                scene_type="室内",
                subjects=["人物"],
                actions=["交谈", "互动"],
                shot_scale="medium",
                summary="推测为室内中景人物互动交谈画面",
                tags=["室内", "人物", "互动", "交谈"],
                has_speech=True,
                transcript_snippet="大家好今天我们去海边玩并吃顿大餐",
                review_status="UNREVIEWED",
                quality=QualityMetrics(blur_score=86.0, exposure_score=84.0, stability_score=89.0, issues=[]),
                score=HighlightScoreBreakdown(overall=86.5, quality=86.0, content=88.0, visual=82.0, audio=88.0, editing_fit=84.0, suggested_role="body", reasons=["含清晰口播与人物互动"]),
                analysis_status="done",
            ),
            SceneSegment(
                segment_id="seg_rejected_forest",
                project_id=proj.id,
                asset_id=a_forest.id,
                asset_name=a_forest.name,
                media_type="image",
                capture_time=f"{today}T15:00:00",
                source_start_us=0,
                source_end_us=sec_to_us(4.0),
                source_start=0.0,
                source_end=4.0,
                scene_type="山林",
                subjects=["自然景物"],
                actions=["静止观赏"],
                shot_scale="wide",
                summary="推测为山林远景（已被用户排除）",
                tags=["山林", "风景"],
                review_status="REJECT",
                quality=QualityMetrics(blur_score=92.0, exposure_score=90.0, stability_score=95.0, issues=[]),
                score=HighlightScoreBreakdown(overall=94.0, quality=92.0, content=90.0, visual=93.0, audio=75.0, editing_fit=88.0, suggested_role="ending", reasons=["用户已标记排除"]),
                analysis_status="done",
            ),
        ]
        store.upsert_segments(segs)
        store.replace_duplicate_groups([
            DuplicateGroup(
                duplicate_group_id="dup_beach",
                project_id=proj.id,
                segment_ids=["seg_beach_best", "seg_beach_dup_nonrec"],
                similarity=0.92,
                phash_similarity=0.94,
                embedding_similarity=0.91,
                recommended_keep_segment="seg_beach_best",
                reason="画面指纹与语义高度相似，推荐保留清晰度更高的版本",
            )
        ])
        return store

    def test_edit_plan_six_modes_validation_reject_exclusion_and_zero_ffmpeg(self) -> None:
        with isolated_project("QA_EditPlan") as (proj, _pdir, _extras):
            store = self._seed_rich_inspection_project(proj)
            fresh_proj = load_project(proj.id)
            segs = store.list_segments()

            for mode in ("daily", "travel", "walk", "talking_head", "food", "mixed"):
                resp = self.client.post(
                    f"/api/projects/{proj.id}/planning/edit-plan",
                    json={"vlog_mode": mode, "target_duration_sec": 30.0, "include_maybe": False},
                )
                self.assertEqual(resp.status_code, 200, f"Mode {mode} failed: {resp.text}")
                plan_dict = resp.json()["edit_plan"]
                plan_json = json.dumps(plan_dict, ensure_ascii=False).lower()

                # Zero FFmpeg commands anywhere in declarative EditPlan!
                self.assertNotIn("ffmpeg", plan_json)
                self.assertNotIn("-filter_complex", plan_json)
                self.assertNotIn("-c:v", plan_json)

                plan = EditPlan.model_validate(plan_dict)
                self.assertGreaterEqual(len(plan.clips), 2)
                issues = validate_edit_plan(plan, fresh_proj, segments=segs)
                errors, _ = split_validation_issues(issues)
                self.assertEqual(errors, [], f"Mode {mode} EditPlan validation errors: {errors}")

                selected_ids = set(plan.selected_segments)
                # Strict REJECT exclusion
                self.assertNotIn("seg_rejected_forest", selected_ids)
                # KEEP priority
                self.assertIn("seg_beach_best", selected_ids)
                # Duplicate suppression: non-recommended duplicate excluded when recommended is kept
                self.assertNotIn("seg_beach_dup_nonrec", selected_ids)

            # Explicitly verify validate_edit_plan catches a manually injected REJECT segment as [ERROR]
            bad_plan = EditPlan(
                plan_id="plan_bad",
                project_id=proj.id,
                vlog_mode="mixed",
                clips=[
                    PlannedClipEntry(
                        order=0,
                        segment_id="seg_rejected_forest",
                        asset_id=segs[-1].asset_id,
                        asset_name="forest.png",
                        track="V1",
                        source_start_us=0,
                        source_end_us=sec_to_us(4.0),
                        source_start=0.0,
                        source_end=4.0,
                        timeline_start=0.0,
                        timeline_end=4.0,
                    )
                ],
            )
            bad_errors, _ = split_validation_issues(validate_edit_plan(bad_plan, fresh_proj, segments=segs))
            self.assertTrue(any("REJECT" in e for e in bad_errors), f"Expected REJECT error, got {bad_errors}")

    def test_unified_project_commands_all_six_types_optimistic_lock_dry_run_and_multi_undo(self) -> None:
        with isolated_project("QA_Commands") as (proj, _pdir, _extras):
            store = self._seed_rich_inspection_project(proj)
            rev0 = load_project(proj.id).revision

            # 1. Optimistic lock mismatch -> HTTP 409 Conflict
            r_409 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev0 + 99,
                    "type": "SET_SEGMENT_STATUS",
                    "payload": {"segment_ids": ["seg_food_clean"], "review_status": "KEEP"},
                },
            )
            self.assertEqual(r_409.status_code, 409)
            self.assertEqual(r_409.json()["detail"]["error"], "revision_conflict")

            # 2. dry_run=True -> zero mutation, revision unchanged
            r_dry = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev0,
                    "type": "SET_SEGMENT_STATUS",
                    "payload": {"segment_ids": ["seg_food_clean"], "review_status": "KEEP"},
                    "dry_run": True,
                },
            )
            self.assertEqual(r_dry.status_code, 200, r_dry.text)
            dry_data = r_dry.json()
            self.assertTrue(dry_data["dry_run"])
            self.assertEqual(dry_data["previousRevision"], rev0)
            self.assertEqual(dry_data["newRevision"], rev0)
            self.assertEqual(store.get_segment("seg_food_clean").review_status, "UNREVIEWED")

            # 3. Cmd 1: SET_SEGMENT_STATUS
            r_s1 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev0,
                    "type": "SET_SEGMENT_STATUS",
                    "payload": {"segment_ids": ["seg_food_clean"], "review_status": "KEEP", "is_favorite": True},
                },
            )
            self.assertEqual(r_s1.status_code, 200, r_s1.text)
            rev1 = r_s1.json()["newRevision"]
            self.assertEqual(rev1, rev0 + 1)
            self.assertEqual(store.get_segment("seg_food_clean").review_status, "KEEP")

            # 4. Cmd 2: TRIM_SEGMENT
            r_s2 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev1,
                    "type": "TRIM_SEGMENT",
                    "payload": {"segment_id": "seg_people_talk", "trim_start": 0.5, "trim_end": 4.2},
                },
            )
            self.assertEqual(r_s2.status_code, 200, r_s2.text)
            rev2 = r_s2.json()["newRevision"]
            self.assertAlmostEqual(store.get_segment("seg_people_talk").trim_start, 0.5, places=2)
            self.assertAlmostEqual(store.get_segment("seg_people_talk").trim_end, 4.2, places=2)

            # 5. Cmd 3: CREATE_SELECTION
            r_s3 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev2,
                    "type": "CREATE_SELECTION",
                    "payload": {
                        "segment_ids": ["seg_food_clean", "seg_beach_best"],
                        "order_mode": "custom",
                        "promote_to_keep": True,
                    },
                },
            )
            self.assertEqual(r_s3.status_code, 200, r_s3.text)
            rev3 = r_s3.json()["newRevision"]
            self.assertEqual(store.get_segment("seg_food_clean").selection_order, 0)
            self.assertEqual(store.get_segment("seg_beach_best").selection_order, 1)

            # 6. Cmd 4: APPLY_EDIT_PLAN
            plan_dict = self.client.post(
                f"/api/projects/{proj.id}/planning/edit-plan",
                json={"vlog_mode": "travel", "target_duration_sec": 25.0},
            ).json()["edit_plan"]
            orig_seq_id = load_project(proj.id).active_sequence_id
            r_s4 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev3,
                    "type": "APPLY_EDIT_PLAN",
                    "payload": {"edit_plan": plan_dict, "create_new_sequence": True},
                },
            )
            self.assertEqual(r_s4.status_code, 200, r_s4.text)
            rev4 = r_s4.json()["newRevision"]
            proj_after_plan = load_project(proj.id)
            self.assertNotEqual(proj_after_plan.active_sequence_id, orig_seq_id)
            v1_clips = [c for c in proj_after_plan.clips if c.track == "V1"]
            self.assertGreaterEqual(len(v1_clips), 2)
            first_clip_id = v1_clips[0].id
            second_clip_id = v1_clips[1].id

            # 7. Cmd 5: MOVE_CLIP (move first V1 clip to index 1)
            r_s5 = self.client.post(
                f"/api/projects/{proj.id}/commands",
                json={
                    "expectedRevision": rev4,
                    "type": "MOVE_CLIP",
                    "payload": {"clip_id": first_clip_id, "to_index": 1},
                },
            )
            self.assertEqual(r_s5.status_code, 200, r_s5.text)
            rev5 = r_s5.json()["newRevision"]
            v1_moved = [c.id for c in load_project(proj.id).clips if c.track == "V1"]
            self.assertEqual(v1_moved[0], second_clip_id)
            self.assertEqual(v1_moved[1], first_clip_id)

            # 8. Multi-step UNDO (Cmd 6): unwind MOVE_CLIP -> APPLY_EDIT_PLAN -> CREATE_SELECTION -> TRIM_SEGMENT -> SET_SEGMENT_STATUS
            # Undo MOVE_CLIP
            r_u1 = self.client.post(f"/api/projects/{proj.id}/commands", json={"expectedRevision": rev5, "type": "UNDO", "payload": {}})
            self.assertEqual(r_u1.status_code, 200, r_u1.text)
            rev_u1 = r_u1.json()["newRevision"]
            v1_restored = [c.id for c in load_project(proj.id).clips if c.track == "V1"]
            self.assertEqual(v1_restored[0], first_clip_id)

            # Undo APPLY_EDIT_PLAN -> restores original active_sequence_id
            r_u2 = self.client.post(f"/api/projects/{proj.id}/commands", json={"expectedRevision": rev_u1, "type": "UNDO", "payload": {}})
            self.assertEqual(r_u2.status_code, 200, r_u2.text)
            rev_u2 = r_u2.json()["newRevision"]
            self.assertEqual(load_project(proj.id).active_sequence_id, orig_seq_id)

            # Undo CREATE_SELECTION
            r_u3 = self.client.post(f"/api/projects/{proj.id}/commands", json={"expectedRevision": rev_u2, "type": "UNDO", "payload": {}})
            self.assertEqual(r_u3.status_code, 200)
            rev_u3 = r_u3.json()["newRevision"]
            self.assertIsNone(store.get_segment("seg_food_clean").selection_order)

            # Undo TRIM_SEGMENT -> restores None trim
            r_u4 = self.client.post(f"/api/projects/{proj.id}/commands", json={"expectedRevision": rev_u3, "type": "UNDO", "payload": {}})
            self.assertEqual(r_u4.status_code, 200)
            rev_u4 = r_u4.json()["newRevision"]
            self.assertIsNone(store.get_segment("seg_people_talk").trim_start)

            # Undo SET_SEGMENT_STATUS -> restores UNREVIEWED
            r_u5 = self.client.post(f"/api/projects/{proj.id}/commands", json={"expectedRevision": rev_u4, "type": "UNDO", "payload": {}})
            self.assertEqual(r_u5.status_code, 200)
            self.assertEqual(store.get_segment("seg_food_clean").review_status, "UNREVIEWED")

            # Verify audit logs endpoint
            logs_resp = self.client.get(f"/api/projects/{proj.id}/commands/logs", params={"limit": 30})
            self.assertEqual(logs_resp.status_code, 200)
            logs = logs_resp.json()["logs"]
            self.assertGreaterEqual(len(logs), 10)

    def test_offline_natural_language_agent_section_8_4_examples(self) -> None:
        with isolated_project("QA_AgentIntent") as (proj, _pdir, _extras):
            store = self._seed_rich_inspection_project(proj)

            # Section 8.4 Example 1: multi-topic pick + blurry -> MAYBE
            instr1 = "把今天拍的海边、吃饭和人物互动镜头挑出来，模糊的先放到待定"
            r_prev = self.client.post(
                f"/api/projects/{proj.id}/agent/parse-intent",
                json={"instruction": instr1, "auto_confirm": False},
            )
            self.assertEqual(r_prev.status_code, 200, r_prev.text)
            prev_data = r_prev.json()
            self.assertTrue(prev_data["ok"])
            self.assertFalse(prev_data["executed"])
            self.assertTrue(prev_data["requires_confirmation"])
            self.assertGreaterEqual(len(prev_data["proposed_commands"]), 2)
            # Store must remain UNCHANGED when auto_confirm=False
            self.assertEqual(store.get_segment("seg_food_clean").review_status, "UNREVIEWED")
            self.assertEqual(store.get_segment("seg_beach_blurry").review_status, "UNREVIEWED")

            # Now execute with auto_confirm=True
            r_exec = self.client.post(
                f"/api/projects/{proj.id}/agent/parse-intent",
                json={"instruction": instr1, "auto_confirm": True},
            )
            self.assertEqual(r_exec.status_code, 200, r_exec.text)
            exec_data = r_exec.json()
            self.assertTrue(exec_data["executed"])
            self.assertEqual(store.get_segment("seg_food_clean").review_status, "KEEP")
            self.assertEqual(store.get_segment("seg_people_talk").review_status, "KEEP")
            self.assertEqual(store.get_segment("seg_beach_blurry").review_status, "MAYBE")

            # Section 8.4 Example 2: top 3 beach shots to front of selection package
            instr2 = "把最好的三个海边镜头放到精选素材包前面"
            r_top_prev = self.client.post(
                f"/api/projects/{proj.id}/agent/parse-intent",
                json={"instruction": instr2, "auto_confirm": False},
            )
            self.assertEqual(r_top_prev.status_code, 200, r_top_prev.text)
            self.assertEqual(r_top_prev.json()["intent"], "promote_top_to_selection")
            self.assertFalse(r_top_prev.json()["executed"])
            self.assertEqual(r_top_prev.json()["proposed_commands"][0]["type"], "CREATE_SELECTION")

            r_top_exec = self.client.post(
                f"/api/projects/{proj.id}/agent/parse-intent",
                json={"instruction": instr2, "auto_confirm": True},
            )
            self.assertEqual(r_top_exec.status_code, 200, r_top_exec.text)
            self.assertTrue(r_top_exec.json()["executed"])
            self.assertEqual(store.get_segment("seg_beach_best").selection_order, 0)

            # Duplicate non-recommended -> MAYBE (protects KEEP!)
            r_dedup = self.client.post(
                f"/api/projects/{proj.id}/agent/parse-intent",
                json={"instruction": "把重复镜头中非推荐项标记为待定", "auto_confirm": False},
            )
            self.assertEqual(r_dedup.status_code, 200, r_dedup.text)
            self.assertEqual(r_dedup.json()["intent"], "dedup_maybe")

    def test_tool_registry_guardrails_mcp_and_cli_registration(self) -> None:
        # 1. Tool registry safety guardrails
        reg = get_agent_tool_registry()
        for cap in (
            "direct_sqlite_write",
            "direct_source_media_edit",
            "arbitrary_shell_exec",
            "raw_ffmpeg_exec",
            "unconfirmed_file_delete",
        ):
            self.assertIn(cap, reg["forbidden_capabilities"])
            with self.assertRaises(PermissionError):
                dispatch_agent_tool("any_proj", cap, {})

        mutation_tools = [t for t in reg["tools"] if t.get("mutates_state")]
        self.assertGreaterEqual(len(mutation_tools), 6)
        for mt in mutation_tools:
            self.assertEqual(mt.get("routes_through"), "execute_project_command")

        # 2. MCP Server tool registration
        mcp_tool_names = {t["name"] for t in mcp_server.TOOLS}
        for expected_tool in (
            "list_inspection_segments",
            "search_inspection_segments",
            "get_duplicate_groups",
            "execute_project_command",
            "plan_rough_cut",
            "export_selection_package",
            "agent_parse_intent",
        ):
            self.assertIn(expected_tool, mcp_tool_names, f"Missing MCP tool: {expected_tool}")

        # 3. CLI subcommand registration via `--help`
        cli_path = REPO_ROOT / "vlogcut_cli.py"
        proc = subprocess.run(
            [sys.executable, str(cli_path), "--help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for subcmd in ("inspect-run", "segments", "search", "command", "plan", "export-package", "intent"):
            self.assertIn(subcmd, proc.stdout, f"Missing CLI subcommand: {subcmd}")


if __name__ == "__main__":
    unittest.main()
