"""Regression checks for desktop drafts appearing and disappearing during QA."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests import helpers

import config
import main
from media import analysis_source
from services import presets, storage


class TestQAIsolation(unittest.TestCase):
    def setUp(self):
        self.root = helpers.PROJECTS_DIR.parent
        self.assertEqual(self.root.parent, Path(tempfile.gettempdir()).resolve())
        self.assertTrue(self.root.name.startswith("vlogcut-qa-"))
        for module in (config, main, storage, analysis_source):
            self.assertEqual(module.PROJECTS_DIR, self.root / "projects")
        self.assertEqual(presets.PRESETS_PATH, self.root / "user_presets.json")

    def test_temporary_draft_is_visible_only_inside_test_workspace(self):
        with helpers.isolated_project("QA_StoryReal") as (project, directory, _):
            self.assertEqual(directory.parent, self.root / "projects")
            self.assertIn(project.id, [item["id"] for item in storage.list_projects()])
            self.assertFalse((helpers.REPO_ROOT / "projects" / project.id).exists())
        self.assertFalse(directory.exists())
        with self.assertRaises(RuntimeError):
            helpers.safe_delete_project("..")

    def test_demo_uses_private_metadata_without_copying_footage(self):
        source = Path(self.enterContext(tempfile.TemporaryDirectory(dir=self.root))) / "proj_example"
        source.mkdir()
        (source / "project.json").write_bytes(b"original")
        (source / "inspection.db").write_bytes(b"db")
        (source / "video.mp4").write_bytes(b"original footage")
        with patch.object(helpers, "_REAL_PROJECTS", source.parent):
            helpers._stage_source_metadata(source.name)
            copy = storage.project_dir(source.name)
            self.addCleanup(helpers.safe_delete_project, source.name)
            self.assertEqual({p.name for p in copy.iterdir()}, {"project.json", "inspection.db"})
            (copy / "project.json").write_bytes(b"changed")
            helpers._stage_source_metadata(source.name)
            self.assertEqual((copy / "project.json").read_bytes(), b"changed")
            self.assertEqual((source / "project.json").read_bytes(), b"original")
