import math
from pathlib import Path
from typing import List, Optional

from config import LUTS_DIR
from models import LutPreset


def _clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, v))


def _s_curve(x: float, strength: float, pivot: float = 0.45) -> float:
    """Smooth photographic S-curve for Log -> Rec.709 tone mapping."""
    x = _clamp(x)
    # Apply slight lift/gamma + logistic-like S-curve
    if x < pivot:
        t = x / max(pivot, 1e-6)
        return pivot * (t ** strength)
    t = (1.0 - x) / max(1.0 - pivot, 1e-6)
    return 1.0 - (1.0 - pivot) * (t ** strength)


def _apply_sat_and_temp(
    r: float, g: float, b: float, sat: float, warmth: float = 0.0
) -> tuple[float, float, float]:
    luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    r = luma + (r - luma) * sat
    g = luma + (g - luma) * sat
    b = luma + (b - luma) * sat
    if warmth != 0.0:
        r *= 1.0 + warmth * 0.08
        g *= 1.0 + warmth * 0.02
        b *= 1.0 - warmth * 0.08
    return _clamp(r), _clamp(g), _clamp(b)


def _write_cube_file(
    path: Path,
    title: str,
    size: int,
    transform_fn,
) -> None:
    lines = [
        f'TITLE "{title}"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
        "",
    ]
    # Standard .cube ordering: R changes fastest, then G, then B
    denom = float(size - 1)
    for bi in range(size):
        b_in = bi / denom
        for gi in range(size):
            g_in = gi / denom
            for ri in range(size):
                r_in = ri / denom
                r_out, g_out, b_out = transform_fn(r_in, g_in, b_in)
                lines.append(f"{r_out:.6f} {g_out:.6f} {b_out:.6f}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def ensure_builtin_luts() -> None:
    """Create starter .cube LUTs so users can test Log restoration immediately."""
    LUTS_DIR.mkdir(parents=True, exist_ok=True)

    dji_lut = LUTS_DIR / "Builtin_DJI_DLogM_to_Rec709.cube"
    if not dji_lut.exists():
        def dlogm_to_709(r: float, g: float, b: float):
            # Pull down elevated Log blacks, expand midtone contrast, restore vivid saturation
            def curve(x: float) -> float:
                x = _clamp((x - 0.065) / 0.875)
                return _s_curve(x, strength=1.55, pivot=0.46)
            r1, g1, b1 = curve(r), curve(g), curve(b)
            return _apply_sat_and_temp(r1, g1, b1, sat=1.48, warmth=0.12)

        _write_cube_file(
            dji_lut,
            "Builtin DJI D-Log M to Rec.709 (Base)",
            17,
            dlogm_to_709,
        )

    phone_lut = LUTS_DIR / "Builtin_PhoneLog_to_Rec709.cube"
    if not phone_lut.exists():
        def phonelog_to_709(r: float, g: float, b: float):
            def curve(x: float) -> float:
                x = _clamp((x - 0.08) / 0.86)
                return _s_curve(x, strength=1.65, pivot=0.44)
            r1, g1, b1 = curve(r), curve(g), curve(b)
            return _apply_sat_and_temp(r1, g1, b1, sat=1.52, warmth=0.05)

        _write_cube_file(
            phone_lut,
            "Builtin Phone Log to Rec.709 (Base)",
            17,
            phonelog_to_709,
        )

    warm_lut = LUTS_DIR / "Builtin_Vlog_Warm_Film.cube"
    if not warm_lut.exists():
        def warm_film(r: float, g: float, b: float):
            def curve(x: float) -> float:
                x = _clamp((x - 0.03) / 0.94)
                return _s_curve(x, strength=1.32, pivot=0.48)
            r1, g1, b1 = curve(r), curve(g), curve(b)
            # Subtle filmic shadow teal & warm highlight lift
            luma = 0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1
            shadow_w = max(0.0, 1.0 - luma * 2.0)
            hi_w = max(0.0, (luma - 0.45) * 1.8)
            r1 = _clamp(r1 + hi_w * 0.035 - shadow_w * 0.015)
            g1 = _clamp(g1 + hi_w * 0.012 + shadow_w * 0.008)
            b1 = _clamp(b1 - hi_w * 0.030 + shadow_w * 0.025)
            return _apply_sat_and_temp(r1, g1, b1, sat=1.18, warmth=0.22)

        _write_cube_file(
            warm_lut,
            "Builtin Vlog Warm Film",
            17,
            warm_film,
        )


def _infer_lut_hint(filename: str) -> str:
    low = filename.lower()
    if any(k in low for k in ("dji", "dlog", "d-log", "action", "osmo", "pocket")):
        return "dji_action5_log"
    if any(k in low for k in ("apple", "iphone", "phone", "slog", "flog", "vlog_log", "log")):
        return "phone_log"
    if any(k in low for k in ("film", "cine", "warm", "teal", "kodak", "fuji")):
        return "creative"
    return "generic"


def _parse_lut_size(path: Path) -> int:
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as f:
            for _ in range(40):
                line = f.readline()
                if not line:
                    break
                line = line.strip()
                if line.upper().startswith("LUT_3D_SIZE"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1])
    except Exception:
        pass
    return 17


def list_luts() -> List[LutPreset]:
    ensure_builtin_luts()
    presets: List[LutPreset] = []
    for p in sorted(LUTS_DIR.glob("*.cube"), key=lambda x: (x.name.startswith("Builtin_"), x.name.lower())):
        is_builtin = p.name.startswith("Builtin_")
        display = p.stem.replace("Builtin_", "[内置] ").replace("_", " ")
        presets.append(
            LutPreset(
                id=p.name,
                name=display,
                filename=p.name,
                path=str(p),
                device_hint=_infer_lut_hint(p.name),  # type: ignore[arg-type]
                is_builtin=is_builtin,
                lut_size=_parse_lut_size(p),
            )
        )
    return presets


def get_lut_path(lut_id: Optional[str]) -> Optional[Path]:
    if not lut_id:
        return None
    ensure_builtin_luts()
    candidate = LUTS_DIR / Path(lut_id).name
    if candidate.exists() and candidate.suffix.lower() == ".cube":
        return candidate
    return None


def delete_lut(lut_id: str) -> bool:
    """Delete a user-imported .cube LUT file. Built-in LUTs are protected."""
    safe = Path(lut_id).name
    if safe.startswith("Builtin_"):
        raise ValueError("内置 LUT 不可删除")
    candidate = LUTS_DIR / safe
    if not candidate.exists() or candidate.suffix.lower() != ".cube":
        raise FileNotFoundError(f"未找到 LUT: {lut_id}")
    candidate.unlink()
    return True
