"""
SVIP Wave-2 Offline Smart Rough-Cut & Chapter Intelligence Engine (100% Local, Zero API Key):
  1. Smart NG / Retake Detector:
     Analyzes consecutive transcript segments to flag:
       - False-start retakes ("今天我们去... 呃..." followed by "今天我们去海边看日落")
       - Duplicate takes (speaker repeated the same sentence multiple times -> keeps last clean take)
       - Aborted stumbles / pure filler bursts
  2. Auto Bilibili / YouTube Chapters & Title/Tag Generator:
     Segments Vlog timeline into natural chapters using clip boundaries, narrative cues,
     and semantic shifts; generates ready-to-paste timestamp descriptions + markers + title ideas.
"""
import re
from collections import Counter
from difflib import SequenceMatcher
from typing import Dict, List, Tuple

from models import ProjectState
from services.storage import map_subtitles_to_timeline, recompute_v1_timeline

_PUNCT_RE = re.compile(r"[\s，,。\.！？!\?、；;：:\-\"'“”‘’（）\(\)《》【】\[\]…~]+")
_FILLER_ONLY_RE = re.compile(r"^(?:嗯+|啊+|呃+|额+|哦+|那个+|就是|然后|这个|唉+|哈+)+$")
_FILLER_INLINE_RE = re.compile(r"(?:^|[\s，,。！？])(嗯+|啊+|呃+|额+|那个+|就是说|然后呢|就是那个)(?=[\s，,。！？]|$)")
_FILLER_STRIP_RE = re.compile(r"^(?:嗯+|啊+|呃+|额+|那个+|就是说|就是|然后呢|然后|这个|那)+")
_TOPIC_CUE_RE = re.compile(
    r"(大家好|哈喽|欢迎来到|今天我们|首先|第一|接下来|然后我们|下一站|第二|到了|来到|中午|下午|晚上|晚饭|午饭|最后|总结|好了|拜拜|下期见|以上就是)"
)
_STOPWORDS = {
    "今天", "我们", "这个", "那个", "就是", "然后", "大家", "一下", "非常", "真的",
    "可以", "现在", "这里", "一个", "其实", "觉得", "还是", "因为", "所以", "如果",
    "已经", "比较", "有点", "什么", "怎么", "时候", "但是", "而且", "或者", "自己",
}


def _clean_text(text: str) -> str:
    return _PUNCT_RE.sub("", text or "").lower()


def _strip_leading_fillers(clean: str) -> str:
    return _FILLER_STRIP_RE.sub("", clean)


def _common_prefix_len(a: str, b: str) -> int:
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return i


def _format_mmss(sec: float) -> str:
    s = max(0, int(round(sec)))
    hh = s // 3600
    mm = (s % 3600) // 60
    ss = s % 60
    if hh > 0:
        return f"{hh:02d}:{mm:02d}:{ss:02d}"
    return f"{mm:02d}:{ss:02d}"


def detect_ng_retakes(project: ProjectState) -> Dict:
    """Detect repeated takes, false-start stumbles, and filler-word NG candidates (skipping ambient-protected clips)."""
    protected_assets = {a.id for a in project.assets if getattr(a, "ambient_protected", False)}
    protected_clips = {c.asset_id for c in project.clips if getattr(c, "ambient_protected", False)}
    skip_assets = protected_assets | protected_clips

    active_subs = [
        s
        for s in project.subtitles
        if s.asset_id and not s.is_silence and not s.deleted and s.text.strip() and s.asset_id not in skip_assets
    ]
    if not active_subs:
        return {"candidates": [], "total_saved_sec": 0.0}

    # Sort by asset order in timeline + source_start
    asset_order: Dict[str, int] = {}
    for idx, c in enumerate(project.clips):
        if c.track == "V1" and not c.disabled and c.asset_id not in asset_order:
            asset_order[c.asset_id] = idx
    ordered = sorted(active_subs, key=lambda s: (asset_order.get(s.asset_id, 9999), s.source_start))

    candidates: List[Dict] = []
    flagged_ids = set()

    for i, cur in enumerate(ordered):
        c_raw = _clean_text(cur.text)
        c_core = _strip_leading_fillers(c_raw)
        cur_dur = max(0.0, cur.source_end - cur.source_start)

        # Pattern 1: Pure filler stumble ("嗯啊呃那个")
        if c_raw and _FILLER_ONLY_RE.match(c_raw):
            flagged_ids.add(cur.id)
            candidates.append(
                {
                    "sub_id": cur.id,
                    "asset_id": cur.asset_id,
                    "kind": "ng",
                    "text": cur.text.strip(),
                    "cleaned_text": "",
                    "matched_text": "",
                    "reason": "纯语气词 / 口误卡壳",
                    "confidence": 0.94,
                    "source_start": round(cur.source_start, 2),
                    "source_end": round(cur.source_end, 2),
                    "saved_sec": round(cur_dur, 2),
                }
            )
            continue

        # Look ahead at next 1..3 segments within 18 seconds (or adjacent retake)
        for j in range(i + 1, min(len(ordered), i + 4)):
            nxt = ordered[j]
            same_asset = nxt.asset_id == cur.asset_id
            gap = (nxt.source_start - cur.source_end) if same_asset else 0.0
            if same_asset and gap > 18.0:
                break

            n_raw = _clean_text(nxt.text)
            n_core = _strip_leading_fillers(n_raw)
            if len(c_core) < 2 or len(n_core) < 2:
                continue

            pref = _common_prefix_len(c_core, n_core)
            sim = SequenceMatcher(None, c_core, n_core).ratio()

            # Pattern 2: False-start retake — cur is a truncated prefix of nxt
            if (
                pref >= 3
                and len(c_core) <= len(n_core)
                and (pref / max(1, len(c_core)) >= 0.55 or sim >= 0.52)
            ):
                conf = min(0.97, max(0.68, 0.55 + 0.4 * max(sim, pref / max(1, len(c_core)))))
                flagged_ids.add(cur.id)
                candidates.append(
                    {
                        "sub_id": cur.id,
                        "asset_id": cur.asset_id,
                        "kind": "ng",
                        "text": cur.text.strip(),
                        "cleaned_text": "",
                        "matched_text": nxt.text.strip(),
                        "reason": "检测到开头卡壳重录（已保留后续完整版）",
                        "confidence": round(conf, 2),
                        "source_start": round(cur.source_start, 2),
                        "source_end": round(cur.source_end, 2),
                        "saved_sec": round(cur_dur, 2),
                    }
                )
                break

            # Pattern 3: Near-duplicate repeated take — keep the later take
            if sim >= 0.72 and len(c_core) >= 4:
                flagged_ids.add(cur.id)
                candidates.append(
                    {
                        "sub_id": cur.id,
                        "asset_id": cur.asset_id,
                        "kind": "ng",
                        "text": cur.text.strip(),
                        "cleaned_text": "",
                        "matched_text": nxt.text.strip(),
                        "reason": f"高度重复台词（相似度 {int(sim * 100)}%，保留后一遍）",
                        "confidence": round(min(0.98, sim), 2),
                        "source_start": round(cur.source_start, 2),
                        "source_end": round(cur.source_end, 2),
                        "saved_sec": round(cur_dur, 2),
                    }
                )
                break

        # Pattern 4: Inline filler-word candidate ("嗯/呃/那个" inside an otherwise valid sentence)
        if cur.id not in flagged_ids and _FILLER_INLINE_RE.search(cur.text):
            cleaned = _FILLER_INLINE_RE.sub("", cur.text).lstrip("，,、 ").strip()
            if cleaned and cleaned != cur.text.strip():
                candidates.append(
                    {
                        "sub_id": cur.id,
                        "asset_id": cur.asset_id,
                        "kind": "filler",
                        "text": cur.text.strip(),
                        "cleaned_text": cleaned,
                        "matched_text": cleaned,
                        "reason": "含口头禅候选（建议试听后仅清字幕字）",
                        "confidence": 0.85,
                        "source_start": round(cur.source_start, 2),
                        "source_end": round(cur.source_end, 2),
                        "saved_sec": 0.0,
                    }
                )

    total_saved = round(sum(c["saved_sec"] for c in candidates), 2)
    return {"candidates": candidates, "total_saved_sec": total_saved}


def _summarize_chapter_title(texts: List[str], idx: int) -> str:
    meaningful = [
        t.strip() for t in texts if t.strip() and not _FILLER_ONLY_RE.match(_clean_text(t))
    ]
    pool = meaningful or [t.strip() for t in texts if t.strip()]
    if not pool:
        return f"精彩片段 {idx + 1}"
    # Pick first meaningful clause (4..16 chars)
    for line in pool:
        clauses = [c.strip() for c in re.split(r"[，,。！？!\?、]+", line) if c.strip()]
        for cl in clauses:
            cl_clean = _FILLER_STRIP_RE.sub("", cl).strip()
            if len(cl_clean) >= 4:
                return cl_clean[:16] + ("…" if len(cl_clean) > 16 else "")
    fallback = _FILLER_STRIP_RE.sub("", pool[0]).strip() or pool[0]
    return fallback[:16] + ("…" if len(fallback) > 16 else "")


def _extract_keywords(all_text: str, top_k: int = 6) -> List[str]:
    # Extract 2..4 char Chinese phrases or English words
    cjk_tokens = re.findall(r"[\u4e00-\u9fff]{2,4}", all_text)
    en_tokens = re.findall(r"[A-Za-z][A-Za-z0-9\-]{2,14}", all_text)
    counts: Counter = Counter()
    for t in cjk_tokens:
        if t not in _STOPWORDS:
            counts[t] += 1
    for t in en_tokens:
        counts[t] += 1
    return [w for w, _ in counts.most_common(top_k)]


def generate_vlog_chapters(project: ProjectState, max_chapters: int = 6) -> Dict:
    """Auto-segment Vlog timeline into Bilibili / YouTube chapters + title suggestions + tags."""
    recompute_v1_timeline(project.clips, getattr(project, "magnet_enabled", True))
    active_v1 = [c for c in project.clips if c.track == "V1" and not c.disabled]
    mapped_subs = map_subtitles_to_timeline(project)
    assets_by_id = {a.id: a for a in project.assets}

    chapters: List[Dict] = []

    if mapped_subs:
        # Score potential chapter boundaries: start of video, clip switches, topic cues, long gaps
        total_dur = max(0.1, mapped_subs[-1]["end"])
        desired = min(max_chapters, max(2, int(round(total_dur / 35.0)) + 1))
        if len(mapped_subs) <= desired:
            split_indices = list(range(len(mapped_subs)))
        else:
            scored: List[Tuple[float, int]] = []
            for idx in range(1, len(mapped_subs)):
                prev_s = mapped_subs[idx - 1]
                cur_s = mapped_subs[idx]
                score = 0.0
                if cur_s["clip_id"] != prev_s["clip_id"]:
                    score += 3.0
                gap = cur_s["start"] - prev_s["end"]
                if gap >= 1.5:
                    score += min(3.0, gap)
                if _TOPIC_CUE_RE.search(cur_s["primary_text"]):
                    score += 2.6
                scored.append((score, idx))

            # Greedily select well-spaced chapter starts (adapts smoothly to both short clips & long Vlogs)
            min_spacing = max(0.8, min(18.0, total_dur / (desired * 1.45)))
            chosen = [0]
            for _, idx in sorted(scored, key=lambda x: (-x[0], x[1])):
                if len(chosen) >= desired:
                    break
                t = mapped_subs[idx]["start"]
                if all(abs(t - mapped_subs[c]["start"]) >= min_spacing for c in chosen):
                    chosen.append(idx)
            split_indices = sorted(chosen)

        for ci, s_idx in enumerate(split_indices):
            e_idx = split_indices[ci + 1] if ci + 1 < len(split_indices) else len(mapped_subs)
            group = mapped_subs[s_idx:e_idx]
            t_start = 0.0 if ci == 0 else group[0]["start"]
            texts = [g["primary_text"] for g in group if g.get("primary_text")]
            title = _summarize_chapter_title(texts, ci)
            if ci == 0 and len(title) < 4:
                title = "开场引入"
            summary = "；".join(texts[:2])[:60]
            chapters.append(
                {
                    "time": round(t_start, 2),
                    "timecode": _format_mmss(t_start),
                    "title": title,
                    "summary": summary,
                }
            )
    elif active_v1:
        # Fallback when no transcript yet: generate chapters per distinct video asset on V1
        seen_clip_starts: List[Tuple[float, str]] = []
        last_aid = None
        for c in active_v1:
            if c.asset_id != last_aid:
                asset = assets_by_id.get(c.asset_id)
                label = (asset.name.rsplit(".", 1)[0] if asset else f"片段 {len(seen_clip_starts) + 1}")[:18]
                seen_clip_starts.append((c.timeline_start, label))
                last_aid = c.asset_id
        for idx, (t_start, label) in enumerate(seen_clip_starts[:max_chapters]):
            chapters.append(
                {
                    "time": round(t_start, 2),
                    "timecode": _format_mmss(t_start),
                    "title": f"场景 {idx + 1} · {label}",
                    "summary": "基于时间轴素材切点自动生成（识别字幕后可获得语义标题）",
                }
            )

    all_text = " ".join(s.get("primary_text", "") for s in mapped_subs)
    keywords = _extract_keywords(all_text, top_k=6)

    # Device badges for authentic Vlog title & tags
    has_dji = any(a.device_type == "dji_action5_log" for a in project.assets)
    has_log = any(a.bit_depth >= 10 for a in project.assets)
    base_topic = keywords[0] if keywords else (project.name or "日常记录")
    sub_topic = keywords[1] if len(keywords) > 1 else "沉浸式体验"

    title_suggestions = [
        f"【Vlog】{base_topic}真实记录：{sub_topic}全过程！",
        f"沉浸式逛拍｜{base_topic}的一天" + ("（Action 5 Pro 10-bit Log 直出调色）" if has_dji else "（4K 电影感 Vlog）"),
        f"{project.name}｜" + " · ".join(c["title"][:8] for c in chapters[:3]),
    ]

    tags = ["Vlog", "日常记录"]
    if has_dji:
        tags.append("Action5Pro")
    if has_log:
        tags.append("10bitLog调色")
    for kw in keywords[:4]:
        if kw not in tags:
            tags.append(kw)

    bilibili_lines = [f"{c['timecode']} {c['title']}" for c in chapters]
    bilibili_text = "\n".join(bilibili_lines)

    return {
        "chapters": chapters,
        "bilibili_text": bilibili_text,
        "title_suggestions": title_suggestions,
        "tags": tags,
    }
