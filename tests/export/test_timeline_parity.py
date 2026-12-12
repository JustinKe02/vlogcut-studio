"""Local files only. Decode actual renders and check coverage, not just process exit."""
import unittest

import av
import cv2
import numpy as np

from tests.helpers import isolated_project
from tests.export.test_publish import image, options
from models import (ColorSettings, GroupMember, MaskKeyframe, MaskSettings, TimelineGroup,
                    ToneCurvePoint, TransitionSettings, TRANSITION_NAMES, ExportMp4Request)
from services.color_lut_baker import _apply_hsl_6ch, _selective_delta, needs_baked_color_lut
from services.export_check import inspect_export
from services.media import render_export_mp4
from services.pen_mask import preview_text, raster_text, text_glyph
from services.storage import load_project, save_project


class TimelineParityTests(unittest.TestCase):
    def test_render_all_transitions_with_real_seams_and_frame_counts(self):
        names = [n for n in TRANSITION_NAMES if n != "none"]
        self.assertEqual(len(names), 28)
        for start in range(0, len(names), 7):
            batch = names[start:start+7]
            with isolated_project() as (p, d, _):
                sources = [image(p, d, "black"), image(p, d, "white")]
                p.clips = [sources[i % 2].model_copy(deep=True, update={
                    "id": f"c{i}", "source_end": .75, "timeline_start": .5*i,
                    "transition_in": TransitionSettings(type=name, duration=.25)
                }) for i, name in enumerate(["none"] + batch)]
                save_project(p)
                result = render_export_mp4(load_project(p.id), ExportMp4Request(
                    fps=24, resolution="480p", use_hw_accel=False))
                with av.open(result["mp4_path"]) as movie:
                    samples = [f.to_ndarray(format="gray")[::24,::32] for f in movie.decode(video=0)]
                self.assertEqual(len(samples), len(batch)*12 + 18, batch)
                for i, name in enumerate(batch):
                    # 6 frames per transition. Invert alternate pairs to measure the incoming layer.
                    grey = samples[12 * (i+1) + 3]
                    if i % 2:
                        grey = 255 - grey
                    if name in ("wipeup", "slideup", "smoothup"):
                        self.assertGreater(grey[-3].mean() - grey[2].mean(), 130, name)
                    if name in ("wipedown", "slidedown", "smoothdown"):
                        self.assertGreater(grey[2].mean() - grey[-3].mean(), 130, name)
                    if name in ("wipeleft", "slideleft", "smoothleft"):
                        self.assertGreater(grey[:, -3].mean() - grey[:, 2].mean(), 130, name)
                    if name in ("wiperight", "slideright", "smoothright"):
                        self.assertGreater(grey[:, 2].mean() - grey[:, -3].mean(), 130, name)
                    if name in ("vertopen", "horzopen", "circleopen"):
                        self.assertGreater(float(grey[10, 13]) - float(grey[1, 1]), 180, name)
                    if name in ("vertclose", "horzclose", "circleclose"):
                        self.assertGreater(float(grey[1, 1]) - float(grey[10, 13]), 180, name)

    def test_selective_wrap_neutrals_and_independent_controls(self):
        pts = [ToneCurvePoint(x=0, y=0), ToneCurvePoint(x=.2, y=.5), ToneCurvePoint(x=.8, y=.5)]
        np.testing.assert_allclose(_selective_delta(np.array([.001, .999, .5]), pts, True), [-.995,-.995,0], atol=.001)
        rgb = np.array([[1.,0,0], [0,1.,0], [.3,.3,.3], [.6,.2,.2]], dtype=np.float32)
        out = _apply_hsl_6ch(rgb, {}, {"hue_sat":pts})
        np.testing.assert_allclose(out[0], [.5,.5,.5], atol=.0001)
        np.testing.assert_allclose(out[1:3], rgb[1:3], atol=.0001)
        high = [ToneCurvePoint(x=0, y=1), ToneCurvePoint(x=1, y=1)]
        for name in ("hue_hue","hue_lum","sat_sat","lum_sat"):
            c = ColorSettings(selective_curves={name:high})
            self.assertTrue(needs_baked_color_lut(c))
            out = _apply_hsl_6ch(rgb, {}, c.selective_curves)
            self.assertGreater(np.max(np.abs(out[3]-rgb[3])), .05)
            np.testing.assert_allclose(out[2],rgb[2],atol=.0001)

    def test_selective_color_in_final_video(self):
        with isolated_project() as (p,d,_):
            c = image(p,d,"red")
            c.source_end = .25
            c.color = ColorSettings(selective_curves={"hue_sat": [
                ToneCurvePoint(x=0,y=0), ToneCurvePoint(x=.2,y=.5), ToneCurvePoint(x=.8,y=.5)]})
            save_project(p)
            result = render_export_mp4(load_project(p.id), options())
            with av.open(result["mp4_path"]) as movie:
                frame = next(movie.decode(video=0)).to_ndarray(format="rgb24")
                rgb = frame[360,640].astype(float)
                self.assertLess(np.ptp(rgb), 14)
                self.assertGreater(rgb.mean(), 90)

    def test_groups_and_text_survive_switch_save_and_reload(self):
        with isolated_project() as (p, d, _):
            a = image(p, d, "white")
            b = image(p, d, "blue")
            a.mask = MaskSettings(type="text", text="周末\n旅行", text_font="SimHei")
            p.timeline_groups = [TimelineGroup(id="pair", members=[GroupMember(kind="clip", id=c.id) for c in (a, b)])]
            seq = p.snapshot_sequence()
            seq.id = "backup"
            p.sequences = [seq]
            p.timeline_groups.clear()
            save_project(p)
            restored = load_project(p.id)
            self.assertFalse(restored.timeline_groups)
            backup = restored.for_sequence("backup")
            self.assertEqual(backup.timeline_groups, seq.timeline_groups)
            self.assertEqual(backup.clips[0].mask.text, "周末\n旅行")

    def test_preview_uses_export_glyph_and_feather(self):
        mask = MaskSettings(type="text", text="旅行")
        data, width, height = preview_text(mask)
        preview = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
        self.assertEqual(preview.shape, (height, width, 4))
        glyph = text_glyph(mask.text, mask.text_font, mask.text_bold)
        np.testing.assert_array_equal(preview[:, :, 3], glyph)
        for w, h in [(360, 640), (640, 360), (480, 360)]:
            clear = raster_text(glyph, (.5,.5,.7,20), w, h, 0, False)
            soft = raster_text(glyph, (.5,.5,.7,20), w, h, .16, False)
            self.assertGreater(np.count_nonzero((soft > 5) & (soft < 250)), np.count_nonzero((clear > 5) & (clear < 250)))
            np.testing.assert_array_equal(255 - soft, raster_text(glyph, (.5,.5,.7,20), w, h, .16, True))

    def test_render_text_with_motion_and_blank_rejected(self):
        with isolated_project() as (p, d, _):
            c = image(p, d, "white")
            c.mask = MaskSettings(type="text", text="  ")
            self.assertTrue(any("文字蒙版" in e for e in inspect_export(p, options())["errors"]))
            c.mask = MaskSettings(type="text", text="VLOG", keyframes=[
                MaskKeyframe(id="a", time=0, center_x=.24, size=.35, feather=0),
                MaskKeyframe(id="b", time=.75, center_x=.76, size=.35, angle=30, feather=.02),
            ])
            result = render_export_mp4(p, options())
            with av.open(result["mp4_path"]) as movie:
                frames = [f.to_ndarray(format="gray") for f in movie.decode(video=0)]
            self.assertEqual(len(frames), 24)
            for frame, x in [(frames[0], .24), (frames[-1], .76)]:
                bright = np.where(frame > 180)
                self.assertGreater(len(bright[1]), 2000)
                self.assertAlmostEqual(bright[1].mean() / frame.shape[1], x, delta=.04)
            self.assertFalse(list((d / "exports").glob(".tmp_render*")))

    def test_inverse_chinese_overlay_portrait(self):
        with isolated_project() as (p, d, _):
            p.aspect_ratio = "9:16"
            image(p, d, "blue").transform.fit_mode = "cover"
            c = image(p, d, "red")
            c.track = "V2"
            c.timeline_start = .25
            c.source_end = .5
            c.transform.fit_mode = "cover"
            c.mask = MaskSettings(type="text", text="出发", invert=True, feather=0, size=.8)
            result = render_export_mp4(p, options())
            with av.open(result["mp4_path"]) as movie:
                frames = [f.to_ndarray(format="rgb24") for f in movie.decode(video=0)]
            expected = raster_text(text_glyph("出发","Microsoft YaHei",True), (.5,.5,.8,0), 720,1280,0,False)
            self.assertGreater(frames[10][expected > 240,2].mean(), 180)
            self.assertGreater(frames[10][expected < 10,0].mean(), 180)
            self.assertGreater(frames[-1][:,:,2].mean(), 180)
