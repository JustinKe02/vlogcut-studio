"""Local, non-overwriting caption file delivery for the active timeline."""
from datetime import datetime
from html import escape
from typing import List, Literal, Optional
from urllib.parse import quote
from uuid import uuid4
import re

from pydantic import BaseModel, Field

from models import ProjectState
from services.storage import map_subtitles_to_timeline, project_dir

Language = Literal["display", "primary", "secondary", "both"]
FileType = Literal["srt", "vtt", "txt", "lrc"]


class CaptionDelivery(BaseModel):
    formats: List[FileType] = Field(default_factory=lambda: ["srt"], min_length=1, max_length=4)
    language: Language = "primary"
    include_hidden: bool = False
    split_tracks: bool = False
    track_index: Optional[int] = Field(default=None, ge=0, le=9)
    range_start: Optional[float] = Field(default=None, ge=0, allow_inf_nan=False)
    range_end: Optional[float] = Field(default=None, gt=0, allow_inf_nan=False)


def _ts(seconds, fmt):
    value = max(0, round(seconds * 1000))
    minutes, ms = divmod(value, 60000)
    sec, frac = divmod(ms, 1000)
    if fmt == "lrc":
        return f"{minutes:02d}:{sec:02d}.{frac:03d}"
    hour, minute = divmod(minutes, 60)
    sep = "," if fmt == "srt" else "."
    return f"{hour:02d}:{minute:02d}:{sec:02d}{sep}{frac:03d}"


def _lrc_line(sub):
    flatten = lambda s: " / ".join(s.splitlines())
    words = sub["words"]
    compact = lambda text: "".join(text.split())
    prefix = "[" + _ts(sub["start"], "lrc") + "]"
    if not words or compact("".join(w["word"] for w in words)) != compact(sub["text"]):
        return prefix + flatten(sub["text"])
    # Preserve spaces and punctuation from the edited line, not stale ASR spacing.
    boundaries = [i for i, ch in enumerate(sub["text"]) if not ch.isspace()] + [len(sub["text"])]
    i, result = 0, [prefix]
    for word in words:
        n = len(compact(word["word"]))
        if n:
            result.extend(("<" + _ts(word["start"], "lrc") + ">", flatten(sub["text"][boundaries[i]:boundaries[i+n]])))
            i += n
    result.append("<" + _ts(sub["end"], "lrc") + ">")
    return "".join(result)


def encode_captions(cues, fmt):
    lines = ["WEBVTT", ""] if fmt == "vtt" else []
    for i, cue in enumerate(cues):
        if fmt == "lrc":
            lines.append(_lrc_line(cue))
            if i+1 == len(cues) or cues[i+1]["start"] > cue["end"]+.001:
                lines.append("[" + _ts(cue["end"], "lrc") + "]")
        elif fmt == "txt":
            lines.append(cue["text"])
        else:
            if fmt == "srt":
                lines.append(str(i+1))
            lines.append(f"{_ts(cue['start'], fmt)} --> {_ts(cue['end'], fmt)}")
            text = "\n".join(line for line in cue["text"].splitlines() if line.strip())
            lines.extend((escape(text, quote=False) if fmt == "vtt" else text, ""))
    return ("\n".join(lines) + "\n").encode("utf-8" if fmt == "vtt" else "utf-8-sig")


def _cues(project, req):
    if ((req.range_start is None) != (req.range_end is None)
            or req.range_start is not None and req.range_end <= req.range_start):
        raise ValueError("字幕选区需要有效的入点和出点")
    start, end = req.range_start or 0., req.range_end or float("inf")
    if req.language in ("secondary", "both"):
        project.subtitle_style.secondary_enabled = True
    hidden = {k for flags in (project.track_muted, project.track_hidden) for k, on in flags.items() if on}
    missing, result = 0, []
    for sub in map_subtitles_to_timeline(project):
        track = sub["track_index"]
        if req.track_index is not None and track != req.track_index:
            continue
        if not req.include_hidden and ("T" in hidden or f"T{track + 1}" in hidden):
            continue
        a = round(max(0, sub["start"] - start), 3)
        b = round(min(end, sub["end"]) - start, 3)
        if a >= b:
            continue
        if req.language in ("secondary", "both") and not sub["secondary_text"]:
            missing += 1
            if req.language == "secondary":
                continue
        if req.language in ("primary", "secondary"):
            sub["text"] = sub[req.language + "_text"]
        sub["start"], sub["end"] = a, b
        for word in sub.get("words", []):
            for key in ("start", "end"):
                word[key] = round(max(a, min(b, word[key]-start)),3)
        result.append(sub)
    if not result:
        if missing:
            raise ValueError("当前范围没有译文，请先翻译或填写第二行字幕")
        raise ValueError("所选轨道和时间范围内没有可导出的字幕")
    return result, missing


def export_captions(project: ProjectState, req: CaptionDelivery):
    cues, missing = _cues(project.model_copy(deep=True), req)
    base = project_dir(project.id) / "exports"
    base.mkdir(parents=True, exist_ok=True)
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", project.name).strip(" .")[:72] or "subtitles"
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + uuid4().hex[:8]
    groups = sorted(set(s["track_index"] for s in cues)) if req.split_tracks else [req.track_index]
    files = []
    created = []
    try:
        for idx in groups:
            subset = [s for s in cues if idx is None or s["track_index"] == idx]
            label = f"_T{idx+1}" if idx is not None else ""
            for fmt in dict.fromkeys(req.formats):
                path = base / f"{name}_{stamp}{label}_{req.language}.{fmt}"
                data = encode_captions(subset, fmt)
                with path.open("xb") as handle:
                    created.append(path)
                    handle.write(data)
                files.append({"path": str(path), "name": path.name, "format": fmt, "track_index": idx,
                              "count": len(subset), "url": f"/api/projects/{project.id}/files/exports/{quote(path.name)}"})
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        raise
    return {"files":files, "count":len(cues), "missing_translations":missing}
