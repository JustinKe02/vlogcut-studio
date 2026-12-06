"""Local offline vision & media analysis providers for VlogCut Studio."""
from providers.local_provider import (
    ACTION_PROMPTS,
    SCENE_TYPE_PROMPTS,
    SHOT_SCALE_PROMPTS,
    SHOT_SCALE_ZH,
    SUBJECT_PROMPTS,
    LocalChineseClipVisionProvider,
)

__all__ = [
    "LocalChineseClipVisionProvider",
    "SCENE_TYPE_PROMPTS",
    "SUBJECT_PROMPTS",
    "ACTION_PROMPTS",
    "SHOT_SCALE_PROMPTS",
    "SHOT_SCALE_ZH",
]
