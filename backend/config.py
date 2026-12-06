import os
import re
import shutil
import sys
from pathlib import Path
from typing import Optional

BASE_DIR = Path(__file__).resolve().parent.parent
LUTS_DIR = BASE_DIR / "luts"
PROJECTS_DIR = BASE_DIR / "projects"
MODELS_DIR = BASE_DIR / "models"

for _d in (LUTS_DIR, PROJECTS_DIR, MODELS_DIR):
    _d.mkdir(parents=True, exist_ok=True)

# Keep all AI model caches on F: drive (inside project models dir), never bloating C:
os.environ.setdefault("HF_HOME", str(MODELS_DIR / "huggingface"))
os.environ.setdefault("HUGGINGFACE_HUB_CACHE", str(MODELS_DIR / "huggingface" / "hub"))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("TORCH_HOME", str(MODELS_DIR / "torch"))
os.environ.setdefault("AUDIO_SEPARATOR_MODEL_DIR", str(MODELS_DIR / "audio_separator"))


def resolve_binary(name: str) -> str:
    """Resolve ffmpeg/ffprobe preferring the active conda environment."""
    exe = f"{name}.exe" if os.name == "nt" else name
    env_root = Path(sys.executable).resolve().parent
    candidates = [
        env_root / "Library" / "bin" / exe,
        env_root / "Scripts" / exe,
        env_root / "bin" / exe,
        env_root / exe,
        BASE_DIR / ".conda_env" / "Library" / "bin" / exe,
    ]
    for cand in candidates:
        if cand.exists():
            return str(cand)
    found = shutil.which(name)
    if found:
        return found
    return name


FFMPEG_BIN = resolve_binary("ffmpeg")
FFPROBE_BIN = resolve_binary("ffprobe")


def _read_jianying_custom_draft_path() -> Optional[Path]:
    """Parse Jianying Pro's real custom draft folder from globalSetting (e.g. D:\\JianyingPro Drafts)."""
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if not local_app_data:
        return None
    gs = Path(local_app_data) / "JianyingPro" / "User Data" / "Config" / "globalSetting"
    if not gs.exists():
        return None
    try:
        raw = gs.read_text(encoding="utf-8", errors="ignore")
        m = re.search(r"currentCustomDraftPath\s*=\s*(.+)", raw)
        if m:
            val = m.group(1).strip().strip('"').strip("'")
            # Jianying globalSetting stores escaped backslashes like D:\\JianyingPro Drafts
            val = val.replace("\\\\", "\\").replace("/", "\\")
            if val:
                p = Path(val)
                if p.exists():
                    return p
    except Exception:
        pass
    return None


def get_jianying_root_meta_path() -> Optional[Path]:
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if not local_app_data:
        return None
    p = (
        Path(local_app_data)
        / "JianyingPro"
        / "User Data"
        / "Projects"
        / "com.lveditor.draft"
        / "root_meta_info.json"
    )
    return p if p.exists() else None


def find_jianying_executable() -> Optional[str]:
    """Find JianyingPro.exe via Windows Registry Uninstall keys and standard install roots."""
    candidates: list[Path] = []
    # 1. Check Windows Registry (finds custom drive installs like E:\JianyingPro\JianyingPro.exe!)
    if os.name == "nt":
        try:
            import winreg

            reg_paths = [
                (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro"),
                (winreg.HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro"),
                (winreg.HKEY_LOCAL_MACHINE, r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\JianyingPro"),
            ]
            for root, subkey in reg_paths:
                try:
                    with winreg.OpenKey(root, subkey) as k:
                        for val_name in ("InstallLocation", "DisplayIcon", "UninstallString"):
                            try:
                                val, _ = winreg.QueryValueEx(k, val_name)
                                if not val:
                                    continue
                                raw = str(val).strip().strip('"').split(",")[0].strip().strip('"')
                                p = Path(raw)
                                base = p if p.is_dir() else p.parent
                                candidates.append(base / "JianyingPro.exe")
                                candidates.append(base / "Apps" / "JianyingPro.exe")
                            except OSError:
                                pass
                except OSError:
                    pass
        except Exception:
            pass

    # 2. Check standard %LOCALAPPDATA% & common drive roots (shallow scan only)
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        apps_dir = Path(local_app_data) / "JianyingPro" / "Apps"
        candidates.append(apps_dir / "JianyingPro.exe")
        if apps_dir.exists():
            try:
                version_dirs = sorted(
                    [d for d in apps_dir.iterdir() if d.is_dir()],
                    key=lambda d: d.name,
                    reverse=True,
                )
                for vd in version_dirs:
                    candidates.append(vd / "JianyingPro.exe")
            except Exception:
                pass
    for root in (
        "C:\\Program Files",
        "C:\\Program Files (x86)",
        "D:\\",
        "E:\\",
        "F:\\",
        "D:\\Program Files",
        "E:\\Program Files",
    ):
        candidates.append(Path(root) / "JianyingPro" / "JianyingPro.exe")
    for c in candidates:
        if c.exists():
            return str(c)
    return None


def detect_jianying_draft_dir() -> str:
    custom = _read_jianying_custom_draft_path()
    if custom is not None:
        return str(custom)

    # Also check root_meta_info.json's root_path field
    meta_path = get_jianying_root_meta_path()
    if meta_path is not None:
        try:
            import json

            meta = json.loads(meta_path.read_text(encoding="utf-8", errors="ignore"))
            rp = meta.get("root_path")
            if rp and Path(rp).exists():
                return str(Path(rp))
        except Exception:
            pass

    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        cand = Path(local_app_data) / "JianyingPro" / "User Data" / "Projects" / "com.lveditor.draft"
        if cand.exists():
            return str(cand)
    fallback = PROJECTS_DIR / "_jianying_drafts"
    fallback.mkdir(parents=True, exist_ok=True)
    return str(fallback)


DEFAULT_JIANYING_DRAFT_DIR = detect_jianying_draft_dir()
