"""Build and verify a Windows ZIP from an installed app or Cargo release output."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "VlogCut-Studio/"
BUILD_BINARIES = {
    "VlogCut Studio.exe": "src-tauri/target/release/vlogcut-studio.exe",
    "WebView2Loader.dll": "src-tauri/target/release/WebView2Loader.dll",
}
REQUIRED = {
    *BUILD_BINARIES, "Setup-Windows.cmd", "vlogcut_cli.py",
    "backend/main.py", "backend/desktop_check.py", "backend/requirements-desktop.txt",
    "backend/services/caption_files.py", "backend/services/export_settings.py", "backend/services/video_effects.py",
    "backend/services/motion.py", "backend/services/clip_transcription.py",
    "backend/services/chinese_asr.py", "backend/services/subtitle_postprocess.py",
    "backend/requirements.txt", "docs/Windows安装与多机位监看.md", "docs/个人剪辑与4K交付.md",
}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT).decode("utf-8").strip()


def payload_names(tracked: list[str]) -> list[str]:
    names = set(REQUIRED)
    for name in tracked:
        if (name.startswith("backend/") and name.endswith(".py") and not name.startswith("backend/verify_")
                or name.startswith("sfx/sfx_") and name.endswith(".wav")
                or name.startswith("luts/") and name.endswith(".cube")
                or name.startswith("docs/") and name.endswith(".md")):
            names.add(name)
    return sorted(names)


def payload(label: str, *, from_build: bool = False) -> dict[str, bytes]:
    tracked = git("ls-files", "-z", "--", "backend", "docs", "luts", "sfx").split("\0")
    files = {}
    for name in payload_names(tracked):
        # Only these two source paths change. Never glob target/ or fall back to
        # a different installation if a build artifact is missing.
        source = ROOT / (BUILD_BINARIES.get(name, name) if from_build else name)
        if not source.is_file() or source.resolve(strict=True) != source:
            raise ValueError(f"Missing or redirected package file: {source}")
        data = source.read_bytes()
        if from_build and name in BUILD_BINARIES:
            pe = int.from_bytes(data[60:64], "little")
            if len(data) < 1024 or data[:2] != b"MZ" or data[pe:pe+6] != b"PE\x00\x00\x64\x86":
                raise ValueError(f"Invalid Windows x64 build artifact: {source}")
        if name.endswith(".cmd"):
            data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
        files[name] = data
    if not all(any(n.startswith(d) for n in files) for d in ("luts/", "sfx/", "backend/services/")):
        raise ValueError("Missing LUTs, effects or backend services")
    asset_dir = ROOT / "frontend/dist/assets"
    assets = list(asset_dir.glob("*.js"))
    exe = files["VlogCut Studio.exe"]
    if not assets or any(p.name.encode() not in exe for p in [*assets, *asset_dir.glob("*.css")]):
        raise ValueError("Desktop EXE and frontend/dist do not match. Rebuild the desktop app first.")
    revision = git("rev-parse", "HEAD")
    if git("status", "--porcelain"):
        revision += " + 本地工作区修改"
    readme = (
        f"VlogCut Studio · Windows x64 · {label}\n"
        f"源码基线 {revision}\n"
        f"程序 SHA-256 {sha(exe)}\n\n"
        "首次使用请先阅读下方安装说明。程序、后端及资源请一起更新。\n"
        "剪辑与导出操作见 docs/个人剪辑与4K交付.md。\n\n"
        + files["docs/Windows安装与多机位监看.md"].decode("utf-8")
    )
    files["README-Windows.txt"] = readme.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-8-sig")
    files["MANIFEST.sha256"] = "".join(f"{sha(data)}  {name}\n" for name, data in sorted(files.items())).encode()
    return files


def write_zip(path: Path, files: dict[str, bytes]) -> None:
    # Stable ordering and timestamps make repeat builds from identical files comparable.
    with zipfile.ZipFile(path, "x") as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(PREFIX + name)
            info.create_system = 0
            info.external_attr = 0x20
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(path) as archive:
        if archive.namelist() != [PREFIX + name for name in sorted(files)]:
            raise ValueError("Package file list changed")
        for name, data in files.items():
            if archive.read(PREFIX + name) != data:
                raise ValueError(f"Archive verification failed for {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="e.g. v2026.12.12-local.1")
    parser.add_argument("--from-build", action="store_true",
                        help="Read the EXE and DLL from src-tauri/target/release without installing them")
    parser.add_argument("--output", type=Path, default=ROOT / "release")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", args.version):
        parser.error("Invalid version label")
    out = args.output.resolve()
    dest = out / f"VlogCut-Studio-{args.version}-Windows-x64.zip"
    checksum = dest.with_suffix(".zip.sha256")
    files = payload(args.version, from_build=args.from_build)
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as temp:
        stage = Path(temp) / dest.name
        write_zip(stage, files)
        digest = sha(stage.read_bytes())
        manifest = f"{digest}  {dest.name}\n".encode()
        if (dest.exists() and sha(dest.read_bytes()) != digest) or (
                checksum.exists() and checksum.read_bytes() != manifest):
            parser.error("A different build exists. Use another version label.")
        if not dest.exists():
            os.rename(stage, dest)
        if not checksum.exists():
            with checksum.open("xb") as handle:
                handle.write(manifest)
    print(f"Verified {len(files)} files in {dest}\nSHA-256 {digest}")


if __name__ == "__main__":
    main()
