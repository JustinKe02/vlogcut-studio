"""
Duplicate & Near-Duplicate Segment Detector (`inspection/duplicate_detector.py`).
Combines:
  - 64-bit pHash similarity (0.45)
  - Offline Chinese-CLIP visual embedding cosine similarity (0.40)
  - Capture-time proximity bonus within 180s (0.10)
  - Tag Jaccard similarity (0.05)
  (Weights are automatically re-normalized when embeddings or pHashes are absent.)
Clusters segments via Union-Find and picks `recommended_keep_segment` honoring user
KEEP / FAVORITE decisions first, then `0.6 * score.overall + 0.4 * quality.blur_score`.
Strictly advisory: NEVER auto-deletes or auto-rejects any segment!
"""
from __future__ import annotations

import uuid
from datetime import datetime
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


class _UnionFind:
    def __init__(self, n: int) -> None:
        self.parent = list(range(n))
        self.rank = [0] * n

    def find(self, x: int) -> int:
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra == rb:
            return
        if self.rank[ra] < self.rank[rb]:
            ra, rb = rb, ra
        self.parent[rb] = ra
        if self.rank[ra] == self.rank[rb]:
            self.rank[ra] += 1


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
    phashes_by_idx: List[List[str]] = []
    embs_by_idx: List[Optional[np.ndarray]] = []
    ts_by_idx: List[Optional[float]] = []
    tags_by_idx: List[Set[str]] = []

    for seg in segments:
        flist = frames_by_seg.get(seg.segment_id, [])
        phashes_by_idx.append([f.phash.strip() for f in flist if (f.phash or "").strip()])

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

    uf = _UnionFind(n)
    # Track matched edge details per pair (i, j)
    matched_edges: List[Tuple[int, int, float, float, float, float]] = []

    for i in range(n):
        for j in range(i + 1, n):
            ph_a, ph_b = phashes_by_idx[i], phashes_by_idx[j]
            ph_sim: Optional[float] = None
            if ph_a and ph_b:
                ph_sim = max(phash_similarity(a, b) for a in ph_a for b in ph_b)

            e_a, e_b = embs_by_idx[i], embs_by_idx[j]
            emb_sim: Optional[float] = None
            if e_a is not None and e_b is not None and e_a.shape == e_b.shape:
                emb_sim = max(0.0, min(1.0, float(np.dot(e_a, e_b))))

            # Require at least one visual signal (pHash or CLIP embedding)
            if ph_sim is None and emb_sim is None:
                continue

            time_sim = _time_proximity_score(segments[i], ts_by_idx[i], segments[j], ts_by_idx[j], 180.0)
            tag_sim = _tag_jaccard(tags_by_idx[i], tags_by_idx[j])

            # Weighted combination with automatic re-normalization when one modality is missing
            weighted_sum = 0.0
            weight_total = 0.0
            if ph_sim is not None:
                weighted_sum += 0.45 * ph_sim
                weight_total += 0.45
            if emb_sim is not None:
                weighted_sum += 0.40 * emb_sim
                weight_total += 0.40
            weighted_sum += 0.10 * time_sim + 0.05 * tag_sim
            weight_total += 0.15

            combined = weighted_sum / max(1e-6, weight_total)
            if combined >= similarity_threshold:
                uf.union(i, j)
                matched_edges.append(
                    (
                        i,
                        j,
                        combined,
                        ph_sim if ph_sim is not None else 0.0,
                        emb_sim if emb_sim is not None else 0.0,
                        time_sim,
                    )
                )

    # Group indices by Union-Find root
    clusters: Dict[int, List[int]] = {}
    for idx in range(n):
        root = uf.find(idx)
        clusters.setdefault(root, []).append(idx)

    # Collect edge metrics per root cluster
    edges_by_root: Dict[int, List[Tuple[float, float, float, float]]] = {}
    for i, j, comb, ph_s, emb_s, tm_s in matched_edges:
        root = uf.find(i)
        edges_by_root.setdefault(root, []).append((comb, ph_s, emb_s, tm_s))

    groups: List[DuplicateGroup] = []
    for root, idxs in clusters.items():
        if len(idxs) < 2:
            continue

        group_id = f"dup_{uuid.uuid4().hex[:8]}"
        group_segs = [segments[idx] for idx in idxs]
        best_seg = max(group_segs, key=_segment_keep_priority)

        for seg in group_segs:
            seg.duplicate_group_id = group_id
            seg.is_duplicate_recommended = seg.segment_id == best_seg.segment_id

        e_list = edges_by_root.get(root, [])
        avg_sim = round(sum(e[0] for e in e_list) / len(e_list), 4) if e_list else round(similarity_threshold, 4)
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

        reason = f"{'、'.join(reason_parts)}；{keep_note}（其余镜头仅作对比提示，不会自动删除）"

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
