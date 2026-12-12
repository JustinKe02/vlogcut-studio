"""
Thread-safe SQLite WAL persistence store for VlogCut Studio AI Media Inspection.

Manages `projects/<pid>/inspection.db` with per-project `RLock` synchronization,
indexed scalar columns for fast SQL filtering/sorting, and structured JSON
payload columns for full Pydantic round-trip fidelity.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Sequence, Union

from inspection_schemas import (
    DuplicateGroup,
    FrameAnalysis,
    MediaAssetInspectionMeta,
    ReviewFeedbackRecord,
    SceneSegment,
    TranscriptSegmentItem,
    TranscriptWordItem,
    sec_to_us,
)
from models import ProjectState
from services.storage import project_dir

_locks_guard = threading.Lock()
_project_locks: Dict[str, threading.RLock] = {}


def _get_project_lock(key: str) -> threading.RLock:
    with _locks_guard:
        lock = _project_locks.get(key)
        if lock is None:
            lock = threading.RLock()
            _project_locks[key] = lock
        return lock


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS media_assets_ext (
    asset_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    file_hash TEXT NOT NULL DEFAULT '',
    media_type TEXT NOT NULL DEFAULT 'video',
    duration_us INTEGER NOT NULL DEFAULT 0,
    capture_time TEXT NOT NULL DEFAULT '',
    orientation TEXT NOT NULL DEFAULT 'landscape',
    is_vfr INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scene_segments (
    segment_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    media_type TEXT NOT NULL DEFAULT 'video',
    review_status TEXT NOT NULL DEFAULT 'UNREVIEWED',
    is_favorite INTEGER NOT NULL DEFAULT 0,
    scene_type TEXT NOT NULL DEFAULT 'unknown',
    has_speech INTEGER NOT NULL DEFAULT 0,
    overall_score REAL NOT NULL DEFAULT 0.0,
    has_issues INTEGER NOT NULL DEFAULT 0,
    duplicate_group_id TEXT,
    capture_time TEXT NOT NULL DEFAULT '',
    source_start_us INTEGER NOT NULL DEFAULT 0,
    source_end_us INTEGER NOT NULL DEFAULT 0,
    selection_order INTEGER,
    subjects_json TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_seg_asset_id ON scene_segments(asset_id);
CREATE INDEX IF NOT EXISTS idx_seg_review_status ON scene_segments(review_status);
CREATE INDEX IF NOT EXISTS idx_seg_is_favorite ON scene_segments(is_favorite);
CREATE INDEX IF NOT EXISTS idx_seg_scene_type ON scene_segments(scene_type);
CREATE INDEX IF NOT EXISTS idx_seg_has_speech ON scene_segments(has_speech);
CREATE INDEX IF NOT EXISTS idx_seg_overall_score ON scene_segments(overall_score);
CREATE INDEX IF NOT EXISTS idx_seg_has_issues ON scene_segments(has_issues);
CREATE INDEX IF NOT EXISTS idx_seg_duplicate_group ON scene_segments(duplicate_group_id);
CREATE INDEX IF NOT EXISTS idx_seg_capture_start ON scene_segments(capture_time, source_start_us);
CREATE INDEX IF NOT EXISTS idx_seg_selection_order ON scene_segments(selection_order);

CREATE TABLE IF NOT EXISTS frame_analyses (
    frame_id TEXT PRIMARY KEY,
    segment_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    timestamp_us INTEGER NOT NULL DEFAULT 0,
    phash TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_frames_segment_id ON frame_analyses(segment_id, timestamp_us);
CREATE INDEX IF NOT EXISTS idx_frames_asset_id ON frame_analyses(asset_id);

CREATE TABLE IF NOT EXISTS transcript_segments (
    transcript_id TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL,
    segment_id TEXT,
    start_us INTEGER NOT NULL DEFAULT 0,
    end_us INTEGER NOT NULL DEFAULT 0,
    is_silence INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trans_asset_start ON transcript_segments(asset_id, start_us);
CREATE INDEX IF NOT EXISTS idx_trans_segment_id ON transcript_segments(segment_id);

CREATE TABLE IF NOT EXISTS duplicate_groups (
    duplicate_group_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    similarity REAL NOT NULL DEFAULT 0.0,
    recommended_keep_segment TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_feedback (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id TEXT UNIQUE NOT NULL,
    project_id TEXT NOT NULL,
    segment_id TEXT NOT NULL,
    action TEXT NOT NULL,
    created_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_segment ON review_feedback(segment_id, seq DESC);

CREATE TABLE IF NOT EXISTS command_logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT UNIQUE NOT NULL,
    command_type TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'ui',
    can_undo INTEGER NOT NULL DEFAULT 1,
    undone INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cmd_undo ON command_logs(undone, can_undo, seq DESC);

CREATE TABLE IF NOT EXISTS inspection_meta (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


class SegmentStore:
    """Thread-safe SQLite WAL inspection database bound to `projects/<pid>/inspection.db`."""

    def __init__(self, project_id: str) -> None:
        self.project_id = project_id
        self.db_path: Path = project_dir(project_id) / "inspection.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = _get_project_lock(str(self.db_path.resolve()))
        self._init_db()

    def __enter__(self) -> "SegmentStore":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        return None

    def close(self) -> None:
        """Connections are short-lived and auto-closed; kept for API ergonomics."""
        return None

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = sqlite3.connect(
                str(self.db_path),
                timeout=30.0,
                isolation_level=None,
                check_same_thread=False,
            )
            conn.row_factory = sqlite3.Row
            try:
                conn.execute("PRAGMA journal_mode=WAL;")
                conn.execute("PRAGMA synchronous=NORMAL;")
                conn.execute("PRAGMA foreign_keys=ON;")
                conn.execute("PRAGMA busy_timeout=10000;")
                yield conn
            finally:
                conn.close()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE;")
            try:
                yield conn
                conn.execute("COMMIT;")
            except Exception:
                conn.execute("ROLLBACK;")
                raise

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.executescript(_SCHEMA_SQL)

    # ---------------- media_assets_ext ---------------- #
    def upsert_asset_meta(self, meta: MediaAssetInspectionMeta) -> None:
        payload = meta.model_dump_json()
        now_str = _now_iso()
        with self._transaction() as conn:
            conn.execute(
                """
                INSERT INTO media_assets_ext (
                    asset_id, project_id, source_path, file_hash, media_type,
                    duration_us, capture_time, orientation, is_vfr, payload_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(asset_id) DO UPDATE SET
                    project_id=excluded.project_id,
                    source_path=excluded.source_path,
                    file_hash=excluded.file_hash,
                    media_type=excluded.media_type,
                    duration_us=excluded.duration_us,
                    capture_time=excluded.capture_time,
                    orientation=excluded.orientation,
                    is_vfr=excluded.is_vfr,
                    payload_json=excluded.payload_json,
                    updated_at=excluded.updated_at
                """,
                (
                    meta.asset_id,
                    meta.project_id or self.project_id,
                    meta.source_path,
                    meta.file_hash,
                    meta.media_type,
                    int(meta.duration_us),
                    meta.capture_time,
                    meta.orientation,
                    1 if meta.is_vfr else 0,
                    payload,
                    now_str,
                ),
            )

    def get_asset_meta(self, asset_id: str) -> Optional[MediaAssetInspectionMeta]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT payload_json FROM media_assets_ext WHERE asset_id = ?",
                (asset_id,),
            ).fetchone()
            if not row:
                return None
            return MediaAssetInspectionMeta.model_validate_json(row["payload_json"])

    def list_asset_metas(self) -> List[MediaAssetInspectionMeta]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM media_assets_ext ORDER BY capture_time ASC, asset_id ASC"
            ).fetchall()
            return [MediaAssetInspectionMeta.model_validate_json(r["payload_json"]) for r in rows]

    def delete_asset_data(self, asset_id: str) -> int:
        """
        Remove all inspection records belonging to `asset_id` from SQLite and delete its
        cached keyframe JPEGs under `projects/<pid>/inspection/keyframes/` (NEVER touches source files).
        Returns the number of deleted scene segments.
        """
        deleted_seg_ids: List[str] = []
        kf_paths: List[str] = []
        with self._connect() as conn:
            seg_rows = conn.execute(
                "SELECT segment_id, payload_json FROM scene_segments WHERE asset_id = ?",
                (asset_id,),
            ).fetchall()
            for r in seg_rows:
                deleted_seg_ids.append(str(r["segment_id"]))
                try:
                    seg_obj = SceneSegment.model_validate_json(r["payload_json"])
                    kf_paths.extend(seg_obj.keyframe_paths or [])
                except Exception:
                    pass

            if deleted_seg_ids:
                ph = ",".join("?" for _ in deleted_seg_ids)
                conn.execute(f"DELETE FROM frame_analyses WHERE segment_id IN ({ph})", deleted_seg_ids)
                conn.execute(f"DELETE FROM review_feedback WHERE segment_id IN ({ph})", deleted_seg_ids)
            conn.execute("DELETE FROM frame_analyses WHERE asset_id = ?", (asset_id,))
            conn.execute("DELETE FROM transcript_segments WHERE asset_id = ?", (asset_id,))
            conn.execute("DELETE FROM scene_segments WHERE asset_id = ?", (asset_id,))
            conn.execute("DELETE FROM media_assets_ext WHERE asset_id = ?", (asset_id,))

            # Clean up duplicate groups referencing deleted segments
            if deleted_seg_ids:
                del_set = set(deleted_seg_ids)
                dup_rows = conn.execute(
                    "SELECT duplicate_group_id, payload_json FROM duplicate_groups"
                ).fetchall()
                for dr in dup_rows:
                    gid = str(dr["duplicate_group_id"])
                    try:
                        grp = DuplicateGroup.model_validate_json(dr["payload_json"])
                    except Exception:
                        continue
                    remaining = [sid for sid in grp.segment_ids if sid not in del_set]
                    if len(remaining) == len(grp.segment_ids):
                        continue
                    if len(remaining) < 2:
                        conn.execute("DELETE FROM duplicate_groups WHERE duplicate_group_id = ?", (gid,))
                        for rem_sid in remaining:
                            srow = conn.execute(
                                "SELECT payload_json FROM scene_segments WHERE segment_id = ?",
                                (rem_sid,),
                            ).fetchone()
                            if srow:
                                rem_seg = SceneSegment.model_validate_json(srow["payload_json"])
                                rem_seg.duplicate_group_id = None
                                rem_seg.is_duplicate_recommended = False
                                conn.execute(
                                    "UPDATE scene_segments SET duplicate_group_id = NULL, payload_json = ? WHERE segment_id = ?",
                                    (rem_seg.model_dump_json(), rem_sid),
                                )
                    else:
                        grp.segment_ids = remaining
                        if grp.recommended_keep_segment in del_set:
                            grp.recommended_keep_segment = remaining[0]
                        conn.execute(
                            "UPDATE duplicate_groups SET payload_json = ? WHERE duplicate_group_id = ?",
                            (grp.model_dump_json(), gid),
                        )

        # Remove cached keyframes strictly inside project's inspection/keyframes dir
        kf_root = (project_dir(self.project_id) / "inspection" / "keyframes").resolve()
        for kp in kf_paths:
            try:
                p = Path(kp).resolve()
                if p.exists() and p.is_file() and kf_root in p.parents:
                    p.unlink()
            except Exception:
                pass
        return len(deleted_seg_ids)

    # ---------------- scene_segments ---------------- #
    def _segment_row_tuple(self, seg: SceneSegment) -> tuple:
        updated_at = seg.updated_at or _now_iso()
        if seg.updated_at != updated_at:
            seg = seg.model_copy(update={"updated_at": updated_at})
        has_issues = 1 if (seg.quality and len(seg.quality.issues) > 0) else 0
        overall_score = float(seg.score.overall) if seg.score else 0.0
        subjects_json = json.dumps(seg.subjects or [], ensure_ascii=False)
        payload = seg.model_dump_json()
        return (
            seg.segment_id,
            seg.project_id or self.project_id,
            seg.asset_id,
            seg.media_type,
            seg.review_status,
            1 if seg.is_favorite else 0,
            seg.scene_type or "unknown",
            1 if seg.has_speech else 0,
            overall_score,
            has_issues,
            seg.duplicate_group_id,
            seg.capture_time or "",
            int(seg.source_start_us),
            int(seg.source_end_us),
            seg.selection_order,
            subjects_json,
            payload,
            updated_at,
        )

    _UPSERT_SEG_SQL = """
        INSERT INTO scene_segments (
            segment_id, project_id, asset_id, media_type, review_status,
            is_favorite, scene_type, has_speech, overall_score, has_issues,
            duplicate_group_id, capture_time, source_start_us, source_end_us,
            selection_order, subjects_json, payload_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(segment_id) DO UPDATE SET
            project_id=excluded.project_id,
            asset_id=excluded.asset_id,
            media_type=excluded.media_type,
            review_status=excluded.review_status,
            is_favorite=excluded.is_favorite,
            scene_type=excluded.scene_type,
            has_speech=excluded.has_speech,
            overall_score=excluded.overall_score,
            has_issues=excluded.has_issues,
            duplicate_group_id=excluded.duplicate_group_id,
            capture_time=excluded.capture_time,
            source_start_us=excluded.source_start_us,
            source_end_us=excluded.source_end_us,
            selection_order=excluded.selection_order,
            subjects_json=excluded.subjects_json,
            payload_json=excluded.payload_json,
            updated_at=excluded.updated_at
    """

    def replace_segments_for_asset(self, asset_id: str, segments: List[SceneSegment]) -> None:
        new_ids = {s.segment_id for s in segments}
        with self._transaction() as conn:
            old_rows = conn.execute(
                "SELECT segment_id FROM scene_segments WHERE asset_id = ?",
                (asset_id,),
            ).fetchall()
            stale_ids = [r["segment_id"] for r in old_rows if r["segment_id"] not in new_ids]
            if stale_ids:
                placeholders = ",".join("?" for _ in stale_ids)
                conn.execute(
                    f"DELETE FROM frame_analyses WHERE segment_id IN ({placeholders})",
                    stale_ids,
                )
            conn.execute("DELETE FROM scene_segments WHERE asset_id = ?", (asset_id,))
            if segments:
                conn.executemany(
                    self._UPSERT_SEG_SQL,
                    [self._segment_row_tuple(s) for s in segments],
                )

    def upsert_segment(self, seg: SceneSegment) -> None:
        with self._transaction() as conn:
            conn.execute(self._UPSERT_SEG_SQL, self._segment_row_tuple(seg))

    def save_caption(self, original: SceneSegment, key: str, description: str) -> bool:
        """Write just the caption into the current row, preserving concurrent reviews."""
        with self._transaction() as conn:
            row = conn.execute(
                "SELECT payload_json FROM scene_segments WHERE segment_id = ?", (original.segment_id,)
            ).fetchone()
            if not row:
                return False
            seg = SceneSegment.model_validate_json(row["payload_json"])
            if (seg.asset_id != original.asset_id or seg.keyframe_paths != original.keyframe_paths
                    or seg.source_start_us != original.source_start_us or seg.source_end_us != original.source_end_us):
                return False
            seg.summary = description
            seg.caption_key = key
            seg.updated_at = _now_iso()
            conn.execute(self._UPSERT_SEG_SQL, self._segment_row_tuple(seg))
            return True

    def upsert_segments(self, segments: List[SceneSegment]) -> None:
        if not segments:
            return
        with self._transaction() as conn:
            conn.executemany(
                self._UPSERT_SEG_SQL,
                [self._segment_row_tuple(s) for s in segments],
            )

    def get_segment(self, segment_id: str) -> Optional[SceneSegment]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT payload_json FROM scene_segments WHERE segment_id = ?",
                (segment_id,),
            ).fetchone()
            if not row:
                return None
            return SceneSegment.model_validate_json(row["payload_json"])

    def delete_segment(self, segment_id: str) -> None:
        with self._transaction() as conn:
            conn.execute("DELETE FROM frame_analyses WHERE segment_id = ?", (segment_id,))
            conn.execute("UPDATE transcript_segments SET segment_id = NULL WHERE segment_id = ?", (segment_id,))
            conn.execute("DELETE FROM scene_segments WHERE segment_id = ?", (segment_id,))

    def list_segments(
        self,
        asset_id: Optional[Union[str, Sequence[str]]] = None,
        review_status: Optional[Union[str, Sequence[str]]] = None,
        scene_type: Optional[str] = None,
        subject: Optional[str] = None,
        has_speech: Optional[bool] = None,
        min_score: Optional[float] = None,
        only_issues: bool = False,
        only_duplicates: bool = False,
        only_unreviewed: bool = False,
        only_favorites: bool = False,
        sort_by: str = "capture_time",
        sort_desc: bool = False,
    ) -> List[SceneSegment]:
        clauses: List[str] = []
        params: List[Any] = []

        if asset_id is not None:
            if isinstance(asset_id, str):
                if asset_id:
                    clauses.append("asset_id = ?")
                    params.append(asset_id)
            else:
                aids = [a for a in asset_id if a]
                if aids:
                    clauses.append(f"asset_id IN ({','.join('?' for _ in aids)})")
                    params.extend(aids)

        if review_status is not None:
            if isinstance(review_status, str):
                if review_status:
                    clauses.append("review_status = ?")
                    params.append(review_status)
            else:
                statuses = [s for s in review_status if s]
                if statuses:
                    clauses.append(f"review_status IN ({','.join('?' for _ in statuses)})")
                    params.extend(statuses)

        if scene_type:
            clauses.append("scene_type = ?")
            params.append(scene_type)

        if subject:
            clauses.append("LOWER(subjects_json) LIKE ?")
            params.append(f"%{subject.strip().lower()}%")

        if has_speech is not None:
            clauses.append("has_speech = ?")
            params.append(1 if has_speech else 0)

        if min_score is not None:
            clauses.append("overall_score >= ?")
            params.append(float(min_score))

        if only_issues:
            clauses.append("has_issues = 1")

        if only_duplicates:
            clauses.append("duplicate_group_id IS NOT NULL AND duplicate_group_id != ''")

        if only_unreviewed:
            clauses.append("review_status = 'UNREVIEWED'")

        if only_favorites:
            clauses.append("is_favorite = 1")

        direction = "DESC" if sort_desc else "ASC"
        sort_map = {
            "capture_time": f"capture_time {direction}, asset_id {direction}, source_start_us {direction}",
            "overall_score": f"overall_score {direction}, capture_time ASC, source_start_us ASC",
            "score": f"overall_score {direction}, capture_time ASC, source_start_us ASC",
            "duration": f"(source_end_us - source_start_us) {direction}, capture_time ASC, source_start_us ASC",
            "source_start": f"asset_id ASC, source_start_us {direction}",
            "source_start_us": f"asset_id ASC, source_start_us {direction}",
            "selection_order": (
                f"CASE WHEN selection_order IS NULL THEN 1 ELSE 0 END ASC, "
                f"selection_order {direction}, capture_time ASC, source_start_us ASC"
            ),
            "updated_at": f"updated_at {direction}, source_start_us ASC",
            "review_status": f"review_status {direction}, overall_score DESC, source_start_us ASC",
        }
        order_sql = sort_map.get(sort_by, sort_map["capture_time"])

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT payload_json FROM scene_segments {where_sql} ORDER BY {order_sql}"

        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()

        segments = [SceneSegment.model_validate_json(r["payload_json"]) for r in rows]

        # Exact subject check to avoid false matches against JSON punctuation
        if subject:
            needle = subject.strip().lower()
            segments = [
                seg for seg in segments
                if any(needle in s.lower() for s in seg.subjects)
            ]

        return segments

    # ---------------- frame_analyses ---------------- #
    def replace_frames_for_segment(self, segment_id: str, frames: List[FrameAnalysis]) -> None:
        with self._transaction() as conn:
            conn.execute("DELETE FROM frame_analyses WHERE segment_id = ?", (segment_id,))
            if frames:
                conn.executemany(
                    """
                    INSERT INTO frame_analyses (
                        frame_id, segment_id, asset_id, timestamp_us, phash, payload_json
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(frame_id) DO UPDATE SET
                        segment_id=excluded.segment_id,
                        asset_id=excluded.asset_id,
                        timestamp_us=excluded.timestamp_us,
                        phash=excluded.phash,
                        payload_json=excluded.payload_json
                    """,
                    [
                        (
                            f.frame_id,
                            segment_id,
                            f.asset_id,
                            int(f.timestamp_us),
                            f.phash or "",
                            f.model_dump_json(),
                        )
                        for f in frames
                    ],
                )

    def list_frames(self, segment_id: Optional[str] = None) -> List[FrameAnalysis]:
        with self._connect() as conn:
            if segment_id:
                rows = conn.execute(
                    "SELECT payload_json FROM frame_analyses WHERE segment_id = ? ORDER BY timestamp_us ASC",
                    (segment_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT payload_json FROM frame_analyses ORDER BY segment_id ASC, timestamp_us ASC"
                ).fetchall()
            return [FrameAnalysis.model_validate_json(r["payload_json"]) for r in rows]

    # ---------------- transcript_segments ---------------- #
    def replace_transcripts_for_asset(self, asset_id: str, items: List[TranscriptSegmentItem]) -> None:
        with self._transaction() as conn:
            conn.execute("DELETE FROM transcript_segments WHERE asset_id = ?", (asset_id,))
            if items:
                conn.executemany(
                    """
                    INSERT INTO transcript_segments (
                        transcript_id, asset_id, segment_id, start_us, end_us, is_silence, payload_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(transcript_id) DO UPDATE SET
                        asset_id=excluded.asset_id,
                        segment_id=excluded.segment_id,
                        start_us=excluded.start_us,
                        end_us=excluded.end_us,
                        is_silence=excluded.is_silence,
                        payload_json=excluded.payload_json
                    """,
                    [
                        (
                            t.transcript_id,
                            asset_id,
                            t.segment_id,
                            int(t.start_us),
                            int(t.end_us),
                            1 if t.is_silence else 0,
                            t.model_dump_json(),
                        )
                        for t in items
                    ],
                )

    def list_transcripts(
        self,
        asset_id: Optional[str] = None,
        segment_id: Optional[str] = None,
    ) -> List[TranscriptSegmentItem]:
        clauses: List[str] = []
        params: List[Any] = []
        if asset_id:
            clauses.append("asset_id = ?")
            params.append(asset_id)
        if segment_id:
            clauses.append("segment_id = ?")
            params.append(segment_id)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT payload_json FROM transcript_segments {where_sql} ORDER BY asset_id ASC, start_us ASC"
        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
            return [TranscriptSegmentItem.model_validate_json(r["payload_json"]) for r in rows]

    # ---------------- duplicate_groups ---------------- #
    def replace_duplicate_groups(self, groups: List[DuplicateGroup]) -> None:
        with self._transaction() as conn:
            conn.execute("DELETE FROM duplicate_groups")
            if groups:
                conn.executemany(
                    """
                    INSERT INTO duplicate_groups (
                        duplicate_group_id, project_id, similarity, recommended_keep_segment, payload_json
                    ) VALUES (?, ?, ?, ?, ?)
                    """,
                    [
                        (
                            g.duplicate_group_id,
                            g.project_id or self.project_id,
                            float(g.similarity),
                            g.recommended_keep_segment or "",
                            g.model_dump_json(),
                        )
                        for g in groups
                    ],
                )

    def list_duplicate_groups(self) -> List[DuplicateGroup]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM duplicate_groups ORDER BY similarity DESC, duplicate_group_id ASC"
            ).fetchall()
            return [DuplicateGroup.model_validate_json(r["payload_json"]) for r in rows]

    # ---------------- review_feedback ---------------- #
    def add_feedback(self, record: ReviewFeedbackRecord) -> None:
        created_at = record.created_at or _now_iso()
        if record.created_at != created_at:
            record = record.model_copy(update={"created_at": created_at})
        with self._transaction() as conn:
            conn.execute(
                """
                INSERT INTO review_feedback (
                    feedback_id, project_id, segment_id, action, created_at, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(feedback_id) DO UPDATE SET
                    action=excluded.action,
                    created_at=excluded.created_at,
                    payload_json=excluded.payload_json
                """,
                (
                    record.feedback_id,
                    record.project_id or self.project_id,
                    record.segment_id,
                    record.action,
                    created_at,
                    record.model_dump_json(),
                ),
            )

    def list_feedback(
        self,
        segment_id: Optional[str] = None,
        limit: int = 200,
    ) -> List[ReviewFeedbackRecord]:
        lim = max(1, int(limit))
        with self._connect() as conn:
            if segment_id:
                rows = conn.execute(
                    "SELECT payload_json FROM review_feedback WHERE segment_id = ? ORDER BY seq DESC LIMIT ?",
                    (segment_id, lim),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT payload_json FROM review_feedback ORDER BY seq DESC LIMIT ?",
                    (lim,),
                ).fetchall()
            return [ReviewFeedbackRecord.model_validate_json(r["payload_json"]) for r in rows]

    # ---------------- command_logs ---------------- #
    def append_command_log(self, entry: Dict[str, Any]) -> None:
        data = dict(entry)
        command_id = str(data.get("command_id") or data.get("commandId") or uuid.uuid4().hex[:12])
        command_type = str(data.get("type") or data.get("command_type") or "")
        source = str(data.get("source") or "ui")
        can_undo = bool(data.get("can_undo", data.get("canUndo", True)))
        undone = bool(data.get("undone", False))
        created_at = str(data.get("created_at") or data.get("createdAt") or _now_iso())

        data["command_id"] = command_id
        data.setdefault("commandId", command_id)
        data["can_undo"] = can_undo
        data["undone"] = undone
        data["created_at"] = created_at

        payload = json.dumps(data, ensure_ascii=False)
        with self._transaction() as conn:
            conn.execute(
                """
                INSERT INTO command_logs (
                    command_id, command_type, source, can_undo, undone, created_at, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(command_id) DO UPDATE SET
                    command_type=excluded.command_type,
                    source=excluded.source,
                    can_undo=excluded.can_undo,
                    undone=excluded.undone,
                    created_at=excluded.created_at,
                    payload_json=excluded.payload_json
                """,
                (
                    command_id,
                    command_type,
                    source,
                    1 if can_undo else 0,
                    1 if undone else 0,
                    created_at,
                    payload,
                ),
            )

    def list_command_logs(self, limit: int = 100) -> List[Dict[str, Any]]:
        lim = max(1, int(limit))
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT payload_json, undone, can_undo FROM command_logs ORDER BY seq DESC LIMIT ?",
                (lim,),
            ).fetchall()
        out: List[Dict[str, Any]] = []
        for r in rows:
            item = json.loads(r["payload_json"])
            item["undone"] = bool(r["undone"])
            item["can_undo"] = bool(r["can_undo"])
            out.append(item)
        return out

    def get_last_undoable_command(self) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT payload_json, undone, can_undo
                FROM command_logs
                WHERE undone = 0 AND can_undo = 1 AND UPPER(command_type) != 'UNDO'
                ORDER BY seq DESC
                LIMIT 1
                """
            ).fetchone()
        if not row:
            return None
        item = json.loads(row["payload_json"])
        item["undone"] = bool(row["undone"])
        item["can_undo"] = bool(row["can_undo"])
        return item

    def mark_command_undone(self, command_id: str) -> None:
        with self._transaction() as conn:
            row = conn.execute(
                "SELECT payload_json FROM command_logs WHERE command_id = ?",
                (command_id,),
            ).fetchone()
            if not row:
                return
            data = json.loads(row["payload_json"])
            data["undone"] = True
            conn.execute(
                "UPDATE command_logs SET undone = 1, payload_json = ? WHERE command_id = ?",
                (json.dumps(data, ensure_ascii=False), command_id),
            )

    # ---------------- inspection_meta ---------------- #
    def set_meta(self, key: str, value: Any) -> None:
        now_str = _now_iso()
        val_json = json.dumps(value, ensure_ascii=False)
        with self._transaction() as conn:
            conn.execute(
                """
                INSERT INTO inspection_meta (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json=excluded.value_json,
                    updated_at=excluded.updated_at
                """,
                (key, val_json, now_str),
            )

    def get_meta(self, key: str, default: Any = None) -> Any:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value_json FROM inspection_meta WHERE key = ?",
                (key,),
            ).fetchone()
        if not row:
            return default
        try:
            return json.loads(row["value_json"])
        except Exception:
            return default

    # ---------------- Subtitle -> Transcript sync ---------------- #
    def sync_subtitles_to_transcripts(self, project: ProjectState, *, only_asset_id: Optional[str] = None) -> int:
        """
        Convert `project.subtitles` into `TranscriptSegmentItem`s, link each to
        its best-overlapping `SceneSegment` by source time, update
        `SceneSegment.has_speech` and `transcript_snippet`, and persist both.
        Background recognition updates just one asset at a time. Other callers
        can omit only_asset_id to refresh the full project.
        Returns the total number of synced TranscriptSegmentItems.
        """
        subs_by_asset: Dict[str, List[Any]] = {}
        for sub in project.subtitles or []:
            if getattr(sub, "deleted", False):
                continue
            aid = str(getattr(sub, "asset_id", "") or "").strip()
            if not aid or (only_asset_id is not None and aid != only_asset_id):
                continue
            subs_by_asset.setdefault(aid, []).append(sub)

        all_segments = self.list_segments(asset_id=only_asset_id, sort_by="source_start_us")
        segs_by_asset: Dict[str, List[SceneSegment]] = {}
        for seg in all_segments:
            segs_by_asset.setdefault(seg.asset_id, []).append(seg)

        target_asset_ids = ({only_asset_id} if only_asset_id is not None else
                            set(subs_by_asset) | {a.id for a in (project.assets or [])})
        total_synced = 0
        segments_to_update: List[SceneSegment] = []
        now_str = _now_iso()

        for aid in sorted(target_asset_ids):
            raw_subs = sorted(subs_by_asset.get(aid, []), key=lambda s: float(s.source_start))
            asset_segs = segs_by_asset.get(aid, [])
            transcript_items: List[TranscriptSegmentItem] = []

            for sub in raw_subs:
                start_sec = max(0.0, float(sub.source_start))
                end_sec = max(start_sec, float(sub.source_end))
                start_us = sec_to_us(start_sec)
                end_us = max(start_us, sec_to_us(end_sec))

                # Pick SceneSegment with maximum source-time overlap
                best_seg_id: Optional[str] = None
                best_overlap = -1
                for seg in asset_segs:
                    ov = min(end_us, seg.source_end_us) - max(start_us, seg.source_start_us)
                    if ov > 0 and ov > best_overlap:
                        best_overlap = ov
                        best_seg_id = seg.segment_id
                    elif ov == 0 and start_us == end_us and seg.source_start_us <= start_us <= seg.source_end_us:
                        if best_overlap < 0:
                            best_overlap = 0
                            best_seg_id = seg.segment_id

                word_items: List[TranscriptWordItem] = []
                for w in getattr(sub, "words", []) or []:
                    if getattr(w, "deleted", False):
                        continue
                    ws = max(0.0, float(w.start))
                    we = max(ws, float(w.end))
                    word_items.append(
                        TranscriptWordItem(
                            word=str(w.word),
                            start_us=sec_to_us(ws),
                            end_us=max(sec_to_us(ws), sec_to_us(we)),
                            start=round(ws, 4),
                            end=round(we, 4),
                        )
                    )

                transcript_items.append(
                    TranscriptSegmentItem(
                        transcript_id=str(sub.id),
                        asset_id=aid,
                        segment_id=best_seg_id,
                        start_us=start_us,
                        end_us=end_us,
                        start_time=round(start_sec, 4),
                        end_time=round(end_sec, 4),
                        text=str(sub.text or ""),
                        speaker_id=sub.speaker_id or "speaker_0",
                        words=word_items,
                        is_silence=bool(getattr(sub, "is_silence", False)),
                    )
                )

            self.replace_transcripts_for_asset(aid, transcript_items)
            total_synced += len(transcript_items)

            # Update SceneSegment.has_speech & transcript_snippet from overlapping non-silence speech
            speech_items = [t for t in transcript_items if (not t.is_silence) and t.text.strip()]
            for seg in asset_segs:
                overlapping_texts: List[str] = []
                for t in speech_items:
                    ov = min(t.end_us, seg.source_end_us) - max(t.start_us, seg.source_start_us)
                    if ov > 0 or t.segment_id == seg.segment_id:
                        overlapping_texts.append(t.text.strip())
                new_has_speech = len(overlapping_texts) > 0
                raw_snippet = " ".join(overlapping_texts)
                new_snippet = raw_snippet if len(raw_snippet) <= 240 else (raw_snippet[:237] + "...")
                if seg.has_speech != new_has_speech or seg.transcript_snippet != new_snippet:
                    seg.has_speech = new_has_speech
                    seg.transcript_snippet = new_snippet
                    seg.updated_at = now_str
                    segments_to_update.append(seg)

        if segments_to_update:
            self.upsert_segments(segments_to_update)

        return total_synced
