"""
Shared QA helpers, synthetic test media generators (FFmpeg + PIL + NumPy),
and strictly isolated temporary project context managers for VlogCut Studio.

Each Python process uses its own temporary drafts and presets. The real-footage
test reads source media directly and writes all derived files to the sandbox.
"""
from __future__ import annotations

import gc
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import wave
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
REAL_USER_PROJECT_ID = "proj_20261206_110854_ca2ea0"
_REAL_PROJECTS = (REPO_ROOT / "projects").resolve()
REAL_FOOTAGE_DIR = _REAL_PROJECTS / REAL_USER_PROJECT_ID / "media"


_OVERLAPPING_PACKAGES = ("media", "vision", "inspection", "selection", "planning")


def _init_test_workspace() -> tempfile.TemporaryDirectory:
    for p in (str(BACKEND_DIR), str(REPO_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)

    # Configure BEFORE importing the overlapping packages below. Several
    # modules bind PROJECTS_DIR during import, including the proxy resolver.
    import config
    from services import presets

    if Path(tempfile.gettempdir()).resolve().is_relative_to(_REAL_PROJECTS):
        raise RuntimeError("Select a temporary directory outside the desktop draft directory")
    temp = tempfile.TemporaryDirectory(prefix="vlogcut-qa-", ignore_cleanup_errors=True)
    root = Path(temp.name).resolve()
    config.PROJECTS_DIR = root / "projects"
    config.PROJECTS_DIR.mkdir()
    presets.PRESETS_PATH = root / "user_presets.json"
    # Other local tooling may have imported these before it imported tests.helpers.
    for name in ("services.storage", "media.analysis_source", "main"):
        module = sys.modules.get(name)
        if module is not None and hasattr(module, "PROJECTS_DIR"):
            module.PROJECTS_DIR = config.PROJECTS_DIR
    return temp


_WORKSPACE = _init_test_workspace()


def ensure_backend_on_path() -> None:
    # When running `python -m unittest discover -s tests`, subpackage names like
    # `media`, `vision`, `inspection`, `selection`, `planning` exist under BOTH
    # `backend/` and `tests/`. Extend `__path__` on each overlapping package so
    # both backend modules and test modules resolve regardless of import order.
    import importlib

    for pkg_name in _OVERLAPPING_PACKAGES:
        test_pkg_dir = str(REPO_ROOT / "tests" / pkg_name)
        backend_pkg_dir = str(BACKEND_DIR / pkg_name)
        mod = sys.modules.get(pkg_name)
        if mod is None:
            try:
                mod = importlib.import_module(pkg_name)
            except Exception:
                continue
        mod_path = getattr(mod, "__path__", None)
        if mod_path is not None:
            if backend_pkg_dir not in mod_path:
                mod_path.append(backend_pkg_dir)
            if test_pkg_dir not in mod_path:
                mod_path.append(test_pkg_dir)


ensure_backend_on_path()

from config import FFMPEG_BIN, FFPROBE_BIN, PROJECTS_DIR  # noqa: E402
from models import MediaAsset, ProjectState, TimelineClip  # noqa: E402
from services.storage import (  # noqa: E402
    create_project,
    delete_project,
    project_dir,
    save_project,
)

_CREATIONFLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def _stage_source_metadata(project_id: str) -> None:
    """Give a standalone demo a private copy of the requested source's metadata."""
    if not project_id.startswith("proj_") or Path(project_id).name != project_id:
        return
    source = (_REAL_PROJECTS / project_id).resolve()
    target = PROJECTS_DIR / project_id
    if source.parent != _REAL_PROJECTS or target.exists() or not (source / "project.json").is_file():
        return
    # Let SQLite open and checkpoint the copy, never the user's inspection DB.
    # Media and generated previews remain external read-only inputs.
    target.mkdir()
    for name in ("project.json", "inspection.db", "inspection.db-wal"):
        path = source / name
        if path.is_file() and path.resolve().parent == source:
            shutil.copyfile(path, target / name)


if sys.argv and Path(sys.argv[0]).resolve().is_relative_to(_REAL_PROJECTS):
    # Standalone demo scripts in projects/ load a source before creating their
    # QA draft. The unittest suite never imports real drafts this way.
    from services import storage as _storage

    _load_copy = _storage.load_project

    def _load_demo_project(project_id: str) -> ProjectState:
        _stage_source_metadata(project_id)
        return _load_copy(project_id)

    _storage.load_project = _load_demo_project


def sha256_file(path: Path | str) -> str:
    p = Path(path)
    h = hashlib.sha256()
    with p.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def ffprobe_json(path: Path | str) -> Dict[str, Any]:
    cmd = [
        FFPROBE_BIN,
        "-v",
        "quiet",
        "-show_format",
        "-show_streams",
        "-of",
        "json",
        str(path),
    ]
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=_CREATIONFLAGS,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed ({proc.returncode}): {proc.stderr}")
    return json.loads(proc.stdout)


def safe_delete_project(project_id: str) -> None:
    """Safely delete ONLY temporary test projects, never real user projects."""
    if not project_id or project_id == REAL_USER_PROJECT_ID:
        raise RuntimeError(f"Refusing to delete protected project: {project_id}")
    pdir = project_dir(project_id)
    if pdir.resolve().parent != PROJECTS_DIR or pdir.name != project_id:
        raise RuntimeError(f"Refusing to delete outside the QA workspace: {pdir}")
    delete_project(project_id)
    if pdir.exists():
        gc.collect()
        for attempt in range(5):
            try:
                shutil.rmtree(pdir)
                break
            except Exception:
                time.sleep(0.08 * (attempt + 1))


@contextmanager
def isolated_project(
    name: str = "QA_Isolated_Test_Project",
    aspect_ratio: str = "16:9",
) -> Iterator[Tuple[ProjectState, Path, List[str]]]:
    """
    Create an isolated temporary project and guarantee deletion on exit.
    Yields `(project, proj_dir, extra_project_ids_to_cleanup)`.
    Any additional project IDs created (e.g., via `duplicate_project`) can be
    appended to `extra_project_ids_to_cleanup` so they are also cleaned up.
    """
    if project_dir("check").parent.resolve() != PROJECTS_DIR:
        raise RuntimeError("Test project directory was unexpectedly redirected")
    proj = create_project(name=name, aspect_ratio=aspect_ratio)
    extra_pids: List[str] = []
    try:
        yield proj, project_dir(proj.id), extra_pids
    finally:
        for pid in reversed([proj.id] + extra_pids):
            try:
                safe_delete_project(pid)
            except Exception:
                pass


# ---------------- Synthetic Image & Audio Helpers ---------------- #
def _draw_textured_scene_pil(kind: str, width: int = 320, height: int = 180) -> Image.Image:
    """Create crisp, rich-detail synthetic RGB scenes for deterministic testing."""
    img = Image.new("RGB", (width, height))
    draw = ImageDraw.Draw(img)

    if kind in ("beach", "duplicate_a", "duplicate_b"):
        # Blue sky gradient + golden sun + turquoise sea + sandy beach + sailboat
        for y in range(height):
            if y < height * 0.48:
                t = y / max(1.0, height * 0.48)
                r = int(45 + 75 * t)
                g = int(130 + 75 * t)
                b = int(225 + 20 * t)
            elif y < height * 0.78:
                t = (y - height * 0.48) / max(1.0, height * 0.30)
                r = int(18 + 30 * t)
                g = int(115 + 55 * t)
                b = int(175 + 35 * t)
            else:
                t = (y - height * 0.78) / max(1.0, height * 0.22)
                r = int(220 - 15 * t)
                g = int(195 - 15 * t)
                b = int(145 - 15 * t)
            draw.line([(0, y), (width, y)], fill=(r, g, b))
        # Sun
        cx, cy, rad = int(width * 0.76), int(height * 0.22), int(min(width, height) * 0.10)
        draw.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=(255, 224, 96))
        # Crisp clouds & waves for high sharpness
        for ox in (0.18, 0.45):
            x0 = int(width * ox)
            y0 = int(height * 0.20)
            draw.ellipse([x0, y0, x0 + int(width * 0.16), y0 + int(height * 0.09)], fill=(242, 246, 252))
        for row in range(6):
            wy = int(height * (0.52 + row * 0.04))
            for seg_i in range(0, width, 28):
                shift = (row * 11) % 24
                draw.line([(seg_i + shift, wy), (seg_i + shift + 14, wy)], fill=(210, 240, 250), width=2)
        # Sailboat silhouette
        bx = int(width * (0.34 if kind != "duplicate_b" else 0.35))
        by = int(height * 0.60)
        draw.polygon([(bx - 22, by), (bx + 22, by), (bx + 14, by + 10), (bx - 14, by + 10)], fill=(110, 52, 28))
        draw.polygon([(bx, by - 36), (bx, by - 2), (bx + 22, by - 2)], fill=(250, 250, 250))
        draw.polygon([(bx - 2, by - 30), (bx - 2, by - 2), (bx - 18, by - 2)], fill=(245, 92, 62))
        if kind == "duplicate_b":
            # Tiny 1-pixel brightness tweak to simulate near-duplicate burst shot
            arr = np.clip(np.asarray(img, dtype=np.int16) + 3, 0, 255).astype(np.uint8)
            img = Image.fromarray(arr, mode="RGB")

    elif kind == "food":
        # Warm wooden dining table + white ceramic plate + vibrant dishes + coffee cup
        for y in range(height):
            t = y / max(1.0, float(height))
            r = int(145 - 25 * t)
            g = int(86 - 16 * t)
            b = int(42 - 10 * t)
            draw.line([(0, y), (width, y)], fill=(r, g, b))
        for gx in range(0, width, 24):
            draw.line([(gx, 0), (gx, height)], fill=(120, 68, 32), width=1)
        px, py = int(width * 0.45), int(height * 0.54)
        pr = int(min(width, height) * 0.34)
        draw.ellipse([px - pr, py - pr, px + pr, py + pr], fill=(242, 238, 230), outline=(185, 175, 165), width=3)
        # Vibrant salad, salmon, egg yolk, pasta lines
        draw.ellipse([px - pr // 2, py - pr // 2, px + pr // 6, py + pr // 5], fill=(64, 156, 54))
        draw.ellipse([px - 6, py - pr // 3, px + pr // 2, py + pr // 4], fill=(232, 110, 62))
        draw.ellipse([px - pr // 3, py + 4, px + pr // 4, py + pr // 2], fill=(244, 198, 48))
        # Coffee mug on right
        mx, my, mr = int(width * 0.80), int(height * 0.36), int(min(width, height) * 0.14)
        draw.ellipse([mx - mr, my - mr, mx + mr, my + mr], fill=(240, 240, 240), outline=(160, 160, 160), width=2)
        draw.ellipse([mx - mr + 5, my - mr + 5, mx + mr - 5, my + mr - 5], fill=(82, 46, 26))

    elif kind == "forest":
        # Green mountain forest with high-contrast pine silhouettes
        for y in range(height):
            t = y / max(1.0, float(height))
            r = int(175 - 125 * t)
            g = int(218 - 95 * t)
            b = int(235 - 175 * t)
            draw.line([(0, y), (width, y)], fill=(max(0, r), max(0, g), max(0, b)))
        # Mountain ridges
        draw.polygon(
            [(0, height), (0, int(height * 0.55)), (int(width * 0.28), int(height * 0.26)),
             (int(width * 0.55), int(height * 0.48)), (int(width * 0.82), int(height * 0.22)),
             (width, int(height * 0.50)), (width, height)],
            fill=(38, 92, 54),
        )
        # Pine trees foreground
        for i in range(9):
            tx = int(width * (0.06 + i * 0.11))
            ty_top = int(height * (0.42 + (i % 3) * 0.08))
            draw.polygon([(tx, ty_top), (tx - 16, height), (tx + 16, height)], fill=(22, 68 + (i % 3) * 18, 34))

    elif kind == "portrait":
        # Indoor studio backdrop + skin-toned person head & shoulders + crisp geometric shelf
        draw.rectangle([0, 0, width, height], fill=(56, 66, 84))
        for sx in range(20, width, 40):
            draw.rectangle([sx, 16, sx + 22, 42], fill=(84, 98, 122), outline=(140, 155, 180))
        cx, cy = width // 2, int(height * 0.42)
        hr = int(min(width, height) * 0.17)
        # Shoulders
        draw.ellipse([cx - hr * 2, cy + hr // 2, cx + hr * 2, height + hr], fill=(42, 118, 148))
        # Face in standard YCbCr skin-tone range (R~215, G~165, B~132)
        draw.ellipse([cx - hr, cy - hr, cx + hr, cy + hr], fill=(218, 166, 134), outline=(170, 120, 92), width=2)
        # Eyes & smile
        eye_y = cy - hr // 5
        draw.ellipse([cx - hr // 2, eye_y - 3, cx - hr // 2 + 6, eye_y + 3], fill=(25, 25, 30))
        draw.ellipse([cx + hr // 2 - 6, eye_y - 3, cx + hr // 2, eye_y + 3], fill=(25, 25, 30))
        draw.arc([cx - hr // 3, cy + 2, cx + hr // 3, cy + hr // 2], start=10, end=170, fill=(140, 62, 54), width=2)

    elif kind == "street":
        # Urban street & buildings with windows
        draw.rectangle([0, 0, width, int(height * 0.55)], fill=(120, 162, 208))
        draw.rectangle([0, int(height * 0.55), width, height], fill=(64, 68, 76))
        colors = [(92, 96, 112), (126, 108, 96), (78, 88, 104), (118, 122, 134)]
        for i in range(6):
            bx0 = int(i * width / 6)
            bx1 = int((i + 1) * width / 6) - 4
            bh = int(height * (0.14 + (i % 3) * 0.10))
            draw.rectangle([bx0, bh, bx1, int(height * 0.62)], fill=colors[i % len(colors)], outline=(35, 38, 46))
            for wy in range(bh + 8, int(height * 0.58), 14):
                for wx in range(bx0 + 6, bx1 - 8, 12):
                    draw.rectangle([wx, wy, wx + 6, wy + 8], fill=(235, 224, 178))
        # Road stripes
        for rx in range(10, width, 44):
            draw.rectangle([rx, int(height * 0.78), rx + 24, int(height * 0.82)], fill=(238, 222, 92))

    else:
        # High-detail checkerboard + color bars fallback
        step = 16
        for y in range(0, height, step):
            for x in range(0, width, step):
                c = (210, 215, 225) if ((x // step + y // step) % 2 == 0) else (45, 58, 74)
                draw.rectangle([x, y, x + step, y + step], fill=c)

    return img


def generate_photo_png(
    dst_path: Path | str,
    kind: str = "beach",
    width: int = 640,
    height: int = 360,
) -> Path:
    dst = Path(dst_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    img = _draw_textured_scene_pil(kind, width=width, height=height)
    img.save(dst, format="PNG")
    return dst


def write_wav_pcm16(dst_path: Path | str, samples_mono: np.ndarray, sr: int = 48000) -> Path:
    dst = Path(dst_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(samples_mono, -0.99, 0.99)
    pcm = (clipped * 32767.0).astype(np.int16)
    stereo = np.stack([pcm, pcm], axis=1).reshape(-1)
    with wave.open(str(dst), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())
    return dst


def generate_speech_and_silence_wav(dst_path: Path | str, duration: float = 6.0, sr: int = 48000) -> Path:
    """Generate a clean 48kHz stereo WAV with speech-like tone bursts and a 2s silence gap."""
    n = int(round(duration * sr))
    t = np.arange(n, dtype=np.float32) / float(sr)
    rng = np.random.default_rng(123)
    sig = rng.normal(0.0, 0.002, n).astype(np.float32)  # quiet noise floor (-54 dB)

    # Burst 1: 0.3s - 2.0s; Silence: 2.0s - 4.0s; Burst 2: 4.0s - 5.6s
    for s_sec, e_sec in ((0.3, 2.0), (4.0, min(duration - 0.2, 5.6))):
        mask = (t >= s_sec) & (t <= e_sec)
        tm = t[mask]
        env = 0.5 + 0.5 * np.sin(2.0 * np.pi * 4.5 * tm)
        voice = (
            0.22 * np.sin(2.0 * np.pi * 210.0 * tm)
            + 0.14 * np.sin(2.0 * np.pi * 420.0 * tm)
            + 0.08 * np.sin(2.0 * np.pi * 840.0 * tm)
        ) * env
        sig[mask] += voice.astype(np.float32)

    return write_wav_pcm16(dst_path, sig, sr=sr)


def generate_noisy_clipped_wav(dst_path: Path | str, duration: float = 3.5, sr: int = 48000) -> Path:
    """Generate heavily clipped broadband noise WAV so `noisy_audio` quality issue triggers."""
    n = int(round(duration * sr))
    rng = np.random.default_rng(999)
    sig = np.clip(rng.normal(0.0, 1.35, n), -1.0, 1.0).astype(np.float32)
    return write_wav_pcm16(dst_path, sig, sr=sr)


def _encode_rgb_frames_to_mp4(
    frames: List[np.ndarray],
    dst_path: Path,
    fps: int = 20,
    audio_wav: Optional[Path] = None,
) -> Path:
    """Pipe RGB24 NumPy frames into FFmpeg libx264 MP4 (optionally muxing stereo AAC audio)."""
    assert frames, "frames must not be empty"
    h, w, c = frames[0].shape
    assert c == 3
    dst_path.parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        FFMPEG_BIN,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-vcodec",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{w}x{h}",
        "-r",
        str(fps),
        "-i",
        "pipe:0",
    ]
    if audio_wav is not None and audio_wav.exists():
        cmd.extend(["-i", str(audio_wav), "-c:a", "aac", "-b:a", "128k", "-shortest"])
    else:
        cmd.append("-an")

    cmd.extend([
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(dst_path),
    ])

    raw_bytes = b"".join(np.ascontiguousarray(f, dtype=np.uint8).tobytes() for f in frames)
    proc = subprocess.run(
        cmd,
        input=raw_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=_CREATIONFLAGS,
        timeout=60,
    )
    if proc.returncode != 0 or not dst_path.exists():
        raise RuntimeError(f"FFmpeg synthetic encode failed: {proc.stderr.decode('utf-8', errors='replace')[-500:]}")
    return dst_path


def generate_multi_scene_video(
    dst_path: Path | str,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """
    Generate a 9.5s 3-scene video with:
      - 0.0..3.0s: Beach scene (bright blue/sand)
      - Hard cut at 3.0s
      - 3.0..6.0s: Warm restaurant food scene
      - Fade to black + fade in across 6.0..7.0s
      - 7.0..9.5s: Green mountain forest scene
    Includes clean 48kHz stereo audio.
    """
    dst = Path(dst_path)
    beach = np.asarray(_draw_textured_scene_pil("beach", width, height), dtype=np.float32)
    food = np.asarray(_draw_textured_scene_pil("food", width, height), dtype=np.float32)
    forest = np.asarray(_draw_textured_scene_pil("forest", width, height), dtype=np.float32)

    frames: List[np.ndarray] = []
    # 0..3.0s beach
    for _ in range(int(3.0 * fps)):
        frames.append(beach.astype(np.uint8))
    # 3.0..5.8s food
    for _ in range(int(2.8 * fps)):
        frames.append(food.astype(np.uint8))
    # 5.8..6.3s fade out to black
    n_fade_out = max(3, int(0.5 * fps))
    for i in range(n_fade_out):
        alpha = max(0.0, 1.0 - (i + 1) / float(n_fade_out))
        frames.append(np.clip(food * alpha, 0, 255).astype(np.uint8))
    # 6.3..6.8s black trough
    for _ in range(max(3, int(0.5 * fps))):
        frames.append(np.zeros((height, width, 3), dtype=np.uint8))
    # 6.8..7.3s fade in to forest
    n_fade_in = max(3, int(0.5 * fps))
    for i in range(n_fade_in):
        alpha = min(1.0, (i + 1) / float(n_fade_in))
        frames.append(np.clip(forest * alpha, 0, 255).astype(np.uint8))
    # 7.3..9.8s forest
    for _ in range(int(2.5 * fps)):
        frames.append(forest.astype(np.uint8))

    wav_path = dst.with_suffix(".tmp_audio.wav")
    try:
        generate_speech_and_silence_wav(wav_path, duration=len(frames) / float(fps))
        return _encode_rgb_frames_to_mp4(frames, dst, fps=fps, audio_wav=wav_path)
    finally:
        if wav_path.exists():
            try:
                wav_path.unlink()
            except Exception:
                pass


def generate_exposure_ramp_video(
    dst_path: Path | str,
    duration: float = 5.0,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """Single continuous street scene with gentle +-12% brightness ramp (must NOT over-split)."""
    dst = Path(dst_path)
    base = np.asarray(_draw_textured_scene_pil("street", width, height), dtype=np.float32)
    n_frames = int(round(duration * fps))
    frames: List[np.ndarray] = []
    for i in range(n_frames):
        gain = 0.90 + 0.20 * (i / max(1.0, float(n_frames - 1)))
        frames.append(np.clip(base * gain, 0, 255).astype(np.uint8))
    return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)


def generate_short_flash_video(
    dst_path: Path | str,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """3.0s beach -> 0.5s flash food -> 3.0s forest (verifies short-shot merge < min_shot_sec)."""
    dst = Path(dst_path)
    beach = np.asarray(_draw_textured_scene_pil("beach", width, height), dtype=np.uint8)
    food = np.asarray(_draw_textured_scene_pil("food", width, height), dtype=np.uint8)
    forest = np.asarray(_draw_textured_scene_pil("forest", width, height), dtype=np.uint8)
    frames = [beach] * int(3.0 * fps) + [food] * max(2, int(0.5 * fps)) + [forest] * int(3.0 * fps)
    return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)


def generate_smooth_pan_video(
    dst_path: Path | str,
    duration: float = 4.0,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """Crisp panoramic canvas translating horizontally at constant velocity (intentional smooth pan)."""
    dst = Path(dst_path)
    pano_w = width * 3
    pano = np.array(_draw_textured_scene_pil("street", pano_w, height), dtype=np.uint8, copy=True)
    # Add rich vertical landmark texture bars so 2D FFT phase correlation locks cleanly
    rng = np.random.default_rng(7)
    for k in range(36):
        x = 20 + k * 25
        h_bar = int(rng.integers(35, height - 25))
        c = tuple(int(v) for v in rng.integers(40, 230, size=3))
        pano[height - h_bar : height - 10, x : min(pano_w, x + 10)] = c

    n_frames = int(round(duration * fps))
    max_shift = pano_w - width - 4
    frames: List[np.ndarray] = []
    for i in range(n_frames):
        ox = int(round((i / max(1.0, float(n_frames - 1))) * max_shift * 0.45))
        frames.append(pano[:, ox : ox + width].copy())
    return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)


def generate_defective_video(
    dst_path: Path | str,
    mode: str = "shaky_blur_overexposed",
    duration: float = 3.5,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """
    Generate synthetic defective videos for technical quality issue detection tests:
      - `shaky`: crisp textured frame with violent alternating high-freq reversals
      - `blur_overexposed`: heavily Gaussian-blurred + blown-out highlights (>35% clipped white)
      - `shaky_blur_overexposed`: combined severe blur + overexposure + high-freq shake
      - `underexposed`: severely dark frame (>55% near-black pixels)
      - `noisy_audio`: clean video with clipped broadband noise audio
    """
    dst = Path(dst_path)
    n_frames = int(round(duration * fps))
    frames: List[np.ndarray] = []

    if mode == "underexposed":
        base = np.asarray(_draw_textured_scene_pil("street", width, height), dtype=np.float32) * 0.08
        frame = np.clip(base, 0, 255).astype(np.uint8)
        frames = [frame] * n_frames
        return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)

    if mode == "noisy_audio":
        base = np.asarray(_draw_textured_scene_pil("portrait", width, height), dtype=np.uint8)
        frames = [base] * n_frames
        wav_path = dst.with_suffix(".tmp_noisy.wav")
        try:
            generate_noisy_clipped_wav(wav_path, duration=duration)
            return _encode_rgb_frames_to_mp4(frames, dst, fps=fps, audio_wav=wav_path)
        finally:
            if wav_path.exists():
                wav_path.unlink(missing_ok=True)

    if mode == "blur_overexposed":
        im = _draw_textured_scene_pil("beach", width, height).filter(ImageFilter.GaussianBlur(radius=9.0))
        arr = np.asarray(im, dtype=np.float32)
        arr = np.clip(arr * 1.45 + 125.0, 0, 255).astype(np.uint8)
        frames = [arr] * n_frames
        return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)

    # Shaky (optionally combined with blur + overexposure)
    canvas = _draw_textured_scene_pil("street", width + 80, height + 80)
    if mode == "shaky_blur_overexposed":
        canvas = canvas.filter(ImageFilter.GaussianBlur(radius=7.5))
    arr_big = np.asarray(canvas, dtype=np.float32)
    if mode == "shaky_blur_overexposed":
        arr_big = np.clip(arr_big * 1.35 + 115.0, 0, 255)
    arr_big_u8 = arr_big.astype(np.uint8)

    # Alternating +/-26px horizontal & +/-18px vertical reversals every 2-3 frames
    for i in range(n_frames):
        sign = 1 if (i % 2 == 0) else -1
        dx = 40 + sign * 24
        dy = 40 + (1 if ((i // 2) % 2 == 0) else -1) * 16
        frames.append(arr_big_u8[dy : dy + height, dx : dx + width].copy())
    return _encode_rgb_frames_to_mp4(frames, dst, fps=fps)


def generate_talking_head_video(
    dst_path: Path | str,
    duration: float = 6.0,
    fps: int = 12,
    width: int = 320,
    height: int = 180,
) -> Path:
    """Generate a talking-head portrait video with speech-like tone bursts + 2s silence gap."""
    dst = Path(dst_path)
    base = np.asarray(_draw_textured_scene_pil("portrait", width, height), dtype=np.uint8)
    n_frames = int(round(duration * fps))
    frames = [base] * n_frames
    wav_path = dst.with_suffix(".tmp_talk.wav")
    try:
        generate_speech_and_silence_wav(wav_path, duration=duration)
        return _encode_rgb_frames_to_mp4(frames, dst, fps=fps, audio_wav=wav_path)
    finally:
        if wav_path.exists():
            wav_path.unlink(missing_ok=True)


def add_local_asset_to_project(
    project: ProjectState,
    src_path: Path | str,
    *,
    name: Optional[str] = None,
    creation_time: str = "",
    ambient_protected: bool = False,
    extract_audio_wav: bool = False,
    add_v1_clip: bool = True,
) -> MediaAsset:
    """Register a local video or photo file in `project` non-destructively and save project."""
    p = Path(src_path)
    ext = p.suffix.lower()
    is_image = ext in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
    aid = f"asset_{uuid.uuid4().hex[:8]}"
    asset_name = name or p.name

    width, height, fps, dur, codec, has_audio = 640, 360, 30.0, 4.0, "png", False
    if is_image:
        with Image.open(p) as im:
            width, height = im.size
        codec = (ext.lstrip(".") or "png").lower()
    else:
        info = ffprobe_json(p)
        streams = info.get("streams") or []
        fmt = info.get("format") or {}
        v_s = next((s for s in streams if s.get("codec_type") == "video"), {})
        a_s = next((s for s in streams if s.get("codec_type") == "audio"), None)
        width = int(v_s.get("width") or 320)
        height = int(v_s.get("height") or 180)
        codec = str(v_s.get("codec_name") or "h264")
        dur = float(fmt.get("duration") or v_s.get("duration") or 3.0)
        has_audio = a_s is not None
        rfr = str(v_s.get("avg_frame_rate") or v_s.get("r_frame_rate") or "24/1")
        if "/" in rfr:
            num, den = rfr.split("/", 1)
            fps = round(float(num) / max(1.0, float(den)), 3)
        else:
            fps = float(rfr)

    audio_wav_path: Optional[str] = None
    if extract_audio_wav and has_audio and not is_image:
        wav_dst = project_dir(project.id) / "audio" / f"{aid}.wav"
        wav_dst.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(p), "-vn", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2",
            str(wav_dst),
        ]
        rc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_CREATIONFLAGS).returncode
        if rc == 0 and wav_dst.exists():
            audio_wav_path = str(wav_dst)

    asset = MediaAsset(
        id=aid,
        name=asset_name,
        source_path=str(p),
        media_type="image" if is_image else "video",
        duration=round(dur, 4),
        width=width,
        height=height,
        fps=fps,
        codec=codec,
        creation_time=creation_time,
        ambient_protected=ambient_protected,
        has_audio=has_audio,
        audio_wav_path=audio_wav_path,
        proxy_status="done",
    )
    project.assets.append(asset)
    if add_v1_clip:
        project.clips.append(
            TimelineClip(
                id=f"clip_{uuid.uuid4().hex[:8]}",
                asset_id=aid,
                track="V1",
                source_start=0.0,
                source_end=round(dur, 4),
                timeline_start=0.0,
                ambient_protected=ambient_protected,
            )
        )
    save_project(project)
    return asset
