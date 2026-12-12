"""
High-Fidelity Pillow RGBA Overlay & Subtitle Renderer (`overlay_renderer.py`).
Render overlays without relying on FFmpeg's optional libass build:
  - Local Windows system font enumeration & resolution (including custom fonts)
  - TextOverlay RGBA PNG rendering: font_preset, custom color & bg_color, letter_spacing,
    vertical layout, rounded pill/card backgrounds, shadow, stroke, rotation
  - Rich Subtitle RGBA PNG rendering: word-wrapping, per-track / per-subtitle style overrides,
    independent bilingual secondary_font_size & secondary_color and per-word highlighting.
"""
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

from PIL import Image, ImageDraw, ImageFont

from models import SubtitleStyle, TextOverlay

_FONTS_DIR = Path("C:/Windows/Fonts")


def enumerate_local_fonts() -> List[Dict[str, str]]:
    """Scan local Windows Fonts directory and return user-friendly font list."""
    known = [
        ("Microsoft YaHei", "微软雅黑 (系统)", "msyhbd.ttc"),
        ("SimHei", "黑体 (系统)", "simhei.ttf"),
        ("KaiTi", "楷体 (系统)", "simkai.ttf"),
        ("SimSun", "宋体 (系统)", "simsun.ttc"),
        ("FangSong", "仿宋 (系统)", "simfang.ttf"),
        ("DengXian", "等线 (系统)", "Dengb.ttf"),
        ("YouYuan", "幼圆 (系统)", "SIMYOU.TTF"),
        ("STSong", "华文宋体", "STSONG.TTF"),
        ("STXingkai", "华文行楷", "STXINGKA.TTF"),
        ("Arial", "Arial", "arialbd.ttf"),
        ("Segoe UI", "Segoe UI", "segoeuib.ttf"),
        ("Impact", "Impact (标题)", "impact.ttf"),
    ]
    out: List[Dict[str, str]] = []
    seen = set()
    for fam, label, fname in known:
        p = _FONTS_DIR / fname
        if p.exists():
            out.append({"family": fam, "label": label, "path": str(p)})
            seen.add(fam.lower())
    # Also scan user-installed / extra TTF/OTF fonts in Windows Fonts (capped at 40)
    if _FONTS_DIR.exists():
        for ext in ("*.ttf", "*.otf"):
            for p in sorted(_FONTS_DIR.glob(ext)):
                stem = p.stem
                if stem.lower() in seen or stem.lower().startswith(("segui", "wingd", "webd", "symbol", "marlett")):
                    continue
                if len(out) >= 48:
                    break
                out.append({"family": stem, "label": stem, "path": str(p)})
                seen.add(stem.lower())
    return out


def resolve_font_path(font_family: str = "Microsoft YaHei", bold: bool = True) -> Optional[Path]:
    fam = (font_family or "Microsoft YaHei").strip()
    low = fam.lower()
    # Direct path check
    if Path(fam).exists():
        return Path(fam)
    direct_map = {
        "microsoft yahei": ["msyhbd.ttc", "msyh.ttc"] if bold else ["msyh.ttc", "msyhbd.ttc"],
        "微软雅黑": ["msyhbd.ttc", "msyh.ttc"],
        "simhei": ["simhei.ttf"],
        "黑体": ["simhei.ttf"],
        "kaiti": ["simkai.ttf"],
        "楷体": ["simkai.ttf"],
        "simsun": ["simsun.ttc"],
        "宋体": ["simsun.ttc"],
        "fangsong": ["simfang.ttf"],
        "dengxian": ["Dengb.ttf", "Deng.ttf"],
        "youyuan": ["SIMYOU.TTF"],
        "arial": ["arialbd.ttf", "arial.ttf"] if bold else ["arial.ttf"],
        "segoe ui": ["segoeuib.ttf", "segoeui.ttf"],
        "impact": ["impact.ttf"],
    }
    candidates: List[Path] = []
    if low in direct_map:
        candidates.extend(_FONTS_DIR / fn for fn in direct_map[low])
    else:
        for ext in (".ttf", ".otf", ".ttc"):
            candidates.append(_FONTS_DIR / f"{fam}{ext}")
    candidates.extend(
        [
            _FONTS_DIR / "msyhbd.ttc",
            _FONTS_DIR / "msyh.ttc",
            _FONTS_DIR / "simhei.ttf",
            _FONTS_DIR / "arial.ttf",
        ]
    )
    for p in candidates:
        if p.exists():
            return p
    return None


def parse_css_color(color_str: str, default: Tuple[int, int, int, int] = (255, 255, 255, 255)) -> Tuple[int, int, int, int]:
    s = (color_str or "").strip()
    if not s:
        return default
    m = re.match(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)", s, re.I)
    if m:
        r, g, b = int(m.group(1)), int(m.group(2)), int(m.group(3))
        a = int(round(float(m.group(4)) * 255)) if m.group(4) is not None else 255
        return (max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b)), max(0, min(255, a)))
    h = s.lstrip("#")
    if len(h) == 6:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 255)
    if len(h) == 8:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16))
    return default


def _load_pil_font(font_family: str, size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    fp = resolve_font_path(font_family, bold=bold)
    if fp:
        try:
            return ImageFont.truetype(str(fp), max(12, size))
        except Exception:
            pass
    return ImageFont.load_default()


def _measure_spaced_line(draw: ImageDraw.ImageDraw, text: str, font, letter_spacing: int) -> Tuple[int, int]:
    if not text:
        return 0, int(getattr(font, "size", 24))
    if letter_spacing <= 0:
        bb = draw.textbbox((0, 0), text, font=font)
        return max(1, bb[2] - bb[0]), max(1, bb[3] - bb[1])
    total_w = 0
    max_h = 0
    for idx, ch in enumerate(text):
        bb = draw.textbbox((0, 0), ch, font=font)
        total_w += (bb[2] - bb[0]) + (letter_spacing if idx < len(text) - 1 else 0)
        max_h = max(max_h, bb[3] - bb[1])
    return max(1, total_w), max(1, max_h)


def _draw_spaced_line(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    text: str,
    font,
    fill: Tuple[int, int, int, int],
    stroke_width: int = 0,
    stroke_fill: Tuple[int, int, int, int] = (0, 0, 0, 255),
    shadow: bool = False,
    letter_spacing: int = 0,
) -> None:
    if not text:
        return
    if letter_spacing <= 0:
        if shadow:
            draw.text((x + 2, y + 3), text, font=font, fill=(0, 0, 0, 170))
        draw.text(
            (x, y),
            text,
            font=font,
            fill=fill,
            stroke_width=stroke_width,
            stroke_fill=stroke_fill if stroke_width > 0 else None,
        )
        return
    cx = x
    for ch in text:
        if shadow:
            draw.text((cx + 2, y + 3), ch, font=font, fill=(0, 0, 0, 170))
        draw.text(
            (cx, y),
            ch,
            font=font,
            fill=fill,
            stroke_width=stroke_width,
            stroke_fill=stroke_fill if stroke_width > 0 else None,
        )
        bb = draw.textbbox((0, 0), ch, font=font)
        cx += (bb[2] - bb[0]) + letter_spacing


def _wrap_text(draw: ImageDraw.ImageDraw, text: str, font, max_width: int, letter_spacing: int = 0) -> List[str]:
    lines: List[str] = []
    for para in (text or "").splitlines():
        if not para.strip():
            continue
        cur = ""
        for ch in para:
            cand = cur + ch
            w, _ = _measure_spaced_line(draw, cand, font, letter_spacing)
            if w > max_width and cur:
                lines.append(cur)
                cur = ch
            else:
                cur = cand
        if cur:
            lines.append(cur)
    return lines or [""]


def render_text_overlay_png(ov: TextOverlay, canvas_w: int, canvas_h: int, out_path: Path) -> Tuple[Path, int, int]:
    """Render a styled TextOverlay (preset, color, bg_color, letter_spacing, vertical, rotation) to RGBA PNG."""
    ov_scale = max(0.3, min(3.0, float(getattr(ov, "scale", 1.0) or 1.0)))
    font_px = max(18, int(round(ov.font_size * ov_scale * (canvas_h / 1080.0))))
    sub_px = max(14, int(round(font_px * 0.62)))
    spacing = max(0, int(round((getattr(ov, "letter_spacing", 0) or 0) * (canvas_h / 1080.0))))
    preset = getattr(ov, "font_preset", "default") or "default"

    fill_rgba = parse_css_color(ov.color, (255, 255, 255, 255))
    bg_rgba = parse_css_color(ov.bg_color, (0, 0, 0, 158))
    stroke_rgba = (0, 0, 0, 235)
    stroke_w = max(1, int(round(font_px * 0.06)))
    draw_bg = preset != "minimal" and bg_rgba[3] > 8

    if preset == "neon":
        fill_rgba = (0, 245, 255, 255)
        stroke_rgba = (255, 42, 133, 255)
        stroke_w = max(2, int(round(font_px * 0.09)))
    elif preset == "gold":
        fill_rgba = (255, 215, 94, 255)
        stroke_rgba = (90, 51, 0, 255)
        stroke_w = max(2, int(round(font_px * 0.09)))
    elif preset == "variety":
        fill_rgba = (255, 230, 0, 255)
        stroke_rgba = (217, 30, 24, 255)
        stroke_w = max(3, int(round(font_px * 0.11)))
    elif preset == "bubble":
        fill_rgba = (255, 255, 255, 255)
        stroke_rgba = (255, 111, 165, 255)
        stroke_w = max(3, int(round(font_px * 0.11)))
    elif preset == "minimal":
        stroke_w = 1
        draw_bg = False

    font_main = _load_pil_font("Microsoft YaHei", font_px, bold=True)
    font_sub = _load_pil_font("Microsoft YaHei", sub_px, bold=False)

    dummy = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
    ddraw = ImageDraw.Draw(dummy)
    main_txt = (ov.text or "").strip()
    sub_txt = (ov.subtext or "").strip()

    if getattr(ov, "vertical", False):
        main_lines = list(main_txt) if main_txt else [""]
        sub_lines = list(sub_txt) if sub_txt else []
    else:
        max_w = int(canvas_w * 0.84)
        main_lines = _wrap_text(ddraw, main_txt, font_main, max_w, spacing)
        sub_lines = _wrap_text(ddraw, sub_txt, font_sub, max_w, spacing) if sub_txt else []

    line_gap = max(6, int(font_px * 0.25))
    main_dims = [_measure_spaced_line(ddraw, ln, font_main, spacing) for ln in main_lines]
    sub_dims = [_measure_spaced_line(ddraw, ln, font_sub, spacing) for ln in sub_lines]

    content_w = max([d[0] for d in main_dims] + [d[0] for d in sub_dims] + [40])
    content_h = sum(d[1] for d in main_dims) + max(0, len(main_dims) - 1) * line_gap
    if sub_dims:
        content_h += line_gap + sum(d[1] for d in sub_dims) + max(0, len(sub_dims) - 1) * max(4, line_gap // 2)

    pad_x = max(18, int(font_px * 0.55))
    pad_y = max(12, int(font_px * 0.36))
    img_w = content_w + pad_x * 2 + stroke_w * 2 + 8
    img_h = content_h + pad_y * 2 + stroke_w * 2 + 10

    img = Image.new("RGBA", (img_w, img_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if draw_bg:
        rad = max(10, int(font_px * 0.35))
        draw.rounded_rectangle([2, 2, img_w - 3, img_h - 3], radius=rad, fill=bg_rgba)
        if ov.style == "location_badge":
            # Subtle cyan accent bar on left
            draw.rounded_rectangle([6, 10, 12, img_h - 10], radius=3, fill=(0, 212, 218, 255))

    centered = ov.style in ("chapter_title", "center_big") or getattr(ov, "vertical", False)
    cy = pad_y
    for ln, (lw, lh) in zip(main_lines, main_dims):
        lx = (img_w - lw) / 2 if centered else pad_x + (8 if ov.style == "location_badge" else 0)
        _draw_spaced_line(
            draw, lx, cy, ln, font_main, fill_rgba,
            stroke_width=stroke_w, stroke_fill=stroke_rgba, shadow=True, letter_spacing=spacing,
        )
        cy += lh + line_gap

    for ln, (lw, lh) in zip(sub_lines, sub_dims):
        lx = (img_w - lw) / 2 if centered else pad_x + (8 if ov.style == "location_badge" else 0)
        _draw_spaced_line(
            draw, lx, cy, ln, font_sub, (226, 232, 240, 240),
            stroke_width=max(1, stroke_w // 2), stroke_fill=(0, 0, 0, 210), shadow=True, letter_spacing=spacing,
        )
        cy += lh + max(4, line_gap // 2)

    rot = float(getattr(ov, "rotation", 0.0) or 0.0) % 360.0
    if abs(rot) > 0.3 and abs(rot - 360.0) > 0.3:
        img = img.rotate(-rot, resample=Image.Resampling.BICUBIC, expand=True)

    img.save(str(out_path), "PNG")
    return out_path, img.width, img.height


def _merge_subtitle_style(
    base: SubtitleStyle,
    track_styles: Optional[Dict[str, Dict]],
    track_index: int,
    seg_override: Optional[Dict],
) -> Dict:
    st = base.model_dump()
    if track_styles:
        ts = track_styles.get(str(track_index)) or track_styles.get(f"T{track_index + 1}")
        if isinstance(ts, dict):
            st.update({k: v for k, v in ts.items() if v is not None})
    if isinstance(seg_override, dict):
        st.update({k: v for k, v in seg_override.items() if v is not None})
    return st


@dataclass
class SubtitleCard:
    width: int
    height: int
    y: int
    animation: str
    paint: Callable[[int], Image.Image]


_EMPHASIS = re.compile(r"\d+(?:\.\d+)?%?|[A-Za-z0-9-]+|非常|最美|必去|推荐|日落|好吃|震撼|重要|第一")


def layout_subtitle(
    primary_text: str,
    secondary_text: str,
    style: SubtitleStyle,
    canvas_w: int,
    canvas_h: int,
    track_index: int = 0,
    track_styles: Optional[Dict[str, Dict]] = None,
    seg_override: Optional[Dict] = None,
    load_font: Callable = _load_pil_font,
) -> SubtitleCard:
    """Measure once. Paint lazily so a long film never holds every subtitle bitmap in RAM."""
    st = _merge_subtitle_style(style, track_styles, track_index, seg_override)
    scale = canvas_h / 1080.0
    font_px = max(18, int(round(float(st.get("font_size", 44)) * scale)))
    sec_px = max(14, int(round(float(st.get("secondary_font_size", 32)) * scale)))
    spacing = max(0, int(round(float(st.get("letter_spacing", 0)) * scale)))
    bold = bool(st.get("bold", True))
    font_family = str(st.get("font_family", "Microsoft YaHei"))

    primary_col = parse_css_color(str(st.get("color", "#FFFFFF")), (255, 255, 255, 255))
    highlight_col = parse_css_color(str(st.get("highlight_color", "#FFE047")), (255, 224, 71, 255))
    animation = st.get("animation", "none")
    terms = st.get("highlight_terms")
    terms = [t for t in terms if isinstance(t, str) and t] if isinstance(terms, list) else []
    emphasis = re.compile("|".join(map(re.escape, terms))) if terms else _EMPHASIS
    sec_col = parse_css_color(str(st.get("secondary_color", "#E2E8F0")), (226, 232, 240, 255))
    outline_col = parse_css_color(str(st.get("outline_color", "#000000")), (0, 0, 0, 255))
    outline_w = max(0, int(round(float(st.get("outline_width", 2.5)) * scale)))
    shadow_on = bool(st.get("shadow_enabled", True))
    bg_on = bool(st.get("bg_enabled", False))
    bg_col = parse_css_color(str(st.get("bg_color", "rgba(0,0,0,0.58)")), (0, 0, 0, 150))

    f_main = load_font(font_family, font_px, bold)
    f_sec = load_font(font_family, sec_px, False)

    dummy = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
    ddraw = ImageDraw.Draw(dummy)
    max_w = int(canvas_w * 0.88)

    p_lines = _wrap_text(ddraw, (primary_text or "").strip(), f_main, max_w, spacing)
    # Mark on the unwrapped text so a keyword split by the canvas edge still
    # highlights on both rows. _wrap_text discards paragraph breaks only.
    emphasized = []
    if animation == "highlight":
        for para in primary_text.strip().splitlines():
            if not para.strip():
                continue
            chars = bytearray(len(para))
            for match in emphasis.finditer(para):
                chars[match.start():match.end()] = b"\x01" * (match.end() - match.start())
            emphasized.extend(chars)
    s_lines = (
        _wrap_text(ddraw, secondary_text.strip(), f_sec, max_w, spacing)
        if secondary_text and secondary_text.strip() and bool(st.get("secondary_enabled", True))
        else []
    )

    p_dims = [_measure_spaced_line(ddraw, ln, f_main, spacing) for ln in p_lines]
    s_dims = [_measure_spaced_line(ddraw, ln, f_sec, spacing) for ln in s_lines]
    line_gap = max(6, int(font_px * 0.22))

    content_w = max([d[0] for d in p_dims] + [d[0] for d in s_dims] + [24])
    content_h = sum(d[1] for d in p_dims) + max(0, len(p_dims) - 1) * line_gap
    if s_dims:
        content_h += line_gap + sum(d[1] for d in s_dims) + max(0, len(s_dims) - 1) * max(4, line_gap // 2)

    pad_x = max(16, int(font_px * 0.45)) if bg_on else max(10, outline_w * 2 + 8)
    pad_y = max(10, int(font_px * 0.26)) if bg_on else max(8, outline_w * 2 + 6)
    img_w = min(canvas_w, content_w + pad_x * 2 + outline_w * 2 + 6)
    img_h = content_h + pad_y * 2 + outline_w * 2 + 8

    def paint(lit_count: int) -> Image.Image:
        img = Image.new("RGBA", (img_w, img_h))
        draw = ImageDraw.Draw(img)
        if bg_on and bg_col[3] > 5:
            draw.rounded_rectangle([2, 2, img_w - 3, img_h - 3], radius=max(8, int(font_px * 0.25)), fill=bg_col)

        cy = pad_y + outline_w
        char_offset = 0
        for ln, (lw, lh) in zip(p_lines, p_dims):
            lx = (img_w - lw) / 2
            text_y = cy - draw.textbbox((0, 0), ln, font=f_main)[1]
            _draw_spaced_line(
                draw, lx, text_y, ln, f_main, primary_col,
                stroke_width=outline_w, stroke_fill=outline_col, shadow=shadow_on, letter_spacing=spacing,
            )
            # Use the original line's glyph positions for both fills. Reflowing a
            # sliced prefix would move kerned letters as the highlight advances.
            ranges = []
            if animation == "highlight":
                flags = bytes(emphasized[char_offset:char_offset + len(ln)])
                ranges = [match.span() for match in re.finditer(b"\x01+", flags)]
                char_offset += len(ln)
            elif animation == "karaoke" and lit_count:
                visible = [j + 1 for j, ch in enumerate(ln) if not ch.isspace()]
                if visible:
                    ranges = [(0, visible[min(len(visible), lit_count) - 1])]
                    lit_count = max(0, lit_count - len(visible))
            if ranges:
                highlight = img.copy()
                _draw_spaced_line(ImageDraw.Draw(highlight), lx, text_y, ln, f_main, highlight_col, letter_spacing=spacing)
                for start, end in ranges:
                    x0 = round(lx + _measure_spaced_line(draw, ln[:start], f_main, spacing)[0])
                    x1 = round(lx + _measure_spaced_line(draw, ln[:end], f_main, spacing)[0])
                    rect = x0, cy, x1, cy + lh
                    img.paste(highlight.crop(rect), rect)
                    if animation == "highlight":
                        draw.line((x0, cy + lh + 2, x1, cy + lh + 2), fill=highlight_col, width=max(1, font_px // 22))
            cy += lh + line_gap

        for ln, (lw, lh) in zip(s_lines, s_dims):
            text_y = cy - draw.textbbox((0, 0), ln, font=f_sec)[1]
            _draw_spaced_line(
                draw, (img_w - lw) / 2, text_y, ln, f_sec, sec_col,
                stroke_width=max(1, outline_w - 1), stroke_fill=outline_col, shadow=shadow_on, letter_spacing=spacing,
            )
            cy += lh + max(4, line_gap // 2)
        return img

    pos_y = float(st.get("pos_y", 0.88))
    base_y = int(round(canvas_h * pos_y - img_h * 0.5))
    y_px = max(16, min(canvas_h - img_h - 12, base_y - track_index * int(img_h * 1.15)))
    return SubtitleCard(img_w, img_h, y_px, animation, paint)
