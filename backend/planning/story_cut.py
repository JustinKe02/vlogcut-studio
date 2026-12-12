"""Constraints shared by story planning, the preview and the command that applies it."""
from __future__ import annotations

import hashlib
import math
import re
import unicodedata
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

from inspection_schemas import GenerateEditPlanRequest, SceneSegment, sec_to_us, us_to_sec
from media.inspection_identity import stale_assets
from models import MediaAsset, ProjectState
from planning.shot_selector import eligible_shots, resolve_segment_window_us
from services.export_check import render_tracks
from services.export_settings import ASPECTS
from services.storage import compute_transition_overlap


def matches_aspect(asset: MediaAsset, aspect: str) -> bool:
    if aspect == "auto":
        return True
    if min(asset.width, asset.height) <= 0:
        return False
    ratio = ASPECTS.get(aspect)
    if ratio is None:
        return False
    if ratio == 1:
        return True
    return (asset.width > asset.height) if ratio > 1 else (asset.height > asset.width)


def evidence_key(seg: SceneSegment, asset: MediaAsset) -> str:
    # Review/inspection changes may be saved in SQLite without a project revision.
    # Hash the source/window and evidence, never expose a local path in a plan.
    data = (asset.source_path, asset.width, asset.height, asset.duration, asset.tag,
            seg.model_dump_json(exclude={"updated_at", "keyframe_paths", "keyframe_urls"}))
    return hashlib.sha256(repr(data).encode("utf-8")).hexdigest()


def source_captions(project: ProjectState):
    return [
        sub for sub in render_tracks(project).subtitles
        if sub.asset_id and sub.timeline_start is None and sub.timeline_end is None
        and not sub.deleted and not sub.is_silence and sub.text.strip()
    ] if project.subtitles else []


def _speech_text(value):
    return re.sub(r"[\W_]", "", unicodedata.normalize("NFKC", value).casefold())


def _events(selected, reasons):
    """Keep changes of place/action, collapse similar runs and retain real dialogue."""
    retained, recent = [], []
    for seg in selected:
        text = _speech_text(seg.summary)
        grams = {text[k:k+2] for k in range(len(text)-1)}
        concepts = set(re.findall(
            r"室内|楼梯|走廊|广场|居民|小区|手机|骑行|骑车|林荫|绿树|路口|等待|隧道|过马路|"
            r"快递|包裹|开门|电梯|停车|下车|上车|日落|海边|美食|餐厅|咖啡|合影|挥手|交谈|夜[间晚]",
            seg.summary))
        protected = (seg.review_status == "KEEP" or seg.is_favorite or seg.has_speech
                     or bool(seg.transcript_snippet) or resolve_segment_window_us(seg)[2])
        key = reasons.get(seg.segment_id, "")
        repeated = False
        for prev, words, features, reason in recent[-6:]:
            if prev.asset_id != seg.asset_id or key != reason:
                continue
            similar = len(grams & words) / max(1, min(len(grams),len(words)))
            gap = abs(seg.source_start-prev.source_start)
            if (similar > 0.70 or (gap < 145 and similar > 0.27 and not concepts-features)
                    or (gap < 115 and concepts and concepts == features)
                    or (gap < 65 and similar > 0.28 and not concepts-features)):
                repeated = True
                break
        if not protected and repeated:
            continue
        recent.append((seg,grams,concepts,key))
        retained.append(seg)
    return retained


def content_windows(segments, windows, profile, trim, dialogue, warnings):
    """Allocate time per event without stretching footage to fill a quota."""
    candidates = []
    for seg, (start, end, pinned) in zip(segments, windows):
        if not pinned and seg.segment_id in dialogue:
            s, e = dialogue[seg.segment_id]
            start, end = max(seg.source_start_us, s-320000), min(seg.source_end_us, e+480000)
        elif not pinned and not seg.has_speech and seg.media_type != "image":
            length = profile.ideal_clip_sec * (1.28 - 0.62*seg.motion_intensity)
            if seg.is_favorite or seg.review_status == "KEEP":
                length *= 1.35
            if "shaky" in seg.quality.issues or "blur" in seg.quality.issues:
                length *= 0.75
            start,end = trim(seg, min(profile.max_clip_sec, max(profile.min_clip_sec,length)))
        candidates.append((start,end,pinned))
    # Spend the ceiling first on manual choices, then on coverage across the whole story.
    budget = sec_to_us(900)
    keep = set()
    def priority(i):
        seg = segments[i]
        return (candidates[i][2] or seg.review_status == "KEEP", seg.is_favorite,
                seg.segment_id in dialogue, seg.has_speech, seg.score.overall)
    for i in sorted(range(len(segments)),key=priority,reverse=True):
        start,end,_ = candidates[i]
        if 0 < end-start <= budget:
            keep.add(i)
            budget -= end-start
    if len(keep) < len(segments):
        warnings.append(f"为控制在 15 分钟内，跳过了 {len(segments)-len(keep)} 镜，保留原有人工入出点。")
    if not keep:
        raise ValueError("没有能完整放进 15 分钟的片段，请检查锁定的入出点。")
    return ([s for i,s in enumerate(segments) if i in keep],
            [w for i,w in enumerate(candidates) if i in keep])


def _dialogue_candidates(project, usable, terms, warnings):
    """Only claim a line when it can be localized inside the actual usable shot."""
    by_asset = defaultdict(list)
    for sub in source_captions(project):
        by_asset[sub.asset_id].append((sec_to_us(sub.source_start), sec_to_us(sub.source_end),
                                       _speech_text(sub.text)))
    anchors = {}
    result = []
    unlocated = 0
    for seg in usable:
        start, end, pin = resolve_segment_window_us(seg)
        if not pin:
            start, end = seg.source_start_us, seg.source_end_us
        lines = [(s, e, text) for s, e, text in by_asset[seg.asset_id] if start <= s < e <= end]
        hits = [(term, s, e) for term in terms for s, e, text in lines
                if _speech_text(term) and _speech_text(term) in text]
        if hits:
            anchors[seg.segment_id] = hits
        elif any(_speech_text(t) in _speech_text(seg.transcript_snippet) for t in terms):
            unlocated += 1
        # A segment-wide text hit without timestamps cannot prove that the cut contains the line.
        snippet = " ".join([term for term, _, _ in hits] + [text for _, _, text in lines])
        result.append(seg.model_copy(update={"transcript_snippet": snippet}))
    if unlocated:
        warnings.append(f"{unlocated} 个镜头只有台词摘要或台词跨越可用范围，无法确认完整入点。请检查源字幕和手动裁切。")
    return result, anchors


def choose_story(project: ProjectState, segments: list[SceneSegment], req: GenerateEditPlanRequest):
    from planning.story_director import direct_story, dialogue_terms

    assets = {a.id: a for a in project.assets}
    settings = {
        "story_mode": True, "story_brief": req.story_brief.strip(),
        "duration_mode": "content" if req.content_first else "target",
        "target_aspect": req.target_aspect,
        "fit_mode": "contain" if req.target_aspect == "auto" else "cover",
        "aspect_ratio": project.aspect_ratio if req.target_aspect == "auto" else req.target_aspect,
        "avoid_sensitive": req.avoid_sensitive, "refine_moments": req.refine_moments,
        "ordering_strategy": "story", "analysis_count": len(segments),
        "deep_count": sum(bool(s.caption_key) for s in segments),
        "project_revision": project.revision,
    }
    eligible, warnings = eligible_shots(segments, req)
    stale = stale_assets(project)
    if stale:
        warnings.append(f"{len(stale)} 个素材与初检时的文件不一致，已跳过，请重新初检。")
    usable = []
    wrong_direction = invalid = 0
    for seg in eligible:
        a = assets[seg.asset_id]
        if a.id in stale:
            continue
        start, end, trimmed = resolve_segment_window_us(seg)
        explicit = any(t is not None for t in (seg.trim_start_us, seg.trim_end_us, seg.trim_start, seg.trim_end))
        if (seg.project_id != project.id or a.source_missing or a.tag == "reject" or a.media_type != seg.media_type
                or (explicit and not trimmed)
                or (a.media_type == "video" and a.duration > 0 and end > sec_to_us(a.duration) + 1000)):
            invalid += 1
        elif not matches_aspect(a, req.target_aspect):
            wrong_direction += 1
        else:
            usable.append(seg)
    if invalid:
        warnings.append(f"跳过 {invalid} 个源文件缺失、已排除或入出点无效的镜头。")
    if wrong_direction:
        warnings.append(f"按 {req.target_aspect} 的画面方向筛去 {wrong_direction} 个镜头。")
    if not usable:
        return [], {}, settings, warnings
    if not any(s.caption_key for s in usable):
        warnings.append("可选镜头还没有多帧描述。可先在初检里精读镜头，再试一次。")
    terms = dialogue_terms(req.story_brief)
    originals = {s.segment_id: s for s in usable}
    anchors = {}
    if terms:
        usable, anchors = _dialogue_candidates(project, usable, terms, warnings)
    selected, reasons, notes = direct_story(
        usable, req.story_brief.strip(), req.vlog_mode, req.target_duration_sec,
        avoid_sensitive=req.avoid_sensitive, content_first=req.content_first,
    )
    if req.content_first:
        selected = _events(selected, reasons)
    warnings.extend(notes)
    selected_ids = {s.segment_id for s in selected}
    omitted = sum(s.review_status == "KEEP" and s.segment_id not in selected_ids for s in eligible)
    if omitted:
        warnings.append(f"受主题、画幅、避让规则或时长限制，{omitted} 个已保留镜头未入选，原有标记不变。")
    settings["evidence"] = {s.segment_id: evidence_key(originals[s.segment_id], assets[s.asset_id]) for s in selected}
    dialogue = {}
    for i, seg in enumerate(selected):
        key = seg.segment_id
        selected[i] = originals[key]
        for term, s, e in anchors.get(key, []):
            if term in reasons.get(key, ""):
                dialogue[key] = (s, e)
                selected[i] = originals[key].model_copy(update={"has_speech": True})
                reasons[key] += f" · 原片 {us_to_sec(s):g} 至 {us_to_sec(e):g} 秒"
                break
    settings["dialogue_ranges"] = dialogue
    chosen_assets = {s.asset_id for s in selected}
    if any(a.id in chosen_assets and a.media_type == "video" and not a.proxy_url for a in project.assets):
        warnings.append("部分素材缺少预览代理。可在素材库中重建代理后顺播。")
    if any(assets[sub.asset_id].transcription_status == "idle" for sub in source_captions(project)
           if sub.asset_id in chosen_assets):
        warnings.append("部分源字幕尚未核对。若替换过素材，请确认台词和时间仍与原片一致。")
    if req.target_aspect != "auto":
        ratio = ASPECTS[req.target_aspect]
        if any(abs(assets[s.asset_id].width / assets[s.asset_id].height - ratio) > 0.01 for s in selected):
            warnings.append(f"部分素材将居中裁切以填满 {req.target_aspect}，可在新时间线调整构图。")
    return selected, reasons, settings, warnings


def fit_story_windows(segments, windows, profile, target, transitions, trim, dialogue):
    """Fit the actual timeline including overlaps. Pins are immutable even on overflow."""
    minimum, maximum, weights = [], [], []
    for seg, (start, end, pinned) in zip(segments, windows):
        cap = us_to_sec(end - start)
        floor = profile.min_clip_sec * (1.35 if seg.has_speech else 1)
        if not pinned and seg.segment_id in dialogue:
            s, e = dialogue[seg.segment_id]
            floor = max(floor, us_to_sec(e-s))
            cap = min(us_to_sec(seg.source_end_us-seg.source_start_us), max(floor, profile.speech_max_clip_sec))
        maximum.append(cap)
        minimum.append(cap if pinned else min(cap, floor))
        weights.append(1.45 if seg.has_speech else 1.12 if seg.is_favorite else 0.9 if seg.motion_intensity > 0.7 else 1)

    def measure(base):
        lengths = [round(min(hi, max(lo, base * w)), 4)
                   for lo, hi, w in zip(minimum, maximum, weights)]
        total = 0.0
        for i, (d, (kind, duration)) in enumerate(zip(lengths, transitions)):
            overlap = compute_transition_overlap(kind, duration, lengths[i-1], d, total) if i else 0
            total += d - (overlap if overlap >= 0.1 else 0)
        return lengths, total

    lo, hi = 0.0, max(maximum) * 2
    for _ in range(26):
        mid = (lo + hi) / 2
        if measure(mid)[1] < target:
            lo = mid
        else:
            hi = mid
    lengths, _ = measure(hi)
    result = []
    for seg, window, d in zip(segments, windows, lengths):
        if window[2]:
            result.append(window)
        elif seg.segment_id in dialogue:
            s, e = dialogue[seg.segment_id]
            length = min(seg.source_end_us-seg.source_start_us, max(e-s, sec_to_us(d)))
            start = max(seg.source_start_us, min((s+e-length)//2, seg.source_end_us-length))
            result.append((start, start+length, False))
        elif seg.media_type == "image":
            result.append((0, sec_to_us(d), False))
        else:
            result.append((*trim(seg, d), False))
    return result


def refine_windows(segments, windows, assets, reasons, req, warnings):
    """Re-time only unpinned non-dialogue cuts. Keep a bounded cost for long projects."""
    from planning.moment_picker import pick_moment

    def refine(i):
        seg = segments[i]
        s, e, _ = windows[i]
        try:
            a, b, note = pick_moment(assets[seg.asset_id], seg, us_to_sec(s), us_to_sec(e),
                                     query=req.story_brief)
            if not note:
                return i, windows[i], ""
            if math.isfinite(a) and math.isfinite(b) and abs(sec_to_us(b-a) - (e-s)) < 1000:
                new_s = min(max(sec_to_us(a), seg.source_start_us), seg.source_end_us - (e-s))
                if new_s >= seg.source_start_us and abs(new_s - sec_to_us(a)) < 1000:
                    return i, (new_s, new_s + (e-s), False), note
        except (OSError, RuntimeError, ValueError):
            pass
        return i, windows[i], ""

    indices = [i for i, (seg, (_, _, pinned)) in enumerate(zip(segments, windows))
               if not pinned and not seg.has_speech and seg.media_type == "video"]
    limit = 64 if req.content_first else 32
    if len(indices) > limit:
        indices = [indices[round(k * (len(indices)-1) / (limit-1))] for k in range(limit)]
        warnings.append(f"长方案均匀抽取 {limit} 镜精定位，其余沿用初检入出点。")
    moved = 0
    with ThreadPoolExecutor(max_workers=2) as workers:
        for i, window, note in workers.map(refine, indices):
            moved += int(window != windows[i])
            windows[i] = window
            if note:
                key = segments[i].segment_id
                reasons[key] = " · ".join(filter(None, (reasons.get(key), note)))
    return moved


def thumbnail_url(project_id: str, asset: MediaAsset, start: int, end: int) -> str:
    if asset.media_type == "image":
        return asset.thumbnail_url or asset.image_url or ""
    return (f"/api/projects/{quote(project_id, safe='')}/planning/thumbnail/"
            f"{quote(asset.id, safe='')}?time_ms={(start+end)//2000}")
