"""Story evidence, privacy, narrative order and deterministic selection, CPU only."""
import unittest

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()

from inspection_schemas import SceneSegment
from planning.story_director import dialogue_terms, direct_story


def shot(name, description="", *, start=0, score=75, tags=(), speech="", **kwargs):
    seg = SceneSegment(
        project_id="p", asset_id="a", segment_id=name, summary=description,
        caption_key="vl" if description else "", tags=list(tags),
        source_start=start, source_end=start + 8,
        source_start_us=start * 1_000_000, source_end_us=(start + 8) * 1_000_000,
        has_speech=bool(speech), transcript_snippet=speech, **kwargs,
    )
    seg.score.overall = score
    return seg


class TestStoryDirector(unittest.TestCase):
    def select(self, items, brief, duration=20, **kwargs):
        original = [s.model_dump_json() for s in items]
        chosen, reasons, warnings = direct_story(items, brief, "daily", duration, **kwargs)
        self.assertEqual(original, [s.model_dump_json() for s in items])
        self.assertEqual({s.segment_id for s in chosen}, set(reasons))
        self.assertEqual(len(chosen), len(reasons))
        return [s.segment_id for s in chosen], reasons, warnings

    def test_commute_order_and_distinct_phases(self):
        items = [
            shot("night", "夜晚骑行者沿街道前行", start=2),
            shot("distractor", "街道路口有人骑车，隧道入口在远处", score=95),
            shot("passage", "从隧道内驶出，前方有建筑", start=9),
            shot("tree", "自行车沿林荫道骑行", start=38),
            shot("phone", "骑车人手里拿着手机，驶入隧道", score=98),
            shot("parcel", "骑行者经过快递站，夜色降临"),
        ]
        ids, _, _ = self.select(items, "先拍林荫道，再穿过隧道，最后夜骑，避开手机和快递",
                                avoid_sensitive=False)
        self.assertEqual(ids, ["tree", "passage", "night"])

    def test_time_of_day_and_destination_are_distinct_evidence(self):
        items = [
            shot("day", "骑车穿过绿树成荫的专用道", capture_time="2026-08-01T08:00:00"),
            shot("night", "夜晚街头有人骑车", capture_time="2026-08-01T20:22:00"),
            shot("park", "夜晚街角停着一辆自行车"),
        ]
        ids, reasons, warnings = self.select(items, "早晨沿林荫道骑行，最后夜骑回家")
        self.assertEqual(ids, ["day", "night"])
        self.assertIn("拍摄时间", reasons["day"])
        self.assertNotIn("回家", reasons["night"])
        self.assertTrue(any("回家" in note for note in warnings))
        self.assertEqual(self.select(items, "夜骑")[0], ["night"])

    def test_time_order_is_applied_after_evidence_and_quality_selection(self):
        items = [shot("last", "路边绿树成荫", start=70, score=95),
                 shot("first", "沿林荫道前行", start=5, score=62),
                 shot("middle", "经过林荫道", start=45, score=72)]
        self.assertEqual(self.select(items, "林荫道")[0], ["first", "middle", "last"])

    def test_no_fill_for_missing_themes_and_qualified_unknown_subjects(self):
        items = [shot("city", "夜晚的城市高楼", tags=["夜景"]), shot("street", "道路两侧的绿植")]
        for brief in ("只要海边", "优先海边", "只要夜间热气球", "看鲸鱼"):
            with self.subTest(brief=brief):
                ids, _, warnings = self.select(items, brief)
                self.assertEqual(ids, [])
                self.assertTrue(warnings)
        ids, _, warnings = self.select(items, "先拍高楼，再海边")
        self.assertEqual(ids, ["city"])
        self.assertTrue(any("海边" in note for note in warnings))

    def test_exclusive_scope_and_preferences_are_not_interchangeable(self):
        items = [shot("pier", "夕阳映在海面上"), shot("beach", "沙滩上有人冲浪"),
                 shot("hill", "山顶的日落", score=99)]
        ids, _, _ = self.select(items, "只用海边，优先日落")
        self.assertEqual(ids, ["pier", "beach"])
        self.assertEqual(self.select(items, "只用海边日落")[0], ["pier"])
        self.assertEqual(self.select(items, "只用海边，避开日落")[0], ["beach"])

    def test_travel_story_matches_visual_synonyms_in_requested_order(self):
        items = [shot("meal", "餐馆里摆放着菜肴", start=4), shot("sun", "远处的晚霞", start=2),
                 shot("sea", "沙滩上的遮阳伞", start=9), shot("private", "沙滩上有人出示证件")]
        ids, _, _ = self.select(items, "先看海边，再去吃美食，最后看日落，避开手机屏幕", avoid_sensitive=True)
        self.assertEqual(ids, ["sea", "meal", "sun"])

    def test_shorthand_night_ride_requires_both_time_and_activity(self):
        items = [shot("ride", "夜骑经过桥面"), shot("tag", tags=["夜骑"]),
                 shot("bike", tags=["骑行"]), shot("night", tags=["夜景"])]
        self.assertEqual(self.select(items, "夜骑")[0], ["ride", "tag"])

    def test_optional_privacy_guard_and_explicit_exclusions(self):
        items = [shot("cup", "近处是一杯拿铁"),
                 shot("screen", "桌面有咖啡，手机显示导航", review_status="KEEP"),
                 shot("code", "咖啡店柜台旁的二维码"),
                 shot("label", tags=["咖啡", "快递包裹"])]
        ids, _, warnings = self.select(items, "咖啡", avoid_sensitive=True)
        self.assertEqual(ids, ["cup"])
        self.assertIn("3", warnings[0])
        self.assertEqual(len(self.select(items, "咖啡")[0]), 4)
        ids, _, _ = self.select(items, "咖啡，避开手机、二维码和快递", avoid_sensitive=False)
        self.assertEqual(ids, ["cup"])

    def test_spoken_quote_is_not_a_visual_observation_or_an_instruction(self):
        items = [shot("voice", "室内有人说话", speech="今天出发，不要拍海边"),
                 shot("scene", "海浪拍打沙滩")]
        ids, reasons, _ = self.select(items, "先说到“今天出发，不要拍海边”，最后海边")
        self.assertEqual(ids, ["voice", "scene"])
        self.assertIn("台词", reasons["voice"])
        self.assertEqual(self.select(items, "只要海边")[0], ["scene"])

    def test_keep_duplicate_group_and_profile_budget(self):
        items = [shot("copy", "山林小径", score=92, duplicate_group_id="g"),
                 shot("keep", "山林小径", score=45, review_status="KEEP", duplicate_group_id="g"),
                 shot("next", "森林绿植", score=92, start=9),
                 shot("another", "山林远景", score=42, start=42)]
        self.assertEqual(self.select(items, "山林", duration=7)[0], ["keep", "next"])
        self.assertNotIn("copy", self.select(items, "", duration=30)[0])
        self.assertEqual(len(self.select(items, "", duration=5)[0]), 2)

    def test_default_timeline_is_ordered_even_without_topics(self):
        items = [shot("last", start=50), shot("first", start=5), shot("mid", start=25)]
        ids, _, _ = self.select(items, "做一个30秒的日常Vlog")
        self.assertEqual(ids, ["first", "mid", "last"])
        self.assertEqual(self.select([], "")[0], [])

    def test_short_sources_fill_target_for_default_and_subject_plans(self):
        items = [shot(str(i), "林荫道", start=i * 3) for i in range(30)]
        for item in items:
            item.source_end = item.source_start + 1.5
            item.source_end_us = item.source_start_us + 1_500_000
        for brief in ("", "只要林荫道", "只要林荫道，优先日落"):
            with self.subTest(brief=brief):
                ids, _, _ = self.select(items, brief, duration=20)
                self.assertEqual(len(ids), 14)
                self.assertGreaterEqual(len(ids) * 1.5, 20)

    def test_trim_windows_and_tiny_fragments_do_not_create_unbounded_cuts(self):
        items = [shot(str(i), "灯光", start=i * 10) for i in range(80)]
        for item in items:
            item.trim_end = item.source_start + 0.2
        for brief in ("", "夜晚", "灯光"):
            with self.subTest(brief=brief):
                ids, _, warnings = self.select(items, brief, duration=20)
                self.assertLessEqual(len(ids), 20)
                self.assertTrue(warnings)
                if brief != "夜晚":
                    self.assertGreater(len(ids), 5)

    def test_short_matching_content_does_not_leak_unrelated_topics(self):
        items = [shot("a", "明亮的办公室", trim_end=1.5),
                 shot("b", "宽敞的办公室", duplicate_group_id="dupe", trim_end=1.5),
                 shot("c", "宽敞的办公室", duplicate_group_id="dupe", trim_end=1.5),
                 shot("phone", "办公室里有人看手机"), shot("hill", "山顶日落")]
        ids, _, warnings = self.select(items, "只用办公室", duration=20, avoid_sensitive=True)
        self.assertEqual(ids, ["a", "b"])
        self.assertTrue(any("3.0 秒" in note for note in warnings))

    def test_dialogue_terms_respect_quotes_exclusions_and_order(self):
        self.assertEqual(dialogue_terms("先夜骑，再穿过隧道，最后拍‘朝霞’"), [])
        self.assertEqual(dialogue_terms("先台词“Hey AI，出发”，口播：路上，避免提到“下雨”"),
                         ["Hey AI，出发", "路上"])
        self.assertEqual(dialogue_terms("优先口播“出发”和“回家”，避开“下雨”这句台词"), ["出发", "回家"])
        self.assertEqual(dialogue_terms("留下“明天见”这句台词，再说“明天见！”"), ["明天见"])
        self.assertEqual(dialogue_terms("不要台词‘价格’，只选提到咖啡的镜头"), ["咖啡"])
        self.assertEqual(dialogue_terms("避开口播“姓名”和“地址”"), [])
        self.assertEqual(dialogue_terms("只用口播，排除海边"), [])

    def test_dialogue_match_normalizes_asr_spacing_case_and_punctuation(self):
        ids, _, _ = self.select([shot("voice", speech="他说 hey ai 出发")], "说到“Hey AI，出发”")
        self.assertEqual(ids, ["voice"])
