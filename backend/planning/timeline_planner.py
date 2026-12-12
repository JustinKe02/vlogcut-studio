"""
Auto Rough-Cut Timeline Planner (`timeline_planner.py`).

Generates a pure declarative `EditPlan` JSON (NEVER emits FFmpeg commands!)
combining:
  1. `shot_selector.select_shots_for_plan`
  2. Rule-constrained narrative ordering (opener / body / ending + speech continuity)
  3. Local pairwise-swap optimization (Section 7.3) balancing highlight score,
     user KEEP priority, capture_time continuity, scene transition smoothness,
     visual diversity, audio continuity, and target duration fit.
  4. Gentle clip window trimming, track assignment (`V1`, optional `V2` B-roll),
     audio/transition policies, subtitle matching, validation, and Chinese explanation.
"""
from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from inspection_schemas import (
    EditPlan,
    GenerateEditPlanRequest,
    PlannedClipEntry,
    SceneSegment,
    sec_to_us,
    us_to_sec,
)
from models import MediaAsset, ProjectState
from planning.edit_plan_schema import split_validation_issues, validate_edit_plan
from planning.story_cut import choose_story, content_windows, fit_story_windows, refine_windows, source_captions, thumbnail_url
from planning.story_finish import choose_finish
from planning.shot_selector import (
    _tag_affinity,
    estimate_planned_duration_sec,
    resolve_segment_window_us,
    select_shots_for_plan,
)
from planning.vlog_profile import VlogProfile, get_vlog_profile
from services.storage import compute_transition_overlap


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _parse_capture_timestamp(raw: str) -> Optional[float]:
    txt = (raw or "").strip()
    if not txt:
        return None
    normalized = txt.replace("Z", "+00:00").replace("/", "-")
    for candidate in (normalized, normalized[:19]):
        try:
            return datetime.fromisoformat(candidate).timestamp()
        except Exception:
            continue
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y%m%d_%H%M%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(normalized[: len(fmt)], fmt).timestamp()
        except Exception:
            continue
    return None


def _chronological_key(seg: SceneSegment, asset: Optional[MediaAsset]) -> Tuple[int, float, str, int, str]:
    cap_str = (seg.capture_time or "").strip() or (asset.creation_time.strip() if asset and asset.creation_time else "")
    ts = _parse_capture_timestamp(cap_str)
    if ts is not None:
        return (0, ts, seg.asset_id, int(seg.source_start_us), seg.segment_id)
    if cap_str:
        return (1, 0.0, cap_str, int(seg.source_start_us), seg.segment_id)
    return (2, 0.0, seg.asset_id, int(seg.source_start_us), seg.segment_id)


def _opener_score(seg: SceneSegment, profile: VlogProfile, chrono_rank_norm: float) -> float:
    aff = _tag_affinity(seg, profile.preferred_opener_tags, profile.preferred_opener_scales)
    sc = float(seg.score.overall if seg.score else 50.0) / 100.0
    role_bonus = 0.45 if (seg.score and seg.score.suggested_role == "opener") else 0.0
    keep_bonus = 0.25 if seg.review_status == "KEEP" else 0.0
    fav_bonus = 0.20 if seg.is_favorite else 0.0
    early_bonus = (1.0 - chrono_rank_norm) * 0.35 * profile.chronological_weight
    blur_pen = -0.55 if (seg.quality and ("blur" in (seg.quality.issues or []) or seg.quality.blur_score < 45.0)) else 0.0
    shaky_pen = -0.35 if (seg.quality and ("shaky" in (seg.quality.issues or []) or seg.quality.stability_score < 45.0)) else 0.0
    return aff * 1.15 + sc * 0.85 + role_bonus + keep_bonus + fav_bonus + early_bonus + blur_pen + shaky_pen


def _ending_score(seg: SceneSegment, profile: VlogProfile, chrono_rank_norm: float) -> float:
    aff = _tag_affinity(seg, profile.preferred_ending_tags, profile.preferred_ending_scales)
    sc = float(seg.score.overall if seg.score else 50.0) / 100.0
    role_bonus = 0.45 if (seg.score and seg.score.suggested_role == "ending") else 0.0
    keep_bonus = 0.20 if seg.review_status == "KEEP" else 0.0
    fav_bonus = 0.20 if seg.is_favorite else 0.0
    late_bonus = chrono_rank_norm * 0.40 * profile.chronological_weight
    blur_pen = -0.45 if (seg.quality and ("blur" in (seg.quality.issues or []) or seg.quality.blur_score < 45.0)) else 0.0
    return aff * 1.15 + sc * 0.80 + role_bonus + keep_bonus + fav_bonus + late_bonus + blur_pen


def _scale_transition_score(scale_a: str, scale_b: str) -> float:
    """Classic film grammar: varying shot scale across cuts feels smooth & intentional."""
    if scale_a == "unknown" or scale_b == "unknown":
        return 0.0
    if scale_a == scale_b:
        return -2.2
    complementary = {
        ("wide", "medium"),
        ("medium", "close_up"),
        ("close_up", "medium"),
        ("medium", "wide"),
        ("wide", "close_up"),
        ("close_up", "wide"),
        ("close_up", "extreme_close_up"),
        ("extreme_close_up", "wide"),
        ("extreme_close_up", "medium"),
    }
    if (scale_a, scale_b) in complementary:
        return 3.4
    return 1.0


def _motion_smoothness_score(a: SceneSegment, b: SceneSegment) -> float:
    score = 0.0
    if a.orientation != b.orientation:
        score -= 7.5
    diff = abs(float(a.motion_intensity or 0.0) - float(b.motion_intensity or 0.0))
    score += max(-3.0, 2.2 - diff * 4.5)
    ma = a.camera_motion or "unknown"
    mb = b.camera_motion or "unknown"
    if ma != "unknown" and mb != "unknown":
        if ma == mb:
            score += 1.2
        elif {ma, mb} <= {"static", "pan", "tilt", "zoom_in", "zoom_out"}:
            score += 1.6
    return score


def _evaluate_sequence_objective(
    order: List[SceneSegment],
    profile: VlogProfile,
    chrono_ranks: Dict[str, int],
    total_count: int,
) -> float:
    """
    Section 7.3 multi-objective sequence score combining:
      - opener & ending narrative fit
      - highlight energy arc & KEEP priority
      - capture_time chronological continuity
      - visual diversity (asset / scene_type / shot_scale)
      - transition & motion smoothness
      - audio / speech continuity
    """
    n = len(order)
    if n == 0:
        return 0.0

    denom = max(1, total_count - 1)
    total = 0.0

    # Opener & ending fit
    first = order[0]
    total += _opener_score(first, profile, chrono_ranks.get(first.segment_id, 0) / denom) * 16.0
    if n >= 2:
        last = order[-1]
        total += _ending_score(last, profile, chrono_ranks.get(last.segment_id, denom) / denom) * 16.0

    # Energy arc & user selection_order soft respect
    for idx, seg in enumerate(order):
        pos_norm = idx / max(1, n - 1)
        sc = float(seg.score.overall if seg.score else 50.0)
        # Early hook (first 25%) and climax (60%..85%) reward high highlight & KEEP shots
        if pos_norm <= 0.25 or (0.60 <= pos_norm <= 0.85):
            total += (sc / 100.0) * 4.5 * profile.highlight_weight
            if seg.review_status == "KEEP":
                total += 2.2
            if seg.is_favorite:
                total += 1.8

        # Soft respect for explicit user selection_order when assigned
        if seg.selection_order is not None:
            target_pos = min(n - 1, max(0, int(seg.selection_order)))
            dist = abs(idx - target_pos)
            total -= dist * 1.4

    # Pairwise & triple adjacency terms
    for i in range(n - 1):
        a = order[i]
        b = order[i + 1]
        ra = chrono_ranks.get(a.segment_id, i)
        rb = chrono_ranks.get(b.segment_id, i + 1)

        # 1. Chronological continuity
        if a.asset_id == b.asset_id:
            if b.source_start_us >= a.source_start_us:
                total += 5.0 * profile.chronological_weight
            else:
                # Backward jump within the exact same video clip feels unnatural
                total -= 18.0 * max(0.5, profile.chronological_weight)
        else:
            if rb >= ra:
                total += 5.5 * profile.chronological_weight
            else:
                # Penalize inversions scaled by distance
                inv_span = min(1.0, (ra - rb) / max(1.0, float(n)))
                total -= (6.5 + 8.0 * inv_span) * profile.chronological_weight

        # 2. Visual diversity vs speech continuity
        if a.asset_id == b.asset_id:
            if a.has_speech and b.has_speech and b.source_start_us >= a.source_start_us:
                total += 7.5 * profile.audio_continuity_weight
            else:
                total -= 11.5 * profile.diversity_weight
        else:
            total += 2.0 * profile.diversity_weight

        sa = (a.scene_type or "unknown").lower()
        sb = (b.scene_type or "unknown").lower()
        if sa != "unknown" and sb != "unknown":
            if sa == sb:
                total -= 4.2 * profile.diversity_weight
            else:
                total += 2.2 * profile.diversity_weight

        # 3. Shot scale & motion transition smoothness
        total += _scale_transition_score(a.shot_scale, b.shot_scale) * profile.transition_smoothness_weight
        total += _motion_smoothness_score(a, b) * profile.transition_smoothness_weight

        # 4. Audio continuity
        if a.has_speech and b.has_speech:
            if a.asset_id == b.asset_id and b.source_start_us >= a.source_start_us:
                total += 4.5 * profile.audio_continuity_weight
            elif profile.mode == "talking_head":
                total += 3.0 * profile.audio_continuity_weight
        elif a.ambient_protected and b.ambient_protected and profile.mode in ("walk", "travel"):
            total += 2.5 * profile.audio_continuity_weight

        # 5. Penalize 3+ consecutive identical assets or scene types (unless talking_head speech)
        if i >= 1:
            prev0 = order[i - 1]
            if prev0.asset_id == a.asset_id == b.asset_id and not (
                profile.mode == "talking_head" and prev0.has_speech and a.has_speech and b.has_speech
            ):
                total -= 14.0 * max(0.4, profile.diversity_weight)
            s0 = (prev0.scene_type or "unknown").lower()
            if s0 != "unknown" and s0 == sa == sb and profile.max_consecutive_same_scene <= 2:
                total -= 7.5 * profile.diversity_weight

    return total


def _order_and_optimize_segments(
    segments: List[SceneSegment],
    assets_by_id: Dict[str, MediaAsset],
    profile: VlogProfile,
) -> List[SceneSegment]:
    """
    Step 1: Rule-constrained initial narrative sequence (opener + structured body + ending).
    Step 2: Local pairwise-swap optimization (Section 7.3) until local optimum.
    """
    n = len(segments)
    if n <= 1:
        return list(segments)

    # Establish canonical chronological order & ranks
    chrono_sorted = sorted(segments, key=lambda s: _chronological_key(s, assets_by_id.get(s.asset_id)))
    chrono_ranks: Dict[str, int] = {s.segment_id: i for i, s in enumerate(chrono_sorted)}
    denom = max(1, n - 1)

    if n == 2:
        cand_a = [chrono_sorted[0], chrono_sorted[1]]
        cand_b = [chrono_sorted[1], chrono_sorted[0]]
        sa = _evaluate_sequence_objective(cand_a, profile, chrono_ranks, n)
        sb = _evaluate_sequence_objective(cand_b, profile, chrono_ranks, n)
        return cand_a if sa >= sb else cand_b

    # Pick opener & ending from rule-constrained affinity
    opener = max(
        chrono_sorted,
        key=lambda s: (_opener_score(s, profile, chrono_ranks[s.segment_id] / denom), float(s.score.overall if s.score else 0.0)),
    )
    remaining_after_open = [s for s in chrono_sorted if s.segment_id != opener.segment_id]
    ending = max(
        remaining_after_open,
        key=lambda s: (_ending_score(s, profile, chrono_ranks[s.segment_id] / denom), float(s.score.overall if s.score else 0.0)),
    )
    middle = [s for s in remaining_after_open if s.segment_id != ending.segment_id]

    # Initial body ordering per VlogProfile ordering strategy
    if profile.ordering_strategy in ("chronological_story", "journey_arc", "walking_rhythm"):
        # Already in chronological order; if user explicitly set selection_order on all, respect it
        if all(s.selection_order is not None for s in middle):
            middle.sort(key=lambda s: (int(s.selection_order or 0), chrono_ranks[s.segment_id]))
    elif profile.ordering_strategy == "narrative_speech":
        # Keep speech segments chronologically grouped, interleave non-speech breathers
        speech_mid = [s for s in middle if s.has_speech]
        broll_mid = [s for s in middle if not s.has_speech]
        if speech_mid and broll_mid:
            interleaved: List[SceneSegment] = []
            step = max(1, len(speech_mid) // (len(broll_mid) + 1))
            b_idx = 0
            for idx, sp in enumerate(speech_mid):
                interleaved.append(sp)
                if b_idx < len(broll_mid) and (idx + 1) % step == 0:
                    interleaved.append(broll_mid[b_idx])
                    b_idx += 1
            interleaved.extend(broll_mid[b_idx:])
            middle = interleaved
    elif profile.ordering_strategy == "tasting_sequence":
        # Wide/establishing -> medium -> close-up food shots -> reactions, respecting capture order within tiers
        scale_rank = {"wide": 0, "medium": 1, "close_up": 2, "extreme_close_up": 2, "unknown": 1}
        middle.sort(key=lambda s: (scale_rank.get(s.shot_scale, 1), chrono_ranks[s.segment_id]))
    else:
        # highlight_arc: keep chronological spine unless explicit selection_order
        if any(s.selection_order is not None for s in middle):
            middle.sort(
                key=lambda s: (
                    0 if s.selection_order is not None else 1,
                    int(s.selection_order) if s.selection_order is not None else chrono_ranks[s.segment_id],
                )
            )

    order = [opener] + middle + [ending]
    best_obj = _evaluate_sequence_objective(order, profile, chrono_ranks, n)

    # Local pairwise-swap optimization (Section 7.3)
    max_passes = 16
    for _pass in range(max_passes):
        improved = False
        # Optimize middle swaps (1 .. n-2), plus allow opener/ending swaps if n >= 4
        lo = 0 if n >= 4 else 1
        hi = n if n >= 4 else n - 1
        for i in range(lo, hi - 1):
            for j in range(i + 1, hi):
                # Limit long-range swaps for huge plans to keep deterministic O(n*k) speed
                if n > 30 and (j - i) > 12:
                    continue
                order[i], order[j] = order[j], order[i]
                cand_obj = _evaluate_sequence_objective(order, profile, chrono_ranks, n)
                if cand_obj > best_obj + 1e-4:
                    best_obj = cand_obj
                    improved = True
                else:
                    order[i], order[j] = order[j], order[i]
        if not improved:
            break

    return order


def _trim_window_for_target(
    seg: SceneSegment,
    target_dur_sec: float,
) -> Tuple[int, int]:
    """
    Gently trim a segment's preferred [win_s, win_e] window down to `target_dur_sec`
    while anchoring speech clips from the start and centering non-speech shots around
    their suggested/middle highlight region.
    """
    win_s, win_e, _user_trimmed = resolve_segment_window_us(seg)
    cur_us = max(100_000, win_e - win_s)
    target_us = max(250_000, sec_to_us(target_dur_sec))
    if cur_us <= target_us:
        return win_s, win_e

    if seg.has_speech:
        # Keep beginning of utterance intact so dialogue doesn't start mid-word
        return win_s, win_s + target_us

    # Anchor around suggested center if available, otherwise center of window
    sug_s = seg.score.suggested_in_us if seg.score else None
    sug_e = seg.score.suggested_out_us if seg.score else None
    if sug_s is not None and sug_e is not None and sug_e > sug_s:
        center = (max(win_s, int(sug_s)) + min(win_e, int(sug_e))) // 2
    else:
        center = (win_s + win_e) // 2

    half = target_us // 2
    new_s = max(win_s, center - half)
    new_e = new_s + target_us
    if new_e > win_e:
        new_e = win_e
        new_s = max(win_s, new_e - target_us)
    return new_s, new_e


def _assign_audio_policy(seg: SceneSegment, profile: VlogProfile, track: str) -> str:
    if track != "V1":
        return "mute_broll"
    if seg.has_speech:
        return profile.speech_audio_policy
    if seg.ambient_protected:
        return profile.ambient_audio_policy
    return profile.default_audio_policy


def _assign_transition(
    idx: int,
    total_v1: int,
    prev_seg: Optional[SceneSegment],
    cur_seg: SceneSegment,
    profile: VlogProfile,
    transition_style: str,
) -> Tuple[str, float]:
    if transition_style == "cut_only":
        return "none", 0.0

    tp = profile.transition_policy or {}
    base_dur = float(tp.get("default_duration", 0.35))
    prefer_hard_speech = bool(tp.get("prefer_hard_cut_on_speech", True))

    if idx == 0:
        if transition_style == "rhythmic":
            return ("fade", 0.25) if tp.get("opener_in", "fade") != "none" else ("none", 0.0)
        opener_tr = str(tp.get("opener_in", "fade"))
        return (opener_tr, base_dur) if opener_tr != "none" else ("none", 0.0)

    assert prev_seg is not None
    # Hard cut during continuous speech to preserve crisp vocal rhythm
    if prefer_hard_speech and (prev_seg.has_speech and cur_seg.has_speech):
        return "none", 0.0

    # Ending transition if appropriate
    if idx == total_v1 - 1:
        end_tr = str(tp.get("ending_in", "dissolve"))
        if transition_style == "rhythmic" and end_tr == "fadeblack":
            return "fadeblack", 0.30
        if end_tr in ("fade", "dissolve", "fadeblack"):
            return end_tr, min(0.40, base_dur)
        return "none", 0.0

    same_scene = (
        prev_seg.asset_id == cur_seg.asset_id
        or (
            (prev_seg.scene_type or "unknown") != "unknown"
            and prev_seg.scene_type == cur_seg.scene_type
        )
    )

    if transition_style == "rhythmic":
        return ("dissolve", 0.25) if not same_scene else ("none", 0.0)

    # gentle_dissolve
    if not same_scene:
        sc_tr = str(tp.get("scene_change_type", "dissolve"))
        return (sc_tr, base_dur) if sc_tr != "none" else ("none", 0.0)
    same_tr = str(tp.get("same_scene_type", "none"))
    return (same_tr, min(0.35, base_dur)) if same_tr != "none" else ("none", 0.0)


def _match_subtitle_ids(project: ProjectState, asset_id: str, src_s: float, src_e: float) -> List[str]:
    matched: List[str] = []
    for sub in project.subtitles or []:
        if sub.deleted or sub.is_silence or not (sub.text or "").strip():
            continue
        if sub.asset_id != asset_id:
            continue
        ov = min(float(sub.source_end), src_e) - max(float(sub.source_start), src_s)
        if ov >= 0.08:
            matched.append(sub.id)
    return matched


def _clip_reason(seg: SceneSegment, role: str, profile: VlogProfile, track: str) -> str:
    parts: List[str] = []
    role_map = {
        "opener": "开场定调",
        "body": "主线推进",
        "broll": "空镜/B-roll 补充" if track == "V1" else "V2 画中画 B-roll 建议",
        "transition": "转场过渡",
        "ending": "收尾定格",
    }
    parts.append(role_map.get(role, "主体镜头"))
    if seg.review_status == "KEEP":
        parts.append("用户保留(KEEP)")
    elif seg.review_status == "MAYBE":
        parts.append("待定补位(MAYBE)")
    if seg.is_favorite:
        parts.append("收藏星标")
    if seg.score and seg.score.overall > 0:
        parts.append(f"综合分 {seg.score.overall:.0f}")
    if seg.score and seg.score.reasons:
        parts.append(seg.score.reasons[0])
    elif seg.scene_type and seg.scene_type != "unknown":
        parts.append(f"场景:{seg.scene_type}")
    return " · ".join(parts)


def generate_edit_plan(
    project: ProjectState,
    segments: List[SceneSegment],
    req: GenerateEditPlanRequest,
) -> EditPlan:
    """
    Generate a pure declarative, validated `EditPlan` for a VlogCut Studio project.
    NEVER emits FFmpeg commands.
    """
    profile = get_vlog_profile(req.vlog_mode)
    assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in (project.assets or [])}
    warnings: List[str] = []

    # Guard against stale segments pointing to deleted assets
    valid_segments: List[SceneSegment] = []
    orphan_count = 0
    for seg in segments:
        if seg.asset_id in assets_by_id:
            valid_segments.append(seg)
        else:
            orphan_count += 1
    if orphan_count > 0:
        warnings.append(f"已忽略 {orphan_count} 个关联素材已从工程移除的孤立片段。")

    story = req.story_mode or bool(req.story_brief.strip()) or req.target_aspect != "auto" or req.refine_moments or req.duration_mode=="content"
    reasons, story_settings = {}, {}
    if story:
        selected, reasons, story_settings, select_warnings = choose_story(project, valid_segments, req)
    else:
        selected, select_warnings = select_shots_for_plan(valid_segments, req)
    warnings.extend(select_warnings)

    plan_id = f"plan_{uuid.uuid4().hex[:10]}"
    seq_name = (req.sequence_name or "").strip() or f"AI粗剪·{profile.label_zh}({int(round(req.target_duration_sec))}s)"
    if story and not (req.sequence_name or "").strip():
        seq_name = f"AI故事·{profile.label_zh}" + ("" if req.content_first else f"（{req.target_duration_sec:g}秒）")

    if not selected:
        return EditPlan(
            plan_id=plan_id,
            project_id=project.id,
            vlog_mode=req.vlog_mode,
            target_duration_sec=float(req.target_duration_sec),
            estimated_duration_sec=0.0,
            sequence_name=seq_name,
            project_settings={
                "aspect_ratio": project.aspect_ratio,
                "fps": project.fps,
                "vlog_profile": profile.mode,
                "ordering_strategy": profile.ordering_strategy,
                **story_settings,
            },
            selected_segments=[],
            clips=[],
            audio_policy={
                "default": profile.default_audio_policy,
                "speech": profile.speech_audio_policy,
                "ambient": profile.ambient_audio_policy,
            },
            transition_policy={
                "style": req.transition_style,
                **profile.transition_policy,
            },
            subtitle_references=[],
            warnings=warnings,
            explanation="当前工程没有符合条件的可用镜头，未能生成粗剪方案。"
            + (" " + " ".join(warnings) if warnings else ""),
            created_at=_now_iso(),
        )

    # Optional V2 B-roll split in talking_head mode when long V1 speech anchors exist
    v1_candidates = list(selected)
    v2_broll_candidates: List[SceneSegment] = []
    if not story and profile.allow_v2_broll and len(selected) >= 4:
        speech_clips = [s for s in selected if s.has_speech]
        non_speech_brolls = [
            s
            for s in selected
            if not s.has_speech
            and (
                (s.score and s.score.suggested_role == "broll")
                or s.shot_scale in ("close_up", "extreme_close_up")
            )
        ]
        # Keep non-speech B-roll on V2 only if there are at least 2 speech clips >= 5s to cover
        long_speech = [s for s in speech_clips if estimate_planned_duration_sec(s, profile) >= 5.0]
        if len(speech_clips) >= 2 and long_speech and non_speech_brolls:
            max_v2 = min(2, len(long_speech), len(non_speech_brolls))
            # Never move the sole KEEP opener/ending away from V1 if fewer than 3 V1 would remain
            if len(selected) - max_v2 >= 3:
                v2_broll_candidates = sorted(
                    non_speech_brolls,
                    key=lambda s: float(s.score.overall if s.score else 0.0),
                    reverse=True,
                )[:max_v2]
                v2_ids = {s.segment_id for s in v2_broll_candidates}
                v1_candidates = [s for s in selected if s.segment_id not in v2_ids]

    # Order & optimize V1 sequence (Section 7.3)
    ordered_v1 = v1_candidates if story else _order_and_optimize_segments(v1_candidates, assets_by_id, profile)

    # Compute gentle per-clip windows & fit to target_duration_sec
    v1_windows: List[Tuple[int, int, bool]] = []
    for seg in ordered_v1:
        win_s, win_e, user_trimmed = resolve_segment_window_us(seg)
        if story and user_trimmed:
            v1_windows.append((win_s, win_e, True))
            continue
        if seg.media_type == "image":
            img_sec = max(profile.min_clip_sec, min(profile.ideal_clip_sec, us_to_sec(win_e - win_s) or 3.5))
            v1_windows.append((0, sec_to_us(img_sec), user_trimmed))
            continue
        cap = profile.speech_max_clip_sec if seg.has_speech else profile.max_clip_sec
        cur_sec = us_to_sec(win_e - win_s)
        if not user_trimmed and cur_sec > cap:
            win_s, win_e = _trim_window_for_target(seg, cap)
        v1_windows.append((win_s, win_e, user_trimmed))

    # Proportional gentle duration scaling if total V1 exceeds target_duration_sec * 1.06
    total_v1_raw = sum(us_to_sec(e - s) for s, e, _ in v1_windows)
    target_sec = float(req.target_duration_sec)
    if story:
        transitions = [
            _assign_transition(i, len(ordered_v1), ordered_v1[i-1] if i else None, seg, profile, req.transition_style)
            for i, seg in enumerate(ordered_v1)
        ]
        if req.content_first:
            ordered_v1, v1_windows = content_windows(ordered_v1, v1_windows, profile, _trim_window_for_target,
                                                     story_settings["dialogue_ranges"], warnings)
        else:
            v1_windows = fit_story_windows(ordered_v1, v1_windows, profile, target_sec,
                                           transitions, _trim_window_for_target, story_settings["dialogue_ranges"])
        if req.refine_moments:
            story_settings["refined_count"] = refine_windows(
                ordered_v1, v1_windows, assets_by_id, reasons, req, warnings)
    elif total_v1_raw > target_sec * 1.06 and len(ordered_v1) > 0:
        excess = total_v1_raw - target_sec
        # Compute trimmable slack per clip (protect speech & user-trimmed clips more gently)
        slacks: List[float] = []
        for seg, (ws, we, ut) in zip(ordered_v1, v1_windows):
            dur = us_to_sec(we - ws)
            floor = max(1.0, profile.min_clip_sec)
            if ut:
                floor = max(floor, dur * 0.78)
            elif seg.has_speech:
                floor = max(floor, min(dur, profile.min_clip_sec * 1.35))
            slacks.append(max(0.0, dur - floor))
        total_slack = sum(slacks)
        if total_slack > 0.2:
            ratio = min(1.0, excess / total_slack)
            new_windows: List[Tuple[int, int, bool]] = []
            for seg, (ws, we, ut), slack in zip(ordered_v1, v1_windows, slacks):
                if slack > 0.05:
                    dur = us_to_sec(we - ws)
                    new_dur = max(1.0, dur - slack * ratio)
                    if seg.media_type == "image":
                        new_windows.append((0, sec_to_us(new_dur), ut))
                    else:
                        ns, ne = _trim_window_for_target(seg, new_dur)
                        new_windows.append((ns, ne, ut))
                else:
                    new_windows.append((ws, we, ut))
            v1_windows = new_windows

    # Build V1 PlannedClipEntries with exact transition overlap timeline positions
    clips_out: List[PlannedClipEntry] = []
    all_subtitle_refs: List[str] = []
    seen_sub_ids: set[str] = set()

    cursor = 0.0
    prev_dur = 0.0
    n_v1 = len(ordered_v1)
    caption_project = project.model_copy(update={"subtitles": source_captions(project)}) if story else project

    for idx, (seg, (ws, we, _ut)) in enumerate(zip(ordered_v1, v1_windows)):
        asset = assets_by_id.get(seg.asset_id)
        asset_name = seg.asset_name or (asset.name if asset else seg.asset_id)

        if idx == 0:
            role = "opener"
        elif idx == n_v1 - 1 and n_v1 >= 2:
            role = "ending"
        elif seg.score and seg.score.suggested_role in ("broll", "transition"):
            role = seg.score.suggested_role
        elif not seg.has_speech and seg.shot_scale in ("close_up", "extreme_close_up"):
            role = "broll"
        else:
            role = "body"

        src_s = us_to_sec(ws)
        src_e = us_to_sec(we)
        dur = max(0.1, round(src_e - src_s, 4))

        prev_seg = ordered_v1[idx - 1] if idx > 0 else None
        tr_type, tr_dur = _assign_transition(idx, n_v1, prev_seg, seg, profile, req.transition_style)
        if idx > 0 and tr_type != "none":
            ov = compute_transition_overlap(tr_type, tr_dur, prev_dur, dur, cursor)
            # Clamp transition_duration to safe overlap window
            tr_dur = round(min(tr_dur, max(0.1, ov)), 3) if ov >= 0.1 else 0.0
            if tr_dur < 0.1:
                tr_type = "none"
                ov = 0.0
        else:
            ov = 0.0

        tl_start = round(max(0.0, cursor - ov), 4)
        tl_end = round(tl_start + dur, 4)
        cursor = tl_end
        prev_dur = dur

        audio_pol = _assign_audio_policy(seg, profile, "V1")
        sub_ids = _match_subtitle_ids(caption_project, seg.asset_id, src_s, src_e)
        for sid in sub_ids:
            if sid not in seen_sub_ids:
                seen_sub_ids.add(sid)
                all_subtitle_refs.append(sid)

        clips_out.append(
            PlannedClipEntry(
                order=idx,
                segment_id=seg.segment_id,
                asset_id=seg.asset_id,
                asset_name=asset_name,
                track="V1",
                source_start_us=ws,
                source_end_us=we,
                source_start=src_s,
                source_end=src_e,
                timeline_start=tl_start,
                timeline_end=tl_end,
                role=role,  # type: ignore[arg-type]
                score=round(float(seg.score.overall if seg.score else 0.0), 2),
                audio_policy=audio_pol,  # type: ignore[arg-type]
                transition_in=tr_type,  # type: ignore[arg-type]
                transition_duration=round(tr_dur, 3),
                subtitle_ids=sub_ids,
                reason=reasons.get(seg.segment_id) or _clip_reason(seg, role, profile, "V1"),
                thumbnail_url=thumbnail_url(project.id, asset, ws, we) if story and asset else "",
            )
        )

    estimated_duration_sec = round(cursor, 3)
    if story:
        if req.content_first:
            target_sec = estimated_duration_sec
        choose_finish(project, ordered_v1, clips_out, estimated_duration_sec, req, story_settings, warnings)
    if story and estimated_duration_sec < target_sec - 0.5:
        warnings.append(f"符合条件的可用片段按当前节奏只能剪到 {estimated_duration_sec:g} 秒。可放宽主题或画幅。")
    if story and estimated_duration_sec > target_sec + 0.5:
        warnings.append("为保留人工入出点和最短镜头长度，方案超过目标时长。可移除部分镜头。")

    # Optionally overlay V2 B-roll suggestions cleanly onto long V1 speech segments
    if v2_broll_candidates:
        v1_speech_anchors = [
            (entry, seg)
            for entry, seg in zip(clips_out, ordered_v1)
            if seg.has_speech and (entry.timeline_end - entry.timeline_start) >= 4.5
        ]
        last_v2_end = 0.0
        for b_idx, b_seg in enumerate(v2_broll_candidates):
            if b_idx >= len(v1_speech_anchors):
                break
            anchor_entry, _anchor_seg = v1_speech_anchors[b_idx]
            anchor_dur = anchor_entry.timeline_end - anchor_entry.timeline_start
            b_dur = min(3.2, max(1.6, anchor_dur * 0.45))
            ws, we = _trim_window_for_target(b_seg, b_dur)
            src_s = us_to_sec(ws)
            src_e = us_to_sec(we)
            actual_dur = max(0.2, round(src_e - src_s, 4))
            tl_s = round(max(last_v2_end + 0.3, anchor_entry.timeline_start + max(0.8, (anchor_dur - actual_dur) * 0.5)), 4)
            tl_e = round(tl_s + actual_dur, 4)
            if tl_e > estimated_duration_sec + 0.05:
                continue
            last_v2_end = tl_e
            b_asset = assets_by_id.get(b_seg.asset_id)
            clips_out.append(
                PlannedClipEntry(
                    order=len(clips_out),
                    segment_id=b_seg.segment_id,
                    asset_id=b_seg.asset_id,
                    asset_name=b_seg.asset_name or (b_asset.name if b_asset else b_seg.asset_id),
                    track="V2",
                    source_start_us=ws,
                    source_end_us=we,
                    source_start=src_s,
                    source_end=src_e,
                    timeline_start=tl_s,
                    timeline_end=tl_e,
                    role="broll",
                    score=round(float(b_seg.score.overall if b_seg.score else 0.0), 2),
                    audio_policy="mute_broll",
                    transition_in="fade" if req.transition_style != "cut_only" else "none",
                    transition_duration=0.25 if req.transition_style != "cut_only" else 0.0,
                    subtitle_ids=[],
                    reason=_clip_reason(b_seg, "broll", profile, "V2"),
                )
            )

    # Compose clear Chinese explanation
    all_used_segs = ordered_v1 + v2_broll_candidates[: max(0, len(clips_out) - len(ordered_v1))]
    keep_cnt = sum(1 for s in all_used_segs if s.review_status == "KEEP")
    maybe_cnt = sum(1 for s in all_used_segs if s.review_status == "MAYBE")
    unrev_cnt = sum(1 for s in all_used_segs if s.review_status == "UNREVIEWED")
    unique_assets = len({c.asset_id for c in clips_out})
    unique_scenes = len({s.scene_type for s in all_used_segs if (s.scene_type or "unknown") != "unknown"})
    v2_cnt = sum(1 for c in clips_out if c.track != "V1")

    opener_name = clips_out[0].asset_name if clips_out else ""
    ending_v1 = [c for c in clips_out if c.track == "V1"][-1]
    ending_name = ending_v1.asset_name if ending_v1 else ""

    explanation_parts = [
        f"已按「{profile.label_zh}」模式（策略：{profile.ordering_strategy}）生成粗剪规划，共编排 {len(clips_out)} 个片段"
        + (f"（含 {v2_cnt} 个 V2 B-roll 建议）" if v2_cnt else ""),
        f"预计总时长 {estimated_duration_sec:.1f}s（目标 {target_sec:.0f}s），覆盖 {unique_assets} 个源素材"
        + (f"、{unique_scenes} 类场景" if unique_scenes > 0 else ""),
        f"素材构成：用户保留(KEEP) {keep_cnt} 个、待定(MAYBE) {maybe_cnt} 个、未审阅高分补位 {unrev_cnt} 个",
        f"叙事结构：以「{opener_name}」开场定调，经由局部成对交换优化时间连贯性与镜头景别节奏，最终以「{ending_name}」收尾",
        f"音画策略：转场风格 {req.transition_style}，口播片段启用 vocals_focus，环境声保护片段启用 ambient_bed"
        + (f"，已自动关联 {len(all_subtitle_refs)} 条工程字幕" if all_subtitle_refs else ""),
    ]

    if story:
        explanation_parts = [
            f"按{'故事描述' if req.story_brief.strip() else '拍摄顺序'}从 {unique_assets} 个素材选出 {n_v1} 镜，"
            f"预计 {estimated_duration_sec:g} 秒" + ("，按内容定长" if req.content_first else f"，目标 {target_sec:g} 秒"),
            f"已保留 {keep_cnt} 镜，待定 {maybe_cnt} 镜，未审阅 {unrev_cnt} 镜",
        ]
        if req.refine_moments:
            explanation_parts.append(f"依据代理画面变化调整了 {story_settings['refined_count']} 镜的入出点")
        story_settings["auto_subtitles"] = req.auto_subtitles
        if req.auto_subtitles:
            from planning.story_subtitles import caption_shots
            caption_shots(project, clips_out, warnings)
            added = [s.id for c in clips_out for s in c.generated_subtitles]
            all_subtitle_refs.extend(added)
            explanation_parts.append(f"共关联 {len(all_subtitle_refs)} 条字幕，其中本机识别 {len(added)} 条")

    plan = EditPlan(
        plan_id=plan_id,
        project_id=project.id,
        vlog_mode=req.vlog_mode,
        target_duration_sec=target_sec,
        estimated_duration_sec=estimated_duration_sec,
        sequence_name=seq_name,
        project_settings={
            "aspect_ratio": project.aspect_ratio,
            "fps": project.fps,
            "vlog_profile": profile.mode,
            "vlog_profile_label": profile.label_zh,
            "ordering_strategy": profile.ordering_strategy,
            "v1_clip_count": n_v1,
            "v2_clip_count": v2_cnt,
            **story_settings,
        },
        selected_segments=[c.segment_id for c in clips_out],
        clips=clips_out,
        audio_policy={
            "default": profile.default_audio_policy,
            "speech": profile.speech_audio_policy,
            "ambient": profile.ambient_audio_policy,
            "v2_broll": "mute_broll",
        },
        transition_policy={
            "style": req.transition_style,
            **profile.transition_policy,
        },
        subtitle_references=all_subtitle_refs,
        warnings=warnings,
        explanation=("。" if story else "；").join(explanation_parts) + "。",
        created_at=_now_iso(),
    )

    # Self-validate so returned EditPlan always surfaces any structural advisories
    val_issues = validate_edit_plan(plan, project, segments=valid_segments)
    _val_errs, val_warns = split_validation_issues(val_issues)
    if story and _val_errs:
        raise ValueError("故事粗剪未通过校验。" + " ".join(_val_errs[:3]))
    for w in val_warns:
        if w not in plan.warnings:
            plan.warnings.append(w)

    return plan
