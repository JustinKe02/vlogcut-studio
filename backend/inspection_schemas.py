"""
Shared Pydantic schemas & contracts for VlogCut Studio AI Media Inspection,
Multi-Dimensional Highlight Scoring, Duplicate Detection, Selection Package Export,
Auto Rough-Cut EditPlan, and Unified ProjectCommand API.

Design principles:
- Strictly layered alongside existing ProjectState (never pollutes TimelineClip).
- Internal timing uses integer microseconds (`start_us` / `end_us`) plus original
  `start_pts` / `end_pts` / `time_base` so VFR footage stays accurate.
- Float second convenience properties/fields are kept synced for UI & playback.
- All AI outputs carry explainable reasons, dimension breakdowns, and calibrated confidence.
"""
from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field
from models import CanvasAspect, SubtitleSegment

US_PER_SEC = 1_000_000

ReviewStatus = Literal["UNREVIEWED", "KEEP", "MAYBE", "REJECT"]
FeedbackAction = Literal["KEEP", "MAYBE", "REJECT", "FAVORITE", "TRIMMED", "REPLACED", "UNREVIEWED"]
VlogMode = Literal["daily", "travel", "walk", "talking_head", "food", "mixed"]
AnalysisStatus = Literal["pending", "running", "done", "error"]
CameraMotionType = Literal["static", "handheld", "pan", "zoom_in", "zoom_out", "tilt", "unknown"]
ShotScaleType = Literal["wide", "medium", "close_up", "extreme_close_up", "unknown"]
OrientationType = Literal["landscape", "portrait", "square"]
ExportCopyMode = Literal["reference_only", "stream_copy", "standard_mp4"]
CommandType = Literal[
    "SET_SEGMENT_STATUS",
    "TRIM_SEGMENT",
    "CREATE_SELECTION",
    "APPLY_EDIT_PLAN",
    "MOVE_CLIP",
    "UNDO",
]


def sec_to_us(sec: float) -> int:
    return max(0, int(round(float(sec) * US_PER_SEC)))


def us_to_sec(us: int) -> float:
    return round(max(0, int(us)) / US_PER_SEC, 4)


# ---------------- 4.1 Layered Inspection Data Models ---------------- #
class MediaAssetInspectionMeta(BaseModel):
    asset_id: str
    project_id: str
    source_path: str
    file_hash: str = ""
    media_type: Literal["video", "image"] = "video"
    duration_us: int = 0
    duration: float = 0.0
    width: int = 1920
    height: int = 1080
    fps: float = 30.0
    r_frame_rate: str = "30/1"
    avg_frame_rate: str = "30/1"
    is_vfr: bool = False
    time_base: str = "1/1000000"
    start_pts: int = 0
    video_codec: str = "h264"
    audio_codec: str = ""
    capture_time: str = ""
    orientation: OrientationType = "landscape"
    rotation: int = 0
    metadata_json: Dict[str, Any] = Field(default_factory=dict)


class QualityMetrics(BaseModel):
    blur_score: float = Field(default=75.0, ge=0.0, le=100.0)       # 100 = tack sharp, 0 = very blurry
    exposure_score: float = Field(default=80.0, ge=0.0, le=100.0)   # 100 = balanced exposure
    overexposed_ratio: float = Field(default=0.0, ge=0.0, le=1.0)
    underexposed_ratio: float = Field(default=0.0, ge=0.0, le=1.0)
    noise_score: float = Field(default=80.0, ge=0.0, le=100.0)      # 100 = clean low-noise
    stability_score: float = Field(default=80.0, ge=0.0, le=100.0)  # 100 = steady/smooth
    shake_intensity: float = Field(default=0.0, ge=0.0, le=1.0)     # high-freq camera jitter
    pan_speed: float = Field(default=0.0, ge=0.0, le=1.0)           # intentional global motion
    audio_snr_db: float = 20.0
    audio_rms_db: float = -24.0
    audio_clipping_ratio: float = Field(default=0.0, ge=0.0, le=1.0)
    speech_ratio: float = Field(default=0.0, ge=0.0, le=1.0)
    ambient_score: float = Field(default=50.0, ge=0.0, le=100.0)
    issues: List[str] = Field(default_factory=list)                 # e.g. ["blur", "overexposed", "underexposed", "shaky", "noisy_audio"]
    algorithm: str = "numpy_scipy_phase_corr_v1"


class FrameAnalysis(BaseModel):
    frame_id: str
    segment_id: str
    asset_id: str
    timestamp_us: int
    timestamp: float
    image_path: str
    image_url: str = ""
    caption: str = ""
    objects: List[str] = Field(default_factory=list)
    persons: Dict[str, Any] = Field(default_factory=lambda: {"count_estimate": 0, "area_ratio": 0.0, "center_x": 0.5, "center_y": 0.5})
    actions: List[str] = Field(default_factory=list)
    shot_scale: ShotScaleType = "unknown"
    composition: str = ""
    blur_score: float = 75.0
    exposure_score: float = 80.0
    motion_score: float = 50.0
    phash: str = ""
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)


class TranscriptWordItem(BaseModel):
    word: str
    start_us: int
    end_us: int
    start: float
    end: float
    confidence: float = 0.9


class TranscriptSegmentItem(BaseModel):
    transcript_id: str
    asset_id: str
    segment_id: Optional[str] = None
    start_us: int
    end_us: int
    start_time: float
    end_time: float
    text: str
    words: List[TranscriptWordItem] = Field(default_factory=list)
    speaker_id: str = "speaker_0"
    is_silence: bool = False
    confidence: float = Field(default=0.85, ge=0.0, le=1.0)


class ScoreWeights(BaseModel):
    quality: float = Field(default=0.20, ge=0.0, le=1.0)
    content: float = Field(default=0.25, ge=0.0, le=1.0)
    visual: float = Field(default=0.20, ge=0.0, le=1.0)
    audio: float = Field(default=0.15, ge=0.0, le=1.0)
    editing_fit: float = Field(default=0.20, ge=0.0, le=1.0)

    def normalized(self) -> "ScoreWeights":
        total = self.quality + self.content + self.visual + self.audio + self.editing_fit
        if total <= 1e-6:
            return ScoreWeights()
        return ScoreWeights(
            quality=round(self.quality / total, 4),
            content=round(self.content / total, 4),
            visual=round(self.visual / total, 4),
            audio=round(self.audio / total, 4),
            editing_fit=round(self.editing_fit / total, 4),
        )


class HighlightScoreBreakdown(BaseModel):
    overall: float = Field(default=0.0, ge=0.0, le=100.0)
    quality: float = Field(default=0.0, ge=0.0, le=100.0)
    content: float = Field(default=0.0, ge=0.0, le=100.0)
    visual: float = Field(default=0.0, ge=0.0, le=100.0)
    audio: float = Field(default=0.0, ge=0.0, le=100.0)
    editing_fit: float = Field(default=0.0, ge=0.0, le=100.0)
    vlog_mode: VlogMode = "mixed"
    scorer_version: str = "v1.0"
    weights: ScoreWeights = Field(default_factory=ScoreWeights)
    reasons: List[str] = Field(default_factory=list)
    suggested_role: Literal["opener", "body", "broll", "transition", "ending"] = "body"
    suggested_in_us: Optional[int] = None
    suggested_out_us: Optional[int] = None


class SceneSegment(BaseModel):
    segment_id: str
    project_id: str
    asset_id: str
    asset_name: str = ""
    media_type: Literal["video", "image"] = "video"
    capture_time: str = ""
    source_start_us: int
    source_end_us: int
    source_start: float
    source_end: float
    start_pts: int = 0
    end_pts: int = 0
    time_base: str = "1/1000000"
    # Optional user-trimmed range within [source_start_us, source_end_us]
    trim_start_us: Optional[int] = None
    trim_end_us: Optional[int] = None
    trim_start: Optional[float] = None
    trim_end: Optional[float] = None
    keyframe_paths: List[str] = Field(default_factory=list)
    keyframe_urls: List[str] = Field(default_factory=list)
    scene_type: str = "unknown"
    subjects: List[str] = Field(default_factory=list)
    actions: List[str] = Field(default_factory=list)
    shot_scale: ShotScaleType = "unknown"
    camera_motion: CameraMotionType = "unknown"
    orientation: OrientationType = "landscape"
    motion_intensity: float = Field(default=0.0, ge=0.0, le=1.0)
    summary: str = ""
    tags: List[str] = Field(default_factory=list)
    tag_confidences: Dict[str, float] = Field(default_factory=dict)
    has_speech: bool = False
    transcript_snippet: str = ""
    ambient_protected: bool = False
    quality: QualityMetrics = Field(default_factory=QualityMetrics)
    score: HighlightScoreBreakdown = Field(default_factory=HighlightScoreBreakdown)
    duplicate_group_id: Optional[str] = None
    is_duplicate_recommended: bool = False
    review_status: ReviewStatus = "UNREVIEWED"
    is_favorite: bool = False
    selection_order: Optional[int] = None
    analysis_status: AnalysisStatus = "pending"
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)
    model_version: str = "local_cn_clip_v1"
    tagging_revision: int = 0
    caption_key: str = ""
    updated_at: str = ""


class DuplicateGroup(BaseModel):
    duplicate_group_id: str
    project_id: str
    segment_ids: List[str] = Field(default_factory=list)
    similarity: float = Field(default=0.0, ge=0.0, le=1.0)
    phash_similarity: float = Field(default=0.0, ge=0.0, le=1.0)
    embedding_similarity: float = Field(default=0.0, ge=0.0, le=1.0)
    recommended_keep_segment: str = ""
    reason: str = ""


class ReviewFeedbackRecord(BaseModel):
    feedback_id: str
    project_id: str
    segment_id: str
    action: FeedbackAction
    previous_status: str = "UNREVIEWED"
    new_status: str = "UNREVIEWED"
    original_score: float = 0.0
    scorer_version: str = "v1.0"
    trim_start_us: Optional[int] = None
    trim_end_us: Optional[int] = None
    note: str = ""
    created_at: str = ""


class TalkCutCandidate(BaseModel):
    candidate_id: str
    asset_id: str
    segment_id: Optional[str] = None
    subtitle_id: Optional[str] = None
    kind: Literal["silence", "filler", "retake", "false_start"]
    source_start: float
    source_end: float
    padded_start: float
    padded_end: float
    text: str = ""
    reason: str = ""
    confidence: float = 0.75
    ambient_protected: bool = False


# ---------------- 6. Selection & Package Export Models ---------------- #
class SelectionItem(BaseModel):
    segment_id: str
    asset_id: str
    asset_name: str
    source_path: str
    file_hash: str = ""
    media_type: Literal["video", "image"] = "video"
    review_status: ReviewStatus = "KEEP"
    is_favorite: bool = False
    order_index: int = 0
    capture_time: str = ""
    source_start_us: int
    source_end_us: int
    effective_start_us: int
    effective_end_us: int
    effective_duration: float
    original_duration: float
    preserve_audio: bool = True
    score: float = 0.0
    score_breakdown: Dict[str, float] = Field(default_factory=dict)
    reasons: List[str] = Field(default_factory=list)
    summary: str = ""
    tags: List[str] = Field(default_factory=list)
    quality_issues: List[str] = Field(default_factory=list)
    keyframe_url: str = ""


class SelectionSummary(BaseModel):
    project_id: str
    total_segments: int = 0
    keep_count: int = 0
    maybe_count: int = 0
    reject_count: int = 0
    unreviewed_count: int = 0
    favorite_count: int = 0
    original_total_duration: float = 0.0
    selected_keep_duration: float = 0.0
    selected_maybe_duration: float = 0.0
    reduction_ratio: float = 0.0
    items: List[SelectionItem] = Field(default_factory=list)


class ExportSelectionPackageRequest(BaseModel):
    output_dir: Optional[str] = None
    package_name: Optional[str] = None
    include_maybe: bool = True
    include_photos: bool = True
    export_retained_audio: bool = True
    copy_mode: ExportCopyMode = "stream_copy"
    order_mode: Literal["custom", "capture_time", "score"] = "custom"
    also_export_jianying_draft: bool = False
    jianying_draft_name: Optional[str] = None
    jianying_draft_root_dir: Optional[str] = None
    register_in_jianying: bool = False


class SelectionManifestEntry(BaseModel):
    index: int
    segment_id: str
    asset_id: str
    asset_name: str
    media_type: Literal["video", "image"] = "video"
    original_path: str
    file_hash: str
    source_start_us: int
    source_end_us: int
    source_start: float
    source_end: float
    review_status: ReviewStatus
    is_favorite: bool = False
    ai_score: float
    score_breakdown: Dict[str, float] = Field(default_factory=dict)
    reasons: List[str] = Field(default_factory=list)
    tags: List[str] = Field(default_factory=list)
    summary: str = ""
    quality_issues: List[str] = Field(default_factory=list)
    user_feedback_history: List[Dict[str, Any]] = Field(default_factory=list)
    exported_rel_path: str = ""
    audio_rel_path: Optional[str] = None
    thumbnail_rel_path: Optional[str] = None
    copy_mode: str = "stream_copy"


class SelectionManifest(BaseModel):
    schema_version: str = "1.0"
    project_id: str
    project_name: str
    exported_at: str
    package_dir: str
    order_mode: str
    copy_mode: str
    summary: Dict[str, Any] = Field(default_factory=dict)
    entries: List[SelectionManifestEntry] = Field(default_factory=list)
    jianying_handoff: Optional[Dict[str, Any]] = None


# ---------------- 7. Auto Rough-Cut EditPlan Models ---------------- #
class PlannedClipEntry(BaseModel):
    order: int
    segment_id: str
    asset_id: str
    asset_name: str
    thumbnail_url: str = ""
    track: str = "V1"
    source_start_us: int
    source_end_us: int
    source_start: float
    source_end: float
    timeline_start: float
    timeline_end: float
    role: Literal["opener", "body", "broll", "transition", "ending"] = "body"
    score: float = 0.0
    audio_policy: Literal["keep_original", "vocals_focus", "ambient_bed", "mute_broll"] = "keep_original"
    transition_in: Literal["none", "fade", "dissolve", "fadeblack"] = "none"
    transition_duration: float = 0.35
    subtitle_ids: List[str] = Field(default_factory=list)
    generated_subtitles: List[SubtitleSegment] = Field(default_factory=list)
    reason: str = ""


class EditPlan(BaseModel):
    plan_id: str
    project_id: str
    vlog_mode: VlogMode = "mixed"
    target_duration_sec: float = 90.0
    estimated_duration_sec: float = 0.0
    sequence_name: str = "AI粗剪候选"
    project_settings: Dict[str, Any] = Field(default_factory=dict)
    selected_segments: List[str] = Field(default_factory=list)
    clips: List[PlannedClipEntry] = Field(default_factory=list)
    audio_policy: Dict[str, Any] = Field(default_factory=dict)
    transition_policy: Dict[str, Any] = Field(default_factory=dict)
    subtitle_references: List[str] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)
    explanation: str = ""
    created_at: str = ""


# ---------------- 8. Unified ProjectCommand API Models ---------------- #
class ProjectCommandRequest(BaseModel):
    commandId: str = Field(default="")
    projectId: Optional[str] = None
    expectedRevision: Optional[int] = None
    type: CommandType
    payload: Dict[str, Any] = Field(default_factory=dict)
    source: str = "ui"
    dry_run: bool = False


class ProjectCommandResult(BaseModel):
    ok: bool = True
    commandId: str
    projectId: str
    type: CommandType
    dry_run: bool = False
    previousRevision: int
    newRevision: int
    impactSummary: str
    affectedIds: List[str] = Field(default_factory=list)
    details: Dict[str, Any] = Field(default_factory=dict)
    canUndo: bool = True
    warnings: List[str] = Field(default_factory=list)


# ---------------- Request DTOs for Inspection / Planning / Agent ---------------- #
class RunInspectionRequest(BaseModel):
    # When supplied, only describe these existing shots. An empty list never means all.
    deep_segment_ids: Optional[List[str]] = None
    asset_ids: Optional[List[str]] = None
    vlog_mode: VlogMode = "mixed"
    weights: Optional[ScoreWeights] = None
    run_scene_detect: bool = True
    run_vision_tagging: bool = True
    run_quality_analysis: bool = True
    run_duplicate_detect: bool = True
    run_highlight_scoring: bool = True
    force_reanalyze: bool = False


class SegmentSearchRequest(BaseModel):
    query: str
    top_k: int = Field(default=16, ge=1, le=100)
    review_status: Optional[List[ReviewStatus]] = None
    min_score: Optional[float] = None


class SegmentReviewRequest(BaseModel):
    review_status: Optional[ReviewStatus] = None
    is_favorite: Optional[bool] = None
    trim_start: Optional[float] = None
    trim_end: Optional[float] = None
    note: str = ""


class BatchReviewRequest(BaseModel):
    segment_ids: List[str]
    review_status: ReviewStatus
    note: str = ""
    expected_revision: Optional[int] = None
    dry_run: bool = False


class AdjustSegmentBoundaryRequest(BaseModel):
    action: Literal["split", "merge_next", "update_range"]
    split_time: Optional[float] = None
    source_start: Optional[float] = None
    source_end: Optional[float] = None


class RescoreRequest(BaseModel):
    vlog_mode: VlogMode = "mixed"
    weights: Optional[ScoreWeights] = None


class ReorderSelectionRequest(BaseModel):
    segment_ids: List[str]


class GenerateEditPlanRequest(BaseModel):
    story_mode: bool = False
    story_brief: str = Field(default="", max_length=500)
    target_aspect: Literal["auto", CanvasAspect] = "auto"
    avoid_sensitive: bool = False
    duration_mode: Literal["content", "target"] | None = None
    music_id: str = Field(default="auto", pattern=r"^(auto|none|[0-9a-f]{64})$")
    action_lut: bool = True
    auto_subtitles: bool = False
    refine_moments: bool = False
    vlog_mode: VlogMode = "mixed"
    target_duration_sec: float = Field(default=60.0, ge=10.0, le=1800.0)
    include_maybe: bool = False
    only_reviewed_keep: bool = False
    sequence_name: Optional[str] = None
    transition_style: Literal["cut_only", "gentle_dissolve", "rhythmic"] = "gentle_dissolve"

    @property
    def content_first(self) -> bool:
        return self.duration_mode == "content" or (
            self.duration_mode is None and "target_duration_sec" not in self.model_fields_set
        )


class AgentNaturalIntentRequest(BaseModel):
    instruction: str
    vlog_mode: VlogMode = "mixed"
    auto_confirm: bool = False
    expected_revision: Optional[int] = None
