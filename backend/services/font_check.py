"""Offline checks against the same Pillow faces used to burn in text."""
from functools import lru_cache
from pathlib import Path
from unicodedata import category

from PIL import ImageFont

from models import ProjectState
from services.overlay_renderer import _load_pil_font, _merge_subtitle_style
from services.storage import clip_effective_duration, expand_compound_clips, map_subtitles_to_timeline


def _sticker_font():
    # Keep the face order and requested strike in sync with media._render_emoji_sticker_png.
    for name in ("seguiemj.ttf", "msyhbd.ttc", "msyh.ttc", "arial.ttf"):
        path = Path("C:/Windows/Fonts") / name
        if path.is_file():
            try:
                return ImageFont.truetype(str(path), int(256 * 0.56))
            except (OSError, ValueError):
                continue
    return ImageFont.load_default()


def _shape(font, char):
    mask = font.getmask(char, mode="L")
    return mask.size, bytes(mask)


def _runs(p, burn_subtitles, start, end):
    def visible(key):
        return not (p.track_hidden.get(key) or p.track_muted.get(key))

    for clip in expand_compound_clips(p.clips):
        if clip.disabled or clip.mask.type != "text" or p.track_hidden.get(clip.track):
            continue
        if clip.timeline_start < end and clip.timeline_start + clip_effective_duration(clip) > start:
            mask = clip.mask
            yield f"{clip.track} 文字蒙版", clip.timeline_start, mask.text_font, mask.text_bold, mask.text
    if burn_subtitles and p.subtitle_style.enabled and p.subtitles and visible("T"):
        # The shared mapper normalizes clip start times in place.
        timeline = p.model_copy(update={"clips": [clip.model_copy() for clip in p.clips]})
        for sub in map_subtitles_to_timeline(timeline):
            index = sub["track_index"]
            label = f"T{index + 1}"
            if not visible(label) or sub["end"] <= start or sub["start"] >= end:
                continue
            style = _merge_subtitle_style(p.subtitle_style, p.subtitle_track_styles, index, sub["style_override"])
            family = str(style["font_family"])
            yield label, sub["start"], family, bool(style["bold"]), sub["primary_text"]
            if sub["secondary_text"] and style["secondary_enabled"]:
                yield label + " 译文", sub["start"], family, False, sub["secondary_text"]
    if visible("OV"):
        for item in p.text_overlays:
            if item.timeline_start < end and item.timeline_start + item.duration > start:
                yield "标题", item.timeline_start, "Microsoft YaHei", True, item.text
                yield "副标题", item.timeline_start, "Microsoft YaHei", False, item.subtext
    if not p.track_hidden.get("STK"):
        for item in p.sticker_clips:
            if item.disabled or item.kind != "emoji" or item.opacity <= 0:
                continue
            if item.timeline_start < end and item.timeline_start + item.duration > start:
                yield "表情贴纸", item.timeline_start, None, False, (item.content or "✨").strip()[:10]


def font_warnings(
    project: ProjectState, *, burn_subtitles: bool = True,
    range_start: float | None = None, range_end: float | None = None,
) -> list[str]:
    """Check visible text only. A glyph matching .notdef can appear blank or boxed.

    Match two noncharacters to avoid treating a regular symbol as the missing
    glyph. Cache only within a preflight so a newly installed face takes effect.
    """
    @lru_cache(maxsize=32)
    def face(family, bold):
        if family is not None and family.lstrip().startswith(("\\\\", "//")):
            raise ValueError("local fonts only")
        font = _sticker_font() if family is None else _load_pil_font(family, 32, bold)
        absent = _shape(font, "\U0010ffff")
        if absent != _shape(font, "\U0010fffe"):
            raise ValueError("ambiguous missing glyph")
        return font, absent

    @lru_cache(maxsize=8192)
    def missing(family, bold, char):
        font, absent = face(family, bold)
        return _shape(font, char) == absent

    start = range_start or 0.0
    end = float("inf") if range_end is None else range_end
    groups = {}
    failed = False
    for label, when, family, bold, text in _runs(project, burn_subtitles, start, end):
        try:
            for char in dict.fromkeys(text):
                if char.isspace() or category(char) in ("Cc", "Cf", "Cs"):
                    continue
                if 0xFE00 <= ord(char) <= 0xFE0F or 0xE0100 <= ord(char) <= 0xE01EF:
                    continue
                if missing(family, bold, char):
                    font, _ = face(family, bold)
                    key = (label, font.getname()[0])
                    _, chars = groups.setdefault(key, (when, {}))
                    chars[char] = None
        except (OSError, ValueError, TypeError, AttributeError):
            failed = True

    warnings = []
    for (label, name), (when, chars) in list(groups.items())[:5]:
        sample = "".join(list(chars)[:6]) + ("…" if len(chars) > 6 else "")
        fix = "建议改用图片贴纸" if label == "表情贴纸" else "请更换字体或用图片贴纸替代表情"
        warnings.append(f"{label} {when:.2f} 秒起，{name} 可能缺字「{sample}」，成片可能显示方框或空白。{fix}")
    if len(groups) > 5:
        warnings.append(f"另有 {len(groups) - 5} 组文字存在缺字风险，请检查对应字体")
    if failed:
        warnings.append("部分本机字体无法检查，建议先短片试导并核对文字")
    return warnings
