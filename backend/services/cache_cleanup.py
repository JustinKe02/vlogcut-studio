"""Preview and clean individual cache files belonging to validated local drafts."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import stat
from itertools import islice
from pathlib import Path
from urllib.parse import unquote, urlsplit

from models import CleanCacheRequest, ProjectState
from services import storage
from services.tasks import TaskManager

_CATEGORIES = ("proxies", "thumbs", "audio", "exports")
_PREVIEW_KEY = secrets.token_bytes(32)


class CacheConflict(Exception):
    """The cleanup must not proceed until the user has a fresh preview."""


def _info(path: Path) -> os.stat_result | None:
    """Never follow a symlink or Windows junction, including directory links."""
    try:
        info = path.lstat()
    except OSError:
        return None
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return None
    return info


def _directory(path: Path) -> bool:
    info = _info(path)
    return bool(info and stat.S_ISDIR(info.st_mode))


def _drafts(root: Path, *, include_damaged: bool = False):
    if not _directory(root):
        return
    for directory in sorted(root.iterdir()):
        if directory.name.startswith(("_", ".")) or not _directory(directory):
            continue
        path = directory / "project.json"
        info = _info(path)
        try:
            project = storage._parse_project(path.read_bytes(), directory.name) if info and stat.S_ISREG(info.st_mode) else None
        except (OSError, ValueError):
            project = None
        if project or include_damaged:
            yield directory, project


def _files(folder: Path):
    """A missing stat marks a protected entry. Do not descend into it."""
    if not _directory(folder):
        if os.path.lexists(folder):
            yield folder, None
        return
    try:
        children = sorted(folder.iterdir())
    except OSError:
        yield folder, None
        return
    for child in children:
        info = _info(child)
        if info and stat.S_ISDIR(info.st_mode):
            yield from _files(child)
        elif info and stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            yield child, info
        else:
            yield child, None


def _mb(size: int) -> float:
    return round(size / (1024 * 1024), 1)


def cache_stats(root: Path, models: Path) -> dict:
    def size(folder: Path) -> int:
        return sum(info.st_size for _, info in _files(folder) if info)

    totals = {name: 0 for name in _CATEGORIES}
    projects = []
    for directory, project in _drafts(root):
        row = {"id": project.id, "name": project.name}
        for name in _CATEGORIES:
            count = size(directory / name)
            row[name + "_mb"] = _mb(count)
            totals[name] += count
        projects.append(row)
    totals["models"] = size(models)
    return {
        **{name + "_mb": _mb(amount) for name, amount in totals.items()},
        "models_dir": str(models), "projects_dir": str(root),
        "total_mb": _mb(sum(totals.values())), "projects": projects,
    }


def _url_file(root: Path, url: str | None) -> Path | None:
    if not url:
        return None
    parts = unquote(urlsplit(url).path).strip("/").split("/")
    if len(parts) == 6 and parts[:2] == ["api", "projects"] and parts[3] == "files":
        return root / parts[2] / parts[4] / parts[5]
    return None


def _references(directory: Path, project: ProjectState | None) -> set[Path]:
    # Source media, sounds and stickers may have been imported from *another*
    # project's exports. Include inactive sequences and recoverable snapshots.
    protected = set()
    root = directory.parent

    def collect(data):
        if isinstance(data, list):
            for item in data:
                collect(item)
        elif isinstance(data, dict):
            source = data.get("source_path")
            offline = isinstance(source, str) and not Path(source).is_file()
            if offline and data.get("media_type") == "image":
                # The image endpoint generates this file on demand. Its API
                # URL does not contain the physical file name.
                for suffix in (".jpg", ".png"):
                    protected.add((directory / "thumbs" / f"{data.get('id')}_preview{suffix}").resolve())
            for key, value in data.items():
                if isinstance(value, str) and value and key.endswith("_path"):
                    protected.add(Path(value).resolve())
                    if not Path(value).is_absolute():
                        protected.add((directory / value).resolve())
                elif isinstance(value, str) and key.endswith("_url"):
                    file = _url_file(root, value)
                    if file is None:
                        continue
                    # Locally generated previews can be rebuilt only while the
                    # source exists. Never remove the last playable copy.
                    local = key in ("proxy_url", "thumbnail_url", "filmstrip_url") and file.parent.parent == directory
                    if not local or offline or not source:
                        protected.add(file.resolve())
                # Reference-bearing tracks only. Do not traverse transcripts,
                # keyframes or arbitrary user style dictionaries per snapshot.
                elif key in ("assets", "bgm_clips", "sticker_clips", "voiceover_clips", "sequences"):
                    collect(value)

    if project is not None:
        tracks = {"bgm_clips", "sticker_clips", "voiceover_clips"}
        collect(project.model_dump(include={
            "assets": True, **dict.fromkeys(tracks, True), "sequences": {"__all__": tracks},
        }))
    backups = [directory / "project.backup.json"]
    if _directory(directory / "backups"):
        backups.extend((directory / "backups").glob("snap_*.json"))
    for path in backups:
        info = _info(path)
        if not info or not stat.S_ISREG(info.st_mode):
            continue
        try:
            data = json.loads(path.read_bytes())
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("id") == directory.name:
            collect(data)
    return protected


def _identity(info: os.stat_result) -> tuple:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _plan(root: Path, req: CleanCacheRequest) -> tuple[dict, list]:
    targets = sorted(set(req.targets))
    if len(targets) != len(req.targets) or ("exports" in targets and len(targets) != 1):
        raise ValueError("请分开预览代理缓存与导出成品")
    drafts = list(_drafts(root, include_damaged=True))
    selected = [(p, d) for p, d in drafts if d and (req.project_id is None or d.id == req.project_id)]
    if req.project_id is not None and not selected:
        raise FileNotFoundError("工程不存在或草稿无法读取，请刷新列表")

    protected = set()
    for directory, project in drafts:
        protected.update(_references(directory, project))
    digest = hashlib.blake2b(key=_PREVIEW_KEY, digest_size=32)

    def sign(*values):
        digest.update(json.dumps(values, ensure_ascii=True).encode())

    sign(str(root), req.project_id, targets)
    rows, batches = [], []
    skipped = 0
    for directory, project in selected:
        sign(project.id, project.name, project.revision)
        files = {}
        for target in targets:
            for path, info in _files(directory / target):
                relative = path.relative_to(directory).as_posix()
                # Editable Jianying drafts link to these baked clips externally.
                # Their references cannot be inferred from local timelines.
                if not info or relative.casefold().startswith("exports/jianying_lut_baked/") or path.resolve() in protected:
                    sign(relative, "protected")
                    skipped += 1
                    continue
                files[path] = _identity(info)
                sign(relative, files[path])
        if files:
            rows.append({
                "id": project.id, "name": project.name, "count": len(files),
                "bytes": sum(entry[2] for entry in files.values()),
                "examples": [p.relative_to(directory).as_posix() for p in islice(files, 3)],
            })
            batches.append((directory, project, files))
    return {
        "token": digest.hexdigest(), "count": sum(row["count"] for row in rows),
        "bytes": sum(row["bytes"] for row in rows), "protected_count": skipped, "projects": rows,
    }, batches


def preview_cache(root: Path, req: CleanCacheRequest) -> dict:
    return _plan(root, req)[0]


def _matches(root: Path, path: Path, identity: tuple) -> bool:
    # Re-check each parent immediately before unlink. Never recursively delete
    # a directory (new content is outside the approved manifest).
    for parent in path.parents:
        if not _directory(parent):
            return False
        if parent == root:
            break
    info = _info(path)
    return bool(info and info.st_nlink == 1 and _identity(info) == identity and path.resolve().is_relative_to(root.resolve()))


def _clear_urls(root: Path, project: ProjectState, removed: set[Path]) -> None:
    changed = False
    for asset in project.assets:
        for key in ("proxy_url", "thumbnail_url", "filmstrip_url"):
            if _url_file(root, getattr(asset, key)) in removed:
                setattr(asset, key, None)
                asset.proxy_status = "pending"
                changed = True
    if changed:
        storage.save_project(project)


def clean_cache(root: Path, req: CleanCacheRequest, tasks: TaskManager) -> dict:
    freed = removed_count = failed = affected = 0
    # Keep both project writes and new job submissions out of the short
    # validation/deletion transaction. TaskManager._lock is not re-entrant.
    with storage._project_lock, tasks._lock:
        if any(job.status in ("queued", "running") for job in tasks._tasks.values()):
            raise CacheConflict("本地引擎仍有后台任务，请等待任务完成后重新预览")
        preview, batches = _plan(root, req)
        if root != storage.PROJECTS_DIR or not secrets.compare_digest(preview["token"], req.token or ""):
            raise CacheConflict("清理清单或工程已变化，请重新预览")
        for directory, _, _ in batches:
            # Removing proxy URLs can rotate snapshots. Reject linked backup
            # locations before removing any files, even for multi-draft plans.
            if "exports" not in req.targets:
                backup_dir = directory / "backups"
                backup = directory / "project.backup.json"
                info = _info(backup)
                if (os.path.lexists(backup_dir) and not _directory(backup_dir)) or (
                    os.path.lexists(backup) and (not info or not stat.S_ISREG(info.st_mode))
                ):
                    raise CacheConflict("工程备份目录或文件不可用，请检查后重新预览")
        for _, project, files in batches:
            removed = set()
            for path, identity in files.items():
                try:
                    if not _matches(root, path, identity):
                        failed += 1
                        continue
                    path.unlink()
                except OSError:
                    failed += 1
                    continue
                removed.add(path)
                freed += identity[2]
            if removed:
                affected += 1
                removed_count += len(removed)
                _clear_urls(root, project, removed)
    return {"freed_mb": _mb(freed), "removed_count": removed_count,
            "failed_count": failed, "affected_projects": affected}
