import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import ImageFont

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
from models import ProjectState, StickerClip, SubtitleSegment, TextOverlay, TimelineClip
from services.font_check import font_warnings


class FontCheckTests(unittest.TestCase):
    def setUp(self):
        self.p = ProjectState(id="local", name="test", created_at="", updated_at="")
        self.cue = SubtitleSegment(id="cue", text="ABC", secondary_text="语言",
                                   timeline_start=1.25, timeline_end=2, track_index=1)
        self.p.subtitles = [self.cue]

    def test_bilingual_styles_hidden_and_range(self):
        self.p.subtitle_track_styles["1"] = {"font_family": "Example", "bold": True}
        self.p.clips = [TimelineClip(id="demo", asset_id="demo", source_end=3, timeline_start=1.5)]
        with patch("services.font_check._load_pil_font", side_effect=lambda *_: ImageFont.load_default()) as load:
            original = self.p.model_dump()
            warnings = font_warnings(self.p)
            self.assertEqual(self.p.model_dump(), original)
            self.assertEqual(len(warnings), 1)
            self.assertIn("T2 译文 1.25", warnings[0])
            self.assertIn("语言", warnings[0])
            load.assert_any_call("Example", 32, True)
            load.assert_any_call("Example", 32, False)
            self.assertFalse(font_warnings(self.p, burn_subtitles=False))
            self.assertFalse(font_warnings(self.p, range_start=2, range_end=4))
            self.assertFalse(font_warnings(self.p, range_start=0, range_end=1.25))
            self.p.track_muted["T2"] = True
            self.assertFalse(font_warnings(self.p))
            self.p.track_muted.clear()
            self.cue.style_override = {"secondary_enabled": False, "font_family": "Override"}
            self.assertFalse(font_warnings(self.p))
            load.assert_called_with("Override", 32, True)
            self.cue.text = "隐藏"
            self.cue.deleted = True
            self.assertFalse(font_warnings(self.p))

    def test_overlays_stickers_and_format_selectors(self):
        self.p.text_overlays = [TextOverlay(id="title", text="ABC\u200d\ufe0f", subtext="🎁🎁")]
        self.p.sticker_clips = [
            StickerClip(id="emoji", content="😊"), StickerClip(id="disabled", content="🌟", disabled=True),
            StickerClip(id="invisible", content="🌟", opacity=0), StickerClip(id="file", kind="image"),
        ]
        with patch("services.font_check._load_pil_font", return_value=ImageFont.load_default()), \
             patch("services.font_check._sticker_font", return_value=ImageFont.load_default()):
            warnings = font_warnings(self.p, burn_subtitles=False)
            self.assertEqual(len(warnings), 2)
            self.assertIn("副标题", warnings[0])
            self.assertIn("「🎁」", warnings[0])
            self.assertIn("表情贴纸", warnings[1])
            self.assertIn("「😊」", warnings[1])
            self.p.track_hidden.update(STK=True, OV=True, T=True)
            self.assertFalse(font_warnings(self.p))

    @unittest.skipUnless(all((Path("C:/Windows/Fonts") / f).exists()
                             for f in ("msyh.ttc", "msyhbd.ttc", "arialbd.ttf", "seguiemj.ttf")),
                         "Windows built-in fonts unavailable")
    def test_windows_real_glyphs(self):
        self.cue.text = "中英 Vlog 2026"
        self.p.sticker_clips = [StickerClip(id="emoji", content="🎁")]
        self.assertFalse(font_warnings(self.p))
        self.cue.style_override = {"font_family": "Arial", "secondary_enabled": False}
        self.assertIn("「中英」", font_warnings(self.p)[0])
        self.cue.style_override = None
        self.cue.text = "中英 🎁"
        self.assertIn("「🎁」", font_warnings(self.p)[0])

    def test_failed_font_probe_warns_instead_of_blocking(self):
        with patch("services.font_check._load_pil_font", side_effect=OSError()):
            self.assertIn("无法检查", font_warnings(self.p)[0])
