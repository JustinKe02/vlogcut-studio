"""Verify saved timelines, editable drafts and decoded output using isolated source images."""
import json
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import av
from PIL import Image
from pydantic import ValidationError

from tests.helpers import add_local_asset_to_project, isolated_project
from inspection_schemas import GenerateEditPlanRequest
from models import CreateProjectRequest, ExportJianyingRequest, ExportMp4Request
from planning.story_cut import matches_aspect
from services.export_check import inspect_export
from services.jianying_export import export_to_jianying_draft
from services.media import render_export_mp4
from services.storage import load_project, save_project


# Explicit width/height pairs keep the test independent of the sizing formula.
# Columns are 480P, 1080P, 4K and Original for a small 320×180 source.
SIZES = {
    "16:9": ((854, 480), (1920, 1080), (3840, 2160), (320, 180)),
    "9:16": ((480, 854), (1080, 1920), (2160, 3840), (180, 320)),
    "4:3": ((640, 480), (1440, 1080), (2880, 2160), (240, 180)),
    "3:4": ((480, 640), (1080, 1440), (2160, 2880), (180, 240)),
    "1:1": ((480, 480), (1080, 1080), (2160, 2160), (180, 180)),
    "4:5": ((480, 600), (1080, 1350), (2160, 2700), (180, 224)),
    "2.35:1": ((854, 364), (1920, 818), (3840, 1634), (320, 136)),
}


def add_image(project, directory, name="source", size=(320, 180)):
    path = directory / "media" / f"{name}.png"
    with Image.new("RGB", size, (38, 178, 69)) as img:
        img.save(path)
    asset = add_local_asset_to_project(project, path)
    project.clips[-1].source_end = .4
    return asset


class CanvasAspects(unittest.TestCase):
    def assert_preflight(self, project, request, aspect, dimensions):
        check = inspect_export(project, request)
        self.assertEqual(check["errors"], [])
        self.assertEqual(check["aspect"], aspect)
        self.assertEqual(check["dimensions"], f"{dimensions[0]}×{dimensions[1]}")

    def test_presets_and_original_never_exceed_uhd(self):
        with isolated_project() as (p, d, _):
            # Generate a real source larger than UHD and a small second clip.
            add_image(p, d, "oversize", (4096, 2304))
            add_image(p, d)
            for aspect, (small, hd, uhd, original) in SIZES.items():
                with self.subTest(aspect=aspect):
                    p.aspect_ratio = aspect
                    p.clips[0].disabled = False
                    for preset, size in (("480p", small), ("1080p", hd), ("4k", uhd), ("original", uhd)):
                        self.assert_preflight(p, ExportMp4Request(resolution=preset), aspect, size)
                    p.clips[0].disabled = True
                    self.assert_preflight(p, ExportMp4Request(resolution="original"), aspect, original)
            with self.assertRaises(ValidationError):
                ExportMp4Request(resolution="8k")

    def test_one_saved_project_with_seven_versions_and_jianying_canvases(self):
        with isolated_project() as (p, d, _):
            add_image(p, d)
            p.sequences = []
            for i, aspect in enumerate(SIZES):
                req = CreateProjectRequest(aspect_ratio=aspect)
                version = p.snapshot_sequence()
                if i:
                    version.id = f"version_{i}"
                version.name = f"镜头 {i}"
                version.aspect_ratio = req.aspect_ratio
                version.clips[0].transform.crop.ratio = aspect
                p.sequences.append(version)
            p.active_sequence_name = p.sequences[0].name
            p.clips[0].transform.crop.ratio = p.aspect_ratio
            save_project(p)
            saved = load_project(p.id)
            self.assertEqual([s.aspect_ratio for s in saved.sequences], list(SIZES))
            before = saved.model_dump()
            for seq in saved.sequences:
                with self.subTest(aspect=seq.aspect_ratio):
                    target = saved.for_sequence(seq.id)
                    self.assertEqual(target.clips[0].transform.crop.ratio, seq.aspect_ratio)
                    size = SIZES[seq.aspect_ratio][1]
                    self.assert_preflight(saved, ExportMp4Request(sequence_id=seq.id), seq.aspect_ratio, size)
                    result = export_to_jianying_draft(target, ExportJianyingRequest(
                        draft_name=seq.name, draft_root_dir=str(d / "handoff"), register_in_jianying=False))
                    self.assertFalse(result["registered_in_jianying"])
                    content = Path(result["draft_dir"]) / "draft_content.json"
                    canvas = json.loads(content.read_text("utf-8-sig"))["canvas_config"]
                    self.assertEqual((canvas["width"], canvas["height"]), size)
            self.assertEqual(saved.model_dump(), before)

    def test_same_name_same_second_preserves_first_jianying_draft(self):
        with isolated_project(aspect_ratio="1:1") as (p, d, _):
            add_image(p, d)
            root = d / "handoff"
            req = ExportJianyingRequest(draft_name="同名草稿", draft_root_dir=str(root),
                                        register_in_jianying=False)
            with patch("services.jianying_export.datetime") as clock:
                clock.now.return_value = datetime(2026, 12, 12, 9, 30)
                first = export_to_jianying_draft(p, req)
                first_path = Path(first["draft_dir"])
                original = (first_path / "draft_content.json").read_bytes()
                marker = first_path / "user-note.txt"
                marker.write_text("保留", encoding="utf-8")
                p.aspect_ratio = "4:5"
                second = export_to_jianying_draft(p, req)
            self.assertFalse(first["registered_in_jianying"] or second["registered_in_jianying"])
            second_path = Path(second["draft_dir"])
            self.assertEqual(first_path.parent, root)
            self.assertEqual(second_path.parent, root)
            self.assertNotEqual(first_path, second_path)
            self.assertEqual(marker.read_text(encoding="utf-8"), "保留")
            self.assertEqual((first_path / "draft_content.json").read_bytes(), original)
            canvas = json.loads((second_path / "draft_content.json").read_text("utf-8-sig"))["canvas_config"]
            self.assertEqual((canvas["width"], canvas["height"]), SIZES["4:5"][1])

    def test_new_aspects_decode_cover_and_contain(self):
        for aspect in ("1:1", "3:4", "4:5", "2.35:1"):
            with self.subTest(aspect=aspect), isolated_project(aspect_ratio=aspect) as (p, d, _):
                add_image(p, d)
                width, height = SIZES[aspect][0]
                for fit in ("cover", "contain"):
                    p.clips[0].transform.fit_mode = fit
                    req = ExportMp4Request(resolution="480p", fps=25, use_hw_accel=False, filename=fit)
                    result = render_export_mp4(p, req)
                    self.assertEqual(result["verified"]["resolution"], f"{width}×{height}")
                    with av.open(result["mp4_path"]) as movie:
                        frames = list(movie.decode(video=0))
                        self.assertEqual(len(frames), 10)
                        for frame in (frames[0], frames[-1]):
                            self.assertEqual((frame.width, frame.height), (width, height))
                            green = frame.to_ndarray(format="rgb24")[:, :, 1]
                            self.assertGreater(green[height // 2, width // 2], 150)
                            if fit == "contain":
                                self.assertLess(green[8, 8], 12)
                            else:
                                self.assertGreater(green[8, 8], 150)

    def test_plan_aspect_filters(self):
        with isolated_project() as (p, d, _):
            horizontal = add_image(p, d)
            vertical = add_image(p, d, "portrait", (180, 320))
            for aspect in SIZES:
                with self.subTest(aspect=aspect):
                    options = GenerateEditPlanRequest(story_mode=True, target_aspect=aspect)
                    self.assertEqual(matches_aspect(horizontal, options.target_aspect),
                                     aspect in ("1:1", "16:9", "4:3", "2.35:1"))
                    self.assertEqual(matches_aspect(vertical, options.target_aspect),
                                     aspect in ("1:1", "9:16", "3:4", "4:5"))
            with self.assertRaises(ValidationError):
                GenerateEditPlanRequest(target_aspect="0:1")
