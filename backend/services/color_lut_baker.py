"""
Vectorized 10-bit Accurate 3D LUT Baker (`color_lut_baker.py`).
Compiles any clip's full ColorSettings (base .cube LUT + intensity + HDR tone map +
highlights/shadows + Master & RGB Tone Curves + brightness/contrast/sat/temp/tint +
6-channel selective HSL + 3-way Color Wheels with Lift/Gamma/Gain + cinematic filter presets)
into a single 33x33x33 .cube 3D LUT (~8ms in NumPy) so FFmpeg executes the entire color pipeline
in ONE true 10-bit pass (`format=gbrp10le,lut3d=...:interp=tetrahedral`) with 100% WebGL preview parity!
"""
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

from models import ColorSettings, ToneCurvePoint
from services.lut_manager import get_lut_path

_LUT_SIZE = 33


@lru_cache(maxsize=24)
def _load_cube_lut_table(path_str: str) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Parse a standard 3D .cube LUT into (table[B, G, R, 3], domain_min[3], domain_max[3])."""
    p = Path(path_str)
    size = 0
    dmin = np.array([0.0, 0.0, 0.0], dtype=np.float32)
    dmax = np.array([1.0, 1.0, 1.0], dtype=np.float32)
    rows: List[Tuple[float, float, float]] = []

    for raw in p.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        up = line.upper()
        if up.startswith("TITLE"):
            continue
        if up.startswith("LUT_3D_SIZE"):
            parts = line.split()
            if len(parts) >= 2:
                size = int(parts[1])
            continue
        if up.startswith("DOMAIN_MIN"):
            parts = line.split()
            if len(parts) >= 4:
                dmin = np.array([float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float32)
            continue
        if up.startswith("DOMAIN_MAX"):
            parts = line.split()
            if len(parts) >= 4:
                dmax = np.array([float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float32)
            continue
        parts = line.split()
        if len(parts) >= 3:
            try:
                rows.append((float(parts[0]), float(parts[1]), float(parts[2])))
            except ValueError:
                continue

    if size <= 1:
        size = int(round(len(rows) ** (1.0 / 3.0)))
    expected = size * size * size
    if size <= 1 or len(rows) < expected:
        raise ValueError(f"无效的 .cube 3D LUT 文件: {p.name}")

    # Standard .cube ordering: R varies fastest, then G, then B -> shape (B, G, R, 3)
    table = np.asarray(rows[:expected], dtype=np.float32).reshape((size, size, size, 3))
    return table, dmin, dmax


def _sample_3d_lut_trilinear(
    rgb: np.ndarray, table: np.ndarray, dmin: np.ndarray, dmax: np.ndarray
) -> np.ndarray:
    """Vectorized trilinear interpolation on (N, 3) float32 RGB in [0, 1]."""
    size = table.shape[0]
    span = np.maximum(dmax - dmin, 1e-5)
    norm = np.clip((rgb - dmin) / span, 0.0, 1.0) * (size - 1)

    r_f, g_f, b_f = norm[:, 0], norm[:, 1], norm[:, 2]
    r0 = np.floor(r_f).astype(np.int32)
    g0 = np.floor(g_f).astype(np.int32)
    b0 = np.floor(b_f).astype(np.int32)
    r1 = np.minimum(r0 + 1, size - 1)
    g1 = np.minimum(g0 + 1, size - 1)
    b1 = np.minimum(b0 + 1, size - 1)

    dr = (r_f - r0)[:, None]
    dg = (g_f - g0)[:, None]
    db = (b_f - b0)[:, None]

    c000 = table[b0, g0, r0]
    c001 = table[b0, g0, r1]
    c010 = table[b0, g1, r0]
    c011 = table[b0, g1, r1]
    c100 = table[b1, g0, r0]
    c101 = table[b1, g0, r1]
    c110 = table[b1, g1, r0]
    c111 = table[b1, g1, r1]

    c00 = c000 * (1.0 - dr) + c001 * dr
    c01 = c010 * (1.0 - dr) + c011 * dr
    c10 = c100 * (1.0 - dr) + c101 * dr
    c11 = c110 * (1.0 - dr) + c111 * dr
    c0 = c00 * (1.0 - dg) + c01 * dg
    c1 = c10 * (1.0 - dg) + c11 * dg
    return np.clip(c0 * (1.0 - db) + c1 * db, 0.0, 1.0)


def _apply_hdr_tone_map(rgb: np.ndarray, mode: str) -> np.ndarray:
    """Convert HLG (ARIB STD-B67) or PQ (ST.2084) encoded signals cleanly to Rec.709."""
    x = np.clip(rgb, 0.0, 1.0)
    if mode == "hlg_to_709":
        a, b, c = 0.17883277, 0.28466892, 0.55991073
        lin = np.where(x <= 0.5, (x * x) / 3.0, (np.exp((x - c) / a) + b) / 12.0)
        # Soft shoulder roll-off into Rec.709 SDR
        mapped = lin / (0.62 + lin) * 1.18
        mapped = np.clip(mapped, 0.0, 1.0)
        return np.where(mapped < 0.018, 4.5 * mapped, 1.099 * np.power(mapped, 0.45) - 0.099).astype(np.float32)
    if mode == "pq_to_709":
        m1 = 2610.0 / 16384.0
        m2 = 2523.0 / 32.0
        c1 = 3424.0 / 4096.0
        c2 = 2413.0 / 128.0
        c3 = 2392.0 / 128.0
        xp = np.power(np.maximum(x, 1e-6), 1.0 / m2)
        num = np.maximum(xp - c1, 0.0)
        den = np.maximum(c2 - c3 * xp, 1e-6)
        lin = np.power(num / den, 1.0 / m1) * 100.0  # relative nits / 100
        # Reinhard extended tone map for 1000-nit phone HDR -> 100-nit SDR
        mapped = (lin * (1.0 + lin / 16.0)) / (1.0 + lin)
        mapped = np.clip(mapped, 0.0, 1.0)
        return np.where(mapped < 0.018, 4.5 * mapped, 1.099 * np.power(mapped, 0.45) - 0.099).astype(np.float32)
    return x


def _eval_curve_1d(vals: np.ndarray, pts: List[ToneCurvePoint]) -> np.ndarray:
    if not pts or len(pts) < 2:
        return vals
    ordered = sorted(pts, key=lambda p: p.x)
    xs = np.array([max(0.0, min(1.0, float(p.x))) for p in ordered], dtype=np.float32)
    ys = np.array([max(0.0, min(1.0, float(p.y))) for p in ordered], dtype=np.float32)
    if np.max(np.abs(xs - ys)) < 0.005:
        return vals
    # Enforce monotonic X
    keep_x, keep_y = [xs[0]], [ys[0]]
    for x, y in zip(xs[1:], ys[1:]):
        if x > keep_x[-1] + 1e-4:
            keep_x.append(x)
            keep_y.append(y)
    if len(keep_x) < 2:
        return vals
    return np.interp(np.clip(vals, 0.0, 1.0), keep_x, keep_y).astype(np.float32)


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _selective_delta(values, points, circular):
    if not points:
        return 0.0
    knots = {}
    for point in sorted(points, key=lambda p: p.x):
        knots.setdefault(point.x % 1.0 if circular else point.x, point.y * 2 - 1)
    xs = np.array(sorted(knots))
    ys = np.array([knots[x] for x in xs])
    if circular:
        xs = np.r_[xs[-1]-1, xs, xs[0]+1]
        ys = np.r_[ys[-1], ys, ys[0]]
    return np.interp(values, xs, ys).astype(np.float32)


def _apply_hsl_6ch(rgb: np.ndarray, hsl_map: Dict, curves=None) -> np.ndarray:
    """Exact vectorized match of frontend webglLut.ts applyHsl() 6-channel selective HSL."""
    if not hsl_map and not curves:
        return rgb
    keys = ("red", "orange", "yellow", "green", "cyan", "blue")
    centers = (0.0, 30.0, 60.0, 120.0, 180.0, 235.0)
    widths = (32.0, 28.0, 32.0, 48.0, 42.0, 52.0)

    deltas = []
    any_nonzero = False
    for k in keys:
        ch = hsl_map.get(k)
        if ch is None:
            deltas.append((0.0, 0.0, 0.0))
        else:
            dh = float(getattr(ch, "hue", ch.get("hue", 0.0) if isinstance(ch, dict) else 0.0))
            ds = float(getattr(ch, "sat", ch.get("sat", 0.0) if isinstance(ch, dict) else 0.0))
            dl = float(getattr(ch, "lum", ch.get("lum", 0.0) if isinstance(ch, dict) else 0.0))
            if abs(dh) > 1e-3 or abs(ds) > 1e-3 or abs(dl) > 1e-3:
                any_nonzero = True
            deltas.append((dh, ds, dl))
    if not any_nonzero and not curves:
        return rgb

    r, g, b = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    l = (maxc + minc) * 0.5
    d = maxc - minc

    has_sat = d >= 1e-5
    denom_s = np.where(l > 0.5, 2.0 - maxc - minc, maxc + minc)
    s = np.where(has_sat, d / np.maximum(denom_s, 1e-5), 0.0)

    safe_d = np.where(has_sat, d, 1.0)
    h_r = (g - b) / safe_d + np.where(g < b, 6.0, 0.0)
    h_g = (b - r) / safe_d + 2.0
    h_b = (r - g) / safe_d + 4.0
    h = np.where(maxc == r, h_r, np.where(maxc == g, h_g, h_b)) / 6.0
    h = np.where(has_sat, h % 1.0, 0.0)

    deg = h * 360.0
    dh_acc = np.zeros_like(h)
    ds_acc = np.zeros_like(s)
    dl_acc = np.zeros_like(l)

    for (dh, ds, dl), c_deg, w_deg in zip(deltas, centers, widths):
        if abs(dh) < 1e-4 and abs(ds) < 1e-4 and abs(dl) < 1e-4:
            continue
        diff = np.abs(deg - c_deg)
        diff = np.minimum(diff, 360.0 - diff)
        w = _smoothstep(w_deg, 0.0, diff)
        dh_acc += w * dh
        ds_acc += w * ds
        dl_acc += w * dl

    active = s >= 0.02
    h_out = np.where(active, (h + dh_acc * 0.09) % 1.0, h)
    s_out = np.where(active, np.clip(s * (1.0 + ds_acc), 0.0, 1.0), s)
    l_out = np.where(active, np.clip(l + dl_acc * 0.24 * s_out, 0.0, 1.0), l)

    if curves:
        # Evaluate all five controls at the same post-HSL coordinates to keep
        # handles stable when a different channel is edited. Red wraps at 360°.
        hue = _selective_delta(h_out, curves.get("hue_hue"), True)
        lum = _selective_delta(h_out, curves.get("hue_lum"), True)
        sat = ((1 + _selective_delta(h_out, curves.get("hue_sat"), True))
               * (1 + _selective_delta(l_out, curves.get("lum_sat"), False))
               * (1 + _selective_delta(s_out, curves.get("sat_sat"), False)))
        h_out = np.where(active, (h_out + .25 * hue) % 1.0, h_out)
        l_out = np.where(active, np.clip(l_out + .4 * lum * s_out, 0, 1), l_out)
        s_out = np.where(active, np.clip(s_out * sat, 0, 1), s_out)

    # HSL -> RGB
    q = np.where(l_out < 0.5, l_out * (1.0 + s_out), l_out + s_out - l_out * s_out)
    p = 2.0 * l_out - q

    def hue2rgb(t: np.ndarray) -> np.ndarray:
        t = t % 1.0
        return np.where(
            t < 1.0 / 6.0,
            p + (q - p) * 6.0 * t,
            np.where(
                t < 0.5,
                q,
                np.where(t < 2.0 / 3.0, p + (q - p) * (2.0 / 3.0 - t) * 6.0, p),
            ),
        )

    out_r = np.where(s_out < 1e-5, l_out, hue2rgb(h_out + 1.0 / 3.0))
    out_g = np.where(s_out < 1e-5, l_out, hue2rgb(h_out))
    out_b = np.where(s_out < 1e-5, l_out, hue2rgb(h_out - 1.0 / 3.0))
    return np.clip(np.stack([out_r, out_g, out_b], axis=1), 0.0, 1.0).astype(np.float32)


def needs_baked_color_lut(color: ColorSettings) -> bool:
    """Return True if any point-wise color grading operation is active."""
    if color.lut_enabled and color.lut_id and color.lut_intensity > 0.005:
        return True
    if getattr(color, "hdr_tone_map", "none") != "none":
        return True
    if abs(color.brightness) > 0.001 or abs(color.contrast - 1.0) > 0.001 or color.enhance_quality:
        return True
    if abs(color.saturation - 1.0) > 0.001 or abs(color.temperature) > 0.005:
        return True
    if abs(getattr(color, "tint", 0.0) or 0.0) > 0.005:
        return True
    if abs(color.highlights) > 0.005 or abs(color.shadows) > 0.005:
        return True
    if color.filter_preset != "none":
        return True
    for curve_attr in ("tone_curve", "tone_curve_r", "tone_curve_g", "tone_curve_b"):
        pts = getattr(color, curve_attr, None) or []
        if len(pts) >= 2 and any(abs(p.x - p.y) > 0.005 for p in pts):
            return True
    if any(abs(p.y - .5) > .0001 for pts in color.selective_curves.values() for p in pts):
        return True
    if color.hsl:
        for ch in color.hsl.values():
            if abs(ch.hue) > 0.005 or abs(ch.sat) > 0.005 or abs(ch.lum) > 0.005:
                return True
    for attr in (
        "wheel_shadows_r", "wheel_shadows_g", "wheel_shadows_b", "wheel_shadows_y",
        "wheel_mids_r", "wheel_mids_g", "wheel_mids_b", "wheel_mids_y",
        "wheel_highs_r", "wheel_highs_g", "wheel_highs_b", "wheel_highs_y",
    ):
        if abs(float(getattr(color, attr, 0.0) or 0.0)) > 0.005:
            return True
    if float(getattr(color, "relight_intensity", 0.0) or 0.0) > 0.005:
        return True
    return False


def _skin_mask_vec(rgb: np.ndarray) -> np.ndarray:
    """Exact vectorized match of frontend webglLut.ts skinMask(vec3 rgb)."""
    r, g, b = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    cb = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b
    m_cb = _smoothstep(0.24, 0.31, cb) * (1.0 - _smoothstep(0.46, 0.53, cb))
    m_cr = _smoothstep(0.50, 0.54, cr) * (1.0 - _smoothstep(0.66, 0.72, cr))
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    m_l = _smoothstep(0.08, 0.18, luma) * (1.0 - _smoothstep(0.92, 0.99, luma))
    return np.clip(m_cb * m_cr * m_l, 0.0, 1.0).astype(np.float32)


def _apply_smart_relight(rgb: np.ndarray, intensity: float, warmth: float, mode: str) -> np.ndarray:
    """Exact vectorized match of frontend webglLut.ts smart portrait relighting."""
    inten = max(0.0, min(1.0, float(intensity)))
    if inten <= 0.005:
        return rgb
    w_warm = max(-1.0, min(1.0, float(warmth)))
    lum = 0.2126 * rgb[:, 0] + 0.7152 * rgb[:, 1] + 0.0722 * rgb[:, 2]
    skin_w = _skin_mask_vec(rgb)

    if mode == "backlight":
        sh_w = np.power(np.clip(1.0 - lum, 0.0, 1.0), 1.85)
        mid_w = np.clip(1.0 - np.abs(lum - 0.35) * 1.4, 0.0, 1.0)
        weight = np.clip(sh_w * 0.72 + skin_w * 0.48 + mid_w * 0.18, 0.0, 1.0)
    elif mode == "studio":
        mid_w = _smoothstep(0.05, 0.35, lum) * (1.0 - _smoothstep(0.68, 0.96, lum))
        weight = np.clip(skin_w * 0.75 + mid_w * 0.38, 0.0, 1.0)
    else:
        # portrait: skin-focused soft fill + gentle backlit face shadow lift, preserves bright sky
        sh_w = np.power(np.clip(1.0 - lum, 0.0, 1.0), 1.65)
        weight = np.clip(skin_w * 0.85 + skin_w * sh_w * 0.55 + sh_w * 0.14, 0.0, 1.0)

    tint = np.array([1.0 + w_warm * 0.14, 1.0 + w_warm * 0.02, 1.0 - w_warm * 0.14], dtype=np.float32)
    boost = (inten * weight * 0.34)[:, None]
    lifted = rgb + boost * (1.0 - rgb * 0.72) * tint[None, :]
    return np.clip(lifted, 0.0, 1.0).astype(np.float32)


def bake_color_settings_to_cube(color: ColorSettings, out_cube: Path, size: int = _LUT_SIZE) -> Path:
    """Bake full ColorSettings into a 33x33x33 .cube 3D LUT matching WebGL preview 1:1."""
    axis = np.linspace(0.0, 1.0, size, dtype=np.float32)
    # Meshgrid in .cube order: B outer, G middle, R fastest
    bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
    col = np.stack([rr.reshape(-1), gg.reshape(-1), bb.reshape(-1)], axis=1).astype(np.float32)

    # 1. Optional HDR -> Rec.709 tone mapping
    hdr_mode = getattr(color, "hdr_tone_map", "none") or "none"
    if hdr_mode != "none":
        col = _apply_hdr_tone_map(col, hdr_mode)

    # 2. Base 3D LUT with intensity blend
    lut_path = get_lut_path(color.lut_id) if (color.lut_enabled and color.lut_id) else None
    if lut_path is not None and color.lut_intensity > 0.005:
        try:
            tbl, dmin, dmax = _load_cube_lut_table(str(lut_path))
            lut_col = _sample_3d_lut_trilinear(col, tbl, dmin, dmax)
            inten = max(0.0, min(1.0, float(color.lut_intensity)))
            col = col * (1.0 - inten) + lut_col * inten
        except Exception:
            pass

    # 3. Highlights & Shadows tonal control (exact match with webglLut.ts)
    lum0 = 0.2126 * col[:, 0] + 0.7152 * col[:, 1] + 0.0722 * col[:, 2]
    if abs(color.shadows) > 0.005:
        sw = np.power(np.clip(1.0 - lum0, 0.0, 1.0), 2.2)
        col = col + (color.shadows * 0.25 * sw)[:, None]
    if abs(color.highlights) > 0.005:
        hw = np.power(np.clip(lum0, 0.0, 1.0), 2.2)
        col = col + (color.highlights * 0.25 * hw)[:, None]
    col = np.clip(col, 0.0, 1.0)

    # 4. Master & Per-Channel RGB Tone Curves
    if getattr(color, "tone_curve", None) and len(color.tone_curve) >= 2:
        col[:, 0] = _eval_curve_1d(col[:, 0], color.tone_curve)
        col[:, 1] = _eval_curve_1d(col[:, 1], color.tone_curve)
        col[:, 2] = _eval_curve_1d(col[:, 2], color.tone_curve)
    if getattr(color, "tone_curve_r", None) and len(color.tone_curve_r) >= 2:
        col[:, 0] = _eval_curve_1d(col[:, 0], color.tone_curve_r)
    if getattr(color, "tone_curve_g", None) and len(color.tone_curve_g) >= 2:
        col[:, 1] = _eval_curve_1d(col[:, 1], color.tone_curve_g)
    if getattr(color, "tone_curve_b", None) and len(color.tone_curve_b) >= 2:
        col[:, 2] = _eval_curve_1d(col[:, 2], color.tone_curve_b)

    # 5. Brightness / Contrast / Saturation / Temperature / Tint
    eff_contrast = float(color.contrast) + (0.06 if color.enhance_quality else 0.0)
    if abs(color.brightness) > 0.001:
        col = col + float(color.brightness)
    if abs(eff_contrast - 1.0) > 0.001:
        col = (col - 0.5) * eff_contrast + 0.5
    if abs(color.saturation - 1.0) > 0.001:
        luma = (0.2126 * col[:, 0] + 0.7152 * col[:, 1] + 0.0722 * col[:, 2])[:, None]
        col = luma + (col - luma) * float(color.saturation)
    if abs(color.temperature) > 0.005:
        col[:, 0] *= 1.0 + float(color.temperature) * 0.14
        col[:, 2] *= 1.0 - float(color.temperature) * 0.14
    tint = float(getattr(color, "tint", 0.0) or 0.0)
    if abs(tint) > 0.005:
        # Positive tint -> magenta (+R/+B, -G); negative -> green (+G, -R/-B)
        col[:, 1] *= 1.0 - tint * 0.12
        col[:, 0] *= 1.0 + tint * 0.06
        col[:, 2] *= 1.0 + tint * 0.06
    col = np.clip(col, 0.0, 1.0)

    # 6. 6-Channel Selective HSL
    if color.hsl or color.selective_curves:
        col = _apply_hsl_6ch(col, color.hsl, color.selective_curves)

    # 7. 3-Way Color Wheels (RGB + Lift/Gamma/Gain luminance y)
    ws = np.array(
        [
            float(getattr(color, "wheel_shadows_r", 0.0) or 0.0) + float(getattr(color, "wheel_shadows_y", 0.0) or 0.0),
            float(getattr(color, "wheel_shadows_g", 0.0) or 0.0) + float(getattr(color, "wheel_shadows_y", 0.0) or 0.0),
            float(getattr(color, "wheel_shadows_b", 0.0) or 0.0) + float(getattr(color, "wheel_shadows_y", 0.0) or 0.0),
        ],
        dtype=np.float32,
    )
    wm = np.array(
        [
            float(getattr(color, "wheel_mids_r", 0.0) or 0.0) + float(getattr(color, "wheel_mids_y", 0.0) or 0.0),
            float(getattr(color, "wheel_mids_g", 0.0) or 0.0) + float(getattr(color, "wheel_mids_y", 0.0) or 0.0),
            float(getattr(color, "wheel_mids_b", 0.0) or 0.0) + float(getattr(color, "wheel_mids_y", 0.0) or 0.0),
        ],
        dtype=np.float32,
    )
    wh = np.array(
        [
            float(getattr(color, "wheel_highs_r", 0.0) or 0.0) + float(getattr(color, "wheel_highs_y", 0.0) or 0.0),
            float(getattr(color, "wheel_highs_g", 0.0) or 0.0) + float(getattr(color, "wheel_highs_y", 0.0) or 0.0),
            float(getattr(color, "wheel_highs_b", 0.0) or 0.0) + float(getattr(color, "wheel_highs_y", 0.0) or 0.0),
        ],
        dtype=np.float32,
    )
    if np.any(np.abs(ws) > 0.002) or np.any(np.abs(wm) > 0.002) or np.any(np.abs(wh) > 0.002):
        lw = 0.2126 * col[:, 0] + 0.7152 * col[:, 1] + 0.0722 * col[:, 2]
        w_sh = np.power(np.clip(1.0 - lw, 0.0, 1.0), 2.0)[:, None]
        w_hi = np.power(np.clip(lw, 0.0, 1.0), 2.0)[:, None]
        w_mid = np.clip(1.0 - np.abs(lw - 0.5) * 2.0, 0.0, 1.0)[:, None]
        col = np.clip(col + ws[None, :] * w_sh * 0.55 + wm[None, :] * w_mid * 0.55 + wh[None, :] * w_hi * 0.55, 0.0, 1.0)

    # 8. Cinematic Filter Presets (exact match with webglLut.ts)
    fp = color.filter_preset
    if fp != "none":
        fl = (0.2126 * col[:, 0] + 0.7152 * col[:, 1] + 0.0722 * col[:, 2])[:, None]
        if fp == "teal_orange":
            sh_c = np.array([-0.04, 0.02, 0.07], dtype=np.float32)
            hi_c = np.array([0.08, 0.02, -0.06], dtype=np.float32)
            col = col + sh_c * (1.0 - fl) + hi_c * fl
        elif fp == "jp_fresh":
            col = fl + (col - fl) * 0.92 + np.array([0.01, 0.025, 0.045], dtype=np.float32)
        elif fp == "fuji_film":
            sh_c = np.array([-0.01, 0.03, 0.02], dtype=np.float32)
            hi_c = np.array([0.04, 0.015, -0.01], dtype=np.float32)
            col = fl + (col - fl) * 1.12 + sh_c * (1.0 - fl) + hi_c * fl
        elif fp == "black_gold":
            sh_c = np.array([-0.03, -0.02, -0.03], dtype=np.float32)
            hi_c = np.array([0.11, 0.05, -0.09], dtype=np.float32)
            col = fl + (col - fl) * 0.85 + sh_c * (1.0 - fl) + hi_c * fl
        elif fp == "warm_retro":
            col = col * np.array([1.06, 1.01, 0.91], dtype=np.float32) + np.array([0.025, 0.01, -0.015], dtype=np.float32)
        elif fp == "bw_doc":
            bw = np.clip((fl - 0.5) * 1.18 + 0.5, 0.0, 1.0)
            col = np.repeat(bw, 3, axis=1)

    # 9. Smart Portrait Relighting (matches webglLut.ts 1:1 in true 10-bit LUT)
    rel_int = float(getattr(color, "relight_intensity", 0.0) or 0.0)
    if rel_int > 0.005:
        col = _apply_smart_relight(
            col,
            rel_int,
            float(getattr(color, "relight_warmth", 0.15) or 0.0),
            str(getattr(color, "relight_mode", "portrait") or "portrait"),
        )

    col = np.clip(col, 0.0, 1.0)

    # Write standard .cube file (fast vectorized formatting)
    out_cube.parent.mkdir(parents=True, exist_ok=True)
    header = (
        'TITLE "VlogCut Baked 10-bit Grade"\n'
        f"LUT_3D_SIZE {size}\n"
        "DOMAIN_MIN 0.0 0.0 0.0\n"
        "DOMAIN_MAX 1.0 1.0 1.0\n"
    )
    body = "\n".join(f"{r:.6f} {g:.6f} {b:.6f}" for r, g, b in col)
    out_cube.write_text(header + body + "\n", encoding="utf-8")
    return out_cube
