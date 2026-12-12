"""
Duplicate & Near-Duplicate Segment Detector (`inspection/duplicate_detector.py`).
Requires ordered, one-to-one visual matches across the shot. CLIP, tags and
capture time can support a match but can't turn a shared setting into a retake.
Each pair within a group must match directly. Picks `recommended_keep_segment` honoring user
KEEP / FAVORITE decisions first, then `0.6 * score.overall + 0.4 * quality.blur_score`.
Strictly advisory: NEVER auto-deletes or auto-rejects any segment!
"""
from __future__ import annotations

import uuid
from datetime import datetime
from itertools import combinations
from typing import Dict, List, Optional, Set, Tuple

import numpy as np

from inspection_schemas import DuplicateGroup, FrameAnalysis, SceneSegment


def phash_similarity(h1: str, h2: str) -> float:
    """Return normalized 64-bit pHash similarity: `1.0 - hamming_dist / 64.0` in [0.0, 1.0]."""
    s1 = (h1 or "").strip()
    s2 = (h2 or "").strip()
    if not s1 or not s2:
        return 0.0
    try:
        xor_val = int(s1, 16) ^ int(s2, 16)
    except ValueError:
        return 0.0
    dist = xor_val.bit_count()
    return round(max(0.0, min(1.0, 1.0 - (dist / 64.0))), 4)


def _parse_capture_ts(raw: str) -> Optional[float]:
    s = (raw or "").strip()
    if not s:
        return None
    norm = s.replace("Z", "+00:00").replace("/", "-")
    for candidate in (norm, norm.replace(" ", "T")):
        try:
            return datetime.fromisoformat(candidate).timestamp()
        except ValueError:
            pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y:%m:%d %H:%M:%S"):
        try:
            return datetime.strptime(s[:19], fmt).timestamp()
        except ValueError:
            continue
    return None


def _time_proximity_score(
    seg_a: SceneSegment,
    ts_a: Optional[float],
    seg_b: SceneSegment,
    ts_b: Optional[float],
    window_sec: float = 180.0,
) -> float:
    """Return capture-time proximity score in [0.0, 1.0] within 180s window."""
    dt: Optional[float] = None
    if seg_a.asset_id == seg_b.asset_id:
        mid_a = 0.5 * (seg_a.source_start + seg_a.source_end)
        mid_b = 0.5 * (seg_b.source_start + seg_b.source_end)
        dt = abs(mid_a - mid_b)
    elif ts_a is not None and ts_b is not None:
        dt = abs(ts_a - ts_b)

    if dt is None or dt > window_sec:
        return 0.0
    if dt <= 30.0:
        return 1.0
    # Smooth decay from 1.0 at 30s down to 0.35 at 180s
    return round(max(0.35, 1.0 - 0.65 * ((dt - 30.0) / max(1.0, window_sec - 30.0))), 4)


def _tag_jaccard(tags_a: Set[str], tags_b: Set[str]) -> float:
    if not tags_a or not tags_b:
        return 0.0
    inter = len(tags_a & tags_b)
    union = len(tags_a | tags_b)
    return inter / float(union) if union > 0 else 0.0


def _ordered_hashes(frames: List[FrameAnalysis]) -> List[Optional[int]]:
    """Keep invalid and blank frames in the coverage denominator, never as matches."""
    values = []
    for frame in sorted(frames, key=lambda f: f.timestamp_us):
        try:
            value = int(frame.phash, 16)
        except (TypeError, ValueError):
            value = 0
        values.append(value if 0 < value < (1 << 64) - 1 else None)
    return values


def _sequence_similarity(
    a: List[Optional[int]], b: List[Optional[int]], max_distance: int,
) -> Optional[float]:
    """Match at least two thirds of *both* sequences in order, without reusing a frame.

    Keyframe counts are adaptive (up to eight). Longest common subsequence
    tolerates a skipped sample, with lower total Hamming distance breaking ties.
    """
    required = (2 * max(len(a), len(b)) + 2) // 3
    if not required or min(len(a), len(b)) < required:
        return None
    prev = [(0, 0)] * (len(b) + 1)
    for i, left in enumerate(a):
        row = [(0, 0)]
        for j, right in enumerate(b):
            best = max(prev[j + 1], row[-1])
            if left is not None and right is not None:
                distance = (left ^ right).bit_count()
                if distance <= max_distance:
                    matches, neg_dist = prev[j]
                    best = max(best, (matches + 1, neg_dist - distance))
            row.append(best)
        prev = row
        if prev[-1][0] + len(a) - i - 1 < required:
            return None
    matches, neg_dist = prev[-1]
    return 1.0 + neg_dist / (64 * matches)


_Edge = Tuple[float, float, float, float]


def _direct_match_groups(edges: Dict[Tuple[int, int], _Edge]) -> List[List[int]]:
    """Grow disjoint cliques from strongest pairs. A-B and B-C cannot imply A-C."""
    neighbors: Dict[int, Set[int]] = {}
    for a, b in edges:
        neighbors.setdefault(a, set()).add(b)
        neighbors.setdefault(b, set()).add(a)
    used: Set[int] = set()
    groups = []
    for a, b in sorted(edges, key=lambda pair: -edges[pair][0]):
        if a in used or b in used:
            continue
        group = {a, b}
        candidates = (neighbors[a] & neighbors[b]) - used
        for other in sorted(candidates):
            if group <= neighbors[other]:
                group.add(other)
        used.update(group)
        groups.append(sorted(group))
    return groups


def _segment_keep_priority(seg: SceneSegment) -> Tuple[int, int, int, float, float]:
    """
    Ranking key for `recommended_keep_segment` (highest wins):
      1. User explicitly marked KEEP
      2. User marked FAVORITE
      3. Not explicitly REJECT
      4. 0.6 * score.overall + 0.4 * quality.blur_score
      5. quality.stability_score tie-breaker
    """
    is_keep = 1 if seg.review_status == "KEEP" else 0
    is_fav = 1 if seg.is_favorite else 0
    not_reject = 0 if seg.review_status == "REJECT" else 1
    composite = 0.6 * float(seg.score.overall) + 0.4 * float(seg.quality.blur_score)
    stab = float(seg.quality.stability_score)
    return (is_keep, is_fav, not_reject, composite, stab)


def detect_duplicate_segments(
    project_id: str,
    segments: List[SceneSegment],
    frames_by_seg: Dict[str, List[FrameAnalysis]],
    embeddings: Optional[Dict[str, np.ndarray]] = None,
    similarity_threshold: float = 0.78,
) -> List[DuplicateGroup]:
    """
    Detect visually & semantically duplicate/near-duplicate segment clusters.
    Updates `seg.duplicate_group_id` and `seg.is_duplicate_recommended` in place.
    Never modifies `review_status` or auto-deletes anything.
    """
    # Idempotent reset before fresh clustering
    for seg in segments:
        seg.duplicate_group_id = None
        seg.is_duplicate_recommended = False

    n = len(segments)
    if n < 2:
        return []

    emb_map = embeddings or {}
    phashes_by_idx: List[List[Optional[int]]] = []
    actions_by_idx: List[Set[str]] = []
    embs_by_idx: List[Optional[np.ndarray]] = []
    ts_by_idx: List[Optional[float]] = []
    tags_by_idx: List[Set[str]] = []

    for seg in segments:
        flist = frames_by_seg.get(seg.segment_id, [])
        phashes_by_idx.append(_ordered_hashes(flist))
        actions_by_idx.append(set(seg.actions) - {"移动", "静止观赏"})

        raw_e = emb_map.get(seg.segment_id)
        if raw_e is not None:
            v = np.asarray(raw_e, dtype=np.float32).reshape(-1)
            norm = float(np.linalg.norm(v))
            embs_by_idx.append((v / norm).astype(np.float32) if norm > 1e-8 and np.isfinite(norm) else None)
        else:
            embs_by_idx.append(None)

        ts_by_idx.append(_parse_capture_ts(seg.capture_time))
        tset: Set[str] = set(seg.tags or []) | set(seg.subjects or []) | set(seg.actions or [])
        if seg.scene_type and seg.scene_type != "unknown":
            tset.add(seg.scene_type)
        tags_by_idx.append(tset)

    matched_edges: Dict[Tuple[int, int], _Edge] = {}

    for i in range(n):
        for j in range(i + 1, n):
            a, b = segments[i], segments[j]
            if a.media_type != b.media_type:
                continue
            if actions_by_idx[i] and actions_by_idx[j] and actions_by_idx[i].isdisjoint(actions_by_idx[j]):
                continue

            ph_a, ph_b = phashes_by_idx[i], phashes_by_idx[j]
            single_video = a.media_type == "video" and max(len(ph_a), len(ph_b)) == 1
            if single_video and max(a.source_end - a.source_start, b.source_end - b.source_start) > 3.5:
                # Incomplete sampling of a longer shot is insufficient evidence.
                continue
            if a.media_type == "image":
                max_distance = 10
            elif single_video:
                max_distance = 2
            else:
                max_distance = 6 if a.asset_id == b.asset_id else 8
            ph_sim = _sequence_similarity(ph_a, ph_b, max_distance)
            if ph_sim is None and (a.media_type == "video" or (ph_a and ph_b)):
                continue

            e_a, e_b = embs_by_idx[i], embs_by_idx[j]
            emb_sim: Optional[float] = None
            if e_a is not None and e_b is not None and e_a.shape == e_b.shape:
                emb_sim = max(0.0, min(1.0, float(np.dot(e_a, e_b))))

            # Only allow a semantic-only match for effectively identical stills.
            if ph_sim is None and (emb_sim is None or emb_sim < 0.995):
                continue
            if single_video and ph_sim < 1.0 and (emb_sim is None or emb_sim < 0.96):
                continue

            time_sim = _time_proximity_score(segments[i], ts_by_idx[i], segments[j], ts_by_idx[j], 180.0)
            tag_sim = _tag_jaccard(tags_by_idx[i], tags_by_idx[j])

            # Metadata only boosts existing visual evidence. Missing time/tags
            # should not disqualify exact copies with no embedding cache.
            visual = ph_sim if ph_sim is not None else emb_sim
            if ph_sim is not None and emb_sim is not None:
                visual = 0.65 * ph_sim + 0.35 * emb_sim
            combined = visual + (1.0 - visual) * (0.10 * time_sim + 0.05 * tag_sim)
            if combined >= similarity_threshold:
                matched_edges[i, j] = (combined, ph_sim or 0.0, emb_sim or 0.0, time_sim)

    groups: List[DuplicateGroup] = []
    for idxs in _direct_match_groups(matched_edges):
        group_id = f"dup_{uuid.uuid4().hex[:8]}"
        group_segs = [segments[idx] for idx in idxs]
        best_seg = max(group_segs, key=_segment_keep_priority)

        for seg in group_segs:
            seg.duplicate_group_id = group_id
            seg.is_duplicate_recommended = seg.segment_id == best_seg.segment_id

        e_list = [matched_edges[pair] for pair in combinations(idxs, 2)]
        avg_sim = round(sum(e[0] for e in e_list) / len(e_list), 4)
        ph_vals = [e[1] for e in e_list if e[1] > 0.0]
        emb_vals = [e[2] for e in e_list if e[2] > 0.0]
        tm_vals = [e[3] for e in e_list if e[3] > 0.0]

        avg_ph = round(sum(ph_vals) / len(ph_vals), 4) if ph_vals else 0.0
        avg_emb = round(sum(emb_vals) / len(emb_vals), 4) if emb_vals else 0.0

        reason_parts: List[str] = []
        if avg_ph > 0.0:
            reason_parts.append(f"画面指纹相似度 {int(round(avg_ph * 100))}%")
        if avg_emb > 0.0:
            reason_parts.append(f"视觉语义相似度 {int(round(avg_emb * 100))}%")
        if tm_vals:
            reason_parts.append("拍摄时间接近（疑似连拍/重拍）")

        if best_seg.review_status == "KEEP":
            keep_note = "已优先尊重用户标记「保留」的版本"
        elif best_seg.is_favorite:
            keep_note = "已优先推荐用户收藏的版本"
        else:
            keep_note = "推荐保留综合评分与清晰度最高的版本"

        reason = f"{'、'.join(reason_parts)}。{keep_note}（其余镜头仅作对比提示，不会自动删除）"

        groups.append(
            DuplicateGroup(
                duplicate_group_id=group_id,
                project_id=project_id,
                segment_ids=[s.segment_id for s in group_segs],
                similarity=min(1.0, max(0.0, avg_sim)),
                phash_similarity=min(1.0, max(0.0, avg_ph)),
                embedding_similarity=min(1.0, max(0.0, avg_emb)),
                recommended_keep_segment=best_seg.segment_id,
                reason=reason,
            )
        )

    groups.sort(key=lambda g: (-len(g.segment_ids), -g.similarity))
    return groups
