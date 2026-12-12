"""Check the rendered frames, including the off-center edges of moving layers."""
import math
import unittest

import av
import numpy as np

from tests.helpers import isolated_project
from tests.export.test_publish import image
from models import ClipAnimation, ClipKeyframe, ExportMp4Request, MaskKeyframe, MaskSettings
from services.media import render_export_mp4


def white_clip(project, directory, track):
    if track == "V2":
        image(project, directory, "black").source_end = 1.5
    clip = image(project, directory, "white")
    clip.track = track
    clip.timeline_start = .5 if track == "V2" else 0
    return clip


def render_frames(project, clip):
    req = ExportMp4Request(resolution="480p", fps=24, use_hw_accel=False)
    result = render_export_mp4(project, req)
    with av.open(result["mp4_path"]) as video:
        return [frame.to_ndarray(format="gray") for i, frame in enumerate(video.decode(video=0))
                if i >= round(clip.timeline_start * 24)]


class MotionTimingTests(unittest.TestCase):
    def test_hold_changes_on_the_exact_frame(self):
        for track in ("V1", "V2"):
            with self.subTest(track=track), isolated_project() as (p, d, _):
                c = white_clip(p, d, track)
                c.keyframes = [
                    ClipKeyframe(id=str(n), time=n / 24, opacity=opacity, easing="hold")
                    for n, opacity in ((0, .1), (4, .9), (7, .3))
                ]
                frames = render_frames(p, c)
                self.assertEqual(len(frames), 24)
                for n, frame in enumerate(frames):
                    expected = .1 if n < 4 else .9 if n < 7 else .3
                    self.assertAlmostEqual(float(frame[240, 427]), 255 * expected, delta=5, msg=f"frame {n}")

    def test_overlay_mask_uses_its_own_clock(self):
        with isolated_project() as (p, d, _):
            c = white_clip(p, d, "V2")
            c.mask = MaskSettings(type="rect", keyframes=[
                MaskKeyframe(id="a", time=0, center_x=.25, size=.35, feather=0),
                MaskKeyframe(id="b", time=1, center_x=.75, size=.35, feather=0),
            ])
            frames = render_frames(p, c)
            for n in (0, 6, 12, 18, 23):
                columns = np.flatnonzero(frames[n][240] > 100)
                self.assertAlmostEqual(columns.mean(), frames[n].shape[1] * (.25 + .5 * n / 24), delta=5)

    def test_slide_and_zoom_compose_with_keyframed_pose(self):
        for track in ("V1", "V2"):
            with self.subTest(track=track), isolated_project() as (p, d, _):
                c = white_clip(p, d, track)
                c.animation = ClipAnimation(in_type="slide_left", out_type="zoom_out")
                c.keyframes = [ClipKeyframe(id="a", time=.25, pos_x=-.65, scale=.3)]
                frames = render_frames(p, c)
                for n in (0, 6, 12, 18, 23):
                    width = frames[n].shape[1]
                    columns = np.flatnonzero(frames[n][240] > 100)
                    slide = .65 * max(0, 1 - n / 24 / .48) ** 3
                    zoom = 1 - .18 * max(0, 1 - (1 - n / 24) / .48) ** 3
                    self.assertAlmostEqual(columns.mean(), width * (.5 - .65 / 2 + slide), delta=4)
                    self.assertAlmostEqual(len(columns), width * .3 * zoom, delta=4)

    def test_alpha_rotation_and_scale_preserve_center_and_clear_corners(self):
        for track in ("V1", "V2"):
            with self.subTest(track=track), isolated_project() as (p, d, _):
                c = white_clip(p, d, track)
                c.keyframes = [
                    ClipKeyframe(id="a", time=0, scale=.24, opacity=.3, easing="linear"),
                    ClipKeyframe(id="b", time=.75, scale=.4, rotation=45, opacity=.9),
                ]
                frames = render_frames(p, c)
                for n in (0, 9, 18, 23):
                    frame = frames[n]
                    h, w = frame.shape
                    u = min(n / 18, 1)
                    scale, angle = .24 + .16 * u, math.radians(45 * u)
                    y, x = np.where(frame > 35)
                    self.assertAlmostEqual((x.max() + x.min()) / 2, w / 2, delta=3)
                    self.assertAlmostEqual((y.max() + y.min()) / 2, h / 2, delta=3)
                    self.assertAlmostEqual(np.ptp(x) + 1, scale * (w * math.cos(angle) + h * math.sin(angle)), delta=5)
                    self.assertAlmostEqual(np.ptp(y) + 1, scale * (h * math.cos(angle) + w * math.sin(angle)), delta=5)
                    # A transparent corner retaining pixels from a previous frame adds visible area.
                    area = w * h * scale ** 2
                    self.assertAlmostEqual(len(x), area, delta=area * .04)
                    self.assertAlmostEqual(float(frame[h // 2, w // 2]), 255 * (.3 + .6 * u), delta=5)
