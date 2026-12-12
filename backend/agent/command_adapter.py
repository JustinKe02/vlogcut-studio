"""
Unified ProjectCommand Executor (`backend/agent/command_adapter.py`, Section 8.3).

Every AI/UI/MCP/CLI state mutation routes through `execute_project_command`, enforcing:
  1. Strict schema & business-rule validation (`ValueError` -> HTTP 400).
  2. Optimistic locking via `expectedRevision` (`RevisionConflictError` -> HTTP 409).
  3. Non-mutating `dry_run=True` impact preview.
  4. Atomic execution under `services.storage._project_lock`.
  5. Persistent `command_logs` with exact reverse `before_snapshot` for `UNDO`.
  6. Instant `agent_sync` WebSocket broadcast via `task_manager`.
"""
from __future__ import annotations

import inspect
import json
import sqlite3
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from inspection_schemas import (
    EditPlan,
    ProjectCommandRequest,
    ProjectCommandResult,
    ReviewFeedbackRecord,
    SceneSegment,
    sec_to_us,
)
from services.export_settings import ASPECTS
from models import (
    AudioClipSettings,
    ColorSettings,
    ProjectState,
    TimelineClip,
    TimelineSequence,
    TransformSettings,
    TransitionSettings,
)
from planning.edit_plan_schema import split_validation_issues, validate_edit_plan
from planning.story_cut import source_captions
from planning.story_finish import clip_color, music_bed, official_lut_available
from services.storage import (
    _project_lock,
    clip_effective_duration,
    load_project,
    now_iso,
    project_dir,
    recompute_v1_timeline,
    save_project,
)
from services.tasks import task_manager

VALID_REVIEW_STATUSES = {"UNREVIEWED", "KEEP", "MAYBE", "REJECT"}
VALID_ORDER_MODES = {"custom", "capture_time", "score"}


class RevisionConflictError(RuntimeError):
    """Raised when `expectedRevision` does not match the project's current `revision` (HTTP 409)."""

    def __init__(self, expected: int, actual: int, message: Optional[str] = None) -> None:
        self.expected = int(expected)
        self.actual = int(actual)
        super().__init__(
            message
            or f"工程版本冲突：期望 revision={self.expected}，当前实际 revision={self.actual}，请刷新最新状态后重试。"
        )


# ---------------- Decoupled Store Adapter (SegmentStore + SQLite fallback) ---------------- #
class _FallbackCommandStore:
    """
    Lightweight project-local SQLite fallback used ONLY if `media.segment_store.SegmentStore`
    is unavailable or missing a specific helper method.
    """

    def __init__(self, project_id: str, db_path: Optional[Path] = None) -> None:
        self.project_id = project_id
        if db_path is not None:
            self.db_path = Path(db_path)
        else:
            insp_dir = project_dir(project_id) / "inspection"
            insp_dir.mkdir(parents=True, exist_ok=True)
            self.db_path = insp_dir / "inspection.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._ensure_tables()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        return conn

    def _ensure_tables(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS scene_segments (
                    segment_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    asset_id TEXT NOT NULL,
                    data_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS command_logs (
                    seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    command_id TEXT UNIQUE NOT NULL,
                    project_id TEXT NOT NULL,
                    command_type TEXT NOT NULL,
                    source TEXT NOT NULL,
                    expected_revision INTEGER,
                    previous_revision INTEGER NOT NULL,
                    new_revision INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    before_snapshot_json TEXT NOT NULL,
                    after_summary TEXT NOT NULL,
                    affected_ids_json TEXT NOT NULL,
                    can_undo INTEGER NOT NULL DEFAULT 1,
                    undone INTEGER NOT NULL DEFAULT 0,
                    timestamp TEXT NOT NULL
                )
                """
            )
            conn.commit()

    def list_segments(self) -> List[SceneSegment]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT data_json FROM scene_segments WHERE project_id = ? ORDER BY rowid ASC",
                (self.project_id,),
            ).fetchall()
        out: List[SceneSegment] = []
        for r in rows:
            try:
                out.append(SceneSegment.model_validate(json.loads(r["data_json"])))
            except Exception:
                continue
        return out

    def get_segment(self, segment_id: str) -> Optional[SceneSegment]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT data_json FROM scene_segments WHERE project_id = ? AND segment_id = ?",
                (self.project_id, segment_id),
            ).fetchone()
        if not row:
            return None
        return SceneSegment.model_validate(json.loads(row["data_json"]))

    def upsert_segments(self, segments: List[SceneSegment]) -> None:
        ts = now_iso()
        with self._connect() as conn:
            for seg in segments:
                seg.updated_at = seg.updated_at or ts
                conn.execute(
                    """
                    INSERT INTO scene_segments (segment_id, project_id, asset_id, data_json, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(segment_id) DO UPDATE SET
                        data_json = excluded.data_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        seg.segment_id,
                        self.project_id,
                        seg.asset_id,
                        json.dumps(seg.model_dump(), ensure_ascii=False),
                        seg.updated_at,
                    ),
                )
            conn.commit()

    def record_command_log(self, entry: Dict[str, Any]) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO command_logs (
                    command_id, project_id, command_type, source,
                    expected_revision, previous_revision, new_revision,
                    payload_json, before_snapshot_json, after_summary,
                    affected_ids_json, can_undo, undone, timestamp
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry["command_id"],
                    self.project_id,
                    entry["command_type"],
                    entry.get("source", "ui"),
                    entry.get("expected_revision"),
                    int(entry.get("previous_revision", 0)),
                    int(entry.get("new_revision", 0)),
                    json.dumps(entry.get("payload", {}), ensure_ascii=False),
                    json.dumps(entry.get("before_snapshot", {}), ensure_ascii=False),
                    str(entry.get("after_summary", "")),
                    json.dumps(entry.get("affected_ids", []), ensure_ascii=False),
                    1 if entry.get("can_undo", True) else 0,
                    1 if entry.get("undone", False) else 0,
                    entry.get("timestamp", now_iso()),
                ),
            )
            conn.commit()

    def _row_to_log(self, row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "command_id": row["command_id"],
            "project_id": row["project_id"],
            "command_type": row["command_type"],
            "source": row["source"],
            "expected_revision": row["expected_revision"],
            "previous_revision": row["previous_revision"],
            "new_revision": row["new_revision"],
            "payload": json.loads(row["payload_json"] or "{}"),
            "before_snapshot": json.loads(row["before_snapshot_json"] or "{}"),
            "after_summary": row["after_summary"],
            "affected_ids": json.loads(row["affected_ids_json"] or "[]"),
            "can_undo": bool(row["can_undo"]),
            "undone": bool(row["undone"]),
            "timestamp": row["timestamp"],
        }

    def list_command_logs(self, limit: int = 50) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM command_logs
                WHERE project_id = ?
                ORDER BY seq_id DESC
                LIMIT ?
                """,
                (self.project_id, max(1, min(500, int(limit)))),
            ).fetchall()
        return [self._row_to_log(r) for r in rows]

    def get_command_log(self, command_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM command_logs WHERE project_id = ? AND command_id = ?",
                (self.project_id, command_id),
            ).fetchone()
        return self._row_to_log(row) if row else None

    def get_last_undoable_command(self) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT * FROM command_logs
                WHERE project_id = ? AND can_undo = 1 AND undone = 0
                ORDER BY seq_id DESC
                LIMIT 1
                """,
                (self.project_id,),
            ).fetchone()
        return self._row_to_log(row) if row else None

    def mark_command_undone(self, command_id: str) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE command_logs SET undone = 1 WHERE project_id = ? AND command_id = ?",
                (self.project_id, command_id),
            )
            conn.commit()


class StoreBridge:
    """
    Lazy adapter around `media.segment_store.SegmentStore` with automatic fallback
    for command_logs & segment CRUD so `agent/` stays decoupled and resilient.
    """

    def __init__(self, project_id: str) -> None:
        self.project_id = project_id
        self.native: Any = None
        try:
            from media.segment_store import SegmentStore  # type: ignore[import-not-found]

            self.native = SegmentStore(project_id)
        except Exception:
            self.native = None

        self._fallback: Optional[_FallbackCommandStore] = None

    @property
    def fallback(self) -> _FallbackCommandStore:
        if self._fallback is None:
            self._fallback = _FallbackCommandStore(project_id=self.project_id)
        return self._fallback

    def list_segments(self) -> List[SceneSegment]:
        if self.native is not None and hasattr(self.native, "list_segments"):
            return list(self.native.list_segments())
        return self.fallback.list_segments()

    def get_segment(self, segment_id: str) -> Optional[SceneSegment]:
        if self.native is not None and hasattr(self.native, "get_segment"):
            return self.native.get_segment(segment_id)
        if self.native is not None and hasattr(self.native, "list_segments"):
            return next((s for s in self.native.list_segments() if s.segment_id == segment_id), None)
        return self.fallback.get_segment(segment_id)

    def upsert_segments(self, segments: List[SceneSegment]) -> None:
        if not segments:
            return
        if self.native is not None:
            if hasattr(self.native, "upsert_segments"):
                self.native.upsert_segments(segments)
                return
            if hasattr(self.native, "save_segments"):
                self.native.save_segments(segments)
                return
            if hasattr(self.native, "upsert_segment"):
                for seg in segments:
                    self.native.upsert_segment(seg)
                return
            if hasattr(self.native, "save_segment"):
                for seg in segments:
                    self.native.save_segment(seg)
                return
        self.fallback.upsert_segments(segments)

    def list_duplicate_groups(self) -> List[Any]:
        if self.native is not None:
            for attr in ("list_duplicate_groups", "get_duplicate_groups"):
                if hasattr(self.native, attr):
                    return list(getattr(self.native, attr)())
        return []

    def list_transcripts(self) -> List[Any]:
        if self.native is not None:
            for attr in ("list_transcripts", "get_transcripts"):
                if hasattr(self.native, attr):
                    return list(getattr(self.native, attr)())
        return []

    def list_asset_metas(self) -> Dict[str, Any]:
        if self.native is not None:
            for attr in ("list_asset_metas", "get_asset_metas", "list_media_metas"):
                if hasattr(self.native, attr):
                    res = getattr(self.native, attr)()
                    if isinstance(res, dict):
                        return res
                    return {m.asset_id: m for m in res}
        return {}

    def record_feedback(self, record: ReviewFeedbackRecord) -> None:
        if self.native is None:
            return
        for attr in ("add_feedback", "record_feedback", "append_feedback", "save_feedback"):
            if hasattr(self.native, attr):
                try:
                    getattr(self.native, attr)(record)
                except Exception:
                    pass
                return

    def _normalize_log_row(self, raw: Any) -> Dict[str, Any]:
        if isinstance(raw, dict):
            d = dict(raw)
        elif hasattr(raw, "model_dump"):
            d = raw.model_dump()
        else:
            d = dict(vars(raw))
        # Normalize field names between native SegmentStore and fallback
        if "before_snapshot" not in d and "before_snapshot_json" in d:
            val = d["before_snapshot_json"]
            d["before_snapshot"] = json.loads(val) if isinstance(val, str) else (val or {})
        if "payload" not in d and "payload_json" in d:
            val = d["payload_json"]
            d["payload"] = json.loads(val) if isinstance(val, str) else (val or {})
        if "affected_ids" not in d and "affected_ids_json" in d:
            val = d["affected_ids_json"]
            d["affected_ids"] = json.loads(val) if isinstance(val, str) else (val or [])
        if "command_type" not in d and "type" in d:
            d["command_type"] = d["type"]
        if "timestamp" not in d and "created_at" in d:
            d["timestamp"] = d["created_at"]
        d.setdefault("before_snapshot", {})
        d.setdefault("payload", {})
        d.setdefault("affected_ids", [])
        d.setdefault("after_summary", "")
        d.setdefault("source", "ui")
        d.setdefault("can_undo", True)
        d.setdefault("undone", False)
        return d

    def record_command_log(self, entry: Dict[str, Any]) -> None:
        if self.native is not None:
            for attr in ("append_command_log", "log_command", "record_command_log", "add_command_log"):
                fn = getattr(self.native, attr, None)
                if fn is None:
                    continue
                try:
                    sig = inspect.signature(fn)
                    params = list(sig.parameters.keys())
                    if len(params) == 1:
                        fn(entry)
                    else:
                        # Map keyword arguments flexibly to whatever signature SegmentStore defines
                        aliases = {
                            "command_id": entry["command_id"],
                            "command_type": entry["command_type"],
                            "type": entry["command_type"],
                            "source": entry.get("source", "ui"),
                            "expected_revision": entry.get("expected_revision"),
                            "previous_revision": entry.get("previous_revision", 0),
                            "new_revision": entry.get("new_revision", 0),
                            "payload": entry.get("payload", {}),
                            "before_snapshot": entry.get("before_snapshot", {}),
                            "after_summary": entry.get("after_summary", ""),
                            "affected_ids": entry.get("affected_ids", []),
                            "can_undo": entry.get("can_undo", True),
                            "undone": entry.get("undone", False),
                            "timestamp": entry.get("timestamp", now_iso()),
                            "created_at": entry.get("timestamp", now_iso()),
                        }
                        kwargs = {k: aliases[k] for k in params if k in aliases}
                        fn(**kwargs)
                    return
                except Exception:
                    break
        self.fallback.record_command_log(entry)

    def list_command_logs(self, limit: int = 50) -> List[Dict[str, Any]]:
        if self.native is not None:
            for attr in ("list_command_logs", "get_command_logs"):
                fn = getattr(self.native, attr, None)
                if fn is not None:
                    try:
                        rows = fn(limit=limit)
                        return [self._normalize_log_row(r) for r in rows]
                    except Exception:
                        break
        return self.fallback.list_command_logs(limit=limit)

    def get_last_undoable_command(self) -> Optional[Dict[str, Any]]:
        if self.native is not None and hasattr(self.native, "get_last_undoable_command"):
            try:
                raw = self.native.get_last_undoable_command()
                return self._normalize_log_row(raw) if raw is not None else None
            except Exception:
                pass
        return self.fallback.get_last_undoable_command()

    def get_command_log(self, command_id: str) -> Optional[Dict[str, Any]]:
        if self.native is not None:
            for attr in ("get_command_log", "get_command"):
                fn = getattr(self.native, attr, None)
                if fn is not None:
                    try:
                        raw = fn(command_id)
                        return self._normalize_log_row(raw) if raw is not None else None
                    except Exception:
                        break
            # Scan via native list_command_logs
            for item in self.list_command_logs(limit=500):
                if item.get("command_id") == command_id:
                    return item
            return None
        return self.fallback.get_command_log(command_id)

    def mark_command_undone(self, command_id: str) -> None:
        if self.native is not None and hasattr(self.native, "mark_command_undone"):
            try:
                self.native.mark_command_undone(command_id)
                return
            except Exception:
                pass
        self.fallback.mark_command_undone(command_id)


def list_command_logs(project_id: str, limit: int = 50, include_snapshots: bool = False) -> List[Dict[str, Any]]:
    """Public helper returning recent command logs for a project."""
    # Ensure project exists
    load_project(project_id)
    bridge = StoreBridge(project_id)
    logs = bridge.list_command_logs(limit=limit)
    if include_snapshots:
        return logs
    cleaned: List[Dict[str, Any]] = []
    for item in logs:
        c = dict(item)
        c.pop("before_snapshot", None)
        cleaned.append(c)
    return cleaned


def _broadcast_agent_sync(payload: Dict[str, Any]) -> None:
    """Broadcast live sync event over TaskManager (supports both `broadcast_event` and `publish`)."""
    try:
        if hasattr(task_manager, "broadcast_event"):
            task_manager.broadcast_event("agent_sync", payload)
        elif hasattr(task_manager, "publish"):
            task_manager.publish("agent_sync", payload)  # type: ignore[attr-defined]
    except Exception:
        pass


def _build_audio_settings_for_policy(policy: str) -> AudioClipSettings:
    if policy == "vocals_focus":
        return AudioClipSettings(
            mode="original",
            vocals_volume=1.0,
            background_volume=0.85,
            denoise_enabled=True,
            denoise_strength=0.45,
            voice_enhance=True,
        )
    if policy == "ambient_bed":
        return AudioClipSettings(
            mode="original",
            vocals_volume=1.0,
            background_volume=1.0,
            fade_in=0.15,
            fade_out=0.15,
        )
    if policy == "mute_broll":
        return AudioClipSettings(
            mode="custom",
            vocals_volume=0.0,
            background_volume=0.0,
        )
    return AudioClipSettings(mode="original")


def _snapshot_active_sequence(project: ProjectState) -> TimelineSequence:
    return project.snapshot_sequence()


def _sync_active_sequence_entry(project: ProjectState) -> None:
    cur_id = project.active_sequence_id or "seq_main"
    snap = _snapshot_active_sequence(project)
    existing = list(project.sequences or [])
    if any(s.id == cur_id for s in existing):
        project.sequences = [snap if s.id == cur_id else s for s in existing]


def _activate_snapshot(project: ProjectState, sequence: TimelineSequence) -> None:
    """Apply every per-sequence field, including empty tracks and mixer settings."""
    project.active_sequence_id = sequence.id
    project.active_sequence_name = sequence.name
    for key, value in sequence.model_copy(deep=True):
        if key not in ("id", "name") and value is not None:
            setattr(project, key, value)


# ---------------- Individual Command Handlers ---------------- #
def _exec_set_segment_status(
    proj: ProjectState,
    bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    raw_ids = payload.get("segment_ids")
    if raw_ids is None and payload.get("segment_id"):
        raw_ids = [payload["segment_id"]]
    if not isinstance(raw_ids, list) or not raw_ids:
        raise ValueError("SET_SEGMENT_STATUS 需要非空的 segment_ids 列表")

    seg_ids: List[str] = []
    seen: set[str] = set()
    for item in raw_ids:
        sid = str(item or "").strip()
        if sid and sid not in seen:
            seen.add(sid)
            seg_ids.append(sid)
    if not seg_ids:
        raise ValueError("SET_SEGMENT_STATUS 的 segment_ids 不能为空")

    review_status = payload.get("review_status")
    is_favorite = payload.get("is_favorite")
    note = str(payload.get("note") or "")

    if review_status is None and is_favorite is None:
        raise ValueError("SET_SEGMENT_STATUS 至少需要提供 review_status 或 is_favorite")
    if review_status is not None:
        review_status = str(review_status).strip().upper()
        if review_status not in VALID_REVIEW_STATUSES:
            raise ValueError(f"无效的 review_status: {review_status}（允许值: {sorted(VALID_REVIEW_STATUSES)}）")
    if is_favorite is not None and not isinstance(is_favorite, bool):
        raise ValueError("is_favorite 必须是布尔值")

    targets: List[SceneSegment] = []
    missing: List[str] = []
    for sid in seg_ids:
        seg = bridge.get_segment(sid)
        if seg is None:
            missing.append(sid)
        else:
            targets.append(seg)
    if missing:
        raise ValueError(f"未找到以下镜头片段: {', '.join(missing[:10])}")

    before_records: List[Dict[str, Any]] = []
    changes: List[Dict[str, Any]] = []
    ts = now_iso()

    for seg in targets:
        before_records.append(
            {
                "segment_id": seg.segment_id,
                "review_status": seg.review_status,
                "is_favorite": bool(seg.is_favorite),
                "selection_order": seg.selection_order,
            }
        )
        new_status = review_status if review_status is not None else seg.review_status
        new_fav = is_favorite if is_favorite is not None else bool(seg.is_favorite)
        changes.append(
            {
                "segment_id": seg.segment_id,
                "asset_name": seg.asset_name,
                "from_status": seg.review_status,
                "to_status": new_status,
                "from_favorite": bool(seg.is_favorite),
                "to_favorite": new_fav,
            }
        )
        if not dry_run:
            prev_st = seg.review_status
            seg.review_status = new_status  # type: ignore[assignment]
            seg.is_favorite = new_fav
            seg.updated_at = ts
            if new_status == "REJECT":
                seg.selection_order = None
            try:
                from inspection.review_service import sync_review_status_reasons

                sync_review_status_reasons(seg)
            except Exception:
                pass
            action_name = new_status if review_status is not None else ("FAVORITE" if new_fav else "UNREVIEWED")
            bridge.record_feedback(
                ReviewFeedbackRecord(
                    feedback_id=f"fb_{uuid.uuid4().hex[:10]}",
                    project_id=proj.id,
                    segment_id=seg.segment_id,
                    action=action_name,  # type: ignore[arg-type]
                    previous_status=prev_st,
                    new_status=new_status,
                    original_score=float(seg.score.overall if seg.score else 0.0),
                    scorer_version=seg.score.scorer_version if seg.score else "v1.0",
                    note=note,
                    created_at=ts,
                )
            )

    if not dry_run:
        bridge.upsert_segments(targets)

    desc_parts: List[str] = []
    if review_status is not None:
        desc_parts.append(f"状态设为 {review_status}")
    if is_favorite is not None:
        desc_parts.append("加入收藏" if is_favorite else "取消收藏")
    summary = f"将 {len(targets)} 个镜头片段{'并'.join(desc_parts)}"
    if note:
        summary += f"（备注：{note[:32]}）"

    before_snapshot = {"kind": "segments_status", "records": before_records}
    details = {"changes": changes, "note": note}
    ui_cmds = [{"type": "refresh_inspection", "segment_ids": seg_ids}]
    return summary, seg_ids, details, before_snapshot, [], ui_cmds


def _exec_trim_segment(
    proj: ProjectState,
    bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    seg_id = str(payload.get("segment_id") or "").strip()
    if not seg_id:
        raise ValueError("TRIM_SEGMENT 需要提供 segment_id")
    seg = bridge.get_segment(seg_id)
    if seg is None:
        raise ValueError(f"未找到镜头片段: {seg_id}")

    has_start_key = "trim_start" in payload
    has_end_key = "trim_end" in payload
    if not has_start_key and not has_end_key:
        raise ValueError("TRIM_SEGMENT 至少需要提供 trim_start 或 trim_end")

    raw_s = payload.get("trim_start")
    raw_e = payload.get("trim_end")
    note = str(payload.get("note") or "")

    new_s = float(raw_s) if raw_s is not None else (None if has_start_key else seg.trim_start)
    new_e = float(raw_e) if raw_e is not None else (None if has_end_key else seg.trim_end)

    eff_s = new_s if new_s is not None else float(seg.source_start)
    eff_e = new_e if new_e is not None else float(seg.source_end)

    if eff_s < float(seg.source_start) - 0.02:
        raise ValueError(
            f"trim_start ({eff_s:.3f}s) 不能早于镜头原始起点 ({seg.source_start:.3f}s)"
        )
    if eff_e > float(seg.source_end) + 0.02:
        raise ValueError(
            f"trim_end ({eff_e:.3f}s) 不能晚于镜头原始终点 ({seg.source_end:.3f}s)"
        )
    if eff_e - eff_s < 0.1:
        raise ValueError(
            f"裁剪后有效时长过短 ({eff_e - eff_s:.3f}s < 0.1s)，请检查 trim_start={eff_s:.3f} 与 trim_end={eff_e:.3f}"
        )

    # Clamp tiny floating drift into exact segment bounds
    clamped_s = round(max(float(seg.source_start), min(float(seg.source_end), new_s)), 4) if new_s is not None else None
    clamped_e = round(max(float(seg.source_start), min(float(seg.source_end), new_e)), 4) if new_e is not None else None
    clamped_s_us = sec_to_us(clamped_s) if clamped_s is not None else None
    clamped_e_us = sec_to_us(clamped_e) if clamped_e is not None else None

    before_snapshot = {
        "kind": "segment_trim",
        "segment_id": seg.segment_id,
        "trim_start": seg.trim_start,
        "trim_end": seg.trim_end,
        "trim_start_us": seg.trim_start_us,
        "trim_end_us": seg.trim_end_us,
    }

    if not dry_run:
        ts = now_iso()
        seg.trim_start = clamped_s
        seg.trim_end = clamped_e
        seg.trim_start_us = clamped_s_us
        seg.trim_end_us = clamped_e_us
        seg.updated_at = ts
        bridge.upsert_segments([seg])
        bridge.record_feedback(
            ReviewFeedbackRecord(
                feedback_id=f"fb_{uuid.uuid4().hex[:10]}",
                project_id=proj.id,
                segment_id=seg.segment_id,
                action="TRIMMED",
                previous_status=seg.review_status,
                new_status=seg.review_status,
                original_score=float(seg.score.overall if seg.score else 0.0),
                scorer_version=seg.score.scorer_version if seg.score else "v1.0",
                trim_start_us=clamped_s_us,
                trim_end_us=clamped_e_us,
                note=note,
                created_at=ts,
            )
        )

    summary = (
        f"重置镜头 {seg.segment_id} 的裁剪区间为原始范围 ({seg.source_start:.2f}s–{seg.source_end:.2f}s)"
        if (clamped_s is None and clamped_e is None)
        else f"裁剪镜头 {seg.segment_id} 区间为 {eff_s:.2f}s–{eff_e:.2f}s（时长 {eff_e - eff_s:.2f}s）"
    )
    details = {
        "segment_id": seg.segment_id,
        "trim_start": clamped_s,
        "trim_end": clamped_e,
        "effective_start": round(eff_s, 4),
        "effective_end": round(eff_e, 4),
        "effective_duration": round(eff_e - eff_s, 4),
    }
    ui_cmds = [{"type": "refresh_inspection", "segment_ids": [seg.segment_id]}]
    return summary, [seg.segment_id], details, before_snapshot, [], ui_cmds


def _exec_create_selection(
    proj: ProjectState,
    bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    order_mode = str(payload.get("order_mode") or "custom").strip().lower()
    if order_mode not in VALID_ORDER_MODES:
        raise ValueError(f"无效的 order_mode: {order_mode}（允许值: {sorted(VALID_ORDER_MODES)}）")

    promote_to_keep = bool(payload.get("promote_to_keep", False))
    raw_ids = payload.get("segment_ids")

    all_segs = bridge.list_segments()
    segs_by_id = {s.segment_id: s for s in all_segs}

    target_ids: List[str] = []
    if raw_ids is not None:
        if not isinstance(raw_ids, list):
            raise ValueError("segment_ids 必须是字符串数组")
        seen: set[str] = set()
        for item in raw_ids:
            sid = str(item or "").strip()
            if sid and sid not in seen:
                seen.add(sid)
                target_ids.append(sid)

    if not target_ids:
        if order_mode == "custom":
            raise ValueError("CREATE_SELECTION 在 custom 模式下需要非空的 segment_ids 列表")
        target_ids = [s.segment_id for s in all_segs if s.review_status == "KEEP"]
        if not target_ids:
            raise ValueError("当前工程没有可用于排序的 KEEP 镜头")

    missing = [sid for sid in target_ids if sid not in segs_by_id]
    if missing:
        raise ValueError(f"CREATE_SELECTION 引用了不存在的镜头: {', '.join(missing[:10])}")

    warnings: List[str] = []
    chosen_segs = [segs_by_id[sid] for sid in target_ids]
    if not promote_to_keep:
        rejected_in_list = [s.segment_id for s in chosen_segs if s.review_status == "REJECT"]
        if rejected_in_list:
            raise ValueError(
                f"所选镜头包含已排除(REJECT)片段: {', '.join(rejected_in_list[:5])}（如需纳入请设置 promote_to_keep=true）"
            )

    # Sort target segments according to order_mode
    if order_mode == "capture_time":
        chosen_segs.sort(key=lambda s: (0 if s.capture_time else 1, s.capture_time or "", s.asset_id, s.source_start_us))
    elif order_mode == "score":
        chosen_segs.sort(
            key=lambda s: (
                -float(s.score.overall if s.score else 0.0),
                0 if s.is_favorite else 1,
                s.source_start_us,
            )
        )

    chosen_id_set = {s.segment_id for s in chosen_segs}
    # Preserve remaining KEEP segments right after the front-ordered selection
    trailing_keeps = [
        s for s in all_segs if s.review_status == "KEEP" and s.segment_id not in chosen_id_set
    ]
    trailing_keeps.sort(
        key=lambda s: (
            0 if s.selection_order is not None else 1,
            int(s.selection_order) if s.selection_order is not None else 10**9,
            s.capture_time or "",
            s.source_start_us,
        )
    )

    final_ordered = chosen_segs + trailing_keeps
    before_records: List[Dict[str, Any]] = []
    updated_segs: List[SceneSegment] = []
    ts = now_iso()

    for idx, seg in enumerate(final_ordered):
        new_status = "KEEP" if (promote_to_keep and seg.segment_id in chosen_id_set) else seg.review_status
        if seg.selection_order != idx or seg.review_status != new_status:
            before_records.append(
                {
                    "segment_id": seg.segment_id,
                    "review_status": seg.review_status,
                    "is_favorite": bool(seg.is_favorite),
                    "selection_order": seg.selection_order,
                }
            )
            if not dry_run:
                prev_st = seg.review_status
                seg.selection_order = idx
                seg.review_status = new_status  # type: ignore[assignment]
                seg.updated_at = ts
                if promote_to_keep and seg.segment_id in chosen_id_set and prev_st != "KEEP":
                    bridge.record_feedback(
                        ReviewFeedbackRecord(
                            feedback_id=f"fb_{uuid.uuid4().hex[:10]}",
                            project_id=proj.id,
                            segment_id=seg.segment_id,
                            action="KEEP",
                            previous_status=prev_st,
                            new_status="KEEP",
                            original_score=float(seg.score.overall if seg.score else 0.0),
                            scorer_version=seg.score.scorer_version if seg.score else "v1.0",
                            note="CREATE_SELECTION 提升为精选 KEEP",
                            created_at=ts,
                        )
                    )
            updated_segs.append(seg)

    if not dry_run and updated_segs:
        bridge.upsert_segments(updated_segs)
        # Also invoke selection_service reorder helper if native SegmentStore is active
        try:
            from selection.selection_service import reorder_selection_segments

            if bridge.native is not None:
                reorder_selection_segments(bridge.native, [s.segment_id for s in final_ordered])
        except Exception:
            pass

    affected_ids = [s.segment_id for s in chosen_segs]
    summary = (
        f"更新精选素材包顺序（共置前/编排 {len(chosen_segs)} 个镜头，排序模式={order_mode}"
        + ("，并提升为 KEEP" if promote_to_keep else "")
        + f"，精选总数 {len(final_ordered)} 个）"
    )
    before_snapshot = {"kind": "segments_status", "records": before_records}
    details = {
        "order_mode": order_mode,
        "promote_to_keep": promote_to_keep,
        "front_segment_ids": affected_ids,
        "total_ordered_count": len(final_ordered),
    }
    ui_cmds = [{"type": "refresh_selection", "segment_ids": affected_ids}]
    return summary, affected_ids, details, before_snapshot, warnings, ui_cmds


def _exec_apply_edit_plan(
    proj: ProjectState,
    bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    raw_plan = payload.get("edit_plan")
    if not raw_plan or not isinstance(raw_plan, dict):
        raise ValueError("APPLY_EDIT_PLAN 需要提供合法的 edit_plan 字典对象")

    try:
        plan = EditPlan.model_validate(raw_plan)
    except Exception as exc:
        raise ValueError(f"EditPlan 结构校验失败: {exc}") from exc

    all_segs = bridge.list_segments()
    issues = validate_edit_plan(plan, proj, segments=all_segs)
    errors, warnings = split_validation_issues(issues)
    if errors:
        raise ValueError("EditPlan 校验不通过: " + "；".join(errors))

    create_new_sequence = bool(payload.get("create_new_sequence", True))
    story = plan.project_settings.get("story_mode") is True
    if story and not create_new_sequence:
        raise ValueError("故事粗剪只写入新时间线，以便保留现有版本。")
    if story and plan.project_settings.get("official_lut") and not official_lut_available():
        raise ValueError("DJI 官方 LUT 已更改或丢失，请重新生成方案。")
    seq_name = (
        str(payload.get("sequence_name") or "").strip()
        or (plan.sequence_name or "").strip()
        or f"AI粗剪_{datetime.now().strftime('%H%M')}"
    )

    assets_by_id = {a.id: a for a in proj.assets}
    before_snapshot = {
        "kind": "project_timeline",
        "active_snapshot": proj.snapshot_sequence().model_dump(),
        "sequences": [s.model_dump() for s in proj.sequences],
    }

    built_clips: List[TimelineClip] = []
    has_v2 = False
    for entry in plan.clips:
        asset = assets_by_id[entry.asset_id]
        track = (entry.track or "V1").strip() or "V1"
        if track != "V1":
            has_v2 = True
        lut_id = asset.default_lut_id or proj.device_lut_rules.get(asset.device_type)
        tr_type = entry.transition_in if entry.transition_in != "none" else "none"
        tr_dur = max(0.1, min(2.0, float(entry.transition_duration or 0.35))) if tr_type != "none" else 0.4
        clip = TimelineClip(
            id=f"clip_{uuid.uuid4().hex[:8]}",
            asset_id=asset.id,
            track=track,
            source_start=round(float(entry.source_start), 4),
            source_end=round(float(entry.source_end), 4),
            timeline_start=round(max(0.0, float(entry.timeline_start)), 4),
            speed=1.0,
            ambient_protected=(entry.audio_policy == "ambient_bed"),
            audio=_build_audio_settings_for_policy(entry.audio_policy),
            color=(clip_color(proj, asset, entry.source_start, entry.source_end,
                              bool(plan.project_settings.get("official_lut"))) if story else
                   ColorSettings(lut_id=lut_id, lut_enabled=bool(lut_id))),
            transform=TransformSettings(scale=1.0, fit_mode=(
                "cover" if story and plan.project_settings.get("target_aspect") in ASPECTS else "contain"
            )),
            transition_in=TransitionSettings(type=tr_type, duration=tr_dur),  # type: ignore[arg-type]
            overlay_audio_enabled=(entry.audio_policy != "mute_broll"),
        )
        built_clips.append(clip)

    if story:
        recompute_v1_timeline(built_clips, True)
        last = built_clips[-1]
        plan.estimated_duration_sec = round(last.timeline_start + clip_effective_duration(last), 3)
        if plan.project_settings.get("duration_mode") == "content" and plan.estimated_duration_sec > 900:
            raise ValueError("按内容粗剪不能超过 15 分钟。")
        beds = music_bed(plan.project_settings, plan.estimated_duration_sec)
    new_seq_id = proj.active_sequence_id
    if not dry_run:
        if create_new_sequence:
            cur_id = proj.active_sequence_id or "seq_main"
            cur_snap = _snapshot_active_sequence(proj)
            existing = list(proj.sequences or [])
            if any(s.id == cur_id for s in existing):
                existing = [cur_snap if s.id == cur_id else s for s in existing]
            else:
                existing.insert(0, cur_snap)
            new_seq_id = f"seq_{uuid.uuid4().hex[:6]}"
            # Only source-bound subtitles survive a change of edit. Timeline-only
            # captions, muted/locked tracks, BGM and overlays stay in their version.
            aspect = plan.project_settings.get("target_aspect") if story else None
            captions = [
                sub for sub in source_captions(proj)
                if any(
                    c.asset_id == sub.asset_id and c.source_start < sub.source_end
                    and sub.source_start < c.source_end for c in built_clips
                )
            ]
            if story and plan.project_settings.get("auto_subtitles"):
                captions.extend(s for c in plan.clips for s in c.generated_subtitles)
            fresh = TimelineSequence(
                id=new_seq_id, name=seq_name, clips=built_clips, subtitles=captions,
                bgm_clips=beds if story else [],
                aspect_ratio=aspect if aspect in ASPECTS else proj.aspect_ratio,
                magnet_enabled=True, track_locks={}, track_hidden={}, track_muted={},
                track_solo={}, track_volumes={}, track_pans={}, master_volume=1.0,
                subtitle_track_count=proj.subtitle_track_count,
                subtitle_style=(proj.subtitle_style.model_copy(update={"enabled": True})
                                if story and plan.project_settings.get("auto_subtitles") and captions else None),
            )
            existing.append(fresh)
            proj.sequences = existing
            _activate_snapshot(proj, fresh)
        else:
            if has_v2:
                preserved_others = [c for c in proj.clips if c.track not in ("V1", "V2")]
            else:
                preserved_others = [c for c in proj.clips if c.track != "V1"]
            proj.clips = built_clips + preserved_others

        if has_v2:
            proj.video_track_count = max(proj.video_track_count, 2)
        recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
        _sync_active_sequence_entry(proj)
        if create_new_sequence:
            before_snapshot["created_sequence"] = proj.snapshot_sequence().model_dump()

    v1_count = sum(1 for c in built_clips if c.track == "V1")
    v2_count = len(built_clips) - v1_count
    affected_ids = [c.id for c in built_clips]
    summary = (
        f"将粗剪方案「{seq_name}」应用到{'新时间线序列' if create_new_sequence else '当前时间线'}："
        f"共写入 {v1_count} 个 V1 主轨片段"
        + (f" 与 {v2_count} 个 V2 B-roll 片段" if v2_count else "")
        + f"（预计时长 {plan.estimated_duration_sec:.1f}s，原素材无损保留）"
    )
    details = {
        "plan_id": plan.plan_id,
        "create_new_sequence": create_new_sequence,
        "sequence_id": new_seq_id,
        "sequence_name": seq_name,
        "v1_clip_count": v1_count,
        "v2_clip_count": v2_count,
        "estimated_duration_sec": plan.estimated_duration_sec,
        "clip_ids": affected_ids,
    }
    ui_cmds = [{"type": "seek_playhead", "time": 0.0}, {"type": "reload_project"}]
    return summary, affected_ids, details, before_snapshot, warnings, ui_cmds


def _exec_move_clip(
    proj: ProjectState,
    _bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    clip_id = str(payload.get("clip_id") or "").strip()
    if not clip_id:
        raise ValueError("MOVE_CLIP 需要提供 clip_id")

    target = next((c for c in proj.clips if c.id == clip_id), None)
    if target is None:
        raise ValueError(f"未找到时间轴片段: {clip_id}")

    has_to_index = "to_index" in payload and payload["to_index"] is not None
    has_tl_start = "timeline_start" in payload and payload["timeline_start"] is not None
    if not has_to_index and not has_tl_start:
        raise ValueError("MOVE_CLIP 需要提供 to_index 或 timeline_start")

    before_snapshot = {
        "kind": "project_clips",
        "clips": [c.model_dump() for c in proj.clips],
        "magnet_enabled": bool(getattr(proj, "magnet_enabled", True)),
    }

    same_track = [c for c in proj.clips if c.track == target.track]
    other_tracks = [c for c in proj.clips if c.track != target.track]
    old_index = next(i for i, c in enumerate(same_track) if c.id == clip_id)
    old_start = float(target.timeline_start)

    new_index = old_index
    new_start = old_start

    if has_to_index:
        try:
            idx_val = int(payload["to_index"])
        except Exception as exc:
            raise ValueError("to_index 必须是整数") from exc
        if idx_val < 0:
            raise ValueError("to_index 不能为负数")
        clamped_idx = min(idx_val, max(0, len(same_track) - 1))
        new_index = clamped_idx

        reordered = [c for c in same_track if c.id != clip_id]
        reordered.insert(clamped_idx, target)
        if not dry_run:
            proj.clips = (reordered + other_tracks) if target.track == "V1" else (other_tracks + reordered)
            recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
            _sync_active_sequence_entry(proj)
            new_start = float(target.timeline_start)
        summary = f"将 {target.track} 片段 {clip_id} 从第 {old_index + 1} 位移动到第 {clamped_idx + 1} 位"
    else:
        try:
            tl_val = float(payload["timeline_start"])
        except Exception as exc:
            raise ValueError("timeline_start 必须是数字") from exc
        if tl_val < 0.0:
            raise ValueError("timeline_start 不能为负数")
        new_start = round(tl_val, 4)

        if target.track == "V1" and getattr(proj, "magnet_enabled", True):
            # In magnetic V1 mode, compute target slot order from timeline_start
            others_v1 = [c for c in same_track if c.id != clip_id]
            insert_pos = 0
            for c in others_v1:
                mid = float(c.timeline_start) + clip_effective_duration(c) * 0.5
                if new_start >= mid:
                    insert_pos += 1
            new_index = insert_pos
            if not dry_run:
                others_v1.insert(insert_pos, target)
                proj.clips = others_v1 + other_tracks
                recompute_v1_timeline(proj.clips, True)
                _sync_active_sequence_entry(proj)
                new_start = float(target.timeline_start)
        else:
            if not dry_run:
                target.timeline_start = new_start
                recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
                _sync_active_sequence_entry(proj)
        summary = f"将 {target.track} 片段 {clip_id} 移动至时间点 {new_start:.2f}s"

    details = {
        "clip_id": clip_id,
        "track": target.track,
        "from_index": old_index,
        "to_index": new_index,
        "from_timeline_start": round(old_start, 4),
        "to_timeline_start": round(new_start, 4),
    }
    ui_cmds = [{"type": "select_clip", "clip_id": clip_id}, {"type": "seek_playhead", "time": new_start}]
    return summary, [clip_id], details, before_snapshot, [], ui_cmds


def _exec_undo(
    proj: ProjectState,
    bridge: StoreBridge,
    payload: Dict[str, Any],
    dry_run: bool,
) -> Tuple[str, List[str], Dict[str, Any], Dict[str, Any], List[str], List[Dict[str, Any]]]:
    req_cmd_id = str(payload.get("command_id") or "").strip()
    if req_cmd_id:
        target_log = bridge.get_command_log(req_cmd_id)
        if target_log is None:
            raise ValueError(f"未找到指定命令记录: {req_cmd_id}")
        if target_log.get("undone"):
            raise ValueError(f"命令 {req_cmd_id} 已经被撤销过")
        if not target_log.get("can_undo", True):
            raise ValueError(f"命令 {req_cmd_id} ({target_log.get('command_type')}) 不支持撤销")
    else:
        target_log = bridge.get_last_undoable_command()
        if target_log is None:
            raise ValueError("当前工程没有可撤销的命令记录")

    target_cmd_id = str(target_log["command_id"])
    target_type = str(target_log.get("command_type", ""))
    snap = target_log.get("before_snapshot") or {}
    snap_kind = snap.get("kind", "")
    affected_ids: List[str] = list(target_log.get("affected_ids") or [])

    if snap_kind == "project_timeline" and snap.get("created_sequence"):
        created = TimelineSequence.model_validate(snap["created_sequence"])
        actual = (proj.snapshot_sequence() if proj.active_sequence_id == created.id
                  else next((s for s in proj.sequences if s.id == created.id), None))
        if actual != created:
            raise ValueError("粗剪时间线已编辑或已移除，无法安全撤销。请在时间线管理中检查当前版本。")
        others = [s for s in proj.sequences if s.id != created.id]
        if not others:
            raise ValueError("没有其他时间线可恢复，已保留当前版本。")

    if not dry_run:
        ts = now_iso()
        if snap_kind == "segments_status":
            restored: List[SceneSegment] = []
            for rec in snap.get("records") or []:
                seg = bridge.get_segment(str(rec["segment_id"]))
                if seg is None:
                    continue
                seg.review_status = rec.get("review_status", "UNREVIEWED")
                seg.is_favorite = bool(rec.get("is_favorite", False))
                seg.selection_order = rec.get("selection_order")
                seg.updated_at = ts
                try:
                    from inspection.review_service import sync_review_status_reasons

                    sync_review_status_reasons(seg)
                except Exception:
                    pass
                restored.append(seg)
            if restored:
                bridge.upsert_segments(restored)
        elif snap_kind == "segment_trim":
            seg = bridge.get_segment(str(snap.get("segment_id", "")))
            if seg is not None:
                seg.trim_start = snap.get("trim_start")
                seg.trim_end = snap.get("trim_end")
                seg.trim_start_us = snap.get("trim_start_us")
                seg.trim_end_us = snap.get("trim_end_us")
                seg.updated_at = ts
                bridge.upsert_segments([seg])
        elif snap_kind == "project_timeline" and snap.get("created_sequence"):
            # Only remove the sequence created by this command. Edits made since
            # then on other timelines (including newly created ones) must survive.
            previous = TimelineSequence.model_validate(snap["active_snapshot"])
            if proj.active_sequence_id == created.id:
                _activate_snapshot(proj, next((s for s in others if s.id == previous.id), others[0]))
            proj.sequences = [] if not snap["sequences"] and others == [previous] else others
        elif snap_kind == "project_timeline":
            proj.sequences = [TimelineSequence.model_validate(s) for s in (snap.get("sequences") or [])]
            if snap.get("active_snapshot"):
                _activate_snapshot(proj, TimelineSequence.model_validate(snap["active_snapshot"]))
            else:
                # Compatibility with commands logged before full sequence snapshots.
                proj.active_sequence_id = str(snap.get("active_sequence_id") or "seq_main")
                proj.active_sequence_name = str(snap.get("active_sequence_name") or "时间线01")
                proj.clips = [TimelineClip.model_validate(c) for c in (snap.get("clips") or [])]
                if "video_track_count" in snap:
                    proj.video_track_count = int(snap["video_track_count"])
                recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
        elif snap_kind == "project_clips":
            proj.clips = [TimelineClip.model_validate(c) for c in (snap.get("clips") or [])]
            if "magnet_enabled" in snap:
                proj.magnet_enabled = bool(snap["magnet_enabled"])
            recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
            _sync_active_sequence_entry(proj)
        else:
            raise ValueError(f"命令 {target_cmd_id} 缺少有效的回滚快照 (kind={snap_kind!r})")

        bridge.mark_command_undone(target_cmd_id)

    summary = f"已撤销命令 {target_cmd_id}（{target_type}：{target_log.get('after_summary', '')}）"
    details = {
        "undone_command_id": target_cmd_id,
        "undone_command_type": target_type,
        "undone_summary": target_log.get("after_summary", ""),
    }
    ui_cmds = [{"type": "reload_project"}, {"type": "refresh_inspection"}]
    return summary, affected_ids, details, {"kind": "undo_marker", "target": target_cmd_id}, [], ui_cmds


# ---------------- Unified Public Executor ---------------- #
def execute_project_command(
    project_id: str,
    req: ProjectCommandRequest,
) -> ProjectCommandResult:
    """
    Execute a unified Section 8.3 `ProjectCommandRequest` atomically against a project.

    Raises:
      - `FileNotFoundError`: project does not exist (HTTP 404)
      - `RevisionConflictError`: optimistic lock mismatch (HTTP 409)
      - `ValueError`: invalid command type / payload / EditPlan (HTTP 400)
    """
    with _project_lock:
        proj = load_project(project_id)
        prev_rev = int(getattr(proj, "revision", 0) or 0)

        # Optimistic locking check
        if req.expectedRevision is not None and prev_rev != int(req.expectedRevision):
            raise RevisionConflictError(expected=int(req.expectedRevision), actual=prev_rev)

        command_id = (req.commandId or "").strip() or f"cmd_{uuid.uuid4().hex[:10]}"
        payload = dict(req.payload or {})
        bridge = StoreBridge(project_id)

        handlers = {
            "SET_SEGMENT_STATUS": _exec_set_segment_status,
            "TRIM_SEGMENT": _exec_trim_segment,
            "CREATE_SELECTION": _exec_create_selection,
            "APPLY_EDIT_PLAN": _exec_apply_edit_plan,
            "MOVE_CLIP": _exec_move_clip,
            "UNDO": _exec_undo,
        }
        handler = handlers.get(req.type)
        if handler is None:
            raise ValueError(f"不支持的命令类型: {req.type}")

        impact_summary, affected_ids, details, before_snapshot, warnings, ui_commands = handler(
            proj, bridge, payload, bool(req.dry_run)
        )

        can_undo = req.type != "UNDO"

        if req.dry_run:
            return ProjectCommandResult(
                ok=True,
                commandId=command_id,
                projectId=project_id,
                type=req.type,
                dry_run=True,
                previousRevision=prev_rev,
                newRevision=prev_rev,
                impactSummary=f"[预演 dry_run] {impact_summary}",
                affectedIds=affected_ids,
                details=details,
                canUndo=can_undo,
                warnings=warnings,
            )

        # Persist project (increments revision atomically under _project_lock)
        saved_proj = save_project(proj)
        new_rev = int(saved_proj.revision)

        # Persist command audit & undo log
        ts_now = now_iso()
        log_entry = {
            "command_id": command_id,
            "project_id": project_id,
            "command_type": req.type,
            "type": req.type,
            "source": req.source or "ui",
            "expected_revision": req.expectedRevision,
            "previous_revision": prev_rev,
            "new_revision": new_rev,
            "payload": payload,
            "before_snapshot": before_snapshot,
            "after_summary": impact_summary,
            "affected_ids": affected_ids,
            "can_undo": can_undo,
            "undone": False,
            "timestamp": ts_now,
            "created_at": ts_now,
        }
        bridge.record_command_log(log_entry)

        # Live-sync broadcast over WebSocket
        _broadcast_agent_sync(
            {
                "project_id": project_id,
                "mutated": True,
                "revision": new_rev,
                "command_id": command_id,
                "command_type": req.type,
                "source": req.source or "ui",
                "summary": impact_summary,
                "affected_ids": affected_ids,
                "ui_commands": ui_commands,
            }
        )

        return ProjectCommandResult(
            ok=True,
            commandId=command_id,
            projectId=project_id,
            type=req.type,
            dry_run=False,
            previousRevision=prev_rev,
            newRevision=new_rev,
            impactSummary=impact_summary,
            affectedIds=affected_ids,
            details=details,
            canUndo=can_undo,
            warnings=warnings,
        )
