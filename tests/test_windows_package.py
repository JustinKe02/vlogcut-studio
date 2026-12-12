"""The Windows artifact must contain runtime files only and remain verifiable."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from scripts import package_windows as packaging
from scripts.package_windows import PREFIX, payload_names, write_zip


class WindowsPackageTests(unittest.TestCase):
    def test_only_tracked_application_files_and_explicit_install_files(self):
        public = ["backend/main.py", "backend/services/media.py", "sfx/sfx_pop.wav",
                  "docs/人声精修.md", "luts/Builtin_Vlog_Warm_Film.cube"]
        private = ["projects/example/project.json", "models/weights.bin", "user_presets.json",
                   "music_library/demo.mp3", "backend/.env", ".conda_env/python.exe", "logs/backend.log",
                   "backend/verify_full_plan.py", "docs/ui/screenshot.png"]
        names = payload_names(public + private)
        self.assertTrue(set(public).issubset(names))
        self.assertTrue(set(private).isdisjoint(names))
        self.assertTrue({"VlogCut Studio.exe", "WebView2Loader.dll", "backend/desktop_check.py",
                         "backend/services/motion.py", "backend/services/clip_transcription.py",
                         "docs/个人剪辑与4K交付.md",
                         "Setup-Windows.cmd", "backend/requirements-desktop.txt"}.issubset(names))

    def test_repeated_zip_is_identical_and_existing_file_is_preserved(self):
        files = {"backend/main.py": b"# test", "docs/安装.md": "安装".encode()}
        with tempfile.TemporaryDirectory() as folder:
            a, b = Path(folder) / "a.zip", Path(folder) / "b.zip"
            write_zip(a, files)
            write_zip(b, dict(reversed(files.items())))
            self.assertEqual(a.read_bytes(), b.read_bytes())
            with self.assertRaises(FileExistsError):
                write_zip(a, {})
            with ZipFile(a) as package:
                self.assertEqual(package.read(PREFIX + "docs/安装.md"), files["docs/安装.md"])


class BuildSourceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        tracked = ["luts/test.cube", "sfx/sfx_test.wav"]
        for name in payload_names(tracked):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"installed app.js app.css")
        assets = self.root / "frontend/dist/assets"
        assets.mkdir(parents=True)
        for name in ("app.js", "app.css"):
            (assets / name).touch()
        release = self.root / "src-tauri/target/release"
        release.mkdir(parents=True)
        self.exe = release / "vlogcut-studio.exe"
        self.loader = release / "WebView2Loader.dll"
        header = b"MZ" + bytes(58) + (64).to_bytes(4, "little") + b"PE\0\0\x64\x86" + bytes(1024)
        self.exe.write_bytes(header + b"built app.js app.css")
        self.loader.write_bytes(header + b"loader")
        (release / "user_presets.json").write_bytes(b"private")
        git = {"ls-files": "\0".join(tracked), "rev-parse": "test", "status": ""}
        mock = patch.multiple(packaging, ROOT=self.root, git=lambda cmd, *args: git[cmd])
        mock.start()
        self.addCleanup(mock.stop)

    def test_build_payload_is_repeatable_and_preserves_installed_pair(self):
        installed = packaging.payload("v1")
        files = packaging.payload("v1", from_build=True)
        self.assertEqual(files["VlogCut Studio.exe"], self.exe.read_bytes())
        self.assertEqual(files["WebView2Loader.dll"], self.loader.read_bytes())
        self.assertEqual(set(files), set(installed))
        self.assertEqual(files, packaging.payload("v1", from_build=True))
        self.assertEqual(installed, packaging.payload("v1"))
        self.assertFalse(any("target/" in key or "private" in key for key in files))
        self.assertIn(packaging.sha(self.exe.read_bytes()).encode(), files["MANIFEST.sha256"])
        self.assertIn(packaging.sha(self.loader.read_bytes()).encode(), files["MANIFEST.sha256"])

    def test_build_artifacts_must_exist_and_be_windows_x64(self):
        self.loader.unlink()
        with self.assertRaisesRegex(ValueError, "WebView2Loader.dll"):
            packaging.payload("v1", from_build=True)
        self.loader.write_bytes(b"truncated")
        with self.assertRaisesRegex(ValueError, "x64"):
            packaging.payload("v1", from_build=True)

    def test_mismatched_frontend_is_rejected(self):
        self.exe.write_bytes(self.exe.read_bytes().replace(b"app.css", b"old.css"))
        with self.assertRaisesRegex(ValueError, "frontend/dist"):
            packaging.payload("v1", from_build=True)
