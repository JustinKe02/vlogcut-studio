"""
Multi-Dimensional Explainable Highlight Scorer (`inspection/highlight_scorer.py`).
Scores every SceneSegment across 5 orthogonal dimensions (0-100) with smooth non-saturating scaling:
  - `quality`: blur, exposure, stability, noise (distinct from content!)
  - `content`: semantic richness, subjects/actions, speech completeness, mode-aligned scenic/food/people value
  - `visual`: framing/exposure balance, shot scale expressiveness & variety, pleasant camera motion
  - `audio`: speech clarity OR clean rich ambient sound (ambient_protected/scenic audio NEVER penalized!)
  - `editing_fit`: shot duration sweet-spot (2-12s), narrative role fit, cross-asset diversity & soft duplicate penalty
Implements §5.2 special rules:
  - Human interaction ("人物" + "互动"/"交谈") partially offsets mild shake/quality penalties.
  - Non-speech scenic & ambient-protected shots receive full content & audio credit in non-talking-head modes.
  - User `KEEP` segments are NEVER penalized or auto-excluded; `REJECT` segments are clearly flagged.
  - Generates `suggested_role`, `suggested_in_us`/`suggested_out_us`, and 2-4 explainable Chinese `reasons`.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from typing import Dict, List, Optional, Tuple

from inspection_schemas import (
    DuplicateGroup,
    HighlightScoreBreakdown,
    SceneSegment,
    ScoreWeights,
    VlogMode,
    sec_to_us,
)

SCORER_VERSION = "v1.0"

VLOG_MODE_WEIGHTS: Dict[VlogMode, ScoreWeights] = {
    "mixed": ScoreWeights(quality=0.20, content=0.25, visual=0.20, audio=0.15, editing_fit=0.20),
    "daily": ScoreWeights(quality=0.18, content=0.28, visual=0.18, audio=0.18, editing_fit=0.18),
    "travel": ScoreWeights(quality=0.22, content=0.22, visual=0.28, audio=0.10, editing_fit=0.18),
    "walk": ScoreWeights(quality=0.16, content=0.22, visual=0.26, audio=0.18, editing_fit=0.18),
    "talking_head": ScoreWeights(quality=0.18, content=0.30, visual=0.12, audio=0.25, editing_fit=0.15),
    "food": ScoreWeights(quality=0.22, content=0.26, visual=0.28, audio=0.08, editing_fit=0.16),
}

_OPENER_CUE_RE = re.compile(r"(大家好|哈喽|hello|欢迎来到|今天我们|今天带大家|出发|早上好|第一站)")
_ENDING_CUE_RE = re.compile(r"(拜拜|下期见|下次见|以上就是|今天到这里|总结一下|晚安|最后|感谢观看)")
_SCENIC_SCENES = {"自然风景", "海边", "山林", "夜景", "室外", "街道"}
_FOOD_SCENES = {"餐厅"}
_FOOD_SUBJECTS = {"食物"}
_INTERACTION_ACTIONS = {"互动", "交谈"}


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def _soft_compress(val: float, knee: float = 86.0, ceiling: float = 96.0, lo: float = 8.0) -> float:
    """
    Smooth upper compression above `knee` using tanh so high-scoring clips spread cleanly
    between 86 and 96 instead of piling up/clamping at 99-100.
    """
    v = max(lo, float(val))
    if v <= knee:
        return round(v, 2)
    headroom = max(1.0, ceiling - knee)
    compressed = knee + headroom * math.tanh((v - knee) / (headroom * 1.65))
    return round(_clamp(compressed, lo, ceiling), 2)


def _has_human_interaction(seg: SceneSegment) -> bool:
    has_person = "人物" in (seg.subjects or []) or "人物" in (seg.tags or [])
    has_inter = any(a in _INTERACTION_ACTIONS for a in (seg.actions or []))
    return has_person and has_inter


def _score_quality(seg: SceneSegment, vlog_mode: VlogMode) -> Tuple[float, bool]:
    """Compute technical quality dimension (0-100) + whether human-interaction offset applied."""
    q = seg.quality
    # In citywalk/walk mode, gentle handheld motion is natural -> slightly lower stability weight
    if vlog_mode == "walk":
        raw = 0.38 * q.blur_score + 0.27 * q.exposure_score + 0.18 * q.stability_score + 0.17 * q.noise_score
    else:
        raw = 0.35 * q.blur_score + 0.25 * q.exposure_score + 0.25 * q.stability_score + 0.15 * q.noise_score

    issue_penalties = {
        "blur": 11.0,
        "overexposed": 8.0,
        "underexposed": 7.5,
        "shaky": 6.0 if vlog_mode == "walk" else 9.5,
        "noisy_audio": 4.0,
    }
    for iss in q.issues:
        raw -= issue_penalties.get(iss, 4.0)

    # §5.2: Important human interaction partially offsets mild shake/quality dips
    interaction_offset_applied = False
    if _has_human_interaction(seg) and raw < 74.0:
        lift = min(12.0, (74.0 - raw) * 0.45)
        raw += lift
        interaction_offset_applied = lift >= 2.0

    return _soft_compress(raw, knee=86.0, ceiling=95.5, lo=10.0), interaction_offset_applied


def _score_content(seg: SceneSegment, vlog_mode: VlogMode) -> float:
    """Compute semantic & narrative content value (0-100), calibrated by VlogMode."""
    score = 50.0
    scene = seg.scene_type or "unknown"
    subjects = set(seg.subjects or [])
    actions = set(seg.actions or [])
    conf = _clamp(float(seg.confidence), 0.15, 0.95)
    conf_scale = 0.60 + 0.40 * conf

    # 1. Semantic richness (meaningful scene + subjects + actions)
    if scene != "unknown":
        score += 7.5 * conf_scale
    score += min(10.0, len(subjects) * 4.5) * conf_scale
    if actions - {"静止观赏"}:
        score += 6.5 * conf_scale
    elif "静止观赏" in actions:
        score += 3.0 * conf_scale

    if _has_human_interaction(seg):
        score += 9.0

    # 2. Speech completeness & mode-specific thematic alignment
    snippet = (seg.transcript_snippet or "").strip()
    speech_len = len(snippet)
    is_scenic = (scene in _SCENIC_SCENES) or ("自然景物" in subjects) or ("建筑" in subjects)
    is_food = (scene in _FOOD_SCENES) or bool(subjects & _FOOD_SUBJECTS) or ("吃饭" in actions)
    is_pet = "宠物" in subjects
    is_people = "人物" in subjects

    if vlog_mode == "talking_head":
        if seg.has_speech:
            # Reward complete spoken thoughts
            comp_bonus = 14.0 + min(10.0, speech_len * 0.45)
            score += comp_bonus
            if is_people:
                score += 4.5
        else:
            # Non-speech B-roll still has moderate supporting value
            score += 4.0 if (is_scenic or is_food or is_pet) else -6.0
    elif vlog_mode == "travel":
        if is_scenic:
            score += 18.0 * conf_scale
        elif is_food or is_people:
            score += 12.0 * conf_scale
        if seg.has_speech:
            score += 6.0
        elif seg.ambient_protected:
            score += 7.0
    elif vlog_mode == "walk":
        if scene in {"街道", "自然风景", "海边", "山林", "夜景", "交通工具"} or "行走" in actions:
            score += 17.0 * conf_scale
        elif is_scenic or is_people:
            score += 11.0 * conf_scale
        if seg.ambient_protected:
            score += 6.5
        if seg.has_speech:
            score += 5.5
    elif vlog_mode == "food":
        if is_food:
            score += 21.0 * conf_scale
        elif is_people and ("互动" in actions or "交谈" in actions):
            score += 11.0 * conf_scale
        elif is_scenic:
            score += 7.0 * conf_scale
        if seg.has_speech:
            score += 6.0
    elif vlog_mode == "daily":
        if is_people or is_pet or is_food:
            score += 14.0 * conf_scale
        elif is_scenic:
            score += 12.0 * conf_scale
        if seg.has_speech:
            score += 9.0 + min(5.0, speech_len * 0.2)
        elif seg.ambient_protected or is_scenic or is_pet or is_food:
            # Non-speech daily moments get full equivalent credit!
            score += 9.5
    else:  # mixed
        if is_scenic or is_food or is_pet:
            score += 13.0 * conf_scale
        elif is_people:
            score += 12.0 * conf_scale
        if seg.has_speech:
            score += 9.5 + min(4.5, speech_len * 0.18)
        elif seg.ambient_protected or is_scenic or is_food or is_pet:
            # Ambient/scenic/food shots without speech get equivalent content credit
            score += 10.0

    # Gentle user preference signal without saturating
    if seg.is_favorite:
        score += 5.5

    return _soft_compress(score, knee=85.0, ceiling=95.5, lo=15.0)


def _score_visual(
    seg: SceneSegment,
    vlog_mode: VlogMode,
    scale_variety_bonus: float,
) -> float:
    """Compute visual presentation score (0-100): framing, shot scale, motion polish, dynamic range."""
    q = seg.quality
    # Visual polish blends exposure balance & clarity without duplicating full technical quality score
    base = 0.42 * q.exposure_score + 0.36 * q.blur_score + 0.22 * q.stability_score

    # Shot scale expressiveness tailored to vlog_mode
    scale_bonus = 0.0
    if vlog_mode == "travel":
        scale_bonus = {"wide": 10.0, "medium": 5.0, "close_up": 6.5, "extreme_close_up": 5.5}.get(seg.shot_scale, 0.0)
    elif vlog_mode == "food":
        scale_bonus = {"extreme_close_up": 11.5, "close_up": 10.0, "medium": 5.5, "wide": 3.0}.get(seg.shot_scale, 0.0)
    elif vlog_mode == "talking_head":
        scale_bonus = {"medium": 8.5, "close_up": 8.0, "wide": 3.0, "extreme_close_up": 2.0}.get(seg.shot_scale, 0.0)
    else:
        scale_bonus = {"wide": 8.0, "close_up": 7.5, "extreme_close_up": 7.0, "medium": 6.0}.get(seg.shot_scale, 0.0)

    # Pleasant camera motion bonus (smooth intentional pan or crisp tripod static)
    motion_bonus = 0.0
    if seg.camera_motion == "pan" and q.stability_score >= 70.0:
        motion_bonus = 7.5
    elif seg.camera_motion == "static" and q.stability_score >= 78.0:
        motion_bonus = 4.5
    elif seg.camera_motion == "handheld" and q.shake_intensity > 0.35:
        motion_bonus = -5.5 if vlog_mode != "walk" else -2.0

    # Clipping hurts visual aesthetics
    clip_pen = 16.0 * (q.overexposed_ratio + q.underexposed_ratio)
    raw = base * 0.86 + 10.0 + scale_bonus + motion_bonus + scale_variety_bonus - clip_pen
    return _soft_compress(raw, knee=85.0, ceiling=95.5, lo=12.0)


def _score_audio(seg: SceneSegment, vlog_mode: VlogMode) -> float:
    """
    Compute audio value (0-100):
    - Speech segments rewarded for clarity (SNR, healthy RMS, zero clipping)
    - Ambient-protected / scenic non-speech segments rewarded for clean natural sound (NEVER treated as junk!)
    - Photos get a fair neutral baseline so they aren't tanked by audio weight.
    """
    if seg.media_type == "image":
        return 64.0

    q = seg.quality
    if seg.has_speech:
        snr_part = 52.0 + 36.0 * (1.0 / (1.0 + math.exp(-(q.audio_snr_db - 12.0) / 5.5)))
        rms_pen = 0.0
        if q.audio_rms_db < -40.0:
            rms_pen = min(18.0, (-40.0 - q.audio_rms_db) * 0.8)
        elif q.audio_rms_db > -8.0:
            rms_pen = min(16.0, (q.audio_rms_db + 8.0) * 2.0)
        clip_pen = min(30.0, q.audio_clipping_ratio * 650.0)
        speech_presence = 5.0 * _clamp(q.speech_ratio / 0.4, 0.0, 1.0)
        raw = snr_part + speech_presence - rms_pen - clip_pen
        return _soft_compress(raw, knee=86.0, ceiling=95.5, lo=14.0)

    # Non-speech audio: ambient sound / B-roll atmosphere
    amb = float(q.ambient_score)
    if seg.ambient_protected:
        # Protected ambient shots always retain strong audio value unless severely clipping
        raw = max(76.0, amb + 10.0) - min(20.0, q.audio_clipping_ratio * 500.0)
        return _soft_compress(raw, knee=86.0, ceiling=94.5, lo=35.0)

    # Regular scenic / non-speech video
    scenic_floor = 62.0 if vlog_mode in ("travel", "walk", "food", "mixed") else 52.0
    raw = max(scenic_floor, amb + 4.0)
    if "noisy_audio" in q.issues:
        raw -= 14.0
    return _soft_compress(raw, knee=84.0, ceiling=93.0, lo=18.0)


def _suggest_trim_window(seg: SceneSegment) -> Tuple[int, int]:
    """
    Suggest clean in/out microsecond bounds inside `[source_start_us, source_end_us]`.
    Tightens overly long (>12s) takes to an optimal 6-10s highlight window.
    """
    s_us = int(seg.source_start_us)
    e_us = int(seg.source_end_us)
    if seg.media_type == "image" or e_us <= s_us:
        return s_us, e_us

    dur = (e_us - s_us) / 1_000_000.0
    if dur <= 12.0:
        # For 6-12s slightly shaky takes, lightly trim 0.3s head/tail handling wobble
        if dur >= 6.0 and seg.quality.shake_intensity > 0.25:
            trim = sec_to_us(0.3)
            if e_us - s_us > 2 * trim + sec_to_us(2.0):
                return s_us + trim, e_us - trim
        return s_us, e_us

    # Long take (>12s): keep spoken takes slightly fuller (up to 10s), scenic B-roll tighter (6-8s)
    target_dur = 10.0 if seg.has_speech else 7.5
    target_dur = min(dur * 0.8, target_dur)
    # Trim leading camera-raise (~12% or up to 2.5s) and center on best middle body
    lead_skip = min(2.5, max(0.6, dur * 0.12))
    in_sec = seg.source_start + lead_skip
    out_sec = min(seg.source_end - 0.3, in_sec + target_dur)
    if out_sec - in_sec < 2.5:
        in_sec = seg.source_start
        out_sec = min(seg.source_end, seg.source_start + target_dur)
    return sec_to_us(in_sec), sec_to_us(out_sec)


def _infer_suggested_role(
    seg: SceneSegment,
    idx: int,
    total: int,
    visual_score: float,
    overall_est: float,
) -> str:
    dur = max(0.0, seg.source_end - seg.source_start)
    snippet = (seg.transcript_snippet or "").strip()
    scene = seg.scene_type or "unknown"
    subjects = set(seg.subjects or [])
    actions = set(seg.actions or [])

    if snippet and _OPENER_CUE_RE.search(snippet):
        return "opener"
    if snippet and _ENDING_CUE_RE.search(snippet):
        return "ending"

    # High-impact wide scenic establishing shot early in shoot -> opener
    if (
        seg.shot_scale == "wide"
        and scene in _SCENIC_SCENES
        and visual_score >= 72.0
        and overall_est >= 68.0
        and (total <= 3 or idx <= max(1, total // 3))
    ):
        return "opener"

    # Calm sunset/night/wide shot near end -> ending
    if (
        total >= 4
        and idx >= total - max(1, total // 4)
        and scene in {"夜景", "海边", "自然风景", "山林"}
        and seg.camera_motion in ("static", "pan")
        and not seg.has_speech
    ):
        return "ending"

    # Short kinetic or travel connecting shot -> transition
    if (
        seg.media_type == "video"
        and 0.7 <= dur <= 3.0
        and not seg.has_speech
        and (seg.camera_motion == "pan" or scene in {"交通工具", "街道"} or "移动" in actions or "行走" in actions)
    ):
        return "transition"

    # Non-speech scenic / food / detail / ambient shot -> broll
    if not seg.has_speech and (
        seg.ambient_protected
        or scene in (_SCENIC_SCENES | _FOOD_SCENES)
        or "食物" in subjects
        or seg.shot_scale in ("close_up", "extreme_close_up", "wide")
    ):
        return "broll"

    return "body"


def _score_editing_fit(
    seg: SceneSegment,
    asset_seg_count: int,
    is_non_preferred_dup: bool,
) -> float:
    """Compute editing readiness (0-100): duration sweet-spot, diversity, soft duplicate penalty."""
    if seg.media_type == "image":
        raw = 74.0
    else:
        dur = max(0.0, seg.source_end - seg.source_start)
        if 2.0 <= dur <= 12.0:
            raw = 78.0
        elif 1.2 <= dur < 2.0:
            raw = 68.0
        elif 12.0 < dur <= 24.0:
            raw = 70.0
        elif 24.0 < dur <= 45.0:
            raw = 62.0
        elif dur < 1.2:
            raw = 46.0 + dur * 12.0
        else:
            raw = 54.0

    # Stability/smooth pan makes direct cut-in easier
    if seg.camera_motion in ("static", "pan") and seg.quality.stability_score >= 75.0:
        raw += 6.0

    # Cross-asset diversity: gently moderate huge single-file segment counts so varied assets surface
    if asset_seg_count > 6:
        raw -= min(7.0, (asset_seg_count - 6) * 0.8)

    # Soft duplicate penalty for non-recommended siblings (NEVER penalize user KEEP!)
    if is_non_preferred_dup and seg.review_status != "KEEP":
        raw -= 14.0

    # Respect user KEEP (never penalized!)
    if seg.review_status == "KEEP":
        raw = max(raw, 76.0)

    return _soft_compress(raw, knee=85.0, ceiling=95.0, lo=15.0)


def _build_explainable_reasons(
    seg: SceneSegment,
    quality_s: float,
    content_s: float,
    visual_s: float,
    audio_s: float,
    editing_s: float,
    interaction_offset: bool,
    is_non_preferred_dup: bool,
    vlog_mode: VlogMode,
) -> List[str]:
    """Generate 2-4 concise, honest, explainable Chinese reasons."""
    reasons: List[str] = []
    q = seg.quality
    dur = max(0.0, seg.source_end - seg.source_start)

    # 1. Review status / protection notes
    if seg.review_status == "KEEP":
        reasons.append("用户已标记保留，优先保留入剪权")
    elif seg.review_status == "REJECT":
        reasons.append("用户已标记排除（默认不进入粗剪候选）")

    # 2. Strongest content/narrative signal
    if interaction_offset:
        reasons.append("含人物互动内容，故事感强（已减弱轻微技术质量扣分）")
    elif seg.has_speech:
        reasons.append("含清晰口播内容，语义表达较完整")
    elif seg.ambient_protected:
        reasons.append("已开启环境声保护，氛围音频具有保留价值")
    elif content_s >= 72.0:
        scene_lbl = seg.scene_type if seg.scene_type != "unknown" else "主体"
        if vlog_mode == "food" and ("食物" in seg.subjects or seg.scene_type == "餐厅"):
            reasons.append("贴合美食主题，主体与场景识别清晰")
        elif vlog_mode == "travel" and seg.scene_type in _SCENIC_SCENES:
            reasons.append(f"贴合旅行风景模式（{scene_lbl}），空镜画面富有氛围")
        else:
            reasons.append(f"内容元素丰富（{scene_lbl}），具有较高叙事/空镜价值")

    # 3. Technical & visual highlights or caveats
    if quality_s >= 76.0 and not q.issues:
        reasons.append("画面清晰且曝光均衡，技术画质稳定")
    elif q.issues:
        issue_map = {
            "blur": "轻度模糊",
            "overexposed": "局部过曝",
            "underexposed": "画面偏暗",
            "shaky": "手持抖动",
            "noisy_audio": "音频底噪偏高",
        }
        issue_txt = "、".join(issue_map.get(i, i) for i in q.issues[:2])
        reasons.append(f"检测到{issue_txt}，建议按内容价值酌情复核")
    elif visual_s >= 76.0:
        if seg.camera_motion == "pan":
            reasons.append("平移运镜顺滑，视觉构图与景别表现佳")
        else:
            reasons.append("构图与曝光层次良好，视觉表现突出")

    # 4. Audio / editing fit / duplicate guidance
    if is_non_preferred_dup and seg.review_status != "KEEP":
        reasons.append("与同组重复镜头高度相似，当前非首选版本（仅建议对比）")
    elif seg.duplicate_group_id and seg.is_duplicate_recommended:
        reasons.append("同组相似镜头中的推荐保留版本（清晰度与综合表现更佳）")
    elif not seg.has_speech and audio_s >= 74.0 and seg.media_type == "video":
        reasons.append("环境音自然干净，适合作为过渡或沉浸空镜")
    elif seg.media_type == "video" and dur > 12.0:
        reasons.append(f"原镜头偏长（{dur:.1f}s），已生成精简入出点建议")
    elif editing_s >= 76.0:
        reasons.append("镜头时长与节奏适中，可直接用于粗剪衔接")

    # Guarantee 2..4 concise reasons
    if len(reasons) < 2:
        if visual_s >= quality_s:
            reasons.append("画面基础构图可用，可作为辅助过渡片段")
        else:
            reasons.append("技术参数处于可用范围，建议结合上下文筛选")
    return reasons[:4]


def score_segments(
    segments: List[SceneSegment],
    vlog_mode: VlogMode = "mixed",
    custom_weights: Optional[ScoreWeights] = None,
    duplicate_groups: Optional[List[DuplicateGroup]] = None,
) -> List[SceneSegment]:
    """
    Score all SceneSegments across 5 calibrated dimensions (0-100) and update `seg.score` in place.
    Returns the updated list of `SceneSegment`.
    """
    if not segments:
        return segments

    base_weights = custom_weights or VLOG_MODE_WEIGHTS.get(vlog_mode, VLOG_MODE_WEIGHTS["mixed"])
    weights = base_weights.normalized()

    # Build lookup of non-preferred duplicates from either segment flags or passed duplicate_groups
    non_preferred_dup_ids = set()
    if duplicate_groups:
        for grp in duplicate_groups:
            rec = grp.recommended_keep_segment
            for sid in grp.segment_ids:
                if rec and sid != rec:
                    non_preferred_dup_ids.add(sid)
    for seg in segments:
        if seg.duplicate_group_id and not seg.is_duplicate_recommended:
            non_preferred_dup_ids.add(seg.segment_id)

    asset_counts = Counter(s.asset_id for s in segments)
    total = len(segments)

    for idx, seg in enumerate(segments):
        # Shot-scale variety bonus when neighboring segment differs in shot scale
        scale_variety_bonus = 0.0
        if seg.shot_scale != "unknown":
            prev_scale = segments[idx - 1].shot_scale if idx > 0 else "unknown"
            if idx > 0 and prev_scale != "unknown" and prev_scale != seg.shot_scale:
                scale_variety_bonus = 3.5

        is_non_pref_dup = seg.segment_id in non_preferred_dup_ids

        quality_s, interaction_offset = _score_quality(seg, vlog_mode)
        content_s = _score_content(seg, vlog_mode)
        visual_s = _score_visual(seg, vlog_mode, scale_variety_bonus)
        audio_s = _score_audio(seg, vlog_mode)
        editing_s = _score_editing_fit(seg, asset_counts[seg.asset_id], is_non_pref_dup)

        raw_overall = (
            weights.quality * quality_s
            + weights.content * content_s
            + weights.visual * visual_s
            + weights.audio * audio_s
            + weights.editing_fit * editing_s
        )
        overall = _soft_compress(raw_overall, knee=86.0, ceiling=95.8, lo=10.0)

        suggested_role = _infer_suggested_role(seg, idx, total, visual_s, overall)
        sug_in_us, sug_out_us = _suggest_trim_window(seg)
        reasons = _build_explainable_reasons(
            seg,
            quality_s,
            content_s,
            visual_s,
            audio_s,
            editing_s,
            interaction_offset,
            is_non_pref_dup,
            vlog_mode,
        )

        seg.score = HighlightScoreBreakdown(
            overall=overall,
            quality=quality_s,
            content=content_s,
            visual=visual_s,
            audio=audio_s,
            editing_fit=editing_s,
            vlog_mode=vlog_mode,
            scorer_version=SCORER_VERSION,
            weights=weights,
            reasons=reasons,
            suggested_role=suggested_role,  # type: ignore[arg-type]
            suggested_in_us=sug_in_us,
            suggested_out_us=sug_out_us,
        )

    return segments
