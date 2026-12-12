"""
Explainable shot selector for VlogCut Studio Auto Rough-Cut (`shot_selector.py`).

Rules enforced:
  1. Strictly excludes `review_status == "REJECT"`.
  2. Suppresses non-recommended siblings in `duplicate_group_id` groups
     (while NEVER suppressing segments explicitly marked `KEEP` by the user).
  3. Prioritizes `review_status == "KEEP"` (never auto-drops KEEP unless target
     duration genuinely overflows, in which case emits an explicit warning).
  4. Respects `req.include_maybe` and `req.only_reviewed_keep`.
  5. Fills remaining duration budget using greedy selection with diminishing
     marginal utility for repeated `asset_id`, `scene_type`, and `shot_scale`.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from typing import Dict, List, Optional, Tuple

from inspection_schemas import (
    GenerateEditPlanRequest,
    SceneSegment,
    sec_to_us,
    us_to_sec,
)
from planning.vlog_profile import VlogProfile, get_vlog_profile


def resolve_segment_window_us(seg: SceneSegment) -> Tuple[int, int, bool]:
    """
    Resolve preferred [start_us, end_us] window for a segment and whether it is user-trimmed.
    Priority:
      1. User trim (`trim_start_us` / `trim_end_us` or float `trim_start` / `trim_end`)
      2. AI highlight `suggested_in_us` / `suggested_out_us` (if valid within source bounds)
      3. Full segment `[source_start_us, source_end_us]`
    """
    src_s = max(0, int(seg.source_start_us))
    src_e = max(src_s, int(seg.source_end_us))
    if src_e <= src_s and seg.source_end > seg.source_start:
        src_s = sec_to_us(seg.source_start)
        src_e = sec_to_us(seg.source_end)

    user_trimmed = False
    win_s, win_e = src_s, src_e

    has_trim_s = seg.trim_start_us is not None or seg.trim_start is not None
    has_trim_e = seg.trim_end_us is not None or seg.trim_end is not None
    if has_trim_s or has_trim_e:
        t_s = (
            int(seg.trim_start_us)
            if seg.trim_start_us is not None
            else (sec_to_us(seg.trim_start) if seg.trim_start is not None else src_s)
        )
        t_e = (
            int(seg.trim_end_us)
            if seg.trim_end_us is not None
            else (sec_to_us(seg.trim_end) if seg.trim_end is not None else src_e)
        )
        t_s = max(src_s, min(src_e, t_s))
        t_e = max(t_s, min(src_e, t_e))
        if t_e - t_s >= 100_000:  # >= 0.1s
            return t_s, t_e, True

    sug_s = seg.score.suggested_in_us if seg.score else None
    sug_e = seg.score.suggested_out_us if seg.score else None
    if sug_s is not None and sug_e is not None:
        cs = max(src_s, min(src_e, int(sug_s)))
        ce = max(cs, min(src_e, int(sug_e)))
        if ce - cs >= 400_000:  # >= 0.4s
            win_s, win_e = cs, ce

    return win_s, win_e, user_trimmed


def estimate_planned_duration_sec(seg: SceneSegment, profile: VlogProfile) -> float:
    """Estimate planned duration on the timeline after gentle pacing cap."""
    win_s, win_e, user_trimmed = resolve_segment_window_us(seg)
    raw_sec = max(0.1, us_to_sec(win_e - win_s))
    if seg.media_type == "image":
        return max(profile.min_clip_sec, min(profile.ideal_clip_sec, raw_sec if raw_sec >= 0.8 else 3.5))
    cap = profile.speech_max_clip_sec if seg.has_speech else profile.max_clip_sec
    if user_trimmed:
        # Respect user trim tightly, only softly capping extremely long trims in estimates
        return min(raw_sec, max(cap * 1.35, raw_sec))
    return min(raw_sec, cap)


def _segment_text_blob(seg: SceneSegment) -> str:
    parts = [
        seg.scene_type or "",
        seg.summary or "",
        seg.asset_name or "",
        " ".join(seg.tags or []),
        " ".join(seg.subjects or []),
        " ".join(seg.actions or []),
    ]
    return " ".join(parts).lower()


def _tag_affinity(seg: SceneSegment, preferred_tags: List[str], preferred_scales: List[str]) -> float:
    blob = _segment_text_blob(seg)
    hits = sum(1 for t in preferred_tags if t.lower() in blob)
    scale_bonus = 0.35 if seg.shot_scale in preferred_scales else 0.0
    return min(1.0, hits * 0.28 + scale_bonus)


def _deduplicate_candidates(
    segments: List[SceneSegment],
) -> Tuple[List[SceneSegment], int]:
    """
    Suppress non-recommended siblings in duplicate groups while strictly preserving
    all user-marked KEEP segments.
    """
    grouped: Dict[str, List[SceneSegment]] = defaultdict(list)
    singles: List[SceneSegment] = []

    for seg in segments:
        gid = (seg.duplicate_group_id or "").strip()
        if gid:
            grouped[gid].append(seg)
        else:
            singles.append(seg)

    kept: List[SceneSegment] = list(singles)
    suppressed_count = 0

    for _gid, members in grouped.items():
        if len(members) <= 1:
            kept.extend(members)
            continue

        user_keeps = [m for m in members if m.review_status == "KEEP"]
        if user_keeps:
            # Never auto-drop user KEEP; suppress non-KEEP siblings in the same duplicate group
            kept.extend(user_keeps)
            suppressed_count += len(members) - len(user_keeps)
            continue

        # No user KEEP in group -> pick recommended representative (or highest score)
        members_sorted = sorted(
            members,
            key=lambda m: (
                1 if m.is_duplicate_recommended else 0,
                1 if m.is_favorite else 0,
                1 if m.review_status == "MAYBE" else 0,
                float(m.score.overall if m.score else 0.0),
                float(m.quality.blur_score if m.quality else 0.0),
                m.segment_id,
            ),
            reverse=True,
        )
        kept.append(members_sorted[0])
        suppressed_count += len(members_sorted) - 1

    return kept, suppressed_count


def _base_utility(seg: SceneSegment, profile: VlogProfile) -> float:
    score_overall = float(seg.score.overall if seg.score else 50.0)
    util = score_overall * (0.65 + 0.35 * profile.highlight_weight)

    if seg.review_status == "KEEP":
        util += profile.keep_priority_bonus
    elif seg.review_status == "MAYBE":
        util += 5.0

    if seg.is_favorite:
        util += 12.0

    if profile.mode == "talking_head" and seg.has_speech:
        util += 14.0
    elif seg.has_speech:
        util += 4.0

    if seg.ambient_protected and profile.mode in ("walk", "travel", "food", "daily"):
        util += 6.0

    issues = set(seg.quality.issues or []) if seg.quality else set()
    if "blur" in issues or (seg.quality and seg.quality.blur_score < 42.0):
        util -= 14.0
    if "shaky" in issues or (seg.quality and seg.quality.stability_score < 42.0):
        util -= 11.0
    if "overexposed" in issues or "underexposed" in issues:
        util -= 6.0
    if "noisy_audio" in issues and seg.has_speech:
        util -= 6.0

    return max(1.0, util)


def _greedy_diverse_select(
    candidates: List[SceneSegment],
    budget_sec: float,
    profile: VlogProfile,
    existing_selected: List[SceneSegment],
    is_keep_overflow: bool = False,
) -> Tuple[List[SceneSegment], float]:
    """
    Greedy selection with diminishing marginal utility for repeated assets,
    scene types, and shot scales.
    """
    asset_counts: Counter[str] = Counter(s.asset_id for s in existing_selected)
    scene_counts: Counter[str] = Counter(
        s.scene_type for s in existing_selected if (s.scene_type or "unknown") != "unknown"
    )
    scale_counts: Counter[str] = Counter(
        s.shot_scale for s in existing_selected if (s.shot_scale or "unknown") != "unknown"
    )

    has_opener = any(
        _tag_affinity(s, profile.preferred_opener_tags, profile.preferred_opener_scales) >= 0.35
        for s in existing_selected
    )
    has_ending = any(
        _tag_affinity(s, profile.preferred_ending_tags, profile.preferred_ending_scales) >= 0.35
        for s in existing_selected
    )

    remaining = list(candidates)
    chosen: List[SceneSegment] = []
    used_sec = 0.0
    hard_cap = budget_sec * 1.12

    while remaining and used_sec < budget_sec * 0.96:
        best_idx: Optional[int] = None
        best_marginal = -1e9
        best_dur = 0.0

        for idx, seg in enumerate(remaining):
            est_dur = estimate_planned_duration_sec(seg, profile)
            if is_keep_overflow:
                est_dur = min(est_dur, max(profile.min_clip_sec, profile.ideal_clip_sec))

            # Avoid blowing way past target duration unless we have nothing selected yet
            if (chosen or existing_selected) and (used_sec + est_dur > hard_cap):
                # Allow if trimming to min_clip_sec could still fit nicely
                if used_sec + profile.min_clip_sec > hard_cap:
                    continue

            base = _base_utility(seg, profile)
            if is_keep_overflow and seg.selection_order is not None:
                # Preserve explicit user selection ordering preference when KEEP overflows
                base += max(0.0, 12.0 - 0.5 * float(seg.selection_order))

            div_w = profile.diversity_weight
            a_cnt = asset_counts[seg.asset_id]
            s_cnt = scene_counts[seg.scene_type] if (seg.scene_type or "unknown") != "unknown" else 0
            sc_cnt = scale_counts[seg.shot_scale] if (seg.shot_scale or "unknown") != "unknown" else 0

            # Diminishing marginal utility for repeated asset / scene / scale
            asset_decay = 1.0 / (1.0 + 0.50 * div_w * a_cnt)
            scene_decay = 1.0 / (1.0 + 0.38 * div_w * s_cnt)
            scale_decay = 1.0 / (1.0 + 0.20 * div_w * sc_cnt)

            marginal = base * asset_decay * scene_decay * scale_decay

            # Cross-asset & cross-scene novelty bonus
            if a_cnt == 0:
                marginal += 7.0 * div_w
            if (seg.scene_type or "unknown") != "unknown" and s_cnt == 0:
                marginal += 5.0 * div_w

            # Role coverage bonus for opener / ending
            if not has_opener:
                op_aff = _tag_affinity(seg, profile.preferred_opener_tags, profile.preferred_opener_scales)
                if op_aff >= 0.35 or (seg.score and seg.score.suggested_role == "opener"):
                    marginal += 6.0
            if not has_ending:
                end_aff = _tag_affinity(seg, profile.preferred_ending_tags, profile.preferred_ending_scales)
                if end_aff >= 0.35 or (seg.score and seg.score.suggested_role == "ending"):
                    marginal += 5.0

            # Slight efficiency normalization so excessively long clips don't monopolize utility per second
            dur_norm = max(1.0, (est_dur / max(1.0, profile.ideal_clip_sec)) ** 0.22)
            marginal /= dur_norm

            if marginal > best_marginal:
                best_marginal = marginal
                best_idx = idx
                best_dur = est_dur

        if best_idx is None:
            break

        picked = remaining.pop(best_idx)
        chosen.append(picked)
        used_sec += best_dur
        asset_counts[picked.asset_id] += 1
        if (picked.scene_type or "unknown") != "unknown":
            scene_counts[picked.scene_type] += 1
        if (picked.shot_scale or "unknown") != "unknown":
            scale_counts[picked.shot_scale] += 1
        if not has_opener and _tag_affinity(picked, profile.preferred_opener_tags, profile.preferred_opener_scales) >= 0.35:
            has_opener = True
        if not has_ending and _tag_affinity(picked, profile.preferred_ending_tags, profile.preferred_ending_scales) >= 0.35:
            has_ending = True

    return chosen, used_sec


def eligible_shots(
    segments: List[SceneSegment],
    req: GenerateEditPlanRequest,
) -> Tuple[List[SceneSegment], List[str]]:
    """Apply reviewer decisions before either ranking strategy sees candidates."""
    warnings: List[str] = []

    if not segments:
        warnings.append("当前工程尚无已分析的镜头片段，请先执行 AI 看片分析。")
        return [], warnings

    # 1. Strict REJECT exclusion + valid positive duration filter
    non_rejected: List[SceneSegment] = []
    for seg in segments:
        if seg.review_status == "REJECT":
            continue
        win_s, win_e, _ = resolve_segment_window_us(seg)
        if win_e - win_s < 100_000 and seg.media_type != "image":
            continue
        non_rejected.append(seg)

    if not non_rejected:
        warnings.append("所有镜头均已被标记为 REJECT（排除）或无有效时长，无法生成粗剪计划。")
        return [], warnings

    # 2. Respect include_maybe / only_reviewed_keep
    eligible: List[SceneSegment] = []
    for seg in non_rejected:
        if seg.review_status == "KEEP":
            eligible.append(seg)
        elif req.only_reviewed_keep:
            continue
        elif seg.review_status == "MAYBE":
            if req.include_maybe:
                eligible.append(seg)
        else:  # UNREVIEWED
            eligible.append(seg)

    if not eligible:
        if req.only_reviewed_keep:
            warnings.append("已开启「仅使用已保留(KEEP)镜头」，但当前工程没有任何 KEEP 镜头，请先标记保留镜头。")
        else:
            warnings.append("当前筛选条件下没有可用镜头。")
        return [], warnings

    return eligible, warnings


def select_shots_for_plan(
    segments: List[SceneSegment],
    req: GenerateEditPlanRequest,
) -> Tuple[List[SceneSegment], List[str]]:
    """Select an explainable, diverse subset of SceneSegments for an EditPlan."""
    profile = get_vlog_profile(req.vlog_mode)
    eligible, warnings = eligible_shots(segments, req)
    if not eligible:
        return [], warnings

    # 3. Suppress duplicate-group non-recommended siblings (never touching user KEEP)
    deduped, suppressed_dup = _deduplicate_candidates(eligible)
    if suppressed_dup > 0:
        warnings.append(f"已自动跳过重复镜头组中的 {suppressed_dup} 个非推荐镜头，避免画面重复。")

    keep_pool = [s for s in deduped if s.review_status == "KEEP"]
    other_pool = [s for s in deduped if s.review_status != "KEEP"]

    target_sec = float(req.target_duration_sec)
    selected: List[SceneSegment] = []
    used_sec = 0.0

    # 4. Prioritize KEEP segments: never auto-drop unless target duration genuinely overflows
    if keep_pool:
        keep_est_total = sum(estimate_planned_duration_sec(s, profile) for s in keep_pool)
        keep_tight_total = sum(
            min(estimate_planned_duration_sec(s, profile), max(profile.min_clip_sec, profile.ideal_clip_sec))
            for s in keep_pool
        )
        if keep_est_total <= target_sec * 1.18:
            selected.extend(keep_pool)
            used_sec = keep_est_total
        elif keep_tight_total <= target_sec * 1.18:
            selected.extend(keep_pool)
            used_sec = keep_tight_total
            warnings.append(
                f"已保留全部 {len(keep_pool)} 个 KEEP 镜头（原估算总时长 {keep_est_total:.1f}s），"
                f"已通过温和裁剪将成片收敛至目标时长 {target_sec:.0f}s 附近。"
            )
        else:
            # Genuine duration overflow: pick top KEEP segments with diversity, emit explicit warning
            picked_keeps, keep_used = _greedy_diverse_select(
                candidates=keep_pool,
                budget_sec=target_sec,
                profile=profile,
                existing_selected=[],
                is_keep_overflow=True,
            )
            if not picked_keeps:
                # Always keep at least the single highest-scoring KEEP clip
                top_keep = max(keep_pool, key=lambda s: _base_utility(s, profile))
                picked_keeps = [top_keep]
                keep_used = min(estimate_planned_duration_sec(top_keep, profile), target_sec)
            selected.extend(picked_keeps)
            used_sec = keep_used
            dropped = len(keep_pool) - len(picked_keeps)
            if dropped > 0:
                warnings.append(
                    f"已标记 KEEP 的镜头总时长 ({keep_est_total:.1f}s) 明显超出目标时长 ({target_sec:.0f}s)，"
                    f"已优先保留 {len(picked_keeps)} 个高分/收藏 KEEP 镜头，有 {dropped} 个 KEEP 镜头因时长溢出暂未编入（可调大目标时长保留全部）。"
                )

    # 5. Fill remaining duration budget from MAYBE / UNREVIEWED via diminishing-utility greedy selection
    if not req.only_reviewed_keep and other_pool and used_sec < target_sec * 0.94:
        remaining_budget = max(0.0, target_sec - used_sec)
        picked_others, other_used = _greedy_diverse_select(
            candidates=other_pool,
            budget_sec=remaining_budget,
            profile=profile,
            existing_selected=selected,
            is_keep_overflow=False,
        )
        selected.extend(picked_others)
        used_sec += other_used

    if not selected:
        # Fallback: pick top single candidate so non-empty pools always produce a valid plan
        best = max(deduped, key=lambda s: _base_utility(s, profile))
        selected = [best]
        used_sec = estimate_planned_duration_sec(best, profile)

    if used_sec < target_sec * 0.65:
        warnings.append(
            f"当前可用精选素材总时长约 {used_sec:.1f}s，短于目标时长 {target_sec:.0f}s（已尽量纳入全部优质镜头）。"
        )

    return selected, warnings
