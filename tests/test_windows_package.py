"""The Windows artifact must contain runtime files only and remain verifiable."""
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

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
