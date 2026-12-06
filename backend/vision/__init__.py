"""Vision understanding, segment tagging, and hybrid embedding index package."""
from vision.embedding_index import (
    load_segment_embeddings,
    save_segment_embeddings,
    search_segments_hybrid,
)
from vision.frame_analyzer import analyze_segment_frames, load_segment_keyframe_images
from vision.provider import (
    LocalVLMProvider,
    VisionProvider,
    get_default_vision_provider,
)
from vision.scene_tagger import (
    analyze_and_tag_segments,
    build_segment_summary,
    infer_camera_motion,
)

__all__ = [
    "VisionProvider",
    "LocalVLMProvider",
    "get_default_vision_provider",
    "load_segment_keyframe_images",
    "analyze_segment_frames",
    "infer_camera_motion",
    "build_segment_summary",
    "analyze_and_tag_segments",
    "save_segment_embeddings",
    "load_segment_embeddings",
    "search_segments_hybrid",
]
