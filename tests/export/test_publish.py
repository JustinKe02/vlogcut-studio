import unittest
from types import SimpleNamespace
from unittest.mock import patch
import av
import numpy as np
from PIL import Image

from tests.helpers import isolated_project, add_local_asset_to_project
from models import SubtitleSegment, ExportMp4Request, MaskSettings, MaskKeyframe, PenPoint
from services.export_check import inspect_export
from services.media import render_export_mp4
from services.storage import save_project, load_project


def box(start):
    return [PenPoint(x=x, y=y) for x, y in [(start,.12), (start+.36,.12), (start+.36,.88), (start,.88)]]


def frames(result):
    with av.open(result['mp4_path']) as movie:
        return [f.to_ndarray(format="rgb24")[360, [320, 960]].astype(float) for f in movie.decode(video=0)]


def image(p,d,name):
    path = d/'media'/f'{name}.png'
    Image.new('RGB', (160,90), name).save(path)
    add_local_asset_to_project(p, path)
    c = p.clips[-1]
    c.source_end = 1
    return c


def options(**kwargs):
    return ExportMp4Request(fps=24, resolution="720p", use_hw_accel=False, **kwargs)


class PublishTests(unittest.TestCase):
    def test_space_estimate_hidden_caption_tail_and_limits(self):
        with isolated_project() as (p,d,_):
            c = image(p,d,"white")
            p.subtitles = [SubtitleSegment(id="late", text="尾", timeline_start=1.3, timeline_end=2)]
            low = inspect_export(p, options(burn_subtitles=False))
            self.assertEqual(low["duration"], 1)
            self.assertEqual(inspect_export(p, options())["duration"], 2)
            self.assertGreater(inspect_export(p, ExportMp4Request(resolution="4k"))["estimated_bytes"], low["estimated_bytes"])
            self.assertGreater(inspect_export(p, options())["temp_bytes"], low["temp_bytes"])
            self.assertTrue(inspect_export(p, options(range_start=0.3))["errors"])
            c.source_end = 1000
            with patch("services.export_check.shutil.disk_usage", return_value=SimpleNamespace(free=80*1024**2)):
                self.assertTrue(any("WAV" in e for e in inspect_export(p, options(export_format="wav"))["errors"]))

    def test_verify_failure_does_not_publish_or_overwrite(self):
        with isolated_project() as (p,d,_):
            image(p,d,"blue")
            original = d/"exports"/"test.mp4"
            original.parent.mkdir(exist_ok=True)
            original.write_bytes(b"prior")
            with patch("services.publish_check.verify_file", side_effect=ValueError("解码失败")):
                with self.assertRaisesRegex(ValueError,"解码失败"):
                    render_export_mp4(p, options(filename="test"))
            self.assertEqual(original.read_bytes(), b"prior")
            self.assertEqual(list(original.parent.iterdir()),[original])

    def test_report_uses_actual_audio_and_video_durations(self):
        with isolated_project() as (p,d,_):
            image(p,d,"blue").source_end = .93
            result = render_export_mp4(p, options())
            v = result["verified"]
            self.assertEqual(v["video"], "h264")
            self.assertEqual(v["audio"], "aac")
            self.assertEqual(v["resolution"],"1280×720")
            self.assertLess(abs(v["video_seconds"] - v["audio_seconds"]), 1/24+.005)

    def test_animated_pen_and_export_cleanup(self):
        with isolated_project() as (p,d,_):
            c = image(p,d,"white")
            c.mask = MaskSettings(type="pen", points=box(.04), feather=0, keyframes=[
                MaskKeyframe(id="k1", time=0, points=box(.04), feather=0),
                MaskKeyframe(id="k2", time=.8, points=box(.60), feather=0)])
            save_project(p)
            p = load_project(p.id)
            f = frames(render_export_mp4(p, options()))
            self.assertGreaterEqual(len(f),23)
            self.assertGreater(f[0][0].mean(),210)
            self.assertLess(f[0][1].mean(),20)
            self.assertGreater(f[-1][1].mean(),210)
            self.assertLess(f[-1][0].mean(),20)
            with self.assertRaises(RuntimeError):
                render_export_mp4(p,options(),cancel_check=lambda:True)
            self.assertFalse(list((d/'exports').glob('.tmp_render*')))

    def test_pen_overlay_inverse_and_incomplete_paths(self):
        with isolated_project() as (p,d,_):
            image(p,d,"blue")
            c = image(p,d,"red")
            c.track = "V2"
            c.timeline_start = .25
            c.source_end = .5
            c.transform.fit_mode = "cover"
            c.mask = MaskSettings(type="pen", invert=True, feather=0, points=box(.04)[:2])
            self.assertTrue(any('钢笔' in e for e in inspect_export(p,options())['errors']))
            c.mask.points = box(.04)
            c.mask.points[0].dx = .1
            f = frames(render_export_mp4(p, options()))
            self.assertGreaterEqual(len(f),23)
            self.assertGreater(f[0][1,2],190)
            self.assertGreater(f[10][0,2],190)
            self.assertGreater(f[10][1,0],190)
            self.assertGreater(f[-1][1,2],190)
