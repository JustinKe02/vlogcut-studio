import unittest
from pathlib import Path
from importlib.util import find_spec

import numpy as np

from tests.helpers import add_local_asset_to_project, generate_talking_head_video, isolated_project
from routers.visual_restore import RestoreRequest
from services.storage import load_project
from services.visual_restore import BoxTracker, FlickerScan, RestoreEngine, RifeInterpolator, night_filter, ready, render_visual_copy
from services.tasks import TaskCancelledError
from services.vision_ai import track_subject_in_clip


@unittest.skipUnless(find_spec("cv2"), "OpenCV missing")
class TestVisualRestore(unittest.TestCase):
    @unittest.skipUnless(ready("rife"), "RIFE missing")
    def test_rife_midpoint_motion_cut_and_still_frame(self):
        engine = RifeInterpolator()
        a = np.full((180, 320, 3), 65, np.uint8)
        b = a.copy()
        a[65:120, 64:112] = 195
        b[65:120, 80:128] = 195
        mid = engine.midpoint(a, b, lambda: False)
        self.assertAlmostEqual(np.where(mid[90, :, 0] > 130)[0].mean(), 95.5, delta=3)
        self.assertFalse(np.array_equal(mid, a))
        self.assertFalse(np.array_equal(mid, b))
        self.assertGreater(mid[90, 76, 0], 160)
        np.testing.assert_array_equal(engine.midpoint(a, np.full_like(a, 230), lambda: False), a)
        np.testing.assert_array_equal(engine.midpoint(a, a, lambda: False), a)
        self.assertEqual((engine.inserted, engine.cuts, engine.still), (1, 1, 1))

    def test_deflicker_preserves_motion_cuts_and_ramps(self):
        scan = FlickerScan()
        for i in range(65):
            a = np.full((144, 80), 30+i*2 if i < 32 else 180-i//2, np.uint8)
            a[22:45, i:i+12] = 241
            scan.add(a)
        np.testing.assert_array_equal(scan.gains(.9, True), 1)

    def test_deflicker_led_oscillation_and_rolling_bands(self):
        for bands in (True, False):
            scan, originals = FlickerScan(), []
            for i in range(60):
                values = np.full((144, 80), 110.0)
                if bands:
                    values += 18*np.sin(2*np.pi*(np.arange(144)[:,None]/24 + i/4))
                else:
                    values += 23*np.sin(2*np.pi*i/3)
                values = values.astype(np.uint8)
                scan.add(values)
                originals.append(np.repeat(values[:, :, None], 3, axis=2))
            gains = scan.gains(.9, True)
            frames = [scan.apply(f, gain) for f, gain in zip(originals, gains)]
            self.assertLess(np.std(frames, axis=0).mean(), np.std(originals, axis=0).mean()*.35)
            if bands:
                self.assertLess(abs(scan.gains(.9, False)-1).max(), .02)

    @unittest.skipUnless(ready("erase"), "MI-GAN missing")
    def test_erase_cut_and_lost_object_preserve_original(self):
        req = RestoreRequest(clip_id="id", mode="erase", box=(.25, .25, .25, .25), follow=True)
        f = np.full((160, 180, 3), 60, np.uint8)
        f[44:77, 52:78] = np.random.default_rng(3).integers(10, 245, (33, 26, 3))
        for reason in ("画面突变", "连续跟丢目标"):
            engine = RestoreEngine(req, 180, 160)
            engine.process(f, lambda: False)
            background = np.full_like(f, 200 if reason == "画面突变" else 60)
            for _ in range(3):
                np.testing.assert_array_equal(engine.process(background, lambda: False), background)
            self.assertEqual(engine.stop_reason, reason)
            self.assertEqual(engine.first_skip, 1)
            self.assertEqual(engine.skipped, 3)
            np.testing.assert_array_equal(engine.process(f, lambda: False), f)
    def test_motion_gate_and_tracking(self):
        rng = np.random.default_rng(9)
        bg = np.full((128, 160, 3), 50, np.uint8)
        tracker = BoxTracker((10, 30, 30, 30))
        feature = rng.integers(25, 255, (30, 30, 3), dtype=np.uint8)
        for i in range(12):
            f = bg.copy()
            f[30:60, 10+i*3:40+i*3] = feature
            self.assertLessEqual(abs(tracker.step(f)[0] - (10+i*3)), 1)
        noisy = np.clip(bg + rng.normal(0, 10, bg.shape), 0, 255).astype(np.uint8)
        self.assertLess(night_filter(noisy, bg, .7).std(), noisy.std() * .65)
        self.assertGreater(night_filter(bg+160, bg, .8).mean(), 205)

    @unittest.skipUnless(ready("erase"), "MI-GAN missing")
    def test_migan_changes_only_selection(self):
        f = np.full((160, 180, 3), 90, np.uint8)
        f[45:63, 55:83] = 255
        req = RestoreRequest(clip_id="id", mode="erase", box=(.25, .25, .25, .25), follow=False)
        engine = RestoreEngine(req, 180, 160)
        for i in range(2):
            out = engine.process(f, lambda: False)
            self.assertLess(float(out[45:63, 55:83].mean()), 200)
            self.assertTrue(np.array_equal(f[:, :45], out[:, :45]))

    def test_local_video_keeps_audio_and_leaves_project_unchanged(self):
        with isolated_project() as (proj, directory, _):
            src = generate_talking_head_video(directory/"media"/"voice.mp4", duration=1.0)
            asset = add_local_asset_to_project(proj, src)
            clip = proj.clips[0]
            orig = load_project(proj.id)
            points = track_subject_in_clip(asset, clip, target_mode="point")
            self.assertTrue(1 <= len(points) <= 48)
            self.assertAlmostEqual(points[0].pos_x, .5)
            self.assertLessEqual(points[-1].time, asset.duration)
            for mode in ("night", "x2", "erase", "deflicker", "rife"):
                if mode in ("x2", "erase", "rife") and not ready(mode):
                    continue
                with self.subTest(mode=mode):
                    req = RestoreRequest(clip_id=clip.id, mode=mode, box=(.25,.25,.25,.25))
                    result = render_visual_copy(proj.id, asset, clip, req, lambda *_:None, lambda *_:None, lambda:False)
                    new = result["asset"]
                    self.assertTrue(Path(new["source_path"]).exists())
                    self.assertEqual(new["width"], asset.width * (2 if mode == "x2" else 1))
                    self.assertTrue(new["has_audio"])
                    self.assertAlmostEqual(new["duration"], 1, delta=.12)
                    self.assertEqual(new["proxy_status"], "done")
                    if mode == "rife":
                        self.assertAlmostEqual(new["fps"], asset.fps*2, delta=.01)
                        self.assertEqual(result["total_frames"], 2*round(asset.fps))
                    self.assertEqual(load_project(proj.id), orig)
            req = RestoreRequest(clip_id=clip.id, mode="night")
            before = set((directory/"media").iterdir())
            with self.assertRaises(TaskCancelledError):
                render_visual_copy(proj.id, asset, clip, req, lambda *_:None, lambda *_:None, lambda:True)
            self.assertEqual(set((directory/"media").iterdir()), before)
