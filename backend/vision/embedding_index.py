"""
Segment-Level Embedding Index & Hybrid Semantic Search (`vision/embedding_index.py`).
- Persists L2-normalized segment embeddings to `projects/<pid>/inspection/segment_embeddings.npz`
  and `segment_embeddings_meta.json`.
- Hybrid search fuses:
  1. Transcript lexical hits linked to segments
  2. Segment tags / scene_type / subjects / actions / summary lexical hits
  3. Calibrated offline Chinese-CLIP cosine similarity (z-score / relative calibration + floor,
     strictly separating `raw_similarity` from `calibrated_confidence`).
"""
from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import numpy as np

from inspection_schemas import SceneSegment, TranscriptSegmentItem
from models import ProjectState
from providers.local_provider import SHOT_SCALE_ZH
from services.storage import now_iso, project_dir
from vision.provider import get_default_vision_provider

_TOKEN_SPLIT_RE = re.compile(r"[\s,，。\.、;；:：!！?？/\\|\-\+\(\)（）\[\]【】\"'“”‘’]+")

# Lightweight Chinese/English query expansion hints for lexical tag matching
_QUERY_TAG_HINTS: Dict[str, List[str]] = {
    "海": ["海边", "自然风景", "自然景物"],
    "沙滩": ["海边"],
    "山": ["山林", "自然风景"],
    "树": ["山林", "自然景物"],
    "森林": ["山林", "自然风景"],
    "风景": ["自然风景", "海边", "山林", "自然景物"],
    "人": ["人物"],
    "人像": ["人物"],
    "自拍": ["人物", "近景"],
    "猫": ["宠物"],
    "狗": ["宠物"],
    "美食": ["食物", "餐厅", "吃饭"],
    "吃": ["食物", "吃饭", "餐厅"],
    "饭": ["食物", "吃饭", "餐厅"],
    "咖啡": ["食物", "餐厅"],
    "车": ["车辆", "交通工具"],
    "街": ["街道"],
    "城市": ["街道", "建筑"],
    "楼": ["建筑"],
    "家": ["居家", "室内"],
    "夜": ["夜景"],
    "晚": ["夜景"],
    "远景": ["wide", "远景"],
    "全景": ["wide", "远景"],
    "中景": ["medium", "中景"],
    "近景": ["close_up", "近景"],
    "特写": ["extreme_close_up", "特写"],
    "稳定": ["static", "固定镜头"],
    "平移": ["pan", "平移运镜"],
    "手持": ["handheld"],
    "口播": ["交谈"],
    "说话": ["交谈"],
    "走路": ["行走"],
    "散步": ["行走"],
    "模糊": ["blur"],
    "抖": ["shaky"],
    "过曝": ["overexposed"],
    "欠曝": ["underexposed"],
    "暗": ["underexposed", "夜景"],
}

# Compound queries must describe the same shot. Synonyms are alternatives
# within a concept. A single match for "夜" cannot satisfy "夜间骑行".
_CONCEPTS = (
    ("夜间", "夜里", "夜晚", "夜景", "夜色", "灯火", "夜骑", "晚上"),
    ("骑行", "骑车", "骑着", "夜骑", "骑单车", "骑自行车"),
    ("林荫道", "林阴道", "树荫", "绿树成荫", "树木成荫", "树影", "林荫"),
    ("隧道", "涵洞", "地下通道"),
    ("包裹", "快递", "纸箱"),
    ("货架", "置物架"),
    ("手机", "智能机"),
    ("楼梯", "楼道", "楼梯间", "楼梯口"),
    ("红灯", "绿灯", "红绿灯", "信号灯", "交通灯"),
    ("路口", "十字街头", "交叉口"),
    ("斑马线", "人行横道"),
    ("海边", "海滩", "沙滩", "海岸", "海面", "大海", "海浪"),
    ("吃饭", "用餐", "进餐", "吃东西", "美食", "餐桌", "食物"),
    ("日落", "夕阳", "晚霞", "落日"),
    ("雨后", "雨天", "湿漉漉", "下雨", "雨中", "雨水", "积水", "湿润", "湿滑"),
)


def query_concepts(text: str) -> list[tuple[str, ...]]:
    return [group for group in _CONCEPTS if any(term in text for term in group)]


def supports_concepts(groups: list[tuple[str, ...]], evidence: str) -> bool:
    return all(any(term in evidence for term in group) for group in groups)


_MOTION_ZH = {
    "static": "固定",
    "pan": "平移",
    "handheld": "手持",
    "zoom_in": "推近",
    "zoom_out": "拉远",
    "tilt": "俯仰",
    "unknown": "",
}


def _inspection_dir(project_id: str) -> Path:
    d = project_dir(project_id) / "inspection"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


def save_segment_embeddings(
    project_id: str,
    embeddings: Dict[str, np.ndarray],
    segments: List[SceneSegment],
) -> Dict[str, Any]:
    """
    Save L2-normalized segment embeddings to:
      `projects/<pid>/inspection/segment_embeddings.npz`
      `projects/<pid>/inspection/segment_embeddings_meta.json`
    """
    insp_dir = _inspection_dir(project_id)
    npz_path = insp_dir / "segment_embeddings.npz"
    meta_path = insp_dir / "segment_embeddings_meta.json"

    seg_by_id = {s.segment_id: s for s in segments}
    ordered_ids: List[str] = [s.segment_id for s in segments if s.segment_id in embeddings]
    for sid in embeddings:
        if sid not in seg_by_id:
            ordered_ids.append(sid)

    vectors: List[np.ndarray] = []
    entries: List[Dict[str, Any]] = []
    dim = 0

    for sid in ordered_ids:
        raw = embeddings.get(sid)
        if raw is None:
            continue
        vec = np.asarray(raw, dtype=np.float32).reshape(-1)
        if vec.size == 0:
            continue
        norm = float(np.linalg.norm(vec))
        if norm <= 1e-8 or not np.isfinite(norm):
            continue
        vec = (vec / norm).astype(np.float32)
        if dim == 0:
            dim = int(vec.shape[0])
        elif int(vec.shape[0]) != dim:
            continue

        seg = seg_by_id.get(sid)
        entries.append(
            {
                "index": len(vectors),
                "segment_id": sid,
                "asset_id": seg.asset_id if seg else "",
                "asset_name": seg.asset_name if seg else "",
                "source_start": seg.source_start if seg else 0.0,
                "source_end": seg.source_end if seg else 0.0,
                "scene_type": seg.scene_type if seg else "unknown",
                "tags": list(seg.tags) if seg else [],
                "model_version": seg.model_version if seg else "local_cn_clip_v1",
            }
        )
        vectors.append(vec)

    if vectors:
        mat = np.stack(vectors, axis=0).astype(np.float32)
    else:
        mat = np.zeros((0, 0), dtype=np.float32)

    np.savez_compressed(str(npz_path), embeddings=mat)
    meta_payload = {
        "schema_version": "1.0",
        "project_id": project_id,
        "count": len(entries),
        "dim": dim,
        "updated_at": now_iso(),
        "entries": entries,
    }
    meta_path.write_text(json.dumps(meta_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "count": len(entries),
        "dim": dim,
        "npz_path": str(npz_path),
        "meta_path": str(meta_path),
    }


def load_segment_embeddings(project_id: str) -> Dict[str, np.ndarray]:
    """Load persisted segment embeddings `{segment_id: float32_vec}` if present, else `{}`."""
    insp_dir = project_dir(project_id) / "inspection"
    npz_path = insp_dir / "segment_embeddings.npz"
    meta_path = insp_dir / "segment_embeddings_meta.json"
    if not npz_path.exists() or not meta_path.exists():
        return {}

    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        entries = meta.get("entries") or []
        with np.load(str(npz_path), allow_pickle=False) as data:
            if "embeddings" not in data:
                return {}
            mat = np.asarray(data["embeddings"], dtype=np.float32)
        if mat.ndim != 2 or mat.shape[0] == 0:
            return {}
        out: Dict[str, np.ndarray] = {}
        for row in entries:
            idx = int(row.get("index", -1))
            sid = str(row.get("segment_id", ""))
            if sid and 0 <= idx < mat.shape[0]:
                v = mat[idx]
                norm = float(np.linalg.norm(v))
                if norm > 1e-8 and np.isfinite(norm):
                    out[sid] = (v / norm).astype(np.float32)
        return out
    except Exception:
        return {}


def _extract_query_terms(query: str) -> List[str]:
    q = (query or "").strip().lower()
    if not q:
        return []
    parts = [p.strip() for p in _TOKEN_SPLIT_RE.split(q) if p.strip()]
    terms: List[str] = []
    seen: Set[str] = set()
    for t in [q] + parts:
        if t and t not in seen:
            terms.append(t)
            seen.add(t)
    # Add 2-char CJK sub-terms for compound Chinese queries like "海边日落" -> "海边", "日落"
    for p in parts:
        if len(p) >= 4 and re.fullmatch(r"[\u4e00-\u9fff]+", p):
            for i in range(0, len(p) - 1):
                bg = p[i : i + 2]
                if bg not in seen:
                    terms.append(bg)
                    seen.add(bg)
    return terms


def _expanded_tags_for_query(q_low: str, terms: List[str]) -> Set[str]:
    hints: Set[str] = set()
    for kw, mapped in _QUERY_TAG_HINTS.items():
        if kw == q_low or (len(kw) >= 2 and kw in q_low):
            hints.update(mapped)
    return hints


def _calibrate_visual_similarity(
    raw_sim: float,
    mean_sim: float,
    std_sim: float,
) -> float:
    """
    Convert raw CLIP cosine similarity into a calibrated confidence score in [0.05, 0.92].
    Combines corpus-relative z-score calibration with an absolute cosine floor so neither
    random noise nor raw cosine values are presented as probabilities.
    """
    z = (raw_sim - mean_sim) / max(0.012, std_sim)
    rel_prob = 1.0 / (1.0 + math.exp(-1.3 * (z - 1.9)))
    # Chinese-CLIP has a high common cosine baseline even for unrelated
    # scenes. Absolute similarity can attenuate, never establish, a match.
    calibrated = rel_prob * _clamp((raw_sim - 0.16) / 0.11, 0.0, 1.0)
    return round(_clamp(calibrated, 0.05, 0.92), 4)


def search_segments_hybrid(
    project: ProjectState,
    segments: List[SceneSegment],
    transcripts: List[TranscriptSegmentItem],
    query: str,
    top_k: int = 16,
    review_status: Optional[List[str]] = None,
    min_score: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Hybrid segment search fusing:
      (1) Transcript lexical hits linked to segments
      (2) Segment tags / scene_type / subjects / actions / summary lexical hits
      (3) Calibrated offline Chinese-CLIP visual embedding similarity
    Clearly separates `raw_similarity` from `calibrated_confidence`.
    """
    q = (query or "").strip()
    if not q:
        return {
            "query": "",
            "hits": [],
            "total_hits": 0,
            "indexed_segments": 0,
            "clip_available": False,
        }

    q_low = q.lower()
    terms = _extract_query_terms(q)
    concepts = query_concepts(q_low)
    expanded_hints = _expanded_tags_for_query(q_low, terms)
    assets_by_id = {a.id: a for a in (project.assets or [])}

    # Filter segments by review_status and (if >1.0) highlight min_score upfront
    allowed_statuses = set(review_status) if review_status else None
    highlight_min = float(min_score) if (min_score is not None and float(min_score) > 1.0) else None
    relevance_min = float(min_score) if (min_score is not None and float(min_score) <= 1.0) else None

    candidate_segments: List[SceneSegment] = []
    for seg in segments:
        if allowed_statuses is not None and seg.review_status not in allowed_statuses:
            continue
        if highlight_min is not None and float(seg.score.overall) < highlight_min:
            continue
        candidate_segments.append(seg)

    if not candidate_segments:
        return {
            "query": q,
            "hits": [],
            "total_hits": 0,
            "indexed_segments": 0,
            "clip_available": False,
        }

    # Pre-link transcripts (and project.subtitles fallback) to segments
    seg_transcripts: Dict[str, List[str]] = {s.segment_id: [] for s in candidate_segments}
    segs_by_asset: Dict[str, List[SceneSegment]] = {}
    for seg in candidate_segments:
        segs_by_asset.setdefault(seg.asset_id, []).append(seg)
        if seg.transcript_snippet and seg.transcript_snippet.strip():
            seg_transcripts[seg.segment_id].append(seg.transcript_snippet.strip())

    if transcripts:
        for tr in transcripts:
            if tr.is_silence or not (tr.text or "").strip():
                continue
            txt = tr.text.strip()
            if tr.segment_id and tr.segment_id in seg_transcripts:
                seg_transcripts[tr.segment_id].append(txt)
                continue
            for seg in segs_by_asset.get(tr.asset_id, []):
                if tr.end_time >= seg.source_start - 0.15 and tr.start_time <= seg.source_end + 0.15:
                    seg_transcripts[seg.segment_id].append(txt)
    else:
        for sub in project.subtitles or []:
            if sub.is_silence or sub.deleted or not (sub.text or "").strip():
                continue
            txt = f"{sub.text.strip()} {sub.secondary_text.strip()}".strip()
            for seg in segs_by_asset.get(sub.asset_id, []):
                if sub.source_end >= seg.source_start - 0.15 and sub.source_start <= seg.source_end + 0.15:
                    seg_transcripts[seg.segment_id].append(txt)

    # Channel 3: Offline Chinese-CLIP similarity across all indexed segments
    emb_map = load_segment_embeddings(project.id)
    clip_used = False
    visual_raw_map: Dict[str, float] = {}
    visual_cal_map: Dict[str, float] = {}

    if emb_map:
        try:
            prov = get_default_vision_provider()
            q_vec = prov.encode_text(q)
        except Exception:
            q_vec = None

        if q_vec is not None and q_vec.size > 0:
            clip_used = True
            matched_ids: List[str] = []
            vecs: List[np.ndarray] = []
            # Estimate a query baseline on the entire project. Filtering down
            # to one selected clip must not inflate its relevance.
            for seg in segments:
                v = emb_map.get(seg.segment_id)
                if v is not None and v.shape == q_vec.shape:
                    matched_ids.append(seg.segment_id)
                    vecs.append(v)

            if vecs:
                mat = np.stack(vecs, axis=0)
                sims = (mat @ q_vec).astype(np.float64)
                if sims.size >= 5:
                    mean_sim = float(np.median(sims))
                    std_sim = max(0.012, 1.4826 * float(np.median(np.abs(sims - mean_sim))))
                else:
                    mean_sim = 0.35
                    std_sim = 0.04
                for sid, raw_s in zip(matched_ids, sims.tolist()):
                    visual_raw_map[sid] = round(float(raw_s), 4)
                    visual_cal_map[sid] = _calibrate_visual_similarity(float(raw_s), mean_sim, std_sim)

    hits: List[Dict[str, Any]] = []

    for seg in candidate_segments:
        reasons: List[str] = []
        matched_channels: List[str] = []

        # --- Channel 1: Transcript lexical match ---
        t_score = 0.0
        matched_snippet = ""
        for txt in seg_transcripts.get(seg.segment_id, []):
            tl = txt.lower()
            if q_low in tl:
                t_score = max(t_score, 0.92)
                matched_snippet = txt[:28]
                break
            hit_terms = [t for t in terms[1:] if len(t) >= 2 and t in tl]
            if hit_terms:
                cov = len(hit_terms) / max(1, len(terms[1:]))
                cand_sc = 0.62 + 0.24 * min(1.0, cov)
                if cand_sc > t_score:
                    t_score = cand_sc
                    matched_snippet = txt[:28]
        if t_score > 0.0:
            matched_channels.append("transcript")
            reasons.append(f"台词命中：「{matched_snippet}」")

        # --- Channel 2: Tag / metadata lexical match ---
        tag_score = 0.0
        matched_tags: List[str] = []
        meta_tokens: List[Tuple[str, float]] = []
        if seg.scene_type and seg.scene_type != "unknown":
            meta_tokens.append((seg.scene_type, seg.tag_confidences.get(seg.scene_type, seg.confidence)))
        for s_item in seg.subjects:
            meta_tokens.append((s_item, seg.tag_confidences.get(s_item, seg.confidence)))
        for a_item in seg.actions:
            meta_tokens.append((a_item, seg.tag_confidences.get(a_item, seg.confidence)))
        for tg in seg.tags:
            meta_tokens.append((tg, seg.tag_confidences.get(tg, seg.confidence)))
        if seg.shot_scale != "unknown":
            meta_tokens.append((seg.shot_scale, seg.confidence))
            meta_tokens.append((SHOT_SCALE_ZH.get(seg.shot_scale, ""), seg.confidence))
        if seg.camera_motion != "unknown":
            meta_tokens.append((seg.camera_motion, 0.72))
            meta_tokens.append((_MOTION_ZH.get(seg.camera_motion, ""), 0.72))
        for iss in seg.quality.issues:
            meta_tokens.append((iss, 0.80))

        seen_tag_names: Set[str] = set()
        for tok, conf in meta_tokens:
            if not tok:
                continue
            tok_l = tok.lower()
            is_direct = (q_low == tok_l) or (tok_l in q_low and len(tok_l) >= 2) or (q_low in tok_l and len(q_low) >= 2)
            is_term = any((t in tok_l or tok_l in t) for t in terms[1:] if len(t) >= 2)
            is_hint = tok in expanded_hints or tok_l in expanded_hints
            if is_direct or is_term or is_hint:
                weight = 0.86 if is_direct else (0.76 if is_term else 0.70)
                sc = weight * (0.75 + 0.25 * _clamp(conf, 0.2, 0.95))
                tag_score = max(tag_score, sc)
                if tok not in seen_tag_names and tok not in ("wide", "medium", "close_up", "extreme_close_up"):
                    matched_tags.append(tok)
                    seen_tag_names.add(tok)

        if "口播" in q_low and seg.has_speech:
            tag_score = max(tag_score, 0.84)
            if "含口播" not in seen_tag_names:
                matched_tags.append("含口播")
                seen_tag_names.add("含口播")

        summary_l = (seg.summary or "").lower()
        asset_name_l = (seg.asset_name or "").lower()
        direct = q_low in summary_l or q_low in asset_name_l or t_score >= 0.92
        evidence = " ".join([summary_l, *(tok for tok, _ in meta_tokens), *seg_transcripts[seg.segment_id]])
        if concepts and not direct and not supports_concepts(concepts, evidence):
            # When shot descriptions exist, don't silently recommend a known
            # but absent subject by ranking the least unrelated embedding.
            if seg.caption_key or len(concepts) > 1:
                continue
            tag_score = 0.0
            matched_tags.clear()
        elif concepts:
            tag_score = max(tag_score, 0.76)
            if not matched_tags:
                matched_tags.append("描述匹配")
        if q_low in summary_l or q_low in asset_name_l:
            tag_score = max(tag_score, 0.88)
            if not matched_tags:
                matched_tags.append("镜头描述" if q_low in summary_l else "文件名")

        if tag_score > 0.0:
            matched_channels.append("tag")
            reasons.append(f"标签匹配（{'/'.join(matched_tags[:3])}）")

        # --- Channel 3: Calibrated visual CLIP similarity ---
        raw_sim = visual_raw_map.get(seg.segment_id)
        vis_cal = visual_cal_map.get(seg.segment_id, 0.0)
        vis_score = 0.0
        # Keep meaningful visual matches (floor on raw cosine + calibrated threshold)
        if raw_sim is not None and raw_sim >= 0.19 and (vis_cal >= 0.62 or (matched_channels and vis_cal >= 0.20)):
            vis_score = vis_cal
            matched_channels.append("visual")
            reasons.append(f"视觉语义匹配（相对分 {int(round(vis_cal * 100))}，原始余弦 {raw_sim:.2f}）")

        if not matched_channels:
            continue

        # Fuse channels smoothly without saturating at 1.0
        channel_scores = sorted([s for s in (t_score, tag_score, vis_score) if s > 0.0], reverse=True)
        fused = channel_scores[0]
        if len(channel_scores) >= 2:
            fused += (1.0 - fused) * (0.6 * channel_scores[1] + (0.25 * channel_scores[2] if len(channel_scores) >= 3 else 0.0))

        source_type = "hybrid" if len(matched_channels) >= 2 else matched_channels[0]
        calibrated_confidence = round(_clamp(fused * 0.96, 0.15, 0.96), 4)
        final_score = round(_clamp(fused, 0.0, 0.99), 4)

        if relevance_min is not None and final_score < relevance_min:
            continue

        asset = assets_by_id.get(seg.asset_id)
        kf_url = seg.keyframe_urls[0] if seg.keyframe_urls else (asset.thumbnail_url if asset and asset.thumbnail_url else "")

        hits.append(
            {
                "segment_id": seg.segment_id,
                "asset_id": seg.asset_id,
                "asset_name": seg.asset_name or (asset.name if asset else ""),
                "source_start": seg.source_start,
                "source_end": seg.source_end,
                "review_status": seg.review_status,
                "source_type": source_type,
                "score": final_score,
                "calibrated_confidence": calibrated_confidence,
                "raw_similarity": raw_sim,
                "reason": "；".join(reasons),
                "summary": seg.summary,
                "tags": list(seg.tags),
                "keyframe_url": kf_url,
                "highlight_score": round(float(seg.score.overall), 2),
            }
        )

    hits.sort(key=lambda h: (-h["score"], -h["highlight_score"], h["source_start"]))
    return {
        "query": q,
        "hits": hits[:top_k],
        "total_hits": len(hits),
        "indexed_segments": len(emb_map),
        "clip_available": clip_used,
    }
