"""Unit tests for Jianying-style subtitle segmentation, punctuation, filler removal, and script alignment."""
import re
import unittest

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
from models import TranscriptWord
from services.subtitle_postprocess import (
    align_script_lines_to_words,
    align_text_to_reference_words,
    split_script_to_lines,
    split_words_into_subtitles,
    visual_width,
)


def make_words(chars, start=0.0, step=0.18, gaps=None):
    gaps = gaps or {}
    out = []
    t = start
    for idx, ch in enumerate(chars):
        t += gaps.get(idx, 0.0)
        out.append(TranscriptWord(word=ch, start=round(t, 3), end=round(t + step, 3)))
        t += step
    return out


class SubtitlePostprocessTests(unittest.TestCase):
    def test_visual_width_matches_subtitle_review(self):
        self.assertEqual(visual_width("你好世界"), 4.0)
        self.assertEqual(visual_width("Action 5"), 4.0)
        self.assertEqual(visual_width("深圳Vlog"), 4.0)

    def test_jianying_clean_punctuation_keeps_word_karaoke_invariant(self):
        words = make_words(list("今天天气有点低，然后温度是16度。"))
        subs = split_words_into_subtitles(
            "a1", words, max_chars=14, max_gap=0.65,
            punctuation_mode="clean", smart_breaks=True,
        )
        self.assertEqual(len(subs), 2)
        self.assertEqual(subs[0].text, "今天天气有点低")
        self.assertEqual(subs[1].text, "然后温度是16度")
        for s in subs:
            self.assertFalse(s.text.endswith(("，", "。")))
            self.assertEqual(
                re.sub(r"\s+", "", "".join(w.word for w in s.words)),
                re.sub(r"\s+", "", s.text),
            )
            self.assertEqual(s.source_start, s.words[0].start)
            self.assertEqual(s.source_end, s.words[-1].end)

    def test_clean_punctuation_preserves_question_and_exclamation(self):
        words = make_words(list("算发小吗？太棒了！"))
        subs = split_words_into_subtitles(
            "a1", words, max_chars=16, punctuation_mode="clean", smart_breaks=True,
        )
        self.assertEqual([s.text for s in subs], ["算发小吗？", "太棒了！"])

    def test_none_punctuation_strips_all_marks(self):
        words = make_words(list("算发小吗？太棒了！"))
        subs = split_words_into_subtitles(
            "a1", words, max_chars=16, punctuation_mode="none", smart_breaks=True,
        )
        self.assertEqual([s.text for s in subs], ["算发小吗", "太棒了"])

    def test_balanced_split_avoids_orphan_tail_characters(self):
        # 16 Chinese chars without punctuation on a portrait 13-char limit should split ~8 + 8, not 13 + 3 or 14 + 2
        words = make_words(list("今天早上骑电动车穿过这条长隧道去"))
        subs = split_words_into_subtitles(
            "a1", words, max_chars=13, punctuation_mode="clean", smart_breaks=True,
        )
        self.assertEqual(len(subs), 2)
        for s in subs:
            self.assertLessEqual(visual_width(s.text), 13.0)
            self.assertGreaterEqual(visual_width(s.text), 4.0)

    def test_remove_fillers_drops_isolated_and_leading_particles(self):
        words = make_words(list("嗯。"), start=0.0) + make_words(list("呃，今天有点晚了。"), start=1.5)
        subs = split_words_into_subtitles(
            "a1", words, max_chars=16, max_gap=0.6,
            punctuation_mode="clean", remove_fillers=True, smart_breaks=True,
        )
        self.assertEqual([s.text for s in subs], ["今天有点晚了"])
        self.assertGreaterEqual(subs[0].source_start, 1.8)
        self.assertEqual("".join(w.word for w in subs[0].words), "今天有点晚了")

    def test_split_script_to_lines_respects_aspect_limit(self):
        script = "今天天气温度有点低，这会儿温度是16度。我买了个大疆，准备下班回家！"
        lines = split_script_to_lines(script, max_chars=13, punctuation_mode="clean")
        self.assertEqual(lines, ["今天天气温度有点低", "这会儿温度是16度", "我买了个大疆", "准备下班回家！"])

    def test_script_alignment_tolerates_real_asr_homophone_errors(self):
        # Simulate noisy ASR output with real commute homophone mistakes
        asr_words = (
            make_words(list("吃肉花椒加一个水煮蛋吧"), start=49.3, step=0.18)
            + make_words(list("我买了个大酱"), start=134.8, step=0.22)
            + make_words(list("啊办发酵吗"), start=163.5, step=0.20)
        )
        script_lines = [
            "肉包加一个水煮蛋吧",
            "我买了个大疆",
            "算发小吗？",
        ]
        res = align_script_lines_to_words(script_lines, asr_words, total_duration=180.0)
        self.assertEqual(res["total_count"], 3)
        self.assertGreaterEqual(res["matched_count"], 2)
        items = res["items"]
        self.assertEqual([i["text"] for i in items], script_lines)
        # Line 1 near 49.3s, line 2 near 134.8s, line 3 near 163.5s
        self.assertAlmostEqual(items[0]["start"], 49.3, delta=0.6)
        self.assertAlmostEqual(items[1]["start"], 134.8, delta=0.5)
        self.assertAlmostEqual(items[2]["start"], 163.5, delta=0.8)
        # Strictly monotonic and word timings synced
        for prev, nxt in zip(items, items[1:]):
            self.assertLessEqual(prev["end"], nxt["start"])
        for it in items:
            self.assertEqual(
                re.sub(r"\s+", "", "".join(w["word"] for w in it["words"])),
                re.sub(r"\s+", "", it["text"]),
            )

    def test_align_text_to_reference_words_maps_llm_text_to_acoustic_timing(self):
        ref = make_words(list("我买了个大酱"), start=10.0, step=0.20)
        aligned = align_text_to_reference_words("我买了个大疆", ref, 9.8, 11.5)
        self.assertEqual("".join(w.word for w in aligned), "我买了个大疆")
        self.assertAlmostEqual(aligned[0].start, 10.0, places=2)
        self.assertAlmostEqual(aligned[-1].end, 11.2, places=2)


if __name__ == "__main__":
    unittest.main()
