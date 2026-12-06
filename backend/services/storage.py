import json
import shutil
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from config import PROJECTS_DIR
from models import ProjectState, SubtitleSegment, TimelineClip

_project_lock = threading.RLock()


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def project_dir(project_id: str) -> Path:
    safe_id = Path(project_id).name
    return PROJECTS_DIR / safe_id


def project_json_path(project_id: str) -> Path:
    return project_dir(project_id) / "project.json"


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


def clip_effective_duration(clip: TimelineClip) -> float:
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
        u1 = (i + 1) * du
        if target_u <= u0:
            break
        frac = min(1.0, (target_u - u0) / du)
        u_mid = u0 + 0.5 * du * frac
        spd = evaluate_speed_curve_at(clip.speed_curve, u_mid)
        acc += (src_dur * du * frac) / max(0.1, spd)
    return acc


def recompute_v1_timeline(clips: List[TimelineClip], magnet_enabled: bool = True) -> List[TimelineClip]:
    """Keep V1 clips tightly packed when magnet_enabled=True, or preserve intentional gaps when magnet_enabled=False."""
    if magnet_enabled:
        cursor = 0.0
        for c in clips:
            if c.track == "V1":
                c.timeline_start = round(cursor, 4)
                if not c.disabled:
                    cursor += clip_effective_duration(c)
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
    active_v1 = [c for c in project.clips if c.track == "V1" and not c.disabled]
    recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
    mapped: List[Dict] = []

    for sub in project.subtitles:
        if sub.deleted or sub.is_silence or not sub.text.strip():
            continue
        full_text = sub.text.strip()
        if getattr(sub, "secondary_text", "").strip():
            full_text = f"{full_text}\n{sub.secondary_text.strip()}"
        t_idx = int(getattr(sub, "track_index", 0) or 0)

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
                    "primary_text": sub.text.strip(),
                    "secondary_text": getattr(sub, "secondary_text", "").strip(),
                    "start": round(tl_s, 3),
                    "end": round(tl_e, 3),
                    "clip_id": "",
                    "track_index": t_idx,
                    "is_standalone": True,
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
            mapped.append(
                {
                    "id": sub.id,
                    "text": full_text,
                    "primary_text": sub.text.strip(),
                    "secondary_text": getattr(sub, "secondary_text", "").strip(),
                    "start": round(tl_start, 3),
                    "end": round(tl_end, 3),
                    "clip_id": clip.id,
                    "track_index": t_idx,
                    "is_standalone": False,
                }
            )
    mapped.sort(key=lambda x: (x["start"], x.get("track_index", 0)))
    return mapped


def create_project(name: str = "未命名 Vlog 草稿", aspect_ratio: str = "16:9") -> ProjectState:
    with _project_lock:
        pid = f"proj_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
        pdir = project_dir(pid)
        for sub in ("media", "proxies", "audio", "exports", "thumbs"):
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


def project_backup_path(project_id: str) -> Path:
    return project_dir(project_id) / "project.backup.json"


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


def restore_project_backup(project_id: str) -> ProjectState:
    with _project_lock:
        bpath = project_backup_path(project_id)
        if not bpath.exists():
            raise FileNotFoundError("当前工程尚无可用的自动备份快照")
        data = json.loads(bpath.read_text(encoding="utf-8"))
        proj = ProjectState.model_validate(data)
        shutil.copy2(bpath, project_json_path(project_id))
        recompute_v1_timeline(proj.clips, getattr(proj, "magnet_enabled", True))
        return proj


def save_project(project: ProjectState) -> ProjectState:
    with _project_lock:
        pdir = project_dir(project.id)
        pdir.mkdir(parents=True, exist_ok=True)
        recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
        project.updated_at = now_iso()
        main_path = project_json_path(project.id)
        # Preserve previous valid draft as rolling crash-recovery backup
        if main_path.exists() and main_path.stat().st_size > 20:
            try:
                shutil.copy2(main_path, project_backup_path(project.id))
            except Exception:
                pass
        tmp = main_path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(project.model_dump(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        tmp.replace(main_path)
        return project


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
                clips = data.get("clips", [])
                total_dur = 0.0
                for c in clips:
                    if c.get("track", "V1") == "V1" and not c.get("disabled", False):
                        total_dur += max(
                            0.0,
                            (c.get("source_end", 0) - c.get("source_start", 0))
                            / max(c.get("speed", 1.0), 0.05),
                        )
                thumb = None
                assets = data.get("assets", [])
                if assets:
                    thumb = assets[0].get("thumbnail_url")
                items.append(
                    {
                        "id": data["id"],
                        "name": data.get("name", "未命名"),
                        "aspect_ratio": data.get("aspect_ratio", "16:9"),
                        "updated_at": data.get("updated_at", ""),
                        "created_at": data.get("created_at", ""),
                        "asset_count": len(assets),
                        "clip_count": len(clips),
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
