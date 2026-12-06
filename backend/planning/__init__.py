"""
VlogCut Studio Auto Rough-Cut Planning Package (`backend/planning`).

Produces explainable, non-destructive, validated `EditPlan` JSON objects
without ever emitting raw FFmpeg commands.
"""
from planning.edit_plan_schema import (
    EditPlan,
    GenerateEditPlanRequest,
    PlannedClipEntry,
    split_validation_issues,
    validate_edit_plan,
)
from planning.shot_selector import (
    estimate_planned_duration_sec,
    resolve_segment_window_us,
    select_shots_for_plan,
)
from planning.timeline_planner import generate_edit_plan
from planning.vlog_profile import VLOG_PROFILES, VlogProfile, get_vlog_profile

__all__ = [
    "EditPlan",
    "PlannedClipEntry",
    "GenerateEditPlanRequest",
    "validate_edit_plan",
    "split_validation_issues",
    "VLOG_PROFILES",
    "VlogProfile",
    "get_vlog_profile",
    "select_shots_for_plan",
    "resolve_segment_window_us",
    "estimate_planned_duration_sec",
    "generate_edit_plan",
]
