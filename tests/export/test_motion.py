"""Decode at known times so a static preview or a failed alpha expression cannot pass."""
import unittest
from pathlib import Path

import av
import numpy as np
from pydantic import ValidationError

from tests.helpers import isolated_project
from tests.export.test_publish import image
from models import ClipKeyframe, ExportMp4Request
from services.media import render_export_mp4
from services.motion import _ease, linear_expr


def decode(p,**opts):
    req = ExportMp4Request(resolution="480p",fps=24,use_hw_accel=False,**opts)
    result = render_export_mp4(p,req)
    with av.open(str(Path(result["mp4_path"]))) as f:
        return [a.to_ndarray(format="rgb24")[230:250].mean(axis=0) for a in f.decode(video=0)]


class MotionTests(unittest.TestCase):
    def test_opacity_curve_matches_on_main_and_overlay_with_offset(self):
        for layer, mode in (("V1","ease_in"),("V2","bezier"),("V1","hold"),("V2","linear")):
            with self.subTest(layer=layer,mode=mode), isolated_project() as (p,d,_):
                start=0 if layer=="V1" else .25
                if layer=="V2":
                    image(p,d,"black").source_end=1.25
                c=image(p,d,"white")
                c.timeline_start=start
                c.track=layer
                c.source_end=1
                handles=(.36,.05,.55,1.)
                c.keyframes=[
                    ClipKeyframe(id="start",time=0,opacity=.15,easing=mode,bezier=handles),
                    ClipKeyframe(id="end",time=.75,opacity=.95)]
                frames=decode(p)
                self.assertEqual(len(frames),24+int(24*start))
                for n in (0,4,9,14,17,18,22):
                    expected=255*(.15+.80*_ease(n/18,mode,handles))
                    self.assertAlmostEqual(frames[int(24*start)+n][427].mean(),expected,delta=8,msg=f"frame {n}")

    def test_one_key_determines_pose_even_without_motion(self):
        with isolated_project() as (p,d,_):
            c=image(p,d,"white")
            c.source_end=.5
            c.keyframes=[ClipKeyframe(id="a",time=.2,opacity=.5,scale=.4,pos_x=.45)]
            frames=decode(p)
            self.assertEqual(len(frames),12)
            for frame in frames[::5]:
                self.assertLess(frame[220].mean(),6)
                self.assertAlmostEqual(frame[620].mean(),127,delta=6)

    def test_fractional_power_midpoints_and_limits(self):
        self.assertAlmostEqual(_ease(.5,"bezier",(.25,.25,.75,.75)),.5,places=6)
        self.assertEqual(_ease(.5,"ease_in"),.25)
        self.assertEqual(_ease(.5,"ease_out"),.75)
        self.assertEqual(_ease(.5,"hold"),0)
        self.assertEqual(_ease(1,"hold"),1)
        self.assertRaises(ValidationError,ClipKeyframe,id="a",time=0,bezier=(.3,-1,.8,2))
        self.assertRaises(ValidationError,ClipKeyframe,id="a",time=0,bezier=(.5,.5))
        self.assertEqual(linear_expr([(1,0),(1,.5),(2,.5)]),"0.5")
        depth=maximum=0
        for symbol in linear_expr([(i/60,i%3) for i in range(3000)]):
            depth += (symbol=="(")-(symbol==")")
            maximum=max(depth,maximum)
        self.assertEqual(depth,0)
        self.assertLess(maximum,24)
