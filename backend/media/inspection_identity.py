"""Match an inspection to its source bytes without creating project data."""
from __future__ import annotations

import sqlite3
import uuid
from contextlib import closing
from functools import lru_cache
from pathlib import Path

from media.probe import compute_file_hash
from models import MediaAsset, ProjectState
from services.storage import project_dir


@lru_cache(maxsize=512)
def _digest(path: str, size: int, mtime_ns: int, ctime_ns: int, inode: int) -> str:
    # Include the file's identity and revision in the cache key even on a
    # replacement that retained the name, size and original modification time.
    digest = compute_file_hash(path)
    if not digest:
        # A temporary file lock should not cache a read failure.
        raise OSError("Source file is unavailable")
    return digest


def source_digest(path: str) -> str:
    try:
        stat = Path(path).stat()
        return _digest(path, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino)
    except OSError:
        return ""


def inspected_sources(project_id: str) -> dict[str, tuple[str, str]]:
    """Read just the saved path and probe digest. SegmentStore creates a DB."""
    if not project_id or Path(project_id).name != project_id or project_id == "..":
        return {}
    db = project_dir(project_id) / "inspection.db"
    if not db.is_file():
        return {}
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_assets_ext'"
        ).fetchone():
            return {}
        rows = conn.execute(
            "SELECT asset_id, source_path, file_hash FROM media_assets_ext WHERE project_id=?",
            (project_id,),
        )
        return {aid: (path, digest) for aid, path, digest in rows}


def changed_source(asset: MediaAsset, old_path: str, old_digest: str) -> bool:
    if old_digest:
        return source_digest(asset.source_path) != old_digest
    # A missing file can have a placeholder inspection with an empty digest.
    # If it is readable now, it needs its first genuine inspection.
    return Path(asset.source_path) != Path(old_path) or bool(source_digest(asset.source_path))


def stale_assets(project: ProjectState) -> set[str]:
    """Return inspected assets whose current source differs from the probe."""
    if not project.assets:
        return set()
    saved = inspected_sources(project.id)
    return {
        asset.id for asset in project.assets
        if asset.id in saved and changed_source(asset, *saved[asset.id])
    }


def refresh_source(project_id: str, asset: MediaAsset) -> None:
    """Forget derived media while retaining the user's asset and timeline edits."""
    from services.media import probe_media

    path = Path(asset.source_path)
    try:
        info = probe_media(path)
    except (OSError, ValueError, RuntimeError) as exc:
        raise ValueError(f"无法读取替换素材：{path.name}") from exc
    for field in ("duration", "width", "height", "fps", "codec", "pix_fmt", "bit_depth",
                  "has_audio", "media_type", "creation_time", "device_type", "device_label"):
        setattr(asset, field, info[field])
    asset.proxy_url = asset.thumbnail_url = asset.filmstrip_url = asset.waveform_url = None
    asset.audio_wav_path = asset.vocals_wav_path = asset.background_wav_path = None
    asset.audio_url = asset.vocals_url = asset.background_url = asset.separation_model = None
    asset.proxy_status = "pending"
    asset.separation_status = asset.transcription_status = "idle"
    asset.image_url = None
    if asset.media_type == "image":
        # The preview endpoint otherwise reuses an existing file by asset ID.
        asset.image_url = f"/api/projects/{project_id}/assets/{asset.id}/image"
        thumbs = project_dir(project_id) / "thumbs"
        for ext in ("png", "jpg"):
            preview = thumbs / f"{asset.id}_preview.{ext}"
            if (preview.parent == thumbs and preview.is_file()
                    and not preview.samefile(path) and not preview.is_symlink()):
                preview.rename(thumbs / f"{preview.stem}.{uuid.uuid4().hex}.old")
