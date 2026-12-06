"""
Vlog mode editing profiles (`vlog_profile.py`).

Defines structured pacing, ordering, opener/ending affinity, diversity,
chronological continuity, audio policy, and transition policy for all
6 VlogCut Studio Vlog modes:
  daily | travel | walk | talking_head | food | mixed
"""
from __future__ import annotations

from typing import Any, Dict, List, Literal
from pydantic import BaseModel, Field

from inspection_schemas import VlogMode

AudioPolicyType = Literal["keep_original", "vocals_focus", "ambient_bed", "mute_broll"]


class VlogProfile(BaseModel):
    mode: VlogMode
    label_zh: str
    description: str
    ordering_strategy: Literal[
        "chronological_story",
        "journey_arc",
        "walking_rhythm",
        "narrative_speech",
        "tasting_sequence",
        "highlight_arc",
    ]
    preferred_opener_tags: List[str] = Field(default_factory=list)
    preferred_opener_scales: List[str] = Field(default_factory=list)
    preferred_ending_tags: List[str] = Field(default_factory=list)
    preferred_ending_scales: List[str] = Field(default_factory=list)
    # Multi-objective weights in [0, 1]
    diversity_weight: float = Field(default=0.70, ge=0.0, le=1.0)
    chronological_weight: float = Field(default=0.65, ge=0.0, le=1.0)
    highlight_weight: float = Field(default=0.80, ge=0.0, le=1.0)
    transition_smoothness_weight: float = Field(default=0.70, ge=0.0, le=1.0)
    audio_continuity_weight: float = Field(default=0.70, ge=0.0, le=1.0)
    keep_priority_bonus: float = Field(default=28.0, ge=0.0)
    # Pacing clip duration bounds (seconds)
    min_clip_sec: float = Field(default=1.6, ge=0.4)
    ideal_clip_sec: float = Field(default=3.8, ge=0.8)
    max_clip_sec: float = Field(default=7.0, ge=1.5)
    speech_max_clip_sec: float = Field(default=14.0, ge=2.0)
    # Audio & transition policies
    default_audio_policy: AudioPolicyType = "keep_original"
    speech_audio_policy: AudioPolicyType = "vocals_focus"
    ambient_audio_policy: AudioPolicyType = "ambient_bed"
    transition_policy: Dict[str, Any] = Field(default_factory=dict)
    allow_v2_broll: bool = False
    max_consecutive_same_asset: int = 2
    max_consecutive_same_scene: int = 2


VLOG_PROFILES: Dict[VlogMode, VlogProfile] = {
    "daily": VlogProfile(
        mode="daily",
        label_zh="日常 Vlog",
        description="按时间流串联生活片段，突出轻松自然的叙事节奏与人物互动。",
        ordering_strategy="chronological_story",
        preferred_opener_tags=[
            "清晨", "早晨", "起床", "咖啡", "室内", "窗外", "街道", "出门", "开场", "打招呼",
            "morning", "coffee", "indoor", "street", "greeting", "establishing", "wide", "daily",
        ],
        preferred_opener_scales=["wide", "medium"],
        preferred_ending_tags=[
            "日落", "夕阳", "夜晚", "夜景", "回家", "微笑", "挥手", "告别", "甜品", "晚餐",
            "sunset", "night", "home", "smile", "goodbye", "dinner", "evening", "outro",
        ],
        preferred_ending_scales=["medium", "wide"],
        diversity_weight=0.58,
        chronological_weight=0.86,
        highlight_weight=0.72,
        transition_smoothness_weight=0.72,
        audio_continuity_weight=0.70,
        keep_priority_bonus=30.0,
        min_clip_sec=1.8,
        ideal_clip_sec=4.0,
        max_clip_sec=7.5,
        speech_max_clip_sec=14.0,
        default_audio_policy="keep_original",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "fade",
            "scene_change_type": "dissolve",
            "same_scene_type": "none",
            "ending_in": "dissolve",
            "default_duration": 0.35,
            "prefer_hard_cut_on_speech": True,
        },
        allow_v2_broll=False,
        max_consecutive_same_asset=2,
        max_consecutive_same_scene=2,
    ),
    "travel": VlogProfile(
        mode="travel",
        label_zh="旅行 Vlog",
        description="兼具旅途时间线与视觉大片感，强调用大全景开场、多场景切换与夕阳/夜景收尾。",
        ordering_strategy="journey_arc",
        preferred_opener_tags=[
            "海边", "大海", "风景", "全景", "地标", "建筑", "山景", "蓝天", "航拍", "街头", "旅行", "出发",
            "beach", "sea", "ocean", "landscape", "scenery", "landmark", "aerial", "cityscape", "establishing", "wide", "travel",
        ],
        preferred_opener_scales=["wide", "medium"],
        preferred_ending_tags=[
            "日落", "夕阳", "晚霞", "夜景", "海边", "星空", "灯光", "远景", "合影", "微笑", "告别",
            "sunset", "golden_hour", "night", "sky", "sea", "horizon", "goodbye", "landscape", "wide",
        ],
        preferred_ending_scales=["wide", "medium"],
        diversity_weight=0.84,
        chronological_weight=0.80,
        highlight_weight=0.88,
        transition_smoothness_weight=0.78,
        audio_continuity_weight=0.65,
        keep_priority_bonus=32.0,
        min_clip_sec=1.6,
        ideal_clip_sec=3.6,
        max_clip_sec=6.5,
        speech_max_clip_sec=12.0,
        default_audio_policy="keep_original",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "fade",
            "scene_change_type": "dissolve",
            "same_scene_type": "none",
            "ending_in": "fadeblack",
            "default_duration": 0.40,
            "prefer_hard_cut_on_speech": True,
        },
        allow_v2_broll=False,
        max_consecutive_same_asset=1,
        max_consecutive_same_scene=2,
    ),
    "walk": VlogProfile(
        mode="walk",
        label_zh="散步 / Citywalk",
        description="保留流畅移动节奏与自然环境声（脚步、海浪、风声、街头白噪音），过渡舒缓不突兀。",
        ordering_strategy="walking_rhythm",
        preferred_opener_tags=[
            "街道", "散步", "公园", "林荫", "海岸", "街景", "城市", "阳光", "入口", "远景",
            "street", "walk", "walking", "park", "path", "city", "alley", "urban", "wide", "establishing",
        ],
        preferred_opener_scales=["wide", "medium"],
        preferred_ending_tags=[
            "夕阳", "日落", "路灯", "夜景", "街道", "海平线", "剪影", "远景",
            "sunset", "night", "lamp", "street", "horizon", "silhouette", "wide",
        ],
        preferred_ending_scales=["wide", "medium"],
        diversity_weight=0.72,
        chronological_weight=0.78,
        highlight_weight=0.68,
        transition_smoothness_weight=0.90,
        audio_continuity_weight=0.85,
        keep_priority_bonus=28.0,
        min_clip_sec=2.0,
        ideal_clip_sec=4.6,
        max_clip_sec=8.5,
        speech_max_clip_sec=12.0,
        default_audio_policy="ambient_bed",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "fade",
            "scene_change_type": "dissolve",
            "same_scene_type": "dissolve",
            "ending_in": "fadeblack",
            "default_duration": 0.45,
            "prefer_hard_cut_on_speech": False,
        },
        allow_v2_broll=False,
        max_consecutive_same_asset=2,
        max_consecutive_same_scene=2,
    ),
    "talking_head": VlogProfile(
        mode="talking_head",
        label_zh="口播 / 讲述",
        description="以清晰人声叙事为主轨，尽量完整保留口播语句，并将精选空镜/特写作为画中画 B-roll 建议。",
        ordering_strategy="narrative_speech",
        preferred_opener_tags=[
            "口播", "人物", "自拍", "对镜", "开场", "打招呼", "人像", "正面", "说话",
            "talking", "talking_head", "speech", "person", "portrait", "intro", "greeting", "face",
        ],
        preferred_opener_scales=["medium", "close_up"],
        preferred_ending_tags=[
            "口播", "人物", "总结", "挥手", "微笑", "告别", "人像",
            "talking", "outro", "summary", "smile", "goodbye", "person", "portrait",
        ],
        preferred_ending_scales=["medium", "close_up"],
        diversity_weight=0.45,
        chronological_weight=0.68,
        highlight_weight=0.82,
        transition_smoothness_weight=0.60,
        audio_continuity_weight=0.96,
        keep_priority_bonus=34.0,
        min_clip_sec=2.0,
        ideal_clip_sec=6.0,
        max_clip_sec=11.0,
        speech_max_clip_sec=22.0,
        default_audio_policy="vocals_focus",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "none",
            "scene_change_type": "none",
            "same_scene_type": "none",
            "ending_in": "none",
            "default_duration": 0.25,
            "prefer_hard_cut_on_speech": True,
        },
        allow_v2_broll=True,
        max_consecutive_same_asset=4,
        max_consecutive_same_scene=4,
    ),
    "food": VlogProfile(
        mode="food",
        label_zh="美食 / 探店",
        description="按门头环境→上菜全景→美食特写→品尝反应编排，明快节奏，保留诱人现场食音。",
        ordering_strategy="tasting_sequence",
        preferred_opener_tags=[
            "门头", "餐厅", "探店", "咖啡馆", "餐桌", "美食", "环境", "街道", "招牌",
            "restaurant", "storefront", "cafe", "table", "food", "exterior", "wide", "dining",
        ],
        preferred_opener_scales=["wide", "medium"],
        preferred_ending_tags=[
            "美食", "甜品", "咖啡", "干杯", "微笑", "满足", "品尝", "吃饭", "人物互动",
            "food", "dessert", "drink", "cheers", "smile", "eating", "close_up",
        ],
        preferred_ending_scales=["close_up", "medium"],
        diversity_weight=0.76,
        chronological_weight=0.55,
        highlight_weight=0.90,
        transition_smoothness_weight=0.74,
        audio_continuity_weight=0.68,
        keep_priority_bonus=30.0,
        min_clip_sec=1.4,
        ideal_clip_sec=3.0,
        max_clip_sec=5.5,
        speech_max_clip_sec=10.0,
        default_audio_policy="keep_original",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "fade",
            "scene_change_type": "dissolve",
            "same_scene_type": "none",
            "ending_in": "none",
            "default_duration": 0.25,
            "prefer_hard_cut_on_speech": True,
        },
        allow_v2_broll=False,
        max_consecutive_same_asset=2,
        max_consecutive_same_scene=2,
    ),
    "mixed": VlogProfile(
        mode="mixed",
        label_zh="综合混剪",
        description="平衡高光画质、时间顺序、视觉多样性与人物/环境节奏，适合多数综合 Vlog 素材。",
        ordering_strategy="highlight_arc",
        preferred_opener_tags=[
            "全景", "风景", "海边", "街道", "地标", "开场", "人物", "阳光", "建筑",
            "wide", "establishing", "scenery", "landscape", "beach", "street", "person",
        ],
        preferred_opener_scales=["wide", "medium"],
        preferred_ending_tags=[
            "日落", "夕阳", "夜景", "微笑", "合影", "海边", "风景", "告别",
            "sunset", "night", "smile", "group", "scenery", "outro", "wide",
        ],
        preferred_ending_scales=["wide", "medium"],
        diversity_weight=0.75,
        chronological_weight=0.62,
        highlight_weight=0.85,
        transition_smoothness_weight=0.72,
        audio_continuity_weight=0.68,
        keep_priority_bonus=30.0,
        min_clip_sec=1.6,
        ideal_clip_sec=3.8,
        max_clip_sec=7.0,
        speech_max_clip_sec=14.0,
        default_audio_policy="keep_original",
        speech_audio_policy="vocals_focus",
        ambient_audio_policy="ambient_bed",
        transition_policy={
            "opener_in": "fade",
            "scene_change_type": "dissolve",
            "same_scene_type": "none",
            "ending_in": "dissolve",
            "default_duration": 0.35,
            "prefer_hard_cut_on_speech": True,
        },
        allow_v2_broll=False,
        max_consecutive_same_asset=2,
        max_consecutive_same_scene=2,
    ),
}


def get_vlog_profile(mode: str) -> VlogProfile:
    """Resolve VlogProfile by mode name, falling back cleanly to 'mixed'."""
    key = (mode or "mixed").strip().lower()
    if key in VLOG_PROFILES:
        return VLOG_PROFILES[key]  # type: ignore[index]
    return VLOG_PROFILES["mixed"]
