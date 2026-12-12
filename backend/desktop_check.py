"""Standalone smoke check for Setup-Windows.cmd. Never open a user's draft."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def check_editor(root: Path) -> None:
    # Redirect storage before importing any module binding PROJECTS_DIR by value.
    import config

    config.PROJECTS_DIR = root / "projects"
    config.PROJECTS_DIR.mkdir()
    import uvicorn  # noqa: F401
    import main
    from models import ExportMp4Request, MediaAsset, TimelineClip
    from services import media, storage

    if storage.PROJECTS_DIR != config.PROJECTS_DIR or not main.api_system_health().get("ok"):
        raise RuntimeError("Could not start the isolated backend")
    print("Backend imports OK. Testing H.264/AAC and FFprobe...", flush=True)
    source = root / "sample.mp4"
    subprocess.run([
        config.FFMPEG_BIN, "-nostdin", "-v", "error", "-f", "lavfi", "-i",
        "testsrc2=size=320x180:rate=24:duration=1", "-f", "lavfi", "-i",
        "sine=frequency=440:duration=1", "-c:v", "libx264", "-preset", "ultrafast",
        "-c:a", "aac", str(source),
    ], timeout=30, check=True)
    project = storage.create_project("Desktop check")
    # Exercise the same CPU path on machines with and without a GPU.
    media._nvenc_support_cache = {"h264_nvenc": False, "hevc_nvenc": False}
    asset = MediaAsset(id="sample", name=source.name, source_path=str(source), **media.probe_media(source))
    project.assets = [media.generate_proxy_and_assets(project.id, asset)]
    project.clips = [TimelineClip(id="test", asset_id=asset.id, source_end=1)]
    storage.save_project(project)
    restored = storage.load_project(project.id)
    if not restored.assets[0].proxy_url or not restored.assets[0].audio_url:
        raise RuntimeError("Proxy or audio generation failed")
    print("Draft and proxy OK. Testing 720p export...", flush=True)
    result = media.render_export_mp4(restored, ExportMp4Request(
        resolution="720p", codec="h264", fps=24, use_hw_accel=False, export_srt=False,
    ))
    info = media.probe_media(Path(result["mp4_path"]))
    if (info["width"], info["height"], info["codec"]) != (1280, 720, "h264") or (
        not info["has_audio"] or abs(info["duration"] - 1) > 0.12
    ):
        raise RuntimeError("Unexpected output dimensions, audio or duration")
    print("VlogCut Studio: 720p H.264 video and audio OK")


if __name__ == "__main__":
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        with tempfile.TemporaryDirectory(prefix="vlogcut-check-") as folder:
            check_editor(Path(folder))
    except ImportError as error:
        print("Python dependency error:", error, file=sys.stderr)
        sys.exit(2)
    except Exception as error:
        print("Desktop check failed:", error, file=sys.stderr)
        sys.exit(1)
