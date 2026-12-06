"""
VlogCut Studio Media Inspection & Scene DB package.

Exports:
- `compute_file_hash`, `probe_asset_extended`
- `detect_scenes_for_asset`, `split_segment_at`, `merge_two_segments`
- `compute_dct_phash`, `extract_adaptive_keyframes`, `phash_hamming_distance`, `phash_similarity`
- `SegmentStore`
"""
from .keyframe import (
    compute_dct_phash,
    extract_adaptive_keyframes,
    phash_hamming_distance,
    phash_similarity,
)
from .probe import compute_file_hash, probe_asset_extended
from .scene_detect import detect_scenes_for_asset, merge_two_segments, split_segment_at
from .segment_store import SegmentStore

__all__ = [
    "SegmentStore",
    "compute_dct_phash",
    "compute_file_hash",
    "detect_scenes_for_asset",
    "extract_adaptive_keyframes",
    "merge_two_segments",
    "phash_hamming_distance",
    "phash_similarity",
    "probe_asset_extended",
    "split_segment_at",
]
