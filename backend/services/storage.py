from copy import deepcopy
import json
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from config import PROJECTS_DIR
from models import BgmClip, MediaAsset, ProjectState, SubtitleSegment, TimelineClip, VoiceoverClip

_project_lock = threading.RLock()
_last_snapshot_ts: Dict[str, float] = {}
MAX_BACKUP_SNAPSHOTS = 12
SNAPSHOT_MIN_INTERVAL_SEC = 15.0


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def project_dir(project_id: str) -> Path:
    safe_id = Path(project_id).name
    return PROJECTS_DIR / safe_id


def project_json_path(project_id: str) -> Path:
    return project_dir(project_id) / "project.json"


def project_backup_path(project_id: str) -> Path:
    return project_dir(project_id) / "project.backup.json"


def project_backups_dir(project_id: str) -> Path:
    return project_dir(project_id) / "backups"


def evaluate_speed_curve_at(curve, u: float) -> float:
    """Evaluate piecewise-linear speed multiplier at normalized source position u in [0, 1]."""
    if not curve or len(curve) < 2:
        return 1.0
    pts = sorted(curve, key=lambda p: p.x)
    u = max(0.0, min(1.0, u))
    if u <= pts[0].x:
        return max(0.1, min(6.0, float(pts[0].y)))
    if u >= pts[-1].x:
        return max(0.1, min(6.0, float(pts[-1].y)))
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        if a.x <= u <= b.x:
            span = max(1e-5, b.x - a.x)
            t = (u - a.x) / span
            return max(0.1, min(6.0, float(a.y + (b.y - a.y) * t)))
    return 1.0


def clip_has_speed_curve(clip: TimelineClip) -> bool:
    return (
        getattr(clip, "speed_curve_preset", "none") != "none"
        and len(getattr(clip, "speed_curve", []) or []) >= 2
    )


def speed_curve_segments(clip: TimelineClip) -> List[Tuple[float, float, float]]:
    """Match the editor's 24 source-time bins for preview, duration and rendering."""
    if not clip_has_speed_curve(clip):
        return []
    start = clip.source_start
    step = (clip.source_end - start) / 24
    return [
        (start + i * step, start + (i + 1) * step, evaluate_speed_curve_at(clip.speed_curve, (i + .5) / 24))
        for i in range(24)
    ]


def _raw_clip_effective_duration(clip: TimelineClip) -> float:
    src_dur = max(0.0, clip.source_end - clip.source_start)
    if src_dur <= 0.0:
        return 0.0
    if not clip_has_speed_curve(clip):
        return src_dur / max(clip.speed, 0.05)
    total = sum((end - start) / speed for start, end, speed in speed_curve_segments(clip))
    return max(0.05, total)


def expand_compound_clip(clip: TimelineClip) -> List[TimelineClip]:
    """Expand a compound TimelineClip into its real underlying child TimelineClips."""
    if not getattr(clip, "is_compound", False) or not getattr(clip, "compound_children", None):
        return [clip]
    children: List[TimelineClip] = []
    cursor = float(clip.timeline_start or 0.0)
    prev_dur = 0.0
    for raw in clip.compound_children:
        if not isinstance(raw, dict):
            continue
        try:
            child = TimelineClip.model_validate(raw)
        except Exception:
            continue
        child.track = clip.track
        if child.disabled:
            continue
        child.disabled = clip.disabled
        duration = clip_effective_duration(child)
        if not children:
            child.transition_in = clip.transition_in.model_copy()
        else:
            cursor -= compute_transition_overlap(child.transition_in.type, child.transition_in.duration,
                                                 prev_dur, duration, cursor)
        child.timeline_start = round(cursor, 4)
        cursor += duration
        prev_dur = duration
        children.append(child)
    return children if children else [clip]


def expand_compound_clips(clips: List[TimelineClip]) -> List[TimelineClip]:
    out: List[TimelineClip] = []
    for c in clips:
        out.extend(expand_compound_clip(c))
    return out


def clip_effective_duration(clip: TimelineClip) -> float:
    if getattr(clip, "is_compound", False) and getattr(clip, "compound_children", None):
        children = expand_compound_clip(clip)
        if children and not (len(children) == 1 and children[0] is clip):
            last = children[-1]
            return max(0.1, last.timeline_start - clip.timeline_start + clip_effective_duration(last))
    return _raw_clip_effective_duration(clip)


def source_offset_to_timeline_offset(clip: TimelineClip, src_offset: float) -> float:
    src_dur = max(0.0, clip.source_end - clip.source_start)
    if src_dur <= 0.0:
        return 0.0
    off = max(0.0, min(src_dur, src_offset))
    if not clip_has_speed_curve(clip):
        return off / max(clip.speed, 0.05)
    stop = clip.source_start + off
    return sum((min(end, stop) - start) / speed
               for start, end, speed in speed_curve_segments(clip) if start < stop)


def compute_transition_overlap(
    tr_type: str, tr_dur: float, prev_dur: float, cur_dur: float, acc_dur: float
) -> float:
    """Single source of truth for V1 xfade overlap across storage, FFmpeg export, and frontend."""
    if not tr_type or tr_type == "none" or prev_dur <= 0 or cur_dur <= 0:
        return 0.0
    return round(min(max(0.1, tr_dur or 0.5), min(prev_dur, cur_dur) * 0.45), 4)


def recompute_v1_timeline(clips: List[TimelineClip], magnet_enabled: bool = True) -> List[TimelineClip]:
    """
    Keep V1 clips tightly packed (accounting for xfade transition overlaps so subtitles/overlays/audio stay 100% synced!)
    when magnet_enabled=True, or preserve intentional gaps when magnet_enabled=False.
    """
    v1_clips = [c for c in clips if c.track == "V1"]
    if not magnet_enabled:
        v1_clips.sort(key=lambda c: c.timeline_start)
    cursor = prev_dur = 0.0
    for c in v1_clips:
        start = cursor if magnet_enabled else max(0.0, c.timeline_start)
        if c.disabled:
            c.timeline_start = round(start, 4)
            continue
        duration = clip_effective_duration(c)
        # Mirror recomputeV1: close collisions, allow transitions only at a seam,
        # and leave intentional non-magnetic gaps in place across save/reload.
        if start <= cursor + 0.002:
            tr = c.transition_in
            overlap = compute_transition_overlap(tr.type, tr.duration, prev_dur, duration, cursor)
            start = max(0.0, cursor - overlap) if overlap else max(start, cursor)
        c.timeline_start = round(start, 4)
        cursor = start + duration
        prev_dur = duration
    return clips


def audio_source_end(item: BgmClip | VoiceoverClip) -> float:
    """Older audio clips store a zero out point to mean the end of the file."""
    return item.source_end if item.source_end > item.source_start else item.duration


def non_video_duration(p: ProjectState, *, audio_only: bool = False, subtitles: bool = True) -> float:
    ends = [0.0]
    for item in (*p.bgm_clips, *p.voiceover_clips):
        if not item.disabled:
            ends.append(item.timeline_start + max(0, audio_source_end(item) - item.source_start) / item.speed)
    if not audio_only:
        for item in (*p.text_overlays, *p.sticker_clips, *p.effect_clips):
            if not getattr(item, "disabled", False):
                ends.append(item.timeline_start + item.duration)
        if subtitles:
            ends.extend(s.timeline_end or 0 for s in p.subtitles if not s.deleted and not s.is_silence and s.text.strip())
    return max(ends)


def map_subtitles_to_timeline(project: ProjectState) -> List[Dict]:
    """Map active SubtitleSegments (both independent track subtitles & V1-bound transcripts) onto the timeline."""
    magnet_enabled = getattr(project, "magnet_enabled", True)
    expanded_clips = expand_compound_clips(project.clips)
    recompute_v1_timeline(expanded_clips, magnet_enabled)
    active_v1 = [c for c in expanded_clips if c.track == "V1" and not c.disabled]
    sec_enabled = getattr(project.subtitle_style, "secondary_enabled", True)
    mapped: List[Dict] = []

    for sub in project.subtitles:
        if sub.deleted or sub.is_silence or not sub.text.strip():
            continue
        primary_txt = sub.text.strip()
        secondary_txt = getattr(sub, "secondary_text", "").strip() if sec_enabled else ""
        full_text = f"{primary_txt}\n{secondary_txt}" if secondary_txt else primary_txt
        t_idx = int(getattr(sub, "track_index", 0) or 0)
        style_override = getattr(sub, "style_override", None)

        # Standalone / independent timeline subtitle (decoupled from any V1 clip)
        if (sub.timeline_start is not None and sub.timeline_end is not None) or not (sub.asset_id or "").strip():
            tl_s = max(0.0, float(sub.timeline_start if sub.timeline_start is not None else sub.source_start))
            tl_e = float(sub.timeline_end if sub.timeline_end is not None else sub.source_end)
            if tl_e - tl_s < 0.06:
                continue
            mapped.append(
                {
                    "id": sub.id,
                    "text": full_text,
                    "primary_text": primary_txt,
                    "secondary_text": secondary_txt,
                    "start": round(tl_s, 3),
                    "end": round(tl_e, 3),
                    "clip_id": "",
                    "track_index": t_idx,
                    "is_standalone": True,
                    "words": [{"word": word.word, "start": round(max(tl_s, min(tl_e, word.start)), 3),
                               "end": round(max(tl_s, min(tl_e, word.end)), 3)}
                              for word in sub.words if not word.deleted],
                    "style_override": style_override,
                }
            )
            continue

        for clip in active_v1:
            if clip.asset_id != sub.asset_id:
                continue
            ov_start = max(sub.source_start, clip.source_start)
            ov_end = min(sub.source_end, clip.source_end)
            if ov_end - ov_start < 0.06:
                continue
            tl_start = clip.timeline_start + source_offset_to_timeline_offset(clip, ov_start - clip.source_start)
            tl_end = clip.timeline_start + source_offset_to_timeline_offset(clip, ov_end - clip.source_start)
            mapped_words = []
            for w in getattr(sub, "words", None) or []:
                if getattr(w, "deleted", False):
                    continue
                if w.end < ov_start or w.start > ov_end:
                    continue
                ws = max(ov_start, w.start)
                we = min(ov_end, w.end)
                mapped_words.append(
                    {
                        "word": w.word,
                        "start": round(clip.timeline_start + source_offset_to_timeline_offset(clip, ws - clip.source_start), 3),
                        "end": round(clip.timeline_start + source_offset_to_timeline_offset(clip, we - clip.source_start), 3),
                    }
                )
            mapped.append(
                {
                    "id": sub.id,
                    "text": full_text,
                    "primary_text": primary_txt,
                    "secondary_text": secondary_txt,
                    "start": round(tl_start, 3),
                    "end": round(tl_end, 3),
                    "clip_id": clip.id,
                    "track_index": t_idx,
                    "is_standalone": False,
                    "words": mapped_words,
                    "style_override": style_override,
                }
            )
    mapped.sort(key=lambda x: (x["start"], x.get("track_index", 0)))
    return mapped


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with tmp.open("xb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        for attempt in range(5):
            try:
                tmp.replace(path)
                return
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.04 * (attempt + 1))
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    _atomic_write_bytes(path, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"))


def _parse_project(data: bytes, project_id: str) -> ProjectState:
    project = ProjectState.model_validate_json(data)
    if project.id != project_id:
        raise ValueError("工程文件与当前工程不匹配")
    return project


def _read_project(project_id: str) -> ProjectState:
    try:
        return _parse_project(project_json_path(project_id).read_bytes(), project_id)
    except (FileNotFoundError, ValueError):
        # A valid JSON object with missing fields can also be a damaged draft.
        backup = project_backup_path(project_id)
        if not backup.is_file():
            raise
        return _parse_project(backup.read_bytes(), project_id)


def create_project(name: str = "未命名 Vlog 草稿", aspect_ratio: str = "16:9") -> ProjectState:
    with _project_lock:
        pid = f"proj_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
        pdir = project_dir(pid)
        for sub in ("media", "proxies", "audio", "exports", "thumbs", "backups"):
            (pdir / sub).mkdir(parents=True, exist_ok=True)
        ts = now_iso()
        proj = ProjectState(
            id=pid,
            name=name.strip() or "未命名 Vlog 草稿",
            created_at=ts,
            updated_at=ts,
            aspect_ratio=aspect_ratio,  # type: ignore[arg-type]
        )
        save_project(proj)
        return proj


def load_project(project_id: str) -> ProjectState:
    with _project_lock:
        proj = _read_project(project_id)
        # Migrate old drafts in memory before the user changes the active layout.
        for seq in proj.sequences:
            for key, value in seq:
                if value is None:
                    setattr(seq, key, deepcopy(getattr(proj, key)))
        for asset in proj.assets:
            asset.source_missing = not Path(asset.source_path).exists()
            if (
                getattr(asset, "media_type", "video") == "image"
                or Path(asset.source_path).suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
            ):
                asset.media_type = "image"
                if not getattr(asset, "image_url", None):
                    asset.image_url = f"/api/projects/{proj.id}/assets/{asset.id}/image"
        recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
        return proj


def list_project_backups(project_id: str) -> List[Dict[str, Any]]:
    with _project_lock:
        items: List[Dict[str, Any]] = []
        bpath = project_backup_path(project_id)
        if bpath.exists():
            st = bpath.stat()
            items.append(
                {
                    "filename": "project.backup.json",
                    "label": "上一次保存快照 (即时滚动备份)",
                    "updated_at": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
                    "size_kb": round(st.st_size / 1024.0, 1),
                }
            )
        bdir = project_backups_dir(project_id)
        if bdir.exists():
            snaps = sorted(bdir.glob("snap_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
            for sp in snaps:
                st = sp.stat()
                items.append(
                    {
                        "filename": sp.name,
                        "label": f"历史快照 · {datetime.fromtimestamp(st.st_mtime).strftime('%m-%d %H:%M:%S')}",
                        "updated_at": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
                        "size_kb": round(st.st_size / 1024.0, 1),
                    }
                )
        return items


def restore_project_backup(project_id: str, filename: Optional[str] = None) -> ProjectState:
    with _project_lock:
        if filename and filename != "project.backup.json":
            target = project_backups_dir(project_id) / Path(filename).name
        else:
            target = project_backup_path(project_id)
        if not target.exists():
            raise FileNotFoundError("当前工程尚无可用的自动备份快照")
        snapshot = target.read_bytes()
        proj = _parse_project(snapshot, project_id)
        # Restoring an old snapshot is a new edit. Never reuse its revision number.
        try:
            proj.revision = max(proj.revision, _read_project(project_id).revision)
        except (FileNotFoundError, ValueError):
            # Explicit recovery from an archive also works if both live copies are damaged.
            pass
        try:
            return save_project(proj)
        except OSError:
            # A locked main file can fail after save_project rotated the rolling backup.
            # Keep the requested snapshot available for retry.
            if target == project_backup_path(project_id) and target.read_bytes() != snapshot:
                _atomic_write_bytes(target, snapshot)
            raise


def save_project(project: ProjectState) -> ProjectState:
    with _project_lock:
        pdir = project_dir(project.id)
        pdir.mkdir(parents=True, exist_ok=True)
        recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
        if project.sequences:
            active_index = next((i for i, s in enumerate(project.sequences) if s.id == project.active_sequence_id), 0)
            snapshot = project.snapshot_sequence()
            project.sequences = [s for s in project.sequences if s.id != snapshot.id]
            # Preserve the visible tab order, including when the active tab is first.
            project.sequences.insert(active_index, snapshot)
        updated_at = now_iso()
        next_revision = project.revision + 1
        main_path = project_json_path(project.id)
        # Never replace a working fallback with a corrupt or foreign main file.
        try:
            previous = main_path.read_bytes()
            _parse_project(previous, project.id)
        except (FileNotFoundError, ValueError):
            previous = None
        if previous is not None:
            _atomic_write_bytes(project_backup_path(project.id), previous)
            now_t = time.time()
            last_t = _last_snapshot_ts.get(project.id, 0.0)
            if now_t - last_t >= SNAPSHOT_MIN_INTERVAL_SEC:
                try:
                    bdir = project_backups_dir(project.id)
                    bdir.mkdir(parents=True, exist_ok=True)
                    snap_name = f"snap_{datetime.now().strftime('%Y%m%d_%H%M%S')}_r{next_revision}.json"
                    _atomic_write_bytes(bdir / snap_name, previous)
                    _last_snapshot_ts[project.id] = now_t
                    snaps = sorted(bdir.glob("snap_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
                    for old in snaps[MAX_BACKUP_SNAPSHOTS:]:
                        try:
                            old.unlink()
                        except Exception:
                            pass
                except Exception:
                    pass
        payload = project.model_dump()
        payload.update(revision=next_revision, updated_at=updated_at)
        _atomic_write_json(main_path, payload)
        # Only acknowledge the new revision after the filesystem accepted the replace.
        project.revision = next_revision
        project.updated_at = updated_at
        return project


def mutate_project(project_id: str, mutator: Callable[[ProjectState], Any]) -> Tuple[ProjectState, Any]:
    """Atomically load, mutate, and save a project under _project_lock to prevent lost updates."""
    with _project_lock:
        proj = load_project(project_id)
        result = mutator(proj)
        saved = save_project(proj)
        return saved, result


def mutate_sequence(project_id: str, sequence_id: str, mutator: Callable[[ProjectState], Any]) -> Tuple[ProjectState, Any]:
    """Apply a delayed job to the submitted timeline without activating it."""
    def edit(current: ProjectState):
        target = current.for_sequence(sequence_id)
        result = mutator(target)
        if target is not current:
            # Project assets are shared. Only replace the matching sequence.
            current.assets = target.assets
            snapshot = target.snapshot_sequence()
            current.sequences = [snapshot if s.id == sequence_id else s for s in current.sequences]
        return result

    return mutate_project(project_id, edit)


def _audio_target(project: ProjectState, original: MediaAsset) -> MediaAsset:
    target = next((a for a in project.assets if a.id == original.id), None)
    if target is None or target.source_path != original.source_path:
        raise ValueError("处理期间原素材已移除或重新链接，请重新选择素材")
    return target


def commit_transcription(
    original: ProjectState,
    asset: MediaAsset,
    subtitles: List[SubtitleSegment],
    *,
    clear_existing: bool = False,
) -> ProjectState:
    """Commit only this take's subtitles on the timeline that submitted the job."""
    def apply(current: ProjectState):
        target = _audio_target(current, asset)
        if not clear_existing and ([s for s in current.subtitles if s.asset_id == asset.id] !=
                [s for s in original.subtitles if s.asset_id == asset.id]):
            raise ValueError("识别期间该素材的字幕已更改，已保留手动编辑，请重新识别")
        if clear_existing:
            current.subtitles = [
                s for s in current.subtitles
                if s.asset_id != asset.id and (
                    bool(current.track_locks.get(f"T{s.track_index + 1}"))
                    or (s.asset_id != "" and s.asset_id != asset.id)
                )
            ] + subtitles
        else:
            current.subtitles = [s for s in current.subtitles if s.asset_id != asset.id] + subtitles
        target.transcription_status = "done"
        if subtitles:
            current.subtitle_style.enabled = True

    saved, _ = mutate_sequence(original.id, original.active_sequence_id, apply)
    return saved


def commit_separation(project_id: str, asset: MediaAsset, vocals: Path, background: Path, model: str) -> None:
    def apply(current: ProjectState):
        target = _audio_target(current, asset)
        target.vocals_wav_path = str(vocals)
        target.background_wav_path = str(background)
        target.vocals_url = f"/api/projects/{project_id}/files/audio/{vocals.name}"
        target.background_url = f"/api/projects/{project_id}/files/audio/{background.name}"
        target.separation_status = "done"
        target.separation_model = model

    mutate_project(project_id, apply)


def save_editor_project(project: ProjectState, expected_revision: Optional[int] = None):
    """An autosave must never silently discard work committed by a background job."""
    with _project_lock:
        # Legacy unload clients omit the query parameter but serialize their base revision.
        if expected_revision is None and "revision" in project.model_fields_set:
            expected_revision = project.revision
        current = load_project(project.id)
        if current.revision != expected_revision:
            return {"conflict": current}
        project.revision = current.revision
        return save_project(project)


def duplicate_project(project_id: str, new_name: Optional[str] = None, *,
                      recovery: Optional[ProjectState] = None) -> ProjectState:
    """Clone an existing project (JSON + project-local files) into a fresh project ID."""
    with _project_lock:
        if recovery is not None and (
            recovery.id != project_id or not re.fullmatch(r"proj_[A-Za-z0-9_-]+", project_id)
        ):
            raise ValueError("恢复草稿的工程编号不匹配")
        src = recovery if recovery is not None else load_project(project_id)
        src_dir = project_dir(project_id)
        if recovery is not None and src_dir.resolve() != PROJECTS_DIR.resolve() / project_id:
            raise ValueError("工程目录指向其他位置，无法安全复制")
        # Checkpoint SQLite WAL if an inspection database exists before copying
        src_db = src_dir / "inspection.db"
        if src_db.exists():
            try:
                import sqlite3

                _conn = sqlite3.connect(str(src_db))
                try:
                    _conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                finally:
                    _conn.close()
            except Exception:
                pass
        new_pid = f"proj_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
        dst_dir = project_dir(new_pid)
        skip_generated = shutil.ignore_patterns("exports", "backups", "*.tmp", "*-wal", "*-shm")

        def ignore_source_state(directory, names):
            ignored = skip_generated(directory, names)
            if Path(directory) == src_dir:
                # The copy gets a new ID and a fresh revision history.
                ignored.update({"project.json", "project.backup.json"})
            return ignored

        source_missing = recovery is not None and not src_dir.exists()
        if source_missing:
            # Only an explicit recovery may create a new folder for an orphaned
            # snapshot. The missing original ID must never be recreated.
            dst_dir.mkdir(parents=True, exist_ok=False)
        else:
            shutil.copytree(src_dir, dst_dir, ignore=ignore_source_state)
        dst_db = dst_dir / "inspection.db"
        if dst_db.exists():
            try:
                import sqlite3

                old_url_prefix = f"/api/projects/{project_id}/"
                new_url_prefix = f"/api/projects/{new_pid}/"
                old_dir_bs = str(src_dir)
                new_dir_bs = str(dst_dir)
                old_dir_bs_esc = old_dir_bs.replace("\\", "\\\\")
                new_dir_bs_esc = new_dir_bs.replace("\\", "\\\\")
                old_dir_fs = old_dir_bs.replace("\\", "/")
                new_dir_fs = new_dir_bs.replace("\\", "/")

                _conn = sqlite3.connect(str(dst_db))
                try:
                    for tbl in ("media_assets_ext", "scene_segments", "duplicate_groups", "review_feedback"):
                        try:
                            _conn.execute(f"UPDATE {tbl} SET project_id = ?", (new_pid,))
                        except Exception:
                            pass
                    for tbl in (
                        "media_assets_ext",
                        "scene_segments",
                        "frame_analyses",
                        "duplicate_groups",
                        "review_feedback",
                        "command_logs",
                    ):
                        for col in ("payload_json", "data_json"):
                            try:
                                _conn.execute(
                                    f"UPDATE {tbl} SET {col} = REPLACE("
                                    f"REPLACE("
                                    f"REPLACE("
                                    f"REPLACE("
                                    f"REPLACE({col}, ?, ?), ?, ?), ?, ?), ?, ?), ?, ?)",
                                    (
                                        old_url_prefix,
                                        new_url_prefix,
                                        old_dir_bs_esc,
                                        new_dir_bs_esc,
                                        old_dir_bs,
                                        new_dir_bs,
                                        old_dir_fs,
                                        new_dir_fs,
                                        f'"project_id":"{project_id}"',
                                        f'"project_id":"{new_pid}"',
                                    ),
                                )
                                _conn.execute(
                                    f"UPDATE {tbl} SET {col} = REPLACE({col}, ?, ?)",
                                    (f'"project_id": "{project_id}"', f'"project_id": "{new_pid}"'),
                                )
                            except Exception:
                                pass
                    _conn.commit()
                finally:
                    _conn.close()
            except Exception:
                pass
        for sub in ("media", "proxies", "audio", "exports", "thumbs", "backups"):
            (dst_dir / sub).mkdir(parents=True, exist_ok=True)

        raw = json.dumps(src.model_dump(), ensure_ascii=False)
        # Rebind project-scoped URLs and internal paths
        raw = raw.replace(f"/api/projects/{project_id}/", f"/api/projects/{new_pid}/")
        raw = raw.replace(str(src_dir).replace("\\", "\\\\"), str(dst_dir).replace("\\", "\\\\"))
        raw = raw.replace(str(src_dir).replace("\\", "/"), str(dst_dir).replace("\\", "/"))
        cloned = ProjectState.model_validate(json.loads(raw))
        cloned.id = new_pid
        cloned.name = (new_name or f"{src.name} (副本)").strip()
        cloned.created_at = now_iso()
        cloned.updated_at = now_iso()
        cloned.revision = 0
        if recovery is not None:
            for asset in cloned.assets:
                asset.source_missing = not Path(asset.source_path).is_file()
                if source_missing:
                    asset.proxy_url = asset.thumbnail_url = asset.filmstrip_url = asset.waveform_url = None
                    asset.vocals_url = asset.background_url = asset.audio_url = None
                    asset.vocals_wav_path = asset.background_wav_path = asset.audio_wav_path = None
                    asset.separation_model = None
                if source_missing or asset.proxy_status == "running":
                    asset.proxy_status = "pending"
                if source_missing or asset.separation_status == "running":
                    asset.separation_status = "idle"
                if asset.transcription_status == "running":
                    asset.transcription_status = "idle"
        return save_project(cloned)


def list_projects() -> List[Dict]:
    with _project_lock:
        PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
        items: List[Dict] = []
        for pdir in PROJECTS_DIR.iterdir():
            if not pdir.is_dir() or pdir.name.startswith("_"):
                continue
            try:
                proj = _read_project(pdir.name)
                recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
                total_dur = non_video_duration(proj)
                for c in proj.clips:
                    if not c.disabled:
                        end = c.timeline_start + clip_effective_duration(c)
                        if end > total_dur:
                            total_dur = end
                thumb = proj.assets[0].thumbnail_url if proj.assets else None
                items.append(
                    {
                        "id": proj.id,
                        "name": proj.name or "未命名",
                        "aspect_ratio": proj.aspect_ratio,
                        "updated_at": proj.updated_at,
                        "created_at": proj.created_at,
                        "asset_count": len(proj.assets),
                        "clip_count": len(proj.clips),
                        "duration": round(total_dur, 2),
                        "thumbnail_url": thumb,
                    }
                )
            except Exception:
                continue
        items.sort(key=lambda x: x.get("updated_at", ""), reverse=True)
        return items


def delete_project(project_id: str) -> None:
    with _project_lock:
        pdir = project_dir(project_id)
        if pdir.exists():
            shutil.rmtree(pdir, ignore_errors=True)
