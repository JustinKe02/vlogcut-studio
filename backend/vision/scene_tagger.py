"""
Segment-level Vision Tagging & Natural-Language Summary Builder (`vision/scene_tagger.py`).
Updates `SceneSegment` semantic fields, infers honest `camera_motion` (never fabricating certainty),
generates concise hedged Chinese summaries, and aggregates segment-level embeddings.
"""
from __future__ import annotations

from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from inspection_schemas import CameraMotionType, FrameAnalysis, SceneSegment, ShotScaleType
from providers.local_provider import SHOT_SCALE_ZH
from services.storage import now_iso
from vision.frame_analyzer import analyze_segment_frames
from vision.provider import VisionProvider, get_default_vision_provider

_VALID_SHOT_SCALES = {"wide", "medium", "close_up", "extreme_close_up", "unknown"}

CAMERA_MOTION_ZH: Dict[str, str] = {
    "static": "画面平稳",
    "pan": "镜头平移",
    "handheld": "画面有晃动",
    "zoom_in": "镜头推近",
    "zoom_out": "镜头拉远",
    "tilt": "镜头俯仰",
    "unknown": "",
}


def infer_camera_motion(seg: SceneSegment) -> CameraMotionType:
    """
    Infer `camera_motion` conservatively from `seg.quality` metrics.
    Returns `"unknown"` whenever signal is missing or ambiguous (never fabricates certainty).
    """
    if seg.media_type == "image":
        return "static"

    dur = max(0.0, float(seg.source_end) - float(seg.source_start))
    q = seg.quality
    pan = float(q.pan_speed)
    shake = float(q.shake_intensity)
    stab = float(q.stability_score)

    # If segment is ultra-short or quality still holds untouched neutral defaults without motion data
    if dur < 0.25:
        return "unknown"
    if pan == 0.0 and shake == 0.0 and stab == 80.0 and seg.motion_intensity == 0.0:
        return "unknown"

    # Strong shake or clearly handheld jitter
    if shake >= 0.26 or (stab < 62.0 and shake > pan * 1.05):
        return "handheld"

    # Clear coherent intentional pan with low jitter
    if pan >= 0.14 and shake < 0.24 and pan >= shake * 1.15:
        return "pan"

    # Very steady low-displacement shot
    if pan < 0.08 and shake < 0.09 and stab >= 82.0 and seg.motion_intensity < 0.25 and "骑行" not in seg.actions:
        return "static"

    # Moderate handheld sway
    if 0.12 <= shake < 0.26 and pan < 0.14:
        return "handheld"

    # Borderline / ambiguous movement -> honestly report unknown
    return "unknown"


def build_segment_summary(seg: SceneSegment) -> str:
    """
    Build a concise, honest Chinese natural-language summary for a SceneSegment.
    Uses hedged phrasing ("推测为...") so zero-shot vision inference is never stated as absolute fact.
    """
    scene = seg.scene_type if seg.scene_type and seg.scene_type != "unknown" else ""
    scale_zh = SHOT_SCALE_ZH.get(seg.shot_scale, "") if seg.shot_scale != "unknown" else ""
    subjects = [s for s in (seg.subjects or []) if s]
    actions = [a for a in (seg.actions or []) if a]
    motion_zh = CAMERA_MOTION_ZH.get(seg.camera_motion, "")

    parts: List[str] = []
    if scene or subjects or scale_zh:
        lead = scene or ("、".join(subjects[:2]) if subjects else "")
        if "夜景" in seg.tags and scene != "夜景":
            lead = f"夜间{lead}"
        prefix = "推测为" if seg.confidence >= 0.35 else "初步推测为"
        parts.append(f"{prefix}{lead}{scale_zh or '画面'}")
    else:
        cue = next((t for t in seg.tags if t in (
            "暗场", "近纯色画面", "画面偏暗", "画面偏亮", "暖色调", "冷色调", "竖屏画面", "横屏画面",
        )), "")
        lead = ""
        if cue:
            parts.append(f"初步推测为{cue}")
        parts.append("场景与主体待确认")

    # Mention key subjects not already folded into lead
    extra_subjs = [s for s in subjects if s not in lead and not (s == "自然景物" and "自然" in lead)]
    if extra_subjs:
        parts.append(f"可见{'与'.join(extra_subjs[:2])}")

    # Mention informative actions
    meaningful_actions = [a for a in actions if a != "静止观赏"]
    if meaningful_actions:
        parts.append(f"可能在{'、'.join(meaningful_actions[:2])}")

    # Mention camera motion if known
    if motion_zh:
        parts.append(motion_zh)

    if seg.has_speech:
        parts.append("含语音")
    elif seg.ambient_protected:
        parts.append("保留环境声氛围")

    if seg.model_version == "heuristic_fallback_v1":
        parts.append("仅按画面基础特征估计")

    return "，".join(parts)


def analyze_and_tag_segments(
    project_id: str,
    segments: List[SceneSegment],
    frames_by_seg: Dict[str, List[FrameAnalysis]],
    provider: Optional[VisionProvider] = None,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Tuple[List[SceneSegment], Dict[str, np.ndarray]]:
    """
    Analyze and tag a list of SceneSegments with local offline vision embeddings & semantic tags.
    Updates `FrameAnalysis` objects in `frames_by_seg` and `SceneSegment` objects in place.
    Returns `(segments, embeddings_by_segment_id)`.
    """
    _ = project_id  # reserved for logging/context consistency with pipeline callers
    prov = provider or get_default_vision_provider()
    embeddings: Dict[str, np.ndarray] = {}
    total = len(segments)

    if progress_cb and total > 0:
        progress_cb(5.0, f"准备离线视觉理解分析（共 {total} 个镜头）...")

    for idx, seg in enumerate(segments):
        if cancel_check and cancel_check():
            raise RuntimeError("任务已取消")

        if progress_cb:
            pct = 8.0 + (idx / max(1, total)) * 88.0
            progress_cb(pct, f"视觉理解分析 [{idx + 1}/{total}]: {seg.asset_name or seg.segment_id}")

        seg.analysis_status = "running"
        frames = frames_by_seg.get(seg.segment_id, [])

        # A failed re-analysis must not leave stale visual labels searchable.
        seg.scene_type = "unknown"
        seg.subjects = []
        seg.actions = []
        seg.shot_scale = "unknown"
        seg.tags = []
        seg.tag_confidences = {}
        seg.camera_motion = infer_camera_motion(seg)
        try:
            analysis, seg_emb = analyze_segment_frames(seg, frames, provider=prov)
        except Exception as exc:
            seg.analysis_status = "error"
            seg.summary = f"视觉分析异常：{str(exc)[:60]}"
            seg.confidence = 0.15
            seg.updated_at = now_iso()
            continue

        if seg_emb is not None:
            embeddings[seg.segment_id] = seg_emb

        if analysis is None:
            seg.summary = "未找到可读关键帧，暂无法完成视觉标注"
            seg.confidence = 0.15
            seg.model_version = getattr(prov, "model_version", "heuristic_fallback_v1")
            seg.analysis_status = "error"
            seg.updated_at = now_iso()
            continue

        seg.scene_type = str(analysis.get("scene_type") or "unknown")
        seg.subjects = [str(x) for x in (analysis.get("subjects") or []) if str(x).strip()]
        seg.actions = [str(x) for x in (analysis.get("actions") or []) if str(x).strip()]
        raw_scale = str(analysis.get("shot_scale") or "unknown")
        seg.shot_scale = raw_scale if raw_scale in _VALID_SHOT_SCALES else "unknown"  # type: ignore[assignment]
        seg.tags = [str(x) for x in (analysis.get("tags") or []) if str(x).strip()]
        seg.tag_confidences = {
            str(k): max(0.0, min(1.0, round(float(v), 3)))
            for k, v in (analysis.get("tag_confidences") or {}).items()
        }
        seg.confidence = max(0.15, min(0.95, round(float(analysis.get("confidence", 0.5)), 3)))
        seg.model_version = str(analysis.get("model_version") or getattr(prov, "model_version", "local_cn_clip_v1"))

        # Append camera motion tag when clearly known
        if seg.camera_motion == "pan" and "平移运镜" not in seg.tags:
            seg.tags.append("平移运镜")
            seg.tag_confidences["平移运镜"] = 0.72
        elif seg.camera_motion == "static" and "固定镜头" not in seg.tags:
            seg.tags.append("固定镜头")
            seg.tag_confidences["固定镜头"] = 0.75

        seg.summary = build_segment_summary(seg)
        seg.analysis_status = "done"
        seg.updated_at = now_iso()

    if progress_cb:
        progress_cb(100.0, f"镜头视觉标注完成（已标注 {total} 个镜头，生成 {len(embeddings)} 条语义向量）")

    return segments, embeddings
