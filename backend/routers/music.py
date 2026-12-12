"""Personal, content-addressed music shelf. Source files stay untouched."""
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from statistics import median

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from config import BASE_DIR
from services.audio_fx import detect_audio_beats
from services.media import probe_audio_duration

router = APIRouter(prefix="/api/music")
ROOT = BASE_DIR / "music_library"
FORMATS = {".wav", ".flac", ".mp3", ".aac", ".ogg", ".m4a", ".opus"}


def _read(key: str):
    if not re.fullmatch(r"[a-f0-9]{64}", key):
        return None
    try:
        data = json.loads((ROOT / f"{key}.json").read_text(encoding="utf8"))
        if data["ext"] not in FORMATS:
            return None
        path = ROOT / (key + data["ext"])
        if path.is_file() and not path.is_symlink():
            return {**data, "id": key, "file_path": str(path), "audio_url": f"/api/music/{key}/file"}
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return None


@router.get("")
def list_music():
    return [item for path in sorted(ROOT.glob("*.json")) if (item := _read(path.stem))]


@router.get("/{key}/file")
def play_music(key: str):
    song = _read(key)
    if not song:
        raise HTTPException(404, "本地曲目不存在")
    return FileResponse(song["file_path"])


@router.post("")
def import_music(file: UploadFile = File(...)):
    name = Path(file.filename or "").name
    ext = Path(name).suffix.lower()
    if ext not in FORMATS:
        raise HTTPException(400, "请选择本地音乐文件")
    ROOT.mkdir(exist_ok=True)
    digest = hashlib.sha256()
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        src = Path(tmp) / ("song" + ext)
        with src.open("wb") as stream:
            while block := file.file.read(1024 * 1024):
                digest.update(block)
                stream.write(block)
        key = digest.hexdigest()
        existing = _read(key)
        if existing:
            return existing
        try:
            duration = probe_audio_duration(src)
            if duration <= 0.1:
                raise ValueError()
            beats = detect_audio_beats(src, limit_seconds=45)
        except (OSError, RuntimeError, ValueError) as exc:
            raise HTTPException(400, f"无法解码音乐 {name}") from exc
        intervals = [b - a for a, b in zip(beats, beats[1:]) if 0.32 <= b - a <= 1.2]
        bpm = round(60 / median(intervals)) if len(intervals) >= 4 else None
        info = {"name": name, "duration": duration, "bpm": bpm, "ext": ext}
        meta = Path(tmp) / "metadata.json"
        meta.write_text(json.dumps(info, ensure_ascii=False), encoding="utf8")
        os.replace(src, ROOT / (key + ext))
        os.replace(meta, ROOT / (key + ".json"))
        return _read(key)
