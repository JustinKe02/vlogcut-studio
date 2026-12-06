import json
import shutil
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from config import PROJECTS_DIR
from models import ProjectState, SubtitleSegment, TimelineClip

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


def _raw_clip_effective_duration(clip: TimelineClip) -> float:
    src_dur = max(0.0, clip.source_end - clip.source_start)
    if src_dur <= 0.0:
        return 0.0
    if not clip_has_speed_curve(clip):
        return src_dur / max(clip.speed, 0.05)
    bins = 24
    du = 1.0 / bins
    total = 0.0
    for i in range(bins):
        u_mid = (i + 0.5) * du
        spd = evaluate_speed_curve_at(clip.speed_curve, u_mid)
        total += (src_dur * du) / max(0.1, spd)
    return max(0.05, total)


def expand_compound_clip(clip: TimelineClip) -> List[TimelineClip]:
    """Expand a compound TimelineClip into its real underlying child TimelineClips."""
    if not getattr(clip, "is_compound", False) or not getattr(clip, "compound_children", None):
        return [clip]
    children: List[TimelineClip] = []
    cursor = float(clip.timeline_start or 0.0)
    for idx, raw in enumerate(clip.compound_children):
        if not isinstance(raw, dict):
            continue
        try:
            child = TimelineClip.model_validate(raw)
        except Exception:
            continue
        child.track = clip.track
        if clip.disabled:
            child.disabled = True
        child.timeline_start = round(cursor, 4)
        # Inherit parent transition on first child only
        if idx == 0 and clip.transition_in and clip.transition_in.type != "none":
            child.transition_in = clip.transition_in.model_copy()
        if not child.disabled:
            cursor += _raw_clip_effective_duration(child)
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
            return max(0.05, sum(_raw_clip_effective_duration(ch) for ch in children if not ch.disabled))
    return _raw_clip_effective_duration(clip)


def source_offset_to_timeline_offset(clip: TimelineClip, src_offset: float) -> float:
    src_dur = max(0.0, clip.source_end - clip.source_start)
    if src_dur <= 0.0:
        return 0.0
    off = max(0.0, min(src_dur, src_offset))
    if not clip_has_speed_curve(clip):
        return off / max(clip.speed, 0.05)
    target_u = off / src_dur
    bins = 24
    du = 1.0 / bins
    acc = 0.0
    for i in range(bins):
        u0 = i * du
        if target_u <= u0:
            break
        frac = min(1.0, (target_u - u0) / du)
        u_mid = u0 + 0.5 * du * frac
        spd = evaluate_speed_curve_at(clip.speed_curve, u_mid)
        acc += (src_dur * du * frac) / max(0.1, spd)
    return acc


def compute_transition_overlap(
    tr_type: str, tr_dur: float, prev_dur: float, cur_dur: float, acc_dur: float
) -> float:
    """Single source of truth for V1 xfade overlap across storage, FFmpeg export, and frontend."""
    if not tr_type or tr_type == "none" or prev_dur <= 0.15 or cur_dur <= 0.15:
        return 0.0
    return max(0.0, min(float(tr_dur or 0.0), prev_dur * 0.45, cur_dur * 0.45, acc_dur * 0.45))


def recompute_v1_timeline(clips: List[TimelineClip], magnet_enabled: bool = True) -> List[TimelineClip]:
    """
    Keep V1 clips tightly packed (accounting for xfade transition overlaps so subtitles/overlays/audio stay 100% synced!)
    when magnet_enabled=True, or preserve intentional gaps when magnet_enabled=False.
    """
    if magnet_enabled:
        cursor = 0.0
        prev_dur = 0.0
        has_prev = False
        for c in clips:
            if c.track != "V1":
                continue
            if c.disabled:
                c.timeline_start = round(cursor, 4)
                continue
            cur_dur = clip_effective_duration(c)
            tr_type = c.transition_in.type if c.transition_in else "none"
            tr_dur = c.transition_in.duration if c.transition_in else 0.0
            ov = compute_transition_overlap(tr_type, tr_dur, prev_dur, cur_dur, cursor) if has_prev else 0.0
            start = max(0.0, cursor - ov)
            c.timeline_start = round(start, 4)
            cursor = start + cur_dur
            prev_dur = cur_dur
            has_prev = True
        return clips

    # Non-magnetic V1: preserve user-placed gaps, prevent overlaps among active V1 clips
    v1_clips = [c for c in clips if c.track == "V1"]
    v1_clips.sort(key=lambda c: c.timeline_start)
    cursor = 0.0
    for c in v1_clips:
        start = max(0.0, float(c.timeline_start or 0.0))
        if not c.disabled:
            if start < cursor:
                start = cursor
            c.timeline_start = round(start, 4)
            cursor = start + clip_effective_duration(c)
        else:
            c.timeline_start = round(start, 4)
    return clips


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
            if tl_e - tl_s < 0.08:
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
                    "words": [],
                    "style_override": style_override,
                }
            )
            continue

        for clip in active_v1:
            if clip.asset_id != sub.asset_id:
                continue
            ov_start = max(sub.source_start, clip.source_start)
            ov_end = min(sub.source_end, clip.source_end)
            if ov_end - ov_start < 0.08:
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


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    tmp = path.with_suffix(".tmp")
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    tmp.write_text(text, encoding="utf-8")
    for attempt in range(5):
        try:
            tmp.replace(path)
            return
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.04 * (attempt + 1))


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
        path = project_json_path(project_id)
        bpath = project_backup_path(project_id)
        if not path.exists() and not bpath.exists():
            raise FileNotFoundError(f"工程不存在: {project_id}")
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            if bpath.exists():
                data = json.loads(bpath.read_text(encoding="utf-8"))
            else:
                raise
        proj = ProjectState.model_validate(data)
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
        data = json.loads(target.read_text(encoding="utf-8"))
        proj = ProjectState.model_validate(data)
        shutil.copy2(target, project_json_path(project_id))
        recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
        return proj


def save_project(project: ProjectState) -> ProjectState:
    with _project_lock:
        pdir = project_dir(project.id)
        pdir.mkdir(parents=True, exist_ok=True)
        recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
        project.updated_at = now_iso()
        project.revision = int(getattr(project, "revision", 0) or 0) + 1
        main_path = project_json_path(project.id)
        # Preserve previous valid draft as immediate rolling backup + multi-generation archive
        if main_path.exists() and main_path.stat().st_size > 20:
            try:
                shutil.copy2(main_path, project_backup_path(project.id))
            except Exception:
                pass
            now_t = time.time()
            last_t = _last_snapshot_ts.get(project.id, 0.0)
            if now_t - last_t >= SNAPSHOT_MIN_INTERVAL_SEC:
                try:
                    bdir = project_backups_dir(project.id)
                    bdir.mkdir(parents=True, exist_ok=True)
                    snap_name = f"snap_{datetime.now().strftime('%Y%m%d_%H%M%S')}_r{project.revision}.json"
                    shutil.copy2(main_path, bdir / snap_name)
                    _last_snapshot_ts[project.id] = now_t
                    snaps = sorted(bdir.glob("snap_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
                    for old in snaps[MAX_BACKUP_SNAPSHOTS:]:
                        try:
                            old.unlink()
                        except Exception:
                            pass
                except Exception:
                    pass
        _atomic_write_json(main_path, project.model_dump())
        return project


def mutate_project(project_id: str, mutator: Callable[[ProjectState], Any]) -> Tuple[ProjectState, Any]:
    """Atomically load, mutate, and save a project under _project_lock to prevent lost updates."""
    with _project_lock:
        proj = load_project(project_id)
        result = mutator(proj)
        saved = save_project(proj)
        return saved, result


def duplicate_project(project_id: str, new_name: Optional[str] = None) -> ProjectState:
    """Clone an existing project (JSON + project-local files) into a fresh project ID."""
    with _project_lock:
        src = load_project(project_id)
        src_dir = project_dir(project_id)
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
        shutil.copytree(
            src_dir,
            dst_dir,
            ignore=shutil.ignore_patterns("exports", "backups", "*.tmp", "*-wal", "*-shm"),
        )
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
        (dst_dir / "exports").mkdir(parents=True, exist_ok=True)
        (dst_dir / "backups").mkdir(parents=True, exist_ok=True)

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
        return save_project(cloned)


def list_projects() -> List[Dict]:
    with _project_lock:
        PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
        items: List[Dict] = []
        for pdir in PROJECTS_DIR.iterdir():
            if not pdir.is_dir() or pdir.name.startswith("_"):
                continue
            jpath = pdir / "project.json"
            if not jpath.exists():
                continue
            try:
                data = json.loads(jpath.read_text(encoding="utf-8"))
                proj = ProjectState.model_validate(data)
                recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
                total_dur = 0.0
                for c in proj.clips:
                    if c.track == "V1" and not c.disabled:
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
