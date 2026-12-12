"""Chinese glossary corrections keep the word editor and subtitle text in sync."""
import unittest

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
from models import TranscriptWord
from services.transcriber import _apply_glossary_replacements, _split_words_into_subtitles


def words(*parts):
    return [TranscriptWord(word=text, start=i / 4, end=(i + 1) / 4) for i, text in enumerate(parts)]


def rules(*pairs):
    return [{"wrong": wrong, "right": right} for wrong, right in pairs]


class GlossaryTests(unittest.TestCase):
    def test_longer_phrase_across_tokens_keeps_timing_and_source(self):
        source = words("用", "敌", "老", "格", "拍摄")
        result, = _split_words_into_subtitles("v", source, replacements=rules(("敌老格", "D-Log")))
        self.assertEqual(result.text, "用D-Log拍摄")
        self.assertEqual([(w.word, w.start, w.end) for w in result.words],
                         [("用", 0, .25), ("D-Log", .25, 1), ("拍摄", 1, 1.25)])
        self.assertEqual("".join(w.word for w in source), "用敌老格拍摄")

    def test_adjacent_replacements_and_shorter_phrases_keep_neighbors(self):
        source = words("这台机", "器", "叫", "大", "江", "车", "。")
        replacements = rules(("机器", "车"), ("大江", "大疆"), ("车", "单车"))
        row, = _split_words_into_subtitles("v", source, replacements=replacements)
        self.assertEqual(row.text, "这台车叫大疆单车。")
        self.assertEqual("".join(w.word for w in row.words), row.text)
        self.assertEqual([(w.word, w.start, w.end) for w in row.words],
                         [("这台车", 0, .5), ("叫", .5, .75), ("大", .75, 1),
                          ("疆", 1, 1.25), ("单车", 1.25, 1.5), ("。", 1.5, 1.75)])

    def test_leftmost_longest_only_once_for_plain_text_and_timed_words(self):
        replacements = rules(("车", "汽车"), ("车道", "骑行道"), ("汽车", "轿车"), ("车", "巴士"),
                             ("A+B", "AB"), ("", "忽略"), ("车", ""))
        phrase = "车道车车A+B"
        expected = "骑行道汽车汽车AB"
        self.assertEqual(_apply_glossary_replacements(phrase, replacements), expected)
        row, = _split_words_into_subtitles("v", words("车", "道车", "车A", "+B"), replacements=replacements)
        self.assertEqual(row.text, expected)
        self.assertEqual("".join(w.word for w in row.words), expected)
        self.assertEqual((row.source_start, row.source_end), (0, 1))

    def test_correct_before_line_wrap_but_not_across_speech_pauses(self):
        replacements = rules(("敌老格", "D-Log"))
        source = words("拍", "敌", "老", "格", "视频")
        rows = _split_words_into_subtitles("v", source, replacements=replacements, max_chars=2)
        self.assertEqual("".join(row.text for row in rows), "拍D-Log视频")
        source[3].start, source[3].end = 2, 2.25
        source[4].start, source[4].end = 2.25, 2.5
        rows = _split_words_into_subtitles("v", source, replacements=replacements)
        self.assertEqual([row.text for row in rows], ["拍敌老", "格视频"])


if __name__ == "__main__":
    unittest.main()
