"""Decode generated grids so coverage, timing and movement are tested in the delivered file."""
from typing import get_args
import unittest

import av
import numpy as np
from PIL import Image

from tests.helpers import isolated_project, add_local_asset_to_project
from tests.export.test_delivery_settings import render
from models import EffectClip, EffectRegion, OverlayTrackKeyframe
from services.storage import load_project, save_project


def pattern(p, d, duration):
    y, x = np.indices((288, 512))
    checker = ((x//4 + y//4) % 2).astype(np.uint8)
    color = np.stack((45+checker*170, 15+checker*125, 10+checker*60), axis=2)
    src = d / "media" / "grid.png"
    Image.fromarray(color).save(src)
    add_local_asset_to_project(p, src)
    p.clips[-1].source_end = duration


def frames(p, **values):
    path, report = render(p, fps=24, resolution="original", **values)
    with av.open(path) as f:
        return [frame.to_ndarray(format="rgb24").astype(float) for frame in f.decode(video=0)], report


class PictureEffects(unittest.TestCase):
    def test_position_keys_and_exclusive_out_point(self):
        with isolated_project() as (p, d, _):
            pattern(p, d, 1)
            p.effect_clips = [EffectClip(id="moving", effect_type="mosaic", intensity=.95,
                timeline_start=.125, duration=.75,
                region=EffectRegion(width=.25, height=.5, keyframes=[
                    OverlayTrackKeyframe(time=0, pos_x=.25, pos_y=.5),
                    OverlayTrackKeyframe(time=.5, pos_x=.75, pos_y=.5)]))]
            save_project(p)
            samples, _ = frames(load_project(p.id))
            self.assertEqual(len(samples),24)
            def texture(i, x):
                return samples[i][94:194, x-40:x+40, 0].std()
            for frame, x in ((3,128),(9,256),(15,384),(20,384)):
                self.assertLess(texture(frame,x),15,(frame,x))
                self.assertGreater(texture(frame,384 if x<300 else 128),60)
            for i in (2,21):
                self.assertGreater(texture(i,128),60)
                self.assertGreater(texture(i,384),60)
            p.track_hidden["FX"] = True
            unfiltered, _ = frames(p)
            self.assertGreater(unfiltered[3][94:194,88:168,0].std(),60)

    def test_catalog_effects_process_pixels(self):
        names = get_args(EffectClip.model_fields["effect_type"].annotation)
        for start in range(0, len(names), 5):
            batch = names[start:start+5]
            with self.subTest(effects=batch), isolated_project() as (p,d,_):
                pattern(p, d, (len(batch)+1)*.25)
                p.effect_clips = [EffectClip(id=name, effect_type=name,
                    timeline_start=.25*i, duration=.25, intensity=1) for i,name in enumerate(batch)]
                samples, _ = frames(p)
                original = samples[-1]
                for i, name in enumerate(batch):
                    frame = samples[6*i+2]
                    self.assertGreater(np.abs(frame-original).mean(),1,name)
                    if name == "mono":
                        self.assertLess(np.ptp(frame,axis=2).mean(),8)
                    if name == "region_blur":
                        self.assertLess(frame[120:180,210:290,0].std(), 15)
                        self.assertGreater(frame[120:180,20:100,0].std(), 60)
                    if name == "spotlight":
                        self.assertGreater(frame[120:180,210:290,0].mean(),90)
                        self.assertLess(frame[120:180,20:100,0].mean(),20)
                    if name == "quad":
                        self.assertLess(np.abs(frame[:144,:256]-frame[144:,256:]).mean(),6)

    def test_ten_bit_range_and_region_extremes(self):
        with isolated_project() as (p,d,_):
            pattern(p, d, .75)
            p.effect_clips = [
                EffectClip(id="a",effect_type="region_blur",region=EffectRegion(pos_x=0,pos_y=1,width=.04,height=.04)),
                EffectClip(id="b",effect_type="glow"),
                EffectClip(id="c",effect_type="mosaic",region=EffectRegion(width=1,height=1)),
            ]
            samples, report = frames(p,codec="hevc",bit_depth=10,range_start=.25,range_end=.5)
            self.assertEqual(len(samples),6)
            self.assertLess(samples[2][:,:,0].std(),20)
            self.assertIn("10",report["pixel_format"])
