"""Media technical quality metrics, duplicate clustering, highlight scoring, and review service."""
from inspection.duplicate_detector import detect_duplicate_segments, phash_similarity
from inspection.highlight_scorer import VLOG_MODE_WEIGHTS, score_segments
from inspection.quality_metrics import analyze_segment_quality
from inspection.review_service import (
    apply_segment_review,
    batch_review_segments,
    build_talk_cut_candidates,
)

__all__ = [
    "analyze_segment_quality",
    "phash_similarity",
    "detect_duplicate_segments",
    "VLOG_MODE_WEIGHTS",
    "score_segments",
    "apply_segment_review",
    "batch_review_segments",
    "build_talk_cut_candidates",
]
