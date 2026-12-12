"""
100% Local Offline Natural-Language Intent Parser & Planner (`backend/agent/runtime.py`).

Zero cloud LLM required! Parses Chinese & English editing/culling instructions
(Section 8.4 workflows + general queries), searches segments via local hybrid
embedding/tag/transcript matching, generates safe declarative `ProjectCommandRequest`s
(and `EditPlan`s), and ONLY executes mutations when `req.auto_confirm=True`.
"""
from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Set, Tuple

from agent.command_adapter import StoreBridge, execute_project_command
from inspection_schemas import (
    AgentNaturalIntentRequest,
    EditPlan,
    GenerateEditPlanRequest,
    ProjectCommandRequest,
    SceneSegment,
    VlogMode,
)
from planning.timeline_planner import generate_edit_plan
from services.storage import load_project
from services.export_settings import ASPECTS

# ---------------- Bilingual Synonym & Quality Maps ---------------- #
_TOPIC_SYNONYMS: Dict[str, List[str]] = {
    "海边": ["海边", "海滩", "大海", "沙滩", "海岸", "海浪", "海洋", "beach", "sea", "ocean", "coast", "seaside", "shore", "wave"],
    "沙滩": ["沙滩", "海滩", "海边", "beach", "sand", "coast"],
    "大海": ["大海", "海边", "海洋", "海浪", "sea", "ocean", "beach"],
    "吃饭": ["吃饭", "美食", "餐厅", "食物", "聚餐", "用餐", "晚餐", "午餐", "早餐", "甜品", "咖啡", "探店", "点餐", "吃", "food", "eat", "eating", "dining", "meal", "restaurant", "dish", "cafe"],
    "美食": ["美食", "吃饭", "食物", "餐厅", "甜品", "咖啡", "饮品", "料理", "小吃", "探店", "food", "dish", "meal", "restaurant", "eating", "cafe"],
    "餐厅": ["餐厅", "饭店", "咖啡馆", "美食", "吃饭", "restaurant", "cafe", "dining"],
    "人物互动": ["人物互动", "互动", "人物", "合影", "聊天", "交谈", "微笑", "笑容", "朋友", "情侣", "亲子", "挥手", "社交", "人像", "谈笑", "person", "people", "portrait", "interaction", "talking", "smile", "friends", "couple", "group", "social"],
    "人物": ["人物", "人像", "人物互动", "自拍", "合影", "朋友", "微笑", "person", "people", "portrait", "human", "face"],
    "互动": ["互动", "人物互动", "聊天", "交谈", "微笑", "合影", "挥手", "朋友", "interaction", "social", "friends", "talking", "smile"],
    "日落": ["日落", "夕阳", "晚霞", "黄昏", "落日", "sunset", "golden_hour", "dusk", "evening"],
    "夕阳": ["夕阳", "日落", "晚霞", "黄昏", "sunset", "golden_hour"],
    "夜景": ["夜景", "夜晚", "霓虹", "灯光", "夜市", "星空", "night", "neon", "evening"],
    "风景": ["风景", "自然风景", "自然景物", "山林", "山景", "蓝天", "风光", "海边", "landscape", "scenery", "nature", "mountain", "view"],
    "街道": ["街道", "街景", "城市", "散步", "街头", "走路", "行走", "street", "city", "walk", "walking", "urban"],
    "口播": ["口播", "说话", "讲解", "交谈", "自拍", "对镜", "talking", "speech", "talking_head"],
    "咖啡": ["咖啡", "咖啡馆", "甜品", "下午茶", "coffee", "cafe"],
    "宠物": ["宠物", "猫", "狗", "小猫", "小狗", "动物", "pet", "cat", "dog", "animal"],
    "山林": ["山林", "山", "森林", "树林", "徒步", "爬山", "mountain", "forest", "nature", "hiking"],
    "建筑": ["建筑", "地标", "城市", "大楼", "古建", "building", "architecture", "landmark"],
    "beach": ["beach", "sea", "ocean", "coast", "海边", "海滩", "大海", "沙滩"],
    "food": ["food", "eat", "eating", "dining", "meal", "restaurant", "美食", "吃饭", "食物", "餐厅"],
    "people": ["people", "person", "portrait", "interaction", "friends", "人物", "人物互动", "人像", "合影", "交谈"],
    "sunset": ["sunset", "golden_hour", "日落", "夕阳", "晚霞"],
    "street": ["street", "city", "walk", "walking", "街道", "街景", "散步"],
}

_QUALITY_PATTERNS: Dict[str, List[str]] = {
    "blur": ["模糊", "失焦", "虚焦", "不清晰", "看不清", "糊了", "blur", "blurry", "out of focus"],
    "shaky": ["抖动", "晃动", "手抖", "太抖", "不稳", "晃", "shaky", "shake", "jitter"],
    "overexposed": ["过曝", "太亮", "曝光过度", "发白", "overexposed", "blown out"],
    "underexposed": ["欠曝", "太暗", "过暗", "黑乎乎", "曝光不足", "underexposed", "too dark"],
    "noisy_audio": ["杂音", "风噪", "噪音", "太吵", "音频差", "noisy", "wind noise"],
}

_CN_NUMS: Dict[str, int] = {
    "一": 1,
    "二": 2,
    "两": 2,
    "俩": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "十": 10,
    "十一": 11,
    "十二": 12,
    "十五": 15,
    "二十": 20,
}

_CLAUSE_SPLIT_RE = re.compile(r"[，,；;。]+|\b(?:and\s+put|but|while)\b|(?:\s*(?:但是|不过|其中|同时|并且)\s*)")
_TOPIC_SPLIT_RE = re.compile(r"[、/\\&]+|\s*(?:以及|还有|或者|和|与|及)\s*|\s+(?:and|or)\s+", re.IGNORECASE)


def _parse_cn_or_int(text: str) -> Optional[int]:
    m = re.search(r"(\d+)", text)
    if m:
        return max(1, min(50, int(m.group(1))))
    for k in sorted(_CN_NUMS.keys(), key=len, reverse=True):
        if k in text:
            return _CN_NUMS[k]
    return None


def _infer_vlog_mode(text: str, fallback: VlogMode) -> VlogMode:
    low = text.lower()
    if any(k in low for k in ("旅行", "旅游", "出游", "海岛", "旅拍", "travel", "trip", "vacation")):
        return "travel"
    if any(k in low for k in ("日常", "生活", "daily", "life")):
        return "daily"
    if any(k in low for k in ("散步", "逛街", "街拍", "citywalk", "walk", "stroll")):
        return "walk"
    if any(k in low for k in ("口播", "讲解", "访谈", "演讲", "talking", "talking_head")):
        return "talking_head"
    if any(k in low for k in ("美食", "探店", "吃播", "餐厅", "food", "tasting")):
        return "food"
    if any(k in low for k in ("混剪", "综合", "mixed")):
        return "mixed"
    return fallback


_QUOTED = re.compile(r"""[‘“「『"']([^’”」』"']+)[’”」』"']""")

# Share one grammar for recognising a cut, reading its length and removing the
# controls from the visual brief. A following Chinese character is not a boundary.
_NUM = r"(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]{1,8})"
_SEC = r"(?:秒钟?|(?:seconds?|secs?|s)(?![a-z]))"
_DURATION = re.compile(
    r"(?:(?:目标|成片|视频|总)?时长(?:控制在|设为|为|是|在|[:：])?\s*)?"
    r"(?:(?:控制在|不(?:要)?超过|最多)\s*)?(?:(?:大约|大概|约为|约)\s*)?"
    rf"(?:(?P<minutes>{_NUM}|半)\s*(?:分钟|分(?!镜|屏|辨率|割|组|析|类|之)|(?:minutes?|min)(?![a-z]))"
    rf"(?:\s*(?:(?P<half>半)钟?|(?P<extra>{_NUM})\s*{_SEC}|(?P<short>\d{{1,2}})(?=\s|$|[，,。])))?"
    rf"|(?P<seconds>{_NUM})\s*{_SEC})(?:以内|内(?!容)|左右)?",
    re.I,
)
_KEEP_ONLY = re.compile(
    r"(?:只|仅)(?:用|使用|选|选择)(?:已经?|标记为)?(?:保留|精选|keep)|仅已保留|"
    r"仅保留(?=镜头|片段|素材|的|，|,|$)|only keep", re.I,
)


def _duration_number(number: str) -> float:
    if number == "半":
        return 0.5
    if number[0].isdigit():
        return float(number)
    total = current = 0
    for char in number:
        if char in "十百":
            total += (current or 1) * (10 if char == "十" else 100)
            current = 0
        else:
            current = current * 10 + _CN_NUMS.get(char, 0)
    return float(total + current)


def _duration_seconds(match: re.Match) -> float:
    minutes = _duration_number(match["minutes"] or "0")
    seconds = 30 if match["half"] else _duration_number(
        match["seconds"] or match["extra"] or match["short"] or "0"
    )
    return minutes * 60 + seconds


def _parse_target_duration_sec(text: str, default: float = 60.0) -> float:
    match = _DURATION.search(_QUOTED.sub(" ", text))
    return max(10.0, min(1800.0, _duration_seconds(match))) if match else default


def _story_options(instruction: str) -> dict:
    """Separate edit controls from what should actually be visible or audible."""
    lines = []
    def protect(match):
        lines.append(match[0])
        return f"\x00{len(lines)-1}\x00"
    instruction = _QUOTED.sub(protect, instruction)
    explicit = re.search(r"(?<![\d.:：])(" + "|".join(map(re.escape,ASPECTS)) + r")(?![\d:：])",
                         instruction.replace("：",":"))
    aspect = (explicit[1] if explicit else "1:1" if "正方形" in instruction else
              "9:16" if re.search(r"竖(?:屏|版|向)|9[:：]16", instruction) else
              "16:9" if re.search(r"横(?:屏|版|向)|16[:：]9", instruction) else "auto")
    refine = bool(re.search(r"精定位|精选瞬间|捕捉瞬间|短事件", instruction))
    story = bool(re.search(r"故事|导剪|主题|分镜", instruction))
    instruction = _DURATION.sub("", instruction)
    # “只用已保留的海边镜头” constrains both the review status and the scene.
    # Keep the visual operator so e.g. “优先日落” cannot add an inland shot.
    def review_scope(match):
        rest = instruction[match.end():].lstrip("的 ")
        return "只用" if rest and not re.match(r"镜头|片段|素材|生成|制作|粗剪|[，,。；;]", rest) else ""

    instruction = _KEEP_ONLY.sub(review_scope, instruction)
    brief = re.sub(
        r"包含待定|加上待定|含待定|include maybe|"
        r"按内容(?:决定|定长)?|以内容为主|不限时|不限制时长|自动配乐|挑选音乐|仅保留原声|不要配乐|只留原声|保留原调色|"
        r"(?:不要|不加|关闭|加上|添加|自动生成|自动)(?:中文)?字幕|自动识别对白|"
        r"精定位|精选瞬间|捕捉瞬间|短事件|故事(?:模式)?|导剪|主题|分镜|剪辑方案|自动剪辑?|"
        r"初剪|粗剪|rough cut|edit plan|auto (?:rough|cut)|硬切|无转场|cut only|rhythmic|"
        r"横(?:屏|版|向)|竖(?:屏|版|向)|(?:16[:：]9|9[:：]16)|"
        r"请帮我|帮我|请给我|给我|生成|做成|制作|剪成|剪辑|[做剪](?=一[段个支条版]|[横竖，,的]|$)|"
        r"一(?:段|个|支|条|版)|(?:日常|旅行|生活|混剪)?\s*vlog|成片|时间线",
        "", instruction, flags=re.I,
    ).strip(" \t，,。:：；;、的")
    if re.fullmatch(r"(?:做|请|日常|旅[游行]|生活|混剪|综合|美食|口播|散步|节奏|风格|模式|镜头|片段|素材|的|[\s，,])*", brief):
        brief = ""
    if re.fullmatch(r"(?:make|create|generate|please|an?|daily|travel|mixed|second[s]?|[\s,.-]|\d)+", brief, re.I):
        brief = ""
    brief = re.sub(r"\x00(\d+)\x00", lambda m: lines[int(m[1])] if int(m[1]) < len(lines) else m[0], brief)
    return dict(story_mode=bool(brief or story or refine or aspect != "auto"),
                story_brief=brief, target_aspect=aspect, refine_moments=refine)


def _detect_status_in_clause(clause: str) -> Optional[str]:
    low = clause.lower()
    if any(k in low for k in ("待定", "备选", "maybe", "later", "unsure")):
        return "MAYBE"
    if any(k in low for k in ("排除", "剔除", "弃用", "丢掉", "不要", "删掉", "删除", "reject", "discard", "exclude")):
        return "REJECT"
    if any(k in low for k in ("未审阅", "重置状态", "取消标记", "unreviewed")):
        return "UNREVIEWED"
    if any(k in low for k in ("保留", "挑出来", "挑出", "选出来", "选出", "精选", "留下来", "留下", "标为keep", "keep", "pick", "select")):
        return "KEEP"
    return None


def _detect_quality_filters(clause: str) -> List[str]:
    low = clause.lower()
    found: List[str] = []
    for kind, kws in _QUALITY_PATTERNS.items():
        if any(k in low for k in kws):
            found.append(kind)
    return found


def _segment_matches_quality_kind(seg: SceneSegment, kind: str) -> bool:
    q = seg.quality
    issues = set(q.issues or []) if q else set()
    if kind == "blur":
        return "blur" in issues or (q is not None and float(q.blur_score) < 55.0)
    if kind == "shaky":
        return "shaky" in issues or (q is not None and float(q.stability_score) < 55.0)
    if kind == "overexposed":
        return "overexposed" in issues or (q is not None and float(q.overexposed_ratio) >= 0.12)
    if kind == "underexposed":
        return "underexposed" in issues or (q is not None and float(q.underexposed_ratio) >= 0.18)
    if kind == "noisy_audio":
        return "noisy_audio" in issues or (q is not None and float(q.audio_snr_db) < 10.0)
    return False


def _segment_matches_any_quality(seg: SceneSegment, kinds: List[str]) -> List[str]:
    return [k for k in kinds if _segment_matches_quality_kind(seg, k)]


def _expand_topic_terms(topic: str) -> List[str]:
    t = topic.strip()
    if not t:
        return []
    low = t.lower()
    terms: List[str] = [low]
    for key, syns in _TOPIC_SYNONYMS.items():
        if key == low or (len(key) >= 2 and (key in low or low in key)):
            for s in syns:
                sl = s.lower()
                if sl not in terms:
                    terms.append(sl)
    # Add 2-char CJK chunks for compound Chinese phrases
    if len(low) >= 4 and re.fullmatch(r"[\u4e00-\u9fff]+", low):
        for i in range(len(low) - 1):
            bg = low[i : i + 2]
            if bg not in terms:
                terms.append(bg)
    return terms


def _search_topic_segments(
    proj,
    segments: List[SceneSegment],
    transcripts: List[Any],
    topic: str,
    exclude_rejected: bool = True,
) -> Dict[str, Tuple[float, str]]:
    """
    Search segments for a single semantic topic, combining:
      1. Lazy `vision.embedding_index.search_segments_hybrid` (transcript + tags + CLIP embeddings)
      2. Rich bilingual synonym & metadata lexical matching
    Returns `{segment_id: (relevance_score, reason)}`.
    """
    results: Dict[str, Tuple[float, str]] = {}
    pool = [s for s in segments if (not exclude_rejected or s.review_status != "REJECT")]
    if not pool or not topic.strip():
        return results

    # 1. Try hybrid embedding/tag/transcript search lazily
    try:
        from vision.embedding_index import search_segments_hybrid

        allowed = ["UNREVIEWED", "KEEP", "MAYBE"] if exclude_rejected else None
        hyb = search_segments_hybrid(
            project=proj,
            segments=pool,
            transcripts=transcripts,
            query=topic,
            top_k=max(32, len(pool)),
            review_status=allowed,
        )
        for hit in hyb.get("hits") or []:
            sid = str(hit.get("segment_id") or "")
            sc = float(hit.get("score") or 0.0)
            reason = str(hit.get("reason") or f"混合搜索命中「{topic}」")
            if sid and sc >= 0.30:
                results[sid] = (sc, reason)
    except Exception:
        pass

    # 2. Bilingual synonym & structured metadata match (works even without CLIP index)
    from vision.embedding_index import query_concepts, supports_concepts
    concepts = query_concepts(topic)
    terms = _expand_topic_terms(topic)
    for seg in pool:
        fields: List[Tuple[str, str, float]] = [
            ("场景", (seg.scene_type or "").lower(), 0.90),
            ("主体", " ".join(seg.subjects or []).lower(), 0.88),
            ("动作", " ".join(seg.actions or []).lower(), 0.86),
            ("标签", " ".join(seg.tags or []).lower(), 0.85),
            ("摘要", (seg.summary or "").lower(), 0.80),
            ("台词", (seg.transcript_snippet or "").lower(), 0.84),
            ("文件名", (seg.asset_name or "").lower(), 0.72),
        ]
        best_sc = 0.0
        best_reason = ""
        if concepts and not supports_concepts(concepts, " ".join(field[1] for field in fields)):
            continue
        for field_label, haystack, weight in fields:
            if not haystack:
                continue
            for idx, term in enumerate(terms):
                if len(term) < 1:
                    continue
                if term in haystack:
                    # Direct term gets higher weight than expanded synonym
                    decay = 1.0 if idx == 0 else 0.90
                    cand = round(weight * decay, 4)
                    if cand > best_sc:
                        best_sc = cand
                        best_reason = f"{field_label}命中「{topic}」({term})"
                    break

        # Special semantic heuristics for speech / talking_head
        if topic in ("口播", "说话", "人声", "talking", "speech") and seg.has_speech:
            if 0.88 > best_sc:
                best_sc = 0.88
                best_reason = "包含清晰口播语音"

        if best_sc > 0.0:
            prev = results.get(seg.segment_id)
            if prev is None or best_sc > prev[0]:
                results[seg.segment_id] = (best_sc, best_reason)

    return results


def _clean_topics_from_clause(clause: str) -> List[str]:
    """Extract clean semantic topic phrases from a selection clause."""
    s = clause.strip()
    # Remove date / time qualifiers
    s = re.sub(r"(?:今天|今日|昨天|昨日|刚才|刚刚|最近|本次|这次|当天)(?:拍的|拍摄的|录的|的)?", "", s)
    s = re.sub(r"\b(?:today'?s?|yesterday'?s?|recent)\b", "", s, flags=re.IGNORECASE)
    # Remove count / superlative expressions
    s = re.sub(r"(?:最好的|最棒的|评分最高的|高分的|高光的|前|top\s*)\s*[\d一二两俩三四五六七八九十]+\s*(?:个|条|段|张)?", "", s, flags=re.IGNORECASE)
    s = re.sub(r"(?:最好|最棒|最佳|高光|高分)", "", s)
    # Remove quality terms so they don't pollute topic list
    for kws in _QUALITY_PATTERNS.values():
        for kw in sorted(kws, key=len, reverse=True):
            s = re.sub(re.escape(kw), "", s, flags=re.IGNORECASE)
    # Remove Chinese & English boilerplate verbs/nouns
    boilerplate = [
        "请帮我", "帮我", "麻烦", "请把", "把", "将", "所有", "全部", "那些", "这些", "里面",
        "放到精选素材包前面", "放到精选素材包最前面", "放进精选素材包前面", "放到素材包前面",
        "精选素材包", "素材包", "最前面", "前面", "置顶",
        "挑出来", "选出来", "找出来", "筛选出来", "筛出来", "标为", "标记为", "设置为", "设为",
        "放到", "放进", "移到", "加入", "归入", "放", "先", "都", "全",
        "保留", "精选", "待定", "备选", "排除", "剔除", "删掉", "删除", "未审阅",
        "的镜头", "镜头", "片段", "素材", "画面", "视频", "照片",
        "查找", "搜索", "找一下", "看看", "有哪些", "列出", "找出", "寻找",
        "please", "help me", "find", "search", "pick", "select", "put", "mark", "move",
        "shots", "shot", "clips", "clip", "segments", "segment", "footage", "videos", "video",
        "ones", "at the front", "to the front", "in selection", "into maybe", "as keep", "as maybe", "as reject",
        "keep", "maybe", "reject", "the", "all", "from", "of", "in", "to", "a", "an",
    ]
    for bp in sorted(boilerplate, key=len, reverse=True):
        if re.fullmatch(r"[a-zA-Z\s]+", bp):
            s = re.sub(r"\b" + re.escape(bp) + r"\b", " ", s, flags=re.IGNORECASE)
        else:
            s = s.replace(bp, " ")

    # Split topics
    raw_parts = _TOPIC_SPLIT_RE.split(s)
    topics: List[str] = []
    seen: Set[str] = set()
    for p in raw_parts:
        tok = re.sub(r"^[\s的了着过中里上下前后.,!?;:'\"“”‘’]+|[\s的了着过.,!?;:'\"“”‘’]+$", "", p).strip()
        if not tok or len(tok) > 24:
            continue
        # Remove leading/trailing single particle "的"
        tok = tok.strip("的 ")
        if tok and tok not in seen:
            seen.add(tok)
            topics.append(tok)
    return topics


def _apply_date_filter_if_requested(
    instruction: str,
    segments: List[SceneSegment],
) -> Tuple[List[SceneSegment], Optional[str]]:
    """
    If instruction mentions '今天/today', prefer segments captured today;
    if no footage in the project has today's timestamp, gracefully fall back to
    all segments with an explicit note rather than silently returning zero hits.
    """
    low = instruction.lower()
    wants_today = any(k in low for k in ("今天", "今日", "today"))
    if not wants_today:
        return segments, None

    today_str = datetime.now().strftime("%Y-%m-%d")
    today_segs = [s for s in segments if (s.capture_time or "").startswith(today_str)]
    if today_segs:
        return today_segs, f"已按「今天 ({today_str})」筛选出 {len(today_segs)} 个拍摄镜头。"

    # Graceful fallback for pre-recorded footage projects
    dates = sorted({(s.capture_time or "")[:10] for s in segments if len(s.capture_time or "") >= 10})
    if dates:
        return segments, f"工程中未检测到今天 ({today_str}) 拍摄的时间戳（现有素材日期：{', '.join(dates[-3:])}），已自动在全部工程素材中检索。"
    return segments, None


def _summarize_segment_hit(seg: SceneSegment, reason: str = "", target_status: Optional[str] = None) -> Dict[str, Any]:
    return {
        "segment_id": seg.segment_id,
        "asset_id": seg.asset_id,
        "asset_name": seg.asset_name,
        "source_start": round(float(seg.source_start), 2),
        "source_end": round(float(seg.source_end), 2),
        "scene_type": seg.scene_type,
        "tags": list(seg.tags[:6]),
        "summary": (seg.summary or "")[:100],
        "score": round(float(seg.score.overall if seg.score else 0.0), 1),
        "review_status": seg.review_status,
        "is_favorite": bool(seg.is_favorite),
        "quality_issues": list(seg.quality.issues) if seg.quality else [],
        "blur_score": round(float(seg.quality.blur_score if seg.quality else 75.0), 1),
        "keyframe_url": seg.keyframe_urls[0] if seg.keyframe_urls else "",
        "reason": reason,
        "match_reason": reason,
        "proposed_status": target_status,
    }


def _finalize_intent_response(
    project_id: str,
    proj_rev: int,
    intent_kind: str,
    req: AgentNaturalIntentRequest,
    matched_segments: List[Dict[str, Any]],
    proposed_commands: List[ProjectCommandRequest],
    explanation: str,
    warnings: List[str],
    edit_plan: Optional[EditPlan] = None,
) -> Dict[str, Any]:
    """
    Either preview (dry_run) or execute proposed commands depending on `req.auto_confirm`.
    Never mutates state unless `req.auto_confirm=True`.
    """
    execution_results: List[Dict[str, Any]] = []
    preview_summaries: List[str] = []
    executed = False
    final_rev = proj_rev

    if proposed_commands:
        if req.auto_confirm:
            cur_expected = req.expected_revision
            for cmd in proposed_commands:
                run_cmd = cmd.model_copy(
                    update={
                        "projectId": project_id,
                        "expectedRevision": cur_expected,
                        "dry_run": False,
                    }
                )
                res = execute_project_command(project_id, run_cmd)
                execution_results.append(res.model_dump())
                preview_summaries.append(res.impactSummary)
                final_rev = res.newRevision
                # Chain revision across multi-command batches so step 2 sees step 1's new revision
                cur_expected = res.newRevision
            executed = True
        else:
            # Non-mutating dry_run preview for every proposed command
            for cmd in proposed_commands:
                dry_cmd = cmd.model_copy(
                    update={
                        "projectId": project_id,
                        "expectedRevision": req.expected_revision,
                        "dry_run": True,
                    }
                )
                try:
                    dry_res = execute_project_command(project_id, dry_cmd)
                    preview_summaries.append(dry_res.impactSummary.replace("[预演 dry_run] ", ""))
                except Exception as exc:
                    warnings.append(f"预演校验提示：{exc}")

    impact_summary = (
        "；".join(preview_summaries)
        if preview_summaries
        else (explanation if not proposed_commands else "已生成待确认命令方案。")
    )

    return {
        "ok": True,
        "project_id": project_id,
        "intent": intent_kind,
        "instruction": req.instruction,
        "executed": executed,
        "auto_confirm": bool(req.auto_confirm),
        "requires_confirmation": (len(proposed_commands) > 0 and not executed),
        "project_revision": final_rev,
        "matched_segments": matched_segments,
        "proposed_commands": [c.model_dump() for c in proposed_commands],
        "execution_results": execution_results,
        "edit_plan": edit_plan.model_dump() if edit_plan is not None else None,
        "explanation": explanation,
        "impact_summary": impact_summary,
        "warnings": warnings,
    }


def handle_natural_intent(
    project_id: str,
    req: AgentNaturalIntentRequest,
) -> Dict[str, Any]:
    """
    Parse and plan a Chinese/English natural-language instruction completely offline.
    Only executes mutations if `req.auto_confirm=True`; otherwise returns a safe
    confirmation proposal (`executed=False`) with matched segments & proposed commands.
    """
    instruction = (req.instruction or "").strip()
    if not instruction:
        raise ValueError("instruction 不能为空")

    proj = load_project(project_id)
    proj_rev = int(getattr(proj, "revision", 0) or 0)
    bridge = StoreBridge(project_id)
    segments = bridge.list_segments()
    transcripts = bridge.list_transcripts()
    # A quoted subtitle is data, even when it contains an edit verb or a duration.
    controls = _QUOTED.sub(" ", instruction)
    low = controls.lower()
    warnings: List[str] = []

    # ---------------- Intent 1: UNDO ---------------- #
    if any(k in low for k in ("撤销", "撤回", "回退上一步", "恢复上一步", "undo", "revert last")):
        last_cmd = bridge.get_last_undoable_command()
        if last_cmd is None:
            return _finalize_intent_response(
                project_id=project_id,
                proj_rev=proj_rev,
                intent_kind="undo",
                req=req,
                matched_segments=[],
                proposed_commands=[],
                explanation="当前工程没有可撤销的命令记录。",
                warnings=warnings,
            )
        cmd = ProjectCommandRequest(
            projectId=project_id,
            expectedRevision=req.expected_revision,
            type="UNDO",
            payload={"command_id": last_cmd["command_id"]},
            source="agent_runtime",
            dry_run=not req.auto_confirm,
        )
        explanation = (
            f"识别为撤销指令：将回滚上一条可撤销命令 {last_cmd['command_id']} "
            f"（{last_cmd.get('command_type')}：{last_cmd.get('after_summary', '')}）。"
        )
        return _finalize_intent_response(
            project_id=project_id,
            proj_rev=proj_rev,
            intent_kind="undo",
            req=req,
            matched_segments=[],
            proposed_commands=[cmd],
            explanation=explanation,
            warnings=warnings,
        )

    # ---------------- Intent 2: AUTO ROUGH-CUT PLAN ---------------- #
    is_rough_cut = any(
        k in low
        for k in ("粗剪", "初剪", "剪辑方案", "自动剪", "rough cut", "edit plan", "auto cut", "auto rough")
    ) or bool(re.search(r"(?:生成|做|剪|排).{0,20}(?:vlog|时间线|成片)|导剪", low))
    duration = _DURATION.search(controls)
    if duration and re.search(r"剪成?\s*(?:一[段个支条版])?\s*(?:[横竖][版屏])?\s*(?:16[:：]9|9[:：]16)?\s*$",
                              controls[:duration.start()]):
        is_rough_cut = True

    if is_rough_cut:
        vlog_mode = _infer_vlog_mode(controls, req.vlog_mode)
        target_sec = _parse_target_duration_sec(controls, default=60.0)
        only_keep = bool(_KEEP_ONLY.search(controls))
        include_maybe = any(k in low for k in ("包含待定", "加上待定", "含待定", "include maybe"))
        if any(k in low for k in ("硬切", "无转场", "cut only")):
            tr_style = "cut_only"
        elif any(k in low for k in ("节奏", "快剪", "rhythmic")):
            tr_style = "rhythmic"
        else:
            tr_style = "gentle_dissolve"

        flexible = bool(re.search(r"按内容|以内容为主|不限时|不限制时长", controls))
        limit = None
        if duration and re.search(r"内$|不(?:要)?超过|最多", duration[0]):
            limit = _duration_seconds(duration)
        fixed = duration is not None and (not flexible or limit is not None)
        options = _story_options(instruction)
        options["story_mode"] = True
        plan_req = GenerateEditPlanRequest(
            **options,
            duration_mode="target" if fixed else "content",
            music_id="none" if re.search(r"仅保留原声|不要配乐|只留原声", controls) else "auto",
            action_lut="保留原调色" not in controls,
            auto_subtitles=not re.search(r"(?:不要|不加|关闭)(?:中文)?字幕", controls),
            vlog_mode=vlog_mode,
            target_duration_sec=target_sec,
            include_maybe=include_maybe,
            only_reviewed_keep=only_keep,
            transition_style=tr_style,  # type: ignore[arg-type]
        )
        plan = generate_edit_plan(proj, segments, plan_req)
        # A manually trimmed shot is immutable. Never auto-apply a plan which
        # violates an explicit ceiling, even below the planner's 10 s minimum.
        over_limit = limit is not None and plan.estimated_duration_sec > limit + 0.001
        if over_limit:
            note = (f"方案预计 {plan.estimated_duration_sec:g} 秒，超过指定的 {limit:g} 秒上限。"
                    "请调整入出点或放宽时长后重新生成。")
            plan.warnings.append(note)
            plan.explanation += " " + note
        warnings.extend(plan.warnings)

        segs_by_id = {s.segment_id: s for s in segments}
        matched = [
            _summarize_segment_hit(
                segs_by_id[c.segment_id],
                reason=f"第 {c.order + 1} 镜 · {c.role} · {c.reason}",
                target_status=segs_by_id[c.segment_id].review_status,
            )
            for c in plan.clips
            if c.segment_id in segs_by_id
        ]

        proposed: List[ProjectCommandRequest] = []
        if plan.clips and not over_limit:
            proposed.append(
                ProjectCommandRequest(
                    projectId=project_id,
                    expectedRevision=req.expected_revision,
                    type="APPLY_EDIT_PLAN",
                    payload={"edit_plan": plan.model_dump(), "create_new_sequence": True},
                    source="agent_runtime",
                    dry_run=not req.auto_confirm,
                )
            )
        return _finalize_intent_response(
            project_id=project_id,
            proj_rev=proj_rev,
            intent_kind="plan_rough_cut",
            req=req,
            matched_segments=matched,
            proposed_commands=proposed,
            explanation=plan.explanation,
            warnings=warnings,
            edit_plan=plan,
        )

    # ---------------- Intent 3: DUPLICATE CLEANUP ---------------- #
    is_dedup = any(k in low for k in ("重复", "相似镜头", "duplicate", "duplicates")) and any(
        k in low
        for k in (
            "排除",
            "去掉",
            "剔除",
            "清理",
            "删",
            "不推荐",
            "非推荐",
            "待定",
            "备选",
            "reject",
            "remove",
            "clean",
            "exclude",
            "maybe",
        )
    )
    if is_dedup:
        dedup_target_status = "MAYBE" if any(k in low for k in ("待定", "备选", "maybe")) else "REJECT"
        segs_by_id = {s.segment_id: s for s in segments}
        dup_groups = bridge.list_duplicate_groups()

        # Build group map from store or segment.duplicate_group_id
        group_entries: List[Tuple[str, List[str], str]] = []
        if dup_groups:
            for g in dup_groups:
                gd = g.model_dump() if hasattr(g, "model_dump") else dict(g)
                group_entries.append(
                    (
                        str(gd.get("duplicate_group_id", "")),
                        list(gd.get("segment_ids") or []),
                        str(gd.get("recommended_keep_segment", "")),
                    )
                )
        else:
            by_gid: Dict[str, List[SceneSegment]] = {}
            for s in segments:
                if s.duplicate_group_id:
                    by_gid.setdefault(s.duplicate_group_id, []).append(s)
            for gid, members in by_gid.items():
                if len(members) < 2:
                    continue
                rec = next((m.segment_id for m in members if m.is_duplicate_recommended), "")
                if not rec:
                    rec = max(members, key=lambda m: float(m.score.overall if m.score else 0.0)).segment_id
                group_entries.append((gid, [m.segment_id for m in members], rec))

        to_mark: List[SceneSegment] = []
        protected_keep = 0
        already_target = 0
        seen_rej: Set[str] = set()

        for gid, member_ids, rec_id in group_entries:
            members = [segs_by_id[mid] for mid in member_ids if mid in segs_by_id]
            if len(members) < 2:
                continue
            if not rec_id:
                rec_id = max(
                    members,
                    key=lambda m: (1 if m.is_duplicate_recommended else 0, float(m.score.overall if m.score else 0.0)),
                ).segment_id
            for m in members:
                if m.segment_id == rec_id or m.is_duplicate_recommended:
                    continue
                if m.review_status == "KEEP":
                    # Hard safety rule: NEVER touch user KEEP during duplicate cleanup!
                    protected_keep += 1
                    continue
                if m.review_status == dedup_target_status:
                    already_target += 1
                    continue
                if m.segment_id not in seen_rej:
                    seen_rej.add(m.segment_id)
                    to_mark.append(m)

        if protected_keep > 0:
            warnings.append(f"已自动保护 {protected_keep} 个用户手动标记为 KEEP 的镜头，不会更改其状态。")

        matched = [
            _summarize_segment_hit(
                s,
                reason=f"重复组 {s.duplicate_group_id or ''} 非推荐镜头",
                target_status=dedup_target_status,
            )
            for s in to_mark
        ]
        proposed = []
        if to_mark:
            proposed.append(
                ProjectCommandRequest(
                    projectId=project_id,
                    expectedRevision=req.expected_revision,
                    type="SET_SEGMENT_STATUS",
                    payload={
                        "segment_ids": [s.segment_id for s in to_mark],
                        "review_status": dedup_target_status,
                        "note": f"AI 去重：将重复镜头组内非推荐镜头标记为 {dedup_target_status}",
                    },
                    source="agent_runtime",
                    dry_run=not req.auto_confirm,
                )
            )
            explanation = (
                f"共扫描 {len(group_entries)} 个重复镜头组，识别出 {len(to_mark)} 个非推荐重复镜头建议标记为 {dedup_target_status}"
                + (f"（已保护 {protected_keep} 个用户 KEEP 镜头）" if protected_keep else "")
                + "。"
            )
        else:
            explanation = (
                f"共扫描 {len(group_entries)} 个重复镜头组，没有新的非推荐重复镜头需要调整"
                + (
                    f"（已有 {already_target} 个处于 {dedup_target_status}，保护了 {protected_keep} 个用户 KEEP）"
                    if (already_target or protected_keep)
                    else ""
                )
                + "。"
            )

        return _finalize_intent_response(
            project_id=project_id,
            proj_rev=proj_rev,
            intent_kind="dedup_maybe" if dedup_target_status == "MAYBE" else "dedup_reject",
            req=req,
            matched_segments=matched,
            proposed_commands=proposed,
            explanation=explanation,
            warnings=warnings,
        )

    # ---------------- Intent 4: TOP-N TO FRONT OF SELECTION PACKAGE ---------------- #
    is_front_selection = any(
        k in low for k in ("精选素材包", "素材包前面", "精选包前面", "放到前面", "放前面", "排到前面", "排在前面", "置顶", "front of selection", "top of selection")
    )
    if is_front_selection:
        top_n = _parse_cn_or_int(instruction) or 3
        topics = _clean_topics_from_clause(instruction)
        pool, date_note = _apply_date_filter_if_requested(instruction, segments)
        if date_note:
            warnings.append(date_note)

        scored_candidates: List[Tuple[float, SceneSegment, str]] = []
        if topics:
            merged_hits: Dict[str, Tuple[float, List[str]]] = {}
            for tp in topics:
                hits = _search_topic_segments(proj, pool, transcripts, tp, exclude_rejected=True)
                for sid, (rel, reason) in hits.items():
                    prev = merged_hits.get(sid)
                    if prev is None:
                        merged_hits[sid] = (rel, [reason])
                    else:
                        merged_hits[sid] = (max(prev[0], rel), prev[1] + [reason])
            segs_by_id = {s.segment_id: s for s in pool}
            for sid, (rel, reasons) in merged_hits.items():
                seg = segs_by_id[sid]
                rank_val = (
                    float(seg.score.overall if seg.score else 0.0)
                    + (12.0 if seg.is_favorite else 0.0)
                    + (6.0 if seg.review_status == "KEEP" else 0.0)
                    + rel * 20.0
                )
                scored_candidates.append((rank_val, seg, "；".join(reasons[:2])))
        else:
            for seg in pool:
                if seg.review_status == "REJECT":
                    continue
                rank_val = (
                    float(seg.score.overall if seg.score else 0.0)
                    + (12.0 if seg.is_favorite else 0.0)
                    + (6.0 if seg.review_status == "KEEP" else 0.0)
                )
                scored_candidates.append((rank_val, seg, f"高光综合分 {seg.score.overall:.1f}"))

        scored_candidates.sort(key=lambda item: (-item[0], item[1].source_start_us))
        picked = scored_candidates[:top_n]

        matched = [
            _summarize_segment_hit(seg, reason=f"Top {i + 1} · {rsn}", target_status="KEEP")
            for i, (_val, seg, rsn) in enumerate(picked)
        ]
        proposed = []
        topic_desc = "、".join(topics) if topics else "全部高光"
        if picked:
            proposed.append(
                ProjectCommandRequest(
                    projectId=project_id,
                    expectedRevision=req.expected_revision,
                    type="CREATE_SELECTION",
                    payload={
                        "segment_ids": [seg.segment_id for _v, seg, _r in picked],
                        "order_mode": "custom",
                        "promote_to_keep": True,
                    },
                    source="agent_runtime",
                    dry_run=not req.auto_confirm,
                )
            )
            explanation = (
                f"在「{topic_desc}」相关镜头中按综合高光分与收藏偏好选出最佳前 {len(picked)} 个镜头，"
                f"建议置顶到精选素材包最前面并确保状态为 KEEP。"
            )
        else:
            explanation = f"未找到与「{topic_desc}」匹配的非排除镜头，无法更新精选素材包排序。"

        return _finalize_intent_response(
            project_id=project_id,
            proj_rev=proj_rev,
            intent_kind="promote_top_to_selection",
            req=req,
            matched_segments=matched,
            proposed_commands=proposed,
            explanation=explanation,
            warnings=warnings,
        )

    # ---------------- Intent 5: MULTI-CLAUSE TOPIC PICKING + QUALITY ROUTING ---------------- #
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(instruction) if c.strip()]
    if not clauses:
        clauses = [instruction]

    pool, date_note = _apply_date_filter_if_requested(instruction, segments)
    if date_note:
        warnings.append(date_note)

    primary_clause = clauses[0]
    secondary_clauses = clauses[1:]

    primary_status = _detect_status_in_clause(primary_clause)
    primary_quality = _detect_quality_filters(primary_clause)
    primary_topics = _clean_topics_from_clause(primary_clause)

    # Inspect secondary clauses for quality routing (e.g. "模糊的先放到待定")
    secondary_quality_rules: List[Tuple[List[str], str, str]] = []  # (kinds, target_status, raw_clause)
    for sc in secondary_clauses:
        q_kinds = _detect_quality_filters(sc)
        st = _detect_status_in_clause(sc)
        if q_kinds and st:
            secondary_quality_rules.append((q_kinds, st, sc))
        elif q_kinds and not st:
            secondary_quality_rules.append((q_kinds, "MAYBE", sc))
        else:
            # Extra topic clauses without quality override
            extra_topics = _clean_topics_from_clause(sc)
            for et in extra_topics:
                if et not in primary_topics:
                    primary_topics.append(et)
            if primary_status is None and st is not None:
                primary_status = st

    # Check if this is a pure read-only search query (no mutation intent)
    is_read_only_search = (
        primary_status is None
        and not secondary_quality_rules
        and any(k in low for k in ("查找", "搜索", "找一下", "有哪些", "看看", "列出", "search", "find", "show", "list"))
    )

    if primary_status is None and not is_read_only_search:
        # Default action for imperative pick phrasing with secondary routing
        if secondary_quality_rules:
            primary_status = "KEEP"
        elif primary_quality:
            primary_status = "MAYBE"

    segs_by_id = {s.segment_id: s for s in pool}
    matched_map: Dict[str, Tuple[float, List[str]]] = {}  # segment_id -> (best_rel, reasons)

    if primary_topics:
        for tp in primary_topics:
            hits = _search_topic_segments(
                proj,
                pool,
                transcripts,
                tp,
                exclude_rejected=(primary_status != "UNREVIEWED"),
            )
            for sid, (rel, rsn) in hits.items():
                prev = matched_map.get(sid)
                if prev is None:
                    matched_map[sid] = (rel, [rsn])
                else:
                    matched_map[sid] = (max(prev[0], rel), prev[1] + [rsn])
    elif primary_quality:
        # Quality-only selection (e.g. "把模糊的镜头放到待定")
        for seg in pool:
            hit_q = _segment_matches_any_quality(seg, primary_quality)
            if hit_q:
                matched_map[seg.segment_id] = (0.95, [f"质量问题命中({','.join(hit_q)})"])
    elif secondary_quality_rules:
        # Fallback if only secondary quality clause was meaningful
        all_q = [k for kinds, _, _ in secondary_quality_rules for k in kinds]
        for seg in pool:
            hit_q = _segment_matches_any_quality(seg, all_q)
            if hit_q:
                matched_map[seg.segment_id] = (0.95, [f"质量问题命中({','.join(hit_q)})"])

    # Sort matched segments by relevance then highlight score
    ordered_hits = sorted(
        matched_map.items(),
        key=lambda kv: (
            -kv[1][0],
            -float(segs_by_id[kv[0]].score.overall if segs_by_id[kv[0]].score else 0.0),
            segs_by_id[kv[0]].source_start_us,
        ),
    )

    if is_read_only_search:
        matched_out = [
            _summarize_segment_hit(segs_by_id[sid], reason="；".join(rsns[:3]), target_status=None)
            for sid, (_rel, rsns) in ordered_hits
        ]
        topic_desc = "、".join(primary_topics) if primary_topics else instruction
        explanation = f"检索「{topic_desc}」共命中 {len(matched_out)} 个镜头（只读查询，未生成修改命令）。"
        return _finalize_intent_response(
            project_id=project_id,
            proj_rev=proj_rev,
            intent_kind="search_segments",
            req=req,
            matched_segments=matched_out,
            proposed_commands=[],
            explanation=explanation,
            warnings=warnings,
        )

    # Partition matched segments between clean primary status and secondary quality-routed buckets
    routed_buckets: Dict[str, List[Tuple[SceneSegment, str]]] = {}
    clean_bucket: List[Tuple[SceneSegment, str]] = []

    for sid, (_rel, rsns) in ordered_hits:
        seg = segs_by_id[sid]
        base_rsn = "；".join(rsns[:3])
        routed = False
        for q_kinds, q_status, _raw_c in secondary_quality_rules:
            hit_q = _segment_matches_any_quality(seg, q_kinds)
            if hit_q:
                routed_buckets.setdefault(q_status, []).append(
                    (seg, f"{base_rsn}；质量检测({','.join(hit_q)})→{q_status}")
                )
                routed = True
                break
        if not routed:
            clean_bucket.append((seg, base_rsn))

    proposed_commands: List[ProjectCommandRequest] = []
    matched_out: List[Dict[str, Any]] = []
    topic_label = "、".join(primary_topics) if primary_topics else (",".join(primary_quality) or "匹配条件")

    if clean_bucket and primary_status is not None:
        clean_ids = [seg.segment_id for seg, _ in clean_bucket]
        proposed_commands.append(
            ProjectCommandRequest(
                projectId=project_id,
                expectedRevision=req.expected_revision,
                type="SET_SEGMENT_STATUS",
                payload={
                    "segment_ids": clean_ids,
                    "review_status": primary_status,
                    "note": f"AI 语义筛选命中「{topic_label}」",
                },
                source="agent_runtime",
                dry_run=not req.auto_confirm,
            )
        )
        for seg, rsn in clean_bucket:
            matched_out.append(_summarize_segment_hit(seg, reason=rsn, target_status=primary_status))

    for q_status, items in routed_buckets.items():
        if not items:
            continue
        q_ids = [seg.segment_id for seg, _ in items]
        proposed_commands.append(
            ProjectCommandRequest(
                projectId=project_id,
                expectedRevision=req.expected_revision,
                type="SET_SEGMENT_STATUS",
                payload={
                    "segment_ids": q_ids,
                    "review_status": q_status,
                    "note": f"AI 筛选命中「{topic_label}」但触发质量分流→{q_status}",
                },
                source="agent_runtime",
                dry_run=not req.auto_confirm,
            )
        )
        for seg, rsn in items:
            matched_out.append(_summarize_segment_hit(seg, reason=rsn, target_status=q_status))

    if proposed_commands:
        summary_bits: List[str] = []
        if clean_bucket and primary_status:
            summary_bits.append(f"{len(clean_bucket)} 个清晰/正常匹配镜头建议标为 {primary_status}")
        for q_status, items in routed_buckets.items():
            summary_bits.append(f"{len(items)} 个存在质量问题（如模糊/抖动）的镜头分流至 {q_status}")
        explanation = (
            f"已解析主题「{topic_label}」，共命中 {len(matched_out)} 个镜头："
            + "，".join(summary_bits)
            + f"（共生成 {len(proposed_commands)} 条待确认 ProjectCommand）。"
        )
    else:
        explanation = f"已解析主题「{topic_label}」，但当前工程中没有匹配的镜头片段（可先执行 AI 看片分析或换用更宽泛关键词）。"

    return _finalize_intent_response(
        project_id=project_id,
        proj_rev=proj_rev,
        intent_kind="pick_and_route_segments",
        req=req,
        matched_segments=matched_out,
        proposed_commands=proposed_commands,
        explanation=explanation,
        warnings=warnings,
    )
