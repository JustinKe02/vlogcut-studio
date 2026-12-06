"""
Human-in-the-Loop Segment Review, Feedback Logging & Talk-Cut Candidate Service
(`inspection/review_service.py`).
- `apply_segment_review`: Updates review status / favorite / non-destructive trim range on a
  `SceneSegment`, persists to `store`, and appends a `ReviewFeedbackRecord`.
- `batch_review_segments`: Applies a batch `review_status` decision with per-segment feedback records.
- `build_talk_cut_candidates`: Reuses `services.smart_script.detect_ng_retakes(project)` and
  `project.subtitles` silence entries, computes breath-padded boundaries (`pad_sec`) preserving
  word onset/offset, links each candidate to its overlapping `SceneSegment`, and explicitly marks &
  protects `ambient_protected` assets and non-speech scenic segments so they are never mistakenly cut.
"""
from __future__ import annotations

import uuid
from typing import Any, Dict, List, Optional, Set, Tuple

from inspection_schemas import (
    FeedbackAction,
    ReviewFeedbackRecord,
    ReviewStatus,
    SceneSegment,
    TalkCutCandidate,
    sec_to_us,
)
from models import ProjectState, SubtitleSegment
from services.smart_script import detect_ng_retakes
from services.storage import now_iso

_VALID_REVIEW_STATUSES: Set[str] = {"UNREVIEWED", "KEEP", "MAYBE", "REJECT"}
_SCENIC_AMBIENT_SCENES: Set[str] = {"自然风景", "海边", "山林", "夜景", "室外", "街道"}
_STATUS_REASON_PREFIXES = (
    "用户已标记保留",
    "用户已手动标记排除",
    "用户已标记排除",
    "用户已标记待定",
)


def sync_review_status_reasons(seg: SceneSegment) -> None:
    """Keep `seg.score.reasons` strictly consistent with the segment's live `review_status`."""
    if not seg.score:
        return
    base_reasons = [
        r for r in (seg.score.reasons or [])
        if not any(str(r).startswith(pref) for pref in _STATUS_REASON_PREFIXES)
    ]
    if seg.review_status == "KEEP":
        base_reasons.insert(0, "用户已标记保留，优先保留入剪权")
    elif seg.review_status == "REJECT":
        base_reasons.insert(0, "用户已手动标记排除，默认不进入粗剪候选")
    seg.score.reasons = base_reasons[:4]


# ---------------- Store Duck-Typed Adapters ---------------- #
def _store_get_segment(store: Any, segment_id: str) -> Optional[SceneSegment]:
    if hasattr(store, "get_segment"):
        return store.get_segment(segment_id)
    if hasattr(store, "list_segments"):
        for seg in store.list_segments():
            if seg.segment_id == segment_id:
                return seg
    return None


def _store_save_segment(store: Any, seg: SceneSegment) -> None:
    if hasattr(store, "upsert_segment"):
        store.upsert_segment(seg)
    elif hasattr(store, "save_segment"):
        store.save_segment(seg)
    elif hasattr(store, "update_segment"):
        store.update_segment(seg)
    elif hasattr(store, "upsert_segments"):
        store.upsert_segments([seg])
    elif hasattr(store, "save_segments"):
        store.save_segments([seg])
    else:
        raise AttributeError("Inspection store does not expose a supported segment save/upsert method")


def _store_save_feedback(store: Any, record: ReviewFeedbackRecord) -> None:
    for method_name in (
        "add_feedback",
        "record_feedback",
        "append_feedback",
        "insert_feedback",
        "save_feedback",
        "upsert_feedback",
    ):
        fn = getattr(store, method_name, None)
        if callable(fn):
            fn(record)
            return
    # Optional batch method fallback
    for batch_name in ("add_feedbacks", "save_feedbacks"):
        fn = getattr(store, batch_name, None)
        if callable(fn):
            fn([record])
            return


# ---------------- Review & Feedback Operations ---------------- #
def apply_segment_review(
    store: Any,
    segment_id: str,
    review_status: Optional[ReviewStatus] = None,
    is_favorite: Optional[bool] = None,
    trim_start: Optional[float] = None,
    trim_end: Optional[float] = None,
    note: str = "",
) -> Tuple[SceneSegment, ReviewFeedbackRecord]:
    """
    Apply user review updates to a SceneSegment non-destructively (source files untouched),
    persist both updated segment and ReviewFeedbackRecord into `store`, and return `(seg, feedback)`.
    """
    seg = _store_get_segment(store, segment_id)
    if seg is None:
        raise KeyError(f"未找到镜头片段: {segment_id}")

    previous_status = seg.review_status
    trimmed = False
    favorited = False

    if review_status is not None:
        if review_status not in _VALID_REVIEW_STATUSES:
            raise ValueError(f"不支持的审核状态: {review_status}")
        seg.review_status = review_status
        sync_review_status_reasons(seg)

    if is_favorite is not None:
        seg.is_favorite = bool(is_favorite)
        favorited = True

    if trim_start is not None or trim_end is not None:
        src_s = float(seg.source_start)
        src_e = float(seg.source_end)
        cur_s = seg.trim_start if seg.trim_start is not None else src_s
        cur_e = seg.trim_end if seg.trim_end is not None else src_e

        new_s = float(trim_start) if trim_start is not None else float(cur_s)
        new_e = float(trim_end) if trim_end is not None else float(cur_e)

        # Clamp strictly within original segment bounds
        new_s = max(src_s, min(src_e, new_s))
        new_e = max(src_s, min(src_e, new_e))
        if seg.media_type == "video" and src_e - src_s >= 0.15:
            if new_e - new_s < 0.10:
                new_e = min(src_e, new_s + 0.10)
                if new_e - new_s < 0.10:
                    new_s = max(src_s, new_e - 0.10)
        elif new_e < new_s:
            new_e = new_s

        seg.trim_start = round(new_s, 4)
        seg.trim_end = round(new_e, 4)
        seg.trim_start_us = sec_to_us(new_s)
        seg.trim_end_us = sec_to_us(new_e)
        trimmed = True

    ts_now = now_iso()
    seg.updated_at = ts_now

    if review_status is not None:
        action: FeedbackAction = review_status
    elif trimmed:
        action = "TRIMMED"
    elif favorited:
        action = "FAVORITE"
    else:
        action = seg.review_status

    feedback = ReviewFeedbackRecord(
        feedback_id=f"fb_{uuid.uuid4().hex[:10]}",
        project_id=seg.project_id,
        segment_id=seg.segment_id,
        action=action,
        previous_status=previous_status,
        new_status=seg.review_status,
        original_score=round(float(seg.score.overall), 2),
        scorer_version=seg.score.scorer_version or "v1.0",
        trim_start_us=seg.trim_start_us,
        trim_end_us=seg.trim_end_us,
        note=(note or "").strip(),
        created_at=ts_now,
    )

    _store_save_segment(store, seg)
    _store_save_feedback(store, feedback)
    return seg, feedback


def batch_review_segments(
    store: Any,
    segment_ids: List[str],
    review_status: ReviewStatus,
    note: str = "",
) -> Tuple[List[SceneSegment], List[ReviewFeedbackRecord]]:
    """Apply a batch `review_status` update across unique segment IDs, recording feedback per segment."""
    if review_status not in _VALID_REVIEW_STATUSES:
        raise ValueError(f"不支持的审核状态: {review_status}")

    seen: Set[str] = set()
    updated_segs: List[SceneSegment] = []
    feedbacks: List[ReviewFeedbackRecord] = []

    for raw_id in segment_ids or []:
        sid = (raw_id or "").strip()
        if not sid or sid in seen:
            continue
        seen.add(sid)
        try:
            seg, fb = apply_segment_review(store, sid, review_status=review_status, note=note)
            updated_segs.append(seg)
            feedbacks.append(fb)
        except KeyError:
            continue

    return updated_segs, feedbacks


# ---------------- Talk-Cut Candidates (NG / Retake / Filler / Silence) ---------------- #
def _find_best_overlapping_segment(
    asset_id: str,
    start_sec: float,
    end_sec: float,
    segs_by_asset: Dict[str, List[SceneSegment]],
) -> Optional[SceneSegment]:
    best_seg: Optional[SceneSegment] = None
    best_overlap = -1.0
    for seg in segs_by_asset.get(asset_id, []):
        ov = min(end_sec, seg.source_end) - max(start_sec, seg.source_start)
        if ov > best_overlap and ov >= -0.15:
            best_overlap = ov
            best_seg = seg
    return best_seg


def _is_segment_ambient_protected(
    seg: Optional[SceneSegment],
    asset_id: str,
    protected_assets: Set[str],
) -> bool:
    if asset_id in protected_assets:
        return True
    if seg is None:
        return False
    if seg.ambient_protected:
        return True
    # Protect non-speech scenic / atmospheric segments so they are never mistakenly cut as silence
    if not seg.has_speech and (
        seg.scene_type in _SCENIC_AMBIENT_SCENES or float(seg.quality.ambient_score) >= 65.0
    ):
        return True
    return False


def _compute_padded_cut_bounds(
    src_start: float,
    src_end: float,
    pad_sec: float,
    speech_intervals: List[Tuple[float, float]],
    sub: Optional[SubtitleSegment] = None,
    is_silence: bool = False,
) -> Tuple[float, float]:
    """
    Compute safe cut boundaries preserving adjacent word onset/offset and breath room (`pad_sec`).
    - For silence gaps: shrinks inward by `pad_sec` on both ends so preceding word tail and
      following word onset keep natural breath room.
    - For spoken NG/retake/filler segments: uses word-level onset/offset when available and clamps
      against neighboring kept speech intervals with `pad_sec` safety margin.
    """
    pad = max(0.0, float(pad_sec))
    raw_s = float(src_start)
    raw_e = float(src_end)

    # Refine speech segment span with word-level timestamps when present
    if not is_silence and sub is not None and sub.words:
        active_words = [w for w in sub.words if not getattr(w, "deleted", False)]
        if active_words:
            raw_s = min(raw_s, float(active_words[0].start))
            raw_e = max(raw_e, float(active_words[-1].end))

    if is_silence:
        p_start = raw_s + pad
        p_end = raw_e - pad
    else:
        # Leave small breath clearance away from adjacent kept utterances
        prev_end: Optional[float] = None
        next_start: Optional[float] = None
        for iv_s, iv_e in speech_intervals:
            # Skip self interval
            if abs(iv_s - src_start) < 0.05 and abs(iv_e - src_end) < 0.05:
                continue
            if iv_e <= raw_s + 0.05:
                prev_end = iv_e if prev_end is None else max(prev_end, iv_e)
            if iv_s >= raw_e - 0.05:
                next_start = iv_s if next_start is None else min(next_start, iv_s)

        p_start = max(0.0, raw_s - min(0.04, pad * 0.35))
        p_end = raw_e + min(0.04, pad * 0.35)
        if prev_end is not None:
            p_start = max(p_start, prev_end + pad)
        if next_start is not None:
            p_end = min(p_end, next_start - pad)

    if p_end < p_start:
        mid = 0.5 * (raw_s + raw_e)
        p_start = mid
        p_end = mid
    return round(max(0.0, p_start), 3), round(max(0.0, p_end), 3)


def build_talk_cut_candidates(
    project: ProjectState,
    segments: List[SceneSegment],
    pad_sec: float = 0.12,
) -> List[TalkCutCandidate]:
    """
    Build reviewable talk-cut candidates (NG retakes, false starts, filler bursts, long silences):
      - Reuses `services.smart_script.detect_ng_retakes(project)`
      - Scans `project.subtitles` for silence entries
      - Computes breath-padded boundaries (`pad_sec`) preserving word onset/offset
      - Links each candidate to its overlapping `SceneSegment`
      - Explicitly marks & protects `ambient_protected` assets and non-speech scenic segments
        so they are never mistakenly auto-cut.
    """
    protected_assets: Set[str] = {
        a.id for a in (project.assets or []) if getattr(a, "ambient_protected", False)
    } | {
        c.asset_id for c in (project.clips or []) if getattr(c, "ambient_protected", False)
    }

    segs_by_asset: Dict[str, List[SceneSegment]] = {}
    for seg in segments or []:
        segs_by_asset.setdefault(seg.asset_id, []).append(seg)

    subs_by_id: Dict[str, SubtitleSegment] = {s.id: s for s in (project.subtitles or [])}
    speech_intervals_by_asset: Dict[str, List[Tuple[float, float]]] = {}
    for sub in project.subtitles or []:
        if not sub.is_silence and not sub.deleted and (sub.text or "").strip():
            speech_intervals_by_asset.setdefault(sub.asset_id, []).append((sub.source_start, sub.source_end))

    candidates: List[TalkCutCandidate] = []
    seen_sub_ids: Set[str] = set()

    # 1. Reuse existing smart_script.detect_ng_retakes(project)
    ng_result = detect_ng_retakes(project)
    for raw in ng_result.get("candidates") or []:
        sub_id = str(raw.get("sub_id") or "")
        asset_id = str(raw.get("asset_id") or "")
        src_s = float(raw.get("source_start", 0.0))
        src_e = float(raw.get("source_end", src_s))
        raw_kind = str(raw.get("kind") or "ng")
        reason = str(raw.get("reason") or "口播候选删减")

        if raw_kind == "filler":
            kind = "filler"
        elif "开头卡壳" in reason:
            kind = "false_start"
        elif "纯语气词" in reason:
            kind = "filler"
        else:
            kind = "retake"

        seg = _find_best_overlapping_segment(asset_id, src_s, src_e, segs_by_asset)
        is_protected = _is_segment_ambient_protected(seg, asset_id, protected_assets)
        sub_obj = subs_by_id.get(sub_id)

        if is_protected:
            p_start, p_end = round(src_s, 3), round(src_s, 3)
            reason = f"【环境声/空镜保护】{reason}（默认保护不自动剪除）"
        else:
            p_start, p_end = _compute_padded_cut_bounds(
                src_s,
                src_e,
                pad_sec,
                speech_intervals_by_asset.get(asset_id, []),
                sub=sub_obj,
                is_silence=False,
            )

        if sub_id:
            seen_sub_ids.add(sub_id)

        candidates.append(
            TalkCutCandidate(
                candidate_id=f"tc_{uuid.uuid4().hex[:8]}",
                asset_id=asset_id,
                segment_id=seg.segment_id if seg else None,
                subtitle_id=sub_id or None,
                kind=kind,  # type: ignore[arg-type]
                source_start=round(src_s, 3),
                source_end=round(src_e, 3),
                padded_start=p_start,
                padded_end=p_end,
                text=str(raw.get("text") or ""),
                reason=reason,
                confidence=round(max(0.0, min(1.0, float(raw.get("confidence", 0.78)))), 3),
                ambient_protected=is_protected,
            )
        )

    # 2. Silence entries from project.subtitles (with breath padding + ambient/scenic protection)
    min_cuttable_silence = max(0.35, 2.0 * max(0.0, pad_sec) + 0.12)
    for sub in project.subtitles or []:
        if not sub.is_silence or sub.deleted or sub.id in seen_sub_ids:
            continue
        dur = float(sub.source_end) - float(sub.source_start)
        if dur < min_cuttable_silence:
            continue

        seg = _find_best_overlapping_segment(sub.asset_id, sub.source_start, sub.source_end, segs_by_asset)
        is_protected = _is_segment_ambient_protected(seg, sub.asset_id, protected_assets)

        if is_protected:
            # Explicitly emit as protected (zero effective cut span) so UI/agent never cuts ambient/scenic shots
            p_start = round(float(sub.source_start), 3)
            p_end = p_start
            reason = f"【环境声/风景空镜保护】无讲话区间 ({dur:.2f}s)，属于环境声或风景空镜，禁止自动剪除"
            conf = 0.90
        else:
            p_start, p_end = _compute_padded_cut_bounds(
                sub.source_start,
                sub.source_end,
                pad_sec,
                speech_intervals_by_asset.get(sub.asset_id, []),
                sub=sub,
                is_silence=True,
            )
            cut_span = p_end - p_start
            if cut_span < 0.10:
                continue
            reason = f"检测到静音停顿 {dur:.2f}s（已预留前后 {pad_sec:.2f}s 气口缓冲，建议可剪 {cut_span:.2f}s）"
            conf = round(min(0.95, 0.68 + min(0.25, dur * 0.08)), 3)

        candidates.append(
            TalkCutCandidate(
                candidate_id=f"tc_{uuid.uuid4().hex[:8]}",
                asset_id=sub.asset_id,
                segment_id=seg.segment_id if seg else None,
                subtitle_id=sub.id,
                kind="silence",
                source_start=round(float(sub.source_start), 3),
                source_end=round(float(sub.source_end), 3),
                padded_start=p_start,
                padded_end=p_end,
                text=(sub.text or "").strip(),
                reason=reason,
                confidence=conf,
                ambient_protected=is_protected,
            )
        )

    candidates.sort(key=lambda c: (c.asset_id, c.source_start, c.source_end))
    return candidates
