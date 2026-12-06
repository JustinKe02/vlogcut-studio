import os
import shutil
import sys
from pathlib import Path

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


def detect_jianying_draft_dir() -> str:
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        cand = Path(local_app_data) / "JianyingPro" / "User Data" / "Projects" / "com.lveditor.draft"
        if cand.exists():
            return str(cand)
    fallback = PROJECTS_DIR / "_jianying_drafts"
    fallback.mkdir(parents=True, exist_ok=True)
    return str(fallback)


DEFAULT_JIANYING_DRAFT_DIR = detect_jianying_draft_dir()
