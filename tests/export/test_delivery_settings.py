"""Verify local Windows delivery profiles using real short clips, encoders and demuxers."""
import unittest
import time
from unittest.mock import patch
from pathlib import Path
from fractions import Fraction

import av
from PIL import Image
from fastapi.testclient import TestClient
from pydantic import ValidationError

from tests.helpers import isolated_project, add_local_asset_to_project
from tests.export.test_publish import image
from models import ExportMp4Request, SubtitleSegment, MaskSettings, MaskKeyframe, TextOverlay
from services.export_check import inspect_export
from services.export_settings import dimensions, video_args
from services.media import render_export_mp4
from services.storage import save_project


def render(p, **values):
    request = ExportMp4Request(**{"filename":"test", "resolution":"480p", "use_hw_accel":False, **values})
    check = inspect_export(p,request)
    if check["errors"]:
        raise ValueError(check["errors"])
    result = render_export_mp4(p, request)
    path = Path(result["mp4_path"])
    assert path.suffix[1:] == check["format"]
    return path, result["verified"]


class DeliverySettingsTests(unittest.TestCase):
    def test_original_caps_and_sizes(self):
        with isolated_project() as (p,d,_):
            image(p,d,"white")
            p.assets[0].width, p.assets[0].height = 7680,4320
            for ratio, target in [("16:9",(3840,2160)),("4:3",(2880,2160)),("9:16",(2160,3840))]:
                self.assertEqual(dimensions(ratio,"original",p),target)
                self.assertEqual(dimensions(ratio,"4k",p),target)
            p.assets[0].width, p.assets[0].height = 1280,720
            self.assertEqual(dimensions("16:9","original",p),(1280,720))
            self.assertEqual(dimensions("9:16","480p",p),(480,854))
            self.assertEqual(dimensions("16:9","2k",p),(2560,1440))
            self.assertRaises(ValidationError,ExportMp4Request,resolution="8k")
            self.assertRaises(ValidationError,ExportMp4Request,fps=29)
            self.assertRaises(ValidationError,ExportMp4Request,video_bitrate_kbps=-1)
            for bad in [dict(codec="h264",bit_depth=10),dict(codec="av1",export_format="mov"),
                        dict(audio_codec="pcm"),dict(bitrate_mode="cbr"),dict(export_format="mxf",fps=120)]:
                self.assertTrue(inspect_export(p,ExportMp4Request(**bad))["errors"],bad)

    def test_personal_uhd_export_and_original_limit_through_queue(self):
        import main
        client = TestClient(main.app)
        for aspect, setting, target in (("16:9","original",(3840,2160)), ("9:16","4k",(2160,3840))):
            with self.subTest(aspect=aspect), isolated_project(aspect_ratio=aspect) as (p,d,_):
                path = d / "media" / "oversize.png"
                size = (4096,2304) if aspect=="16:9" else (2304,4096)
                with Image.new("RGB",size,(24,140,78)) as image_data:
                    image_data.save(path)
                add_local_asset_to_project(p,path)
                p.clips[0].source_end = .4
                save_project(p)
                endpoint = f"/api/projects/{p.id}/export/"
                self.assertEqual(client.post(endpoint+"mp4", json={"resolution":"8k"}).status_code,422)
                options = {"filename":"旅行 片段","resolution":setting,"fps":30,"use_hw_accel":False}
                check = client.post(endpoint+"preflight",json={"project":p.model_dump(mode="json"),"options":options})
                self.assertEqual(check.status_code,200,check.text)
                self.assertFalse(check.json()["errors"])
                self.assertEqual(check.json()["dimensions"],f"{target[0]}×{target[1]}")
                job = client.post(endpoint+"mp4",json=options)
                self.assertEqual(job.status_code,200,job.text)
                task_url = "/api/tasks/" + job.json()["id"]
                deadline = time.monotonic() + 100
                while True:
                    current = client.get(task_url).json()
                    if current["status"] not in ("queued","running"):
                        break
                    if time.monotonic() > deadline:
                        client.post(task_url+"/cancel")
                        self.fail("4K render timed out")
                    time.sleep(.12)
                self.assertEqual(current["status"],"done",current["error"])
                file = current["result"]
                self.assertEqual(file["verified"]["resolution"],check.json()["dimensions"])
                self.assertLess(abs(file["verified"]["video_seconds"]-file["verified"]["audio_seconds"]),.035)
                with av.open(file["mp4_path"]) as movie:
                    video = movie.streams.video[0]
                    self.assertEqual((video.width,video.height),target)
                    self.assertEqual(movie.streams.audio[0].codec_context.name,"aac")
                    self.assertEqual(sum(1 for frame in movie.decode(video=0)),12)
                self.assertFalse(list((d / "exports").glob(".render-*")))

    def test_hw_session_failure_retries_cpu_once_but_not_io_failure_or_cancel(self):
        from services import media
        run = media._run_delivery_command
        for context in ("hw", "disk", "cancel"):
            with self.subTest(context=context), isolated_project() as (p,d,_):
                image(p,d,"white").source_end = .4
                req = ExportMp4Request(resolution="480p", filename="不要覆盖", fps=30,
                                       codec="h264", bitrate_mode="vbr", video_bitrate_kbps=3600)
                calls = []
                keep = d/"exports"/"不要覆盖.mp4"
                keep.parent.mkdir(exist_ok=True)
                keep.write_bytes(b"original")

                def try_encode(cmd,*args):
                    calls.append(list(cmd))
                    if len(calls)==1:
                        Path(cmd[-1]).write_bytes(b"incomplete")
                        return 1, ("No space left on device" if context=="disk" else
                                   "[h264_nvenc @ 01ff] OpenEncodeSessionEx failed: out of memory")
                    self.assertFalse(Path(cmd[-1]).exists())
                    return run(cmd,*args)
                with patch.object(media,"check_nvenc_support",return_value={"h264_nvenc":True}), \
                        patch.object(media,"_run_delivery_command",side_effect=try_encode):
                    if context=="hw":
                        result = render_export_mp4(p,req)
                        self.assertEqual(result["verified"]["encoder"],"libx264")
                        self.assertTrue(any("CPU" in line for line in result["warnings"]))
                        self.assertEqual(len(calls),2)
                        self.assertIn("libx264",calls[1])
                        self.assertIn("3600k",calls[1])
                    else:
                        with self.assertRaisesRegex(RuntimeError,"已取消" if context=="cancel" else "No space left"):
                            render_export_mp4(p,req,cancel_check=lambda:context=="cancel" and bool(calls))
                        self.assertEqual(len(calls),1)
                self.assertIn("h264_nvenc",calls[0])
                self.assertEqual(keep.read_bytes(),b"original")
                self.assertFalse(list(keep.parent.glob(".render-*")))
                self.assertFalse(list(keep.parent.glob(".tmp_render_*")))

    def test_fractional_clocks_subtitles_and_animated_masks(self):
        for label, expected in [(29.97,Fraction(30000,1001)),(59.94,Fraction(60000,1001))]:
            with self.subTest(fps=label), isolated_project() as (p,d,_):
                c = image(p,d,"white")
                c.mask = MaskSettings(type="text",text="VLOG",keyframes=[
                    MaskKeyframe(id="x",time=0,center_x=.3),MaskKeyframe(id="y",time=.7,center_x=.7)])
                p.subtitles = [SubtitleSegment(id="a",text="旅行",timeline_start=.3,timeline_end=.7)]
                path, streams = render(p, fps=label, range_start=.2, range_end=.8)
                self.assertLess(abs(streams["video_seconds"]-streams["audio_seconds"]), 1/label+.002)
                self.assertEqual(streams["audio_sample_rate"],48000)
                with av.open(str(path)) as movie:
                    self.assertEqual(movie.streams.video[0].average_rate,expected)
                    self.assertEqual(len(list(movie.decode(video=0))),round(.6*label))
                self.assertIn("00:00:00,100 --> 00:00:00,500",path.with_suffix(".srt").read_text("utf-8-sig"))

    def test_video_profiles_and_manual_bitrates(self):
        cases = [
            ("mov","h264",25,"vbr","pcm","h264","pcm_s16le",8),
            ("mp4","h264",50,"cbr","aac","h264","aac",8),
            ("mp4","hevc",120,"vbr","aac","hevc","aac",10),
            ("mov","prores",25,"quality","pcm","prores","pcm_s16le",10),
            ("mp4","av1",24,"quality","aac","av1","aac",8),
            ("mxf","dnxhr",25,"quality","pcm","dnxhd","pcm_s16le",8),
        ]
        for fmt, codec, fps, mode, sound, video, audio, depth in cases:
            with self.subTest(codec=codec,mode=mode), isolated_project() as (p,d,_):
                image(p,d,"red").source_end = .4
                path, streams = render(p, export_format=fmt, codec=codec, bit_depth=depth,
                    bitrate_mode=mode, video_bitrate_kbps=2400 if mode != "quality" else None,
                    fps=fps,audio_codec=sound,audio_sample_rate=44100 if fmt!="mxf" else 48000)
                self.assertEqual(streams["video"],video)
                self.assertEqual(streams["audio"],audio)
                self.assertEqual(streams["resolution"],"854×480")
                self.assertEqual(streams["fps"],fps)
                self.assertLess(abs(streams["duration"]-.4), .05)
                if fmt == "mp4":
                    data = path.read_bytes()
                    self.assertTrue(0 < data.index(b"moov") < data.index(b"mdat"))
                with av.open(str(path)) as movie:
                    self.assertGreaterEqual(len(list(movie.decode(video=0))),int(.4*fps))

    def test_audio_profiles_match_user_choices(self):
        for fmt,codec in [("mp3","mp3"), ("m4a","aac"), ("flac","flac"), ("wav","pcm_s16le")]:
            with self.subTest(fmt=fmt), isolated_project() as (p,d,_):
                image(p,d,"white")
                path, streams = render(p,export_format=fmt,audio_bitrate="128k",audio_sample_rate=44100)
                self.assertIsNone(streams["video"])
                self.assertEqual(streams["audio"],codec)
                self.assertEqual(streams["audio_sample_rate"],44100)
                if fmt=="mp3":
                    self.assertAlmostEqual(streams["audio_kbps"],128,delta=3)
                with av.open(str(path)) as movie:
                    self.assertGreater(sum(f.samples for f in movie.decode(audio=0)),42500)

    def test_bitrate_options_and_size_estimates(self):
        with isolated_project() as (p,d,_):
            image(p,d,"black")
            for codec in ("h264","hevc"):
                for mode in ("cbr","vbr"):
                    req = ExportMp4Request(codec=codec,bitrate_mode=mode,video_bitrate_kbps=8000)
                    args = video_args(req,{codec+"_nvenc":True})
                    self.assertIn(codec+"_nvenc",args)
                    self.assertIn(mode,args)
                    self.assertEqual(args[args.index("-b:v")+1],"8000k")
                    self.assertNotIn("-cq",args)
                    self.assertAlmostEqual(inspect_export(p,req)["estimated_bytes"],1054720,delta=2)

    def test_text_only_draft_can_export(self):
        with isolated_project() as (p,d,_):
            p.text_overlays=[TextOverlay(id="title",text="VLOG",timeline_start=0,duration=.5)]
            path,streams = render(p)
            self.assertAlmostEqual(streams["duration"], .5,delta=.05)
            with av.open(str(path)) as movie:
                self.assertGreater(next(movie.decode(video=0)).to_ndarray(format="gray").max(), 150)
