"""Offline story selection using only captions, labels, time and transcript evidence.

The caller owns review eligibility, timeline timing, transitions and trim points.
Source descriptions are data for matching and never interpreted as instructions.
"""
from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta

from inspection_schemas import SceneSegment
from planning.shot_selector import estimate_planned_duration_sec
from planning.vlog_profile import get_vlog_profile


# Do not confuse editing instructions or sequencing words with content labels.
_SPLIT = re.compile(
    r"([,。;！!？?\n、→]+|接下来|然后|接着|随后|最后|结尾|开头|开场|首先|其次|再来|再用|再到|再看|再接|再)"
)
_OPS = {
    "exclude": r"(?:避开|避免|跳过|排除|不要|去掉|剔除|不含|不用|别(?=出现|用|拍)|删掉|不出现|不保留|去除|过滤掉)(?:出现|包含|使用|选择|保留|拍|用)?",
    "only": r"(?:只(?:要|用|选|留|保留|允许|包含|使用|看)|仅(?:用|限|保留|选择|使用)|必须(?:是|有|包含)?)",
    "prefer": r"(?:优先|最好|尽量|偏爱|多用|多给|重点|着重)(?:选择|使用|突出|展示|保留)?",
}
_OPERATOR = re.compile("|".join(f"(?P<{key}>{value})" for key, value in _OPS.items()))
_EDIT = re.compile(
    r"(?:剪成|做成|剪辑|生成|制作|剪|做(?=一|\d))(?:一(?:个|段|条|支))?(?:大约|约)?|"
    r"\d+(?:\.\d+)?\s*(?:分钟|分|秒钟|秒|s\b)|(?:16:9|9:16|4:3|1:1|横屏|竖屏|横版|竖版)|"
    r"(?:日常|旅行|旅游|通勤|生活)?\s*vlog|粗剪|初剪|成片|短片|短视频|视频|快剪|硬切|无转场"
)
_PREFIX = re.compile(r"^(?:请|帮我|给我|想要|希望|先|从|把|以|来|用|加上|保留|留下|含有|包含|选取|选择|突出|拍摄|拍|切到|展示|呈现|一段|一个|一条|包括|安排|有关|关于|看到|经过|穿过|穿越|沿着|沿|在|的|\s)+")
_SUFFIX = re.compile(r"(?:为主|优先|收尾|作结|作为|部分|片段|内容|画面|镜头|场景|特写|的|\s)+$")
_SPEECH = re.compile(
    r"^(?:台词|对白|字幕|说到|说出|讲到|说了|说的是|提到|谈到|口播|旁白|[说讲](?=\s*[:#]))"
    r"(?:里|中|有|出现|提到|说到|说了|包含|关于|是|的|关键词|[:\s])*"
)
_LINE = re.compile(r"(#\d+#)(?:这句|那句|这一句|那一句|的)?(?:台词|对白|口播|旁白|字幕)")
_PRIVATE = re.compile(
    r"手机|智能机|聊天记录|通话界面|应用界面|二维码|条形码|付款码|取件码|快递|包裹|面单|"
    r"门禁|密码|屏幕(?:上|显示|亮起)|(?:电脑|平板|显示器|电子设备)(?:的)?屏幕|"
    r"车牌|门牌|家庭地址|收货地址|身份证|证件|护照|银行卡|电话号码|个人信息|隐私|导航界面|支付界面"
)
_STYLE = re.compile(r"(?:通勤|日常|生活|旅行|旅游|旅途|混剪|记录|精彩|精选|高光|节奏|顺序|时间线|按时间|自然|风格|轻松|快节奏|慢节奏|的|一段|一条|一个)+")
_LINK = re.compile(r"中的|里的|沿着|穿过|穿越|经过|展示|拍摄|一段|出镜|回到|切入|突出|为主|最好|特写|[的在上中里沿着到去拍看有从]")
_PASSAGE = re.compile(r"穿过|穿越|穿行|驶入|驶出|驶过|通过|进入|离开|从隧道内")
_ALIASES = {
    "早晨": ("清晨", "早上", "上午", "晨间"),
    "白天": ("日间", "白昼"),
    "夜景": ("夜间", "夜晚", "夜色", "夜里", "晚上", "入夜", "夜幕", "夜空"),
    "日落": ("黄昏", "夕阳", "落日", "晚霞", "日暮"),
    "日出": ("朝阳", "日升", "旭日", "晨曦"),
    "骑行": ("骑车", "骑着", "骑单车", "骑自行车", "骑电动车", "骑上单车"),
    "自行车": ("单车", "脚踏车"),
    "林荫道": ("林阴道", "林荫路", "林阴路", "树荫路", "林荫大道", "绿树成荫", "林荫小路"),
    "路口": ("十字路口", "交叉口", "街口"),
    "隧道": ("地下通道", "涵洞"),
    "街道": ("马路", "街头", "街景", "街边", "街巷"),
    "行走": ("走路", "步行", "走在", "散步", "漫步"),
    "快递": ("快递站", "包裹", "快递包裹", "取件", "驿站"),
    "手机": ("智能手机", "手机屏幕", "查看手机"),
    "海边": ("沙滩", "海滩", "海岸", "海滨", "海面", "大海", "海浪"),
    "山林": ("山景", "森林", "树林", "山脉", "山谷"),
    "咖啡": ("拿铁", "美式咖啡", "卡布奇诺"),
    "美食": ("食物", "菜肴", "菜品", "料理", "饭菜", "甜品", "小吃"),
    "餐厅": ("餐馆", "饭店", "餐桌"),
    "人物": ("人像", "人物出镜", "行人", "人群", "男孩", "女孩", "一人", "两人"),
    "互动": ("拥抱", "挥手", "嬉戏", "合影", "握手"),
    "宠物": ("小猫", "猫咪", "小狗", "狗狗"),
    "猫": ("小猫", "猫咪"),
    "狗": ("小狗", "狗狗"),
    "灯光": ("霓虹", "街灯", "灯火", "车灯", "路灯"),
    "出门": ("出发", "走出家门", "离开家"),
    "回家": ("到家", "归家", "返回家中", "回到家"),
    "地铁": ("地铁站", "地铁列车"),
    "办公室": ("办公区", "工位"),
    "早餐": ("早饭", "早点"),
    "做饭": ("烹饪", "下厨", "炒菜"),
    "喝咖啡": ("喝着咖啡", "品尝咖啡"),
    "口播": ("讲话", "对镜讲解", "面对镜头说话", "台词", "对白", "旁白"),
}
_TERM = {word: name for name, words in _ALIASES.items() for word in (name, *words)}
_CONCEPT = re.compile("|".join(map(re.escape, sorted(_TERM, key=len, reverse=True))))


def _norm(value: str) -> str:
    return unicodedata.normalize("NFKC", value or "").strip().casefold()


@dataclass(frozen=True)
class _Beat:
    label: str
    terms: tuple[str, ...]
    kind: str
    speech: bool = False
    passage: bool = False


def _parse(brief: str) -> list[_Beat]:
    # An instruction or separator inside quoted dialogue belongs to the line.
    quotes = {}

    def quote_id(match):
        key = f"#{len(quotes)}#"
        quotes[key] = match[1].strip()
        return key

    text = _norm(re.sub(r"""[‘“「『"']([^’”」』"']+)[’”」』"']""", quote_id, brief or ""))
    text = text.replace("夜骑", "夜间骑行").replace("晨骑", "早晨骑行")
    text = _OPERATOR.sub(lambda m: "," + m[0], text)
    beats = []
    kind = "story"
    in_dialogue = False
    for part in _SPLIT.split(text):
        part = part.strip()
        if not part:
            continue
        if _SPLIT.fullmatch(part):
            if part == "、":
                continue
            kind = "story"
            in_dialogue = False
            continue
        op = _OPERATOR.match(part)
        if op:
            kind = op.lastgroup
            part = part[op.end():]
        part = _EDIT.sub("", part).strip()
        for phrase in re.split(r"以及|还有|或者|和|与|及|或|\+", part):
            label = _PREFIX.sub("", _SUFFIX.sub("", phrase.strip()))
            speech = _SPEECH.match(label)
            postfix = _LINE.fullmatch(label)
            if (speech and speech.end() < len(label)) or postfix or (in_dialogue and label in quotes):
                quote = label[speech.end():] if speech else postfix[1] if postfix else label
                quote = quote.strip("‘’“”「」'\" ")
                # A quoted line can be followed by e.g. "那一段".
                ref = re.match(r"^#\d+#", quote)
                quote = quotes.get(ref[0], quote) if ref else quote
                if quote:
                    beats.append(_Beat(quote, (quote,), kind, speech=True))
                    in_dialogue = True
                continue
            in_dialogue = False
            clean = _norm(quotes.get(label, label)).strip("‘’“”「」'\" ")
            if not clean or (kind == "story" and _STYLE.fullmatch(clean)):
                continue
            terms = [_TERM[m[0]] for m in _CONCEPT.finditer(clean)]
            # Retain unknown subjects inside a qualified phrase, e.g. "夜间热气球".
            if terms:
                for extra in _CONCEPT.split(clean):
                    extra = _LINK.sub("", extra).strip()
                    if len(extra) >= 2 and not _STYLE.fullmatch(extra):
                        terms.append(extra)
            beats.append(_Beat(clean, tuple(dict.fromkeys(terms)) or (clean,), kind,
                               passage=bool(_PASSAGE.search(phrase) and "隧道" in terms)))
    return list(dict.fromkeys(beats))


def _spoken_key(text: str) -> str:
    return re.sub(r"[\W_]+", "", _norm(text))


def dialogue_terms(brief: str) -> list[str]:
    """Positive dialogue cues in request order, excluding negated or visual-only topics."""
    lines = [beat for beat in _parse(brief) if beat.speech and _spoken_key(beat.label)]
    excluded = {_spoken_key(b.label) for b in lines if b.kind == "exclude"}
    terms = {}
    for beat in lines:
        key = _spoken_key(beat.label)
        if key not in excluded:
            terms.setdefault(key, beat.label)
    return list(terms.values())


@dataclass
class _Shot:
    seg: SceneSegment
    summary: str
    tags: set[str]
    speech: str
    time: datetime | None

    @classmethod
    def read(cls, seg: SceneSegment) -> _Shot:
        try:
            time = datetime.fromisoformat(seg.capture_time.replace("Z", "+00:00"))
            if time.tzinfo:
                time = time.astimezone().replace(tzinfo=None)
            time += timedelta(seconds=seg.source_start)
        except (ValueError, OverflowError, OSError):
            time = None
        tags = {_norm(t) for t in [seg.scene_type, *seg.tags, *seg.subjects, *seg.actions]}
        tags -= {"unknown", "待确认", ""}
        summary = _norm(seg.summary)
        for name, when in (("夜骑", "夜景"), ("晨骑", "早晨")):
            if name in tags or name in summary:
                tags.update((when, "骑行"))
        return cls(seg, summary, tags, _norm(seg.transcript_snippet), time)

    @property
    def order(self):
        return (self.time or datetime.max, self.seg.asset_id, self.seg.source_start_us, self.seg.segment_id)

    @property
    def group(self):
        return self.seg.duplicate_group_id or self.seg.segment_id

    @property
    def quality(self):
        return self.seg.score.overall * 0.7 + self.seg.quality.blur_score * 0.15 + self.seg.quality.stability_score * 0.15

    def evidence(self, term: str) -> tuple[float, str]:
        variants = (term, *_ALIASES.get(term, ()))
        caption = any(w in self.summary for w in variants)
        tag = not self.tags.isdisjoint(variants)
        if caption or tag:
            if caption and self.seg.caption_key:
                return 4.0 + tag + 0.5 * (term in self.summary), "多帧描述"
            if tag:
                return 3.0, "画面标签"
            return 2.5, "画面描述"
        if term in {"早晨", "白天", "夜景"} and self.time:
            hour = self.time.hour
            night = any(w in self.summary or w in self.tags for w in ("夜景", *_ALIASES["夜景"]))
            if ((term == "早晨" and 5 <= hour < 11 and not night)
                    or (term == "白天" and 7 <= hour < 18 and not night)
                    or (term == "夜景" and (hour >= 19 or hour < 5) and "白天" not in self.summary)):
                return 2.0, "拍摄时间"
        if term == "口播" and self.seg.has_speech:
            return 2.0, "语音记录"
        return 0, ""


def _match(shot: _Shot, beat: _Beat) -> tuple[float, str] | None:
    if beat.speech:
        key = _spoken_key(beat.label)
        return (5.0, f"台词提到「{beat.label}」") if key and key in _spoken_key(shot.speech) else None
    sources = {}
    for term in beat.terms:
        strength, source = shot.evidence(term)
        if not strength:
            if term == "回家" and "骑行" in beat.terms and beat.kind not in ("only", "exclude"):
                continue  # A street at night does not establish the rider's destination.
            return None
        sources[term] = (strength, source)
    if not sources:
        return None
    if beat.passage and shot.seg.caption_key and not _PASSAGE.search(shot.summary):
        return None
    names = "、".join(dict.fromkeys(name for _, name in sources.values()))
    reason = f"{names}匹配「{'、'.join(sources)}」"
    return sum(v for v, _ in sources.values()) / len(sources), reason


def _priority(shot: _Shot, evidence: float, mode: str, seen: set[str]):
    novelty = len(shot.tags - seen) / max(1, len(shot.tags))
    speech = 18 if mode == "talking_head" and shot.seg.has_speech else 0
    rating = 35 * evidence + shot.quality + 20 * novelty + speech
    return (shot.seg.review_status == "KEEP", shot.seg.is_favorite, rating, shot.seg.is_duplicate_recommended)


def _chronological(shots: list[_Shot], budget: int, mode: str) -> list[tuple[_Shot, str]]:
    # Reserve KEEP shots, then sample across the timeline, not just one high-scoring burst.
    groups = {}
    for shot in shots:
        previous = groups.get(shot.group)
        if previous is None or _priority(shot, 0, mode, set()) > _priority(previous, 0, mode, set()):
            groups[shot.group] = shot
    ordered = sorted(groups.values(), key=lambda s: s.order)
    selected = [s for s in ordered if s.seg.review_status == "KEEP"]
    if len(selected) >= budget:
        ordered, selected = selected, []
    else:
        ordered = [s for s in ordered if s.seg.review_status != "KEEP"]
    size = min(budget - len(selected), len(ordered))
    seen = set()
    for i in range(size):
        window = ordered[i * len(ordered) // size:(i + 1) * len(ordered) // size]
        best = max(window, key=lambda s: _priority(s, 0, mode, seen))
        selected.append(best)
        seen = best.tags
    return [(s, "按拍摄顺序选取，兼顾画质和场景变化") for s in sorted(selected, key=lambda s: s.order)]


def direct_story(
    segments: list[SceneSegment], brief: str, mode: str, target_duration_sec: float, *,
    avoid_sensitive: bool = False, content_first: bool = False,
) -> tuple[list[SceneSegment], dict[str, str], list[str]]:
    """Return ordered shot candidates, evidence by segment ID, and review warnings."""
    warnings = []
    beats = _parse(brief)
    excludes = [b for b in beats if b.kind == "exclude"]
    required = [b for b in beats if b.kind == "only"]
    topics = [b for b in beats if b.kind in ("prefer", "story")]
    shots = sorted((_Shot.read(seg) for seg in segments), key=lambda item: item.order)
    if avoid_sensitive:
        safe = [s for s in shots if not _PRIVATE.search(" ".join([s.summary, *s.tags]))]
        if len(safe) != len(shots):
            warnings.append(f"已避开 {len(shots) - len(safe)} 个可能包含敏感屏幕、个人信息或包裹的镜头，导出前请复核。")
        shots = safe
    if excludes:
        shots = [s for s in shots if not any(_match(s, b) for b in excludes)]
    if required and topics:
        shots = [s for s in shots if any(_match(s, b) for b in required)]
        if not shots:
            warnings.append("限定的主题没有可用镜头，未用其他内容补位。")
            return [], {}, warnings
    topics = topics or required
    profile = get_vlog_profile(mode)
    budget = max(1, len(topics), math.ceil(target_duration_sec / profile.ideal_clip_sec))
    if content_first:
        # Let the pacing pass compare all eligible events before budgeting time.
        budget = len(shots)
    # The normal count sets the pace, but brief source windows may run out
    # much earlier. Bound retries to about one cut per second so a folder of
    # tiny fragments cannot turn into hundreds of flashes in a short video.
    ceiling = max(budget, math.ceil(target_duration_sec))
    durations = {s.seg.segment_id: estimate_planned_duration_sec(s.seg, profile) for s in shots}
    seconds = 0.0

    def needs_more(count):
        return count < budget or (count < ceiling and seconds + 1e-6 < target_duration_sec)

    if not topics:
        chosen = _chronological(shots, budget, mode)
        seconds = sum(durations[s.seg.segment_id] for s, _ in chosen)
        if needs_more(len(chosen)):
            used = {s.group for s, _ in chosen}
            remaining = [s for s in shots if s.group not in used]
            for pair in _chronological(remaining, ceiling - len(chosen), mode):
                chosen.append(pair)
                seconds += durations[pair[0].seg.segment_id]
                if not needs_more(len(chosen)):
                    break
            chosen.sort(key=lambda pair: pair[0].order)
    else:
        pools = []
        for beat in topics:
            pool = []
            for shot in shots:
                match = _match(shot, beat)
                if match:
                    pool.append((shot, *match))
            if not pool:
                warnings.append(f"没有找到符合「{beat.label}」的镜头，已跳过。")
                continue
            if "回家" in beat.terms and not any(s.evidence("回家")[0] for s, _, _ in pool):
                warnings.append("画面未能确认是否回家，仅按可见的骑行内容编排。")
            pools.append((beat, pool))
        # A scarce subject gets a representative before a broad subject can use it.
        # Fill remaining slots fairly, with double weight for explicit preferences.
        chosen = []
        used = set()
        selected = [[] for _ in pools]
        seen = set()
        active = set(range(len(pools)))
        def turn(i):
            beat, pool = pools[i]
            weight = 2 if beat.kind == "prefer" else 1
            return len(selected[i]) / weight, len(pool), i

        while active and needs_more(len(used)):
            idx = min(active, key=turn)
            _, pool = pools[idx]
            available = [entry for entry in pool if entry[0].group not in used]
            if not available:
                active.remove(idx)
                continue
            shot, _, reason = max(available, key=lambda entry: _priority(entry[0], entry[1], mode, seen))
            if shot.seg.review_status == "KEEP":
                reason += "，优先保留已选镜头"
            selected[idx].append((shot, reason))
            used.add(shot.group)
            seen.update(shot.tags)
            seconds += durations[shot.seg.segment_id]
        for group in selected:
            # Preserve cause and effect after ranking, including across takes.
            chosen.extend(sorted(group, key=lambda pair: pair[0].order))
        # If an explicit scope exists, preferences rank its best material first
        # but may not silently narrow the whole permitted scope.
        if required and all(b.kind == "prefer" for b in topics) and needs_more(len(used)):
            rest = [s for s in shots if s.group not in used]
            for s, _ in _chronological(rest, ceiling - len(used), mode):
                reason = next(m[1] for b in required if (m := _match(s, b)))
                chosen.append((s, reason))
                seconds += durations[s.seg.segment_id]
                if not needs_more(len(chosen)):
                    break
    if not content_first and chosen and seconds + 1e-6 < target_duration_sec:
        warnings.append(f"符合条件的所选镜头预计可用 {seconds:.1f} 秒，短于目标时长。")
    return [s.seg for s, _ in chosen], {s.seg.segment_id: reason for s, reason in chosen}, warnings
