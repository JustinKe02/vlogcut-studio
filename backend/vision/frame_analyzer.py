"""
Keyframe image loader & per-segment frame vision analyzer (`vision/frame_analyzer.py`).
Loads segment keyframe images safely from disk, encodes L2-normalized embeddings,
and updates `FrameAnalysis` items with caption, objects, persons, actions, shot_scale,
composition, and calibrated confidence.
"""
from __future__ import annotations

import inspect
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

from inspection_schemas import FrameAnalysis, SceneSegment, ShotScaleType
from vision.provider import VisionProvider, get_default_vision_provider

_VALID_SHOT_SCALES = {"wide", "medium", "close_up", "extreme_close_up", "unknown"}


def load_segment_keyframe_images(
    seg: SceneSegment,
    frames: List[FrameAnalysis],
    max_frames: int = 8,
) -> Tuple[List[Image.Image], List[Optional[FrameAnalysis]]]:
    """
    Load PIL RGB images for a segment's keyframes.
    Returns `(pil_images, matched_frame_objs)` aligned 1-to-1.
    Falls back to `seg.keyframe_paths` if `frames` is empty.
    """
    pil_images: List[Image.Image] = []
    matched_frames: List[Optional[FrameAnalysis]] = []

    if frames:
        selected = frames
        if len(selected) > max_frames:
            idxs = np.linspace(0, len(selected) - 1, max_frames).round().astype(int)
            selected = [selected[int(i)] for i in sorted(set(idxs.tolist()))]
        for fa in selected:
            p = Path(fa.image_path) if fa.image_path else None
            if p is None or not p.exists():
                continue
            try:
                with Image.open(p) as im:
                    pil_images.append(im.convert("RGB").copy())
                matched_frames.append(fa)
            except Exception:
                continue
        if pil_images:
            return pil_images, matched_frames

    # Fallback: directly read from seg.keyframe_paths
    paths = list(seg.keyframe_paths or [])
    if len(paths) > max_frames:
        idxs = np.linspace(0, len(paths) - 1, max_frames).round().astype(int)
        paths = [paths[int(i)] for i in sorted(set(idxs.tolist()))]
    for raw_p in paths:
        p = Path(raw_p)
        if not p.exists():
            continue
        try:
            with Image.open(p) as im:
                pil_images.append(im.convert("RGB").copy())
            matched_frames.append(None)
        except Exception:
            continue

    return pil_images, matched_frames


def compute_segment_embedding(frame_embeddings: Optional[np.ndarray]) -> Optional[np.ndarray]:
    """Average frame-level embeddings and L2-normalize into one 1D float32 segment embedding."""
    if frame_embeddings is None or frame_embeddings.size == 0:
        return None
    arr = np.asarray(frame_embeddings, dtype=np.float32)
    if arr.ndim == 1:
        vec = arr
    else:
        vec = np.mean(arr, axis=0)
    norm = float(np.linalg.norm(vec))
    if norm <= 1e-8 or not np.isfinite(norm):
        return None
    return (vec / norm).astype(np.float32)


def analyze_segment_frames(
    seg: SceneSegment,
    frames: List[FrameAnalysis],
    provider: Optional[VisionProvider] = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[np.ndarray]]:
    """
    Run vision provider on a single segment's keyframes:
    1. Encodes keyframe images -> averages & L2-normalizes into one segment embedding.
    2. Calls `provider.analyze_frames(...)` (reusing precomputed embeddings when supported).
    3. Updates each matched `FrameAnalysis` in place.
    Returns `(analysis_dict_or_None, segment_embedding_or_None)`.
    """
    prov = provider or get_default_vision_provider()
    pil_images, matched_frames = load_segment_keyframe_images(seg, frames)
    if not pil_images:
        return None, None

    frame_embs = prov.encode_images(pil_images)
    seg_emb = compute_segment_embedding(frame_embs)

    motion_stats = {
        "pan_speed": float(seg.quality.pan_speed),
        "shake_intensity": float(seg.quality.shake_intensity),
        "stability_score": float(seg.quality.stability_score),
        "motion_intensity": float(seg.motion_intensity),
    }

    # Avoid double-encoding when provider supports precomputed_embeddings
    try:
        sig = inspect.signature(prov.analyze_frames)
        if "precomputed_embeddings" in sig.parameters:
            analysis = prov.analyze_frames(
                pil_images,
                asset_orientation=seg.orientation,
                motion_stats=motion_stats,
                precomputed_embeddings=frame_embs,
            )
        else:
            analysis = prov.analyze_frames(
                pil_images,
                asset_orientation=seg.orientation,
                motion_stats=motion_stats,
            )
    except TypeError:
        analysis = prov.analyze_frames(pil_images, seg.orientation, motion_stats)

    frame_results = analysis.get("frame_results") or []
    for idx, fa in enumerate(matched_frames):
        if fa is None or idx >= len(frame_results):
            continue
        fr = frame_results[idx]
        if fr.get("caption"):
            fa.caption = str(fr["caption"])
        if isinstance(fr.get("objects"), list):
            fa.objects = [str(x) for x in fr["objects"] if str(x).strip()]
        if isinstance(fr.get("persons"), dict):
            fa.persons = dict(fr["persons"])
        if isinstance(fr.get("actions"), list):
            fa.actions = [str(x) for x in fr["actions"] if str(x).strip()]
        sc = str(fr.get("shot_scale", "unknown"))
        fa.shot_scale = sc if sc in _VALID_SHOT_SCALES else "unknown"  # type: ignore[assignment]
        if fr.get("composition"):
            fa.composition = str(fr["composition"])
        if fr.get("confidence") is not None:
            fa.confidence = max(0.0, min(1.0, round(float(fr["confidence"]), 3)))

    return analysis, seg_emb


def analyze_and_tag_segments(
    project_id: str,
    segments: List[SceneSegment],
    frames_by_seg: Dict[str, List[FrameAnalysis]],
    provider: Optional[VisionProvider] = None,
    progress_cb=None,
    cancel_check=None,
) -> Tuple[List[SceneSegment], Dict[str, np.ndarray]]:
    """Convenience re-export delegating to `vision.scene_tagger.analyze_and_tag_segments`."""
    from vision.scene_tagger import analyze_and_tag_segments as _impl

    return _impl(
        project_id=project_id,
        segments=segments,
        frames_by_seg=frames_by_seg,
        provider=provider,
        progress_cb=progress_cb,
        cancel_check=cancel_check,
    )

