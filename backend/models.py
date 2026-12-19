from typing import Dict, List, Literal, Optional, get_args
from pydantic import BaseModel, Field, field_validator


class LutPreset(BaseModel):
    id: str
    name: str
    filename: str
    path: str
    device_hint: Literal["dji_action5_log", "phone_log", "creative", "generic"] = "generic"
    is_builtin: bool = False
    lut_size: int = 17


class AudioClipSettings(BaseModel):
    mode: Literal["original", "vocals_only", "background_only", "custom"] = "original"
    vocals_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    background_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    fade_in: float = Field(default=0.0, ge=0.0, le=10.0)
    fade_out: float = Field(default=0.0, ge=0.0, le=10.0)
    audio_lead_in: float = Field(default=0.0, ge=0.0, le=3.0)
    audio_trail_out: float = Field(default=0.0, ge=0.0, le=3.0)
    mute_on_speedup: bool = True
    denoise_enabled: bool = False
    denoise_strength: float = Field(default=0.6, ge=0.0, le=1.0)
    denoise_algorithm: Literal["auto", "rnnoise", "afftdn"] = "auto"
    voice_enhance: bool = False
    voice_enhance_strength: float = Field(default=0.7, ge=0.0, le=1.0)
    wind_reduction: float = Field(default=0.0, ge=0.0, le=1.0)
    deess_strength: float = Field(default=0.0, ge=0.0, le=1.0)
    pitch_semitones: int = Field(default=0, ge=-12, le=12)
    voice_fx: Literal[
        "none",
        "uncle",
        "loli",
        "chipmunk",
        "robot",
        "echo_valley",
        "radio",
        "telephone",
        "megaphone",
        "vinyl",
    ] = "none"


class HslChannel(BaseModel):
    hue: float = Field(default=0.0, ge=-1.0, le=1.0)
    sat: float = Field(default=0.0, ge=-1.0, le=1.0)
    lum: float = Field(default=0.0, ge=-1.0, le=1.0)


class ToneCurvePoint(BaseModel):
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)


class ColorSettings(BaseModel):
    lut_id: Optional[str] = None
    lut_enabled: bool = True
    lut_intensity: float = Field(default=1.0, ge=0.0, le=1.0)
    brightness: float = Field(default=0.0, ge=-0.5, le=0.5)
    contrast: float = Field(default=1.0, ge=0.5, le=2.0)
    saturation: float = Field(default=1.0, ge=0.0, le=2.0)
    temperature: float = Field(default=0.0, ge=-1.0, le=1.0)
    tint: float = Field(default=0.0, ge=-1.0, le=1.0)
    highlights: float = Field(default=0.0, ge=-1.0, le=1.0)
    shadows: float = Field(default=0.0, ge=-1.0, le=1.0)
    sharpness: float = Field(default=0.0, ge=0.0, le=1.0)
    video_denoise: float = Field(default=0.0, ge=0.0, le=1.0)
    vignette: float = Field(default=0.0, ge=0.0, le=1.0)
    enhance_quality: bool = False
    filter_preset: Literal["none", "teal_orange", "jp_fresh", "fuji_film", "black_gold", "warm_retro", "bw_doc"] = "none"
    hdr_tone_map: Literal["none", "hlg_to_709", "pq_to_709"] = "none"
    hsl: Dict[str, HslChannel] = Field(default_factory=dict)
    tone_curve: List[ToneCurvePoint] = Field(default_factory=list)
    tone_curve_r: List[ToneCurvePoint] = Field(default_factory=list)
    tone_curve_g: List[ToneCurvePoint] = Field(default_factory=list)
    tone_curve_b: List[ToneCurvePoint] = Field(default_factory=list)
    selective_curves: Dict[Literal["hue_hue", "hue_sat", "hue_lum", "lum_sat", "sat_sat"], List[ToneCurvePoint]] = Field(default_factory=dict)
    # 3-Way Color Wheels (Shadows / Midtones / Highlights RGB shifts in [-0.5, 0.5] + Lift/Gamma/Gain luma)
    wheel_shadows_r: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_shadows_g: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_shadows_b: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_shadows_y: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_mids_r: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_mids_g: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_mids_b: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_mids_y: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_highs_r: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_highs_g: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_highs_b: float = Field(default=0.0, ge=-0.5, le=0.5)
    wheel_highs_y: float = Field(default=0.0, ge=-0.5, le=0.5)
    beauty_smooth: float = Field(default=0.0, ge=0.0, le=1.0)
    beauty_whiten: float = Field(default=0.0, ge=0.0, le=1.0)
    beauty_rosy: float = Field(default=0.0, ge=0.0, le=1.0)
    relight_intensity: float = Field(default=0.0, ge=0.0, le=1.0)
    relight_warmth: float = Field(default=0.15, ge=-1.0, le=1.0)
    relight_mode: Literal["portrait", "backlight", "studio"] = "portrait"


class SpeedCurvePoint(BaseModel):
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.1, le=6.0)


class PenPoint(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    dx: float = Field(default=0, ge=-1, le=1)
    dy: float = Field(default=0, ge=-1, le=1)


class MaskKeyframe(BaseModel):
    points: List[PenPoint] = Field(default_factory=list, max_length=64)
    id: str
    time: float = Field(ge=0.0)
    center_x: float = Field(default=0.5, ge=0.0, le=1.0)
    center_y: float = Field(default=0.5, ge=0.0, le=1.0)
    size: float = Field(default=0.55, ge=0.05, le=1.0)
    angle: float = Field(default=0.0, ge=-180.0, le=180.0)
    feather: float = Field(default=0.08, ge=0.0, le=0.5)


class MaskSettings(BaseModel):
    type: Literal["none", "linear", "circle", "rect", "mirror", "pen", "text"] = "none"
    text: str = Field(default="旅行", max_length=80)
    text_font: str = Field(default="Microsoft YaHei", min_length=1, max_length=120, pattern=r"^[^\\/:\x00-\x1f]+$")
    text_bold: bool = True
    points: List[PenPoint] = Field(default_factory=list, max_length=64)
    center_x: float = Field(default=0.5, ge=0.0, le=1.0)
    center_y: float = Field(default=0.5, ge=0.0, le=1.0)
    size: float = Field(default=0.55, ge=0.05, le=1.0)
    angle: float = Field(default=0.0, ge=-180.0, le=180.0)
    feather: float = Field(default=0.08, ge=0.0, le=0.5)
    invert: bool = False
    keyframes: List[MaskKeyframe] = Field(default_factory=list)


class ChromaKeySettings(BaseModel):
    enabled: bool = False
    color: str = "#00B140"
    similarity: float = Field(default=0.26, ge=0.02, le=0.8)
    smoothness: float = Field(default=0.1, ge=0.0, le=0.5)


class ClipKeyframe(BaseModel):
    id: str
    time: float = Field(ge=0.0)
    scale: float = 1.0
    pos_x: float = 0.0
    pos_y: float = 0.0
    rotation: float = 0.0
    opacity: float = 1.0
    easing: Literal["linear", "ease_in_out", "ease_in", "ease_out", "hold", "bezier"] = "ease_in_out"
    bezier: Optional[tuple[float, float, float, float]] = None

    @field_validator("bezier")
    @classmethod
    def valid_handles(cls, value):
        if value is not None and any(not 0 <= v <= 1 for v in value):
            raise ValueError("缓动控制点应在 0 到 1 之间")
        return value


CanvasAspect = Literal["16:9", "9:16", "4:3", "3:4", "1:1", "4:5", "2.35:1"]


class CropSettings(BaseModel):
    top: float = Field(default=0.0, ge=0.0, le=0.45)
    bottom: float = Field(default=0.0, ge=0.0, le=0.45)
    left: float = Field(default=0.0, ge=0.0, le=0.45)
    right: float = Field(default=0.0, ge=0.0, le=0.45)
    ratio: Literal["free", CanvasAspect] = "free"


class ClipAnimation(BaseModel):
    in_type: Literal["none", "fade", "zoom_in", "slide_left", "slide_right", "slide_up", "slide_down", "blur_in"] = "none"
    in_duration: float = Field(default=0.5, ge=0.1, le=3.0)
    out_type: Literal["none", "fade", "zoom_out", "slide_left", "slide_right", "slide_up", "slide_down"] = "none"
    out_duration: float = Field(default=0.5, ge=0.1, le=3.0)


class AudioKeyframe(BaseModel):
    id: str
    time: float = Field(ge=0.0)
    volume: float = Field(default=1.0, ge=0.0, le=2.0)


class TransformSettings(BaseModel):
    scale: float = Field(default=1.0, ge=0.2, le=4.0)
    pos_x: float = Field(default=0.0, ge=-1.0, le=1.0)
    pos_y: float = Field(default=0.0, ge=-1.0, le=1.0)
    rotation: float = 0.0
    flip_horizontal: bool = False
    opacity: float = Field(default=1.0, ge=0.0, le=1.0)
    fit_mode: Literal["contain", "cover", "blur_bg"] = "contain"
    crop: CropSettings = Field(default_factory=CropSettings)
    blend_mode: Literal["normal", "screen", "overlay", "multiply", "lighten", "darken"] = "normal"


class TransitionSettings(BaseModel):
    type: Literal[
        "none",
        "fade",
        "fadeblack",
        "fadewhite",
        "wipeleft",
        "wiperight",
        "slideright",
        "slideleft",
        "circleopen",
        "zoomin",
        "dissolve",
        "smoothleft",
        "pixelize",
        "wipeup",
        "wipedown",
        "slideup",
        "slidedown",
        "smoothright",
        "smoothup",
        "smoothdown",
        "circleclose",
        "vertopen",
        "vertclose",
        "horzopen",
        "horzclose",
        "wipetl",
        "wipetr",
        "wipebl",
        "wipebr",
    ] = "none"
    duration: float = Field(default=0.4, ge=0.1, le=2.0)


TRANSITION_NAMES = get_args(TransitionSettings.model_fields["type"].annotation)


class OverlayTrackKeyframe(BaseModel):
    time: float = Field(ge=0.0)
    pos_x: float = Field(ge=0.0, le=1.0)
    pos_y: float = Field(ge=0.0, le=1.0)


class TextOverlay(BaseModel):
    id: str
    text: str
    subtext: str = ""
    style: Literal["location_badge", "chapter_title", "lower_third", "center_big"] = "location_badge"
    font_preset: Literal["default", "neon", "gold", "variety", "bubble", "minimal"] = "default"
    letter_spacing: int = 0
    vertical: bool = False
    scale: float = Field(default=1.0, ge=0.3, le=3.0)
    rotation: float = 0.0
    timeline_start: float = 0.0
    duration: float = Field(default=4.0, ge=0.3, le=60.0)
    pos_x: float = 0.06
    pos_y: float = 0.08
    color: str = "#FFFFFF"
    bg_color: str = "rgba(0,0,0,0.62)"
    font_size: int = 34
    animation: ClipAnimation = Field(default_factory=ClipAnimation)
    track_keyframes: List[OverlayTrackKeyframe] = Field(default_factory=list)


class VoiceoverClip(BaseModel):
    id: str
    name: str
    file_path: str
    audio_url: str
    duration: float
    timeline_start: float = 0.0
    source_start: float = 0.0
    source_end: float = 0.0
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    speed: float = Field(default=1.0, ge=0.5, le=3.0)
    track_index: int = Field(default=1, ge=0, le=7)
    fade_in: float = Field(default=0.0, ge=0.0, le=10.0)
    fade_out: float = Field(default=0.0, ge=0.0, le=10.0)
    eq_preset: Literal["none", "telephone", "echo", "bass_boost", "radio", "bright"] = "none"
    volume_keyframes: List[AudioKeyframe] = Field(default_factory=list)
    disabled: bool = False


class AdjustmentClip(BaseModel):
    id: str
    name: str = "调节 1"
    timeline_start: float = 0.0
    duration: float = Field(default=5.0, ge=0.2, le=600.0)
    track_index: int = Field(default=0, ge=0, le=3)
    color: ColorSettings = Field(default_factory=ColorSettings)
    disabled: bool = False


class EffectRegion(BaseModel):
    pos_x: float = Field(default=.5, ge=0, le=1)
    pos_y: float = Field(default=.5, ge=0, le=1)
    width: float = Field(default=.28, ge=.04, le=1)
    height: float = Field(default=.32, ge=.04, le=1)
    keyframes: List[OverlayTrackKeyframe] = Field(default_factory=list, max_length=48)


class EffectClip(BaseModel):
    id: str
    name: str = "电影黑边"
    effect_type: Literal[
        "cinema_bars",
        "blur",
        "shake",
        "film_grain",
        "rgb_split",
        "flash",
        "retro_vignette",
        "mosaic",
        "region_blur",
        "spotlight",
        "mono",
        "sepia",
        "glow",
        "quad",
    ] = "cinema_bars"
    region: Optional[EffectRegion] = None
    timeline_start: float = 0.0
    duration: float = Field(default=4.0, ge=0.2, le=600.0)
    intensity: float = Field(default=0.6, ge=0.05, le=1.0)
    track_index: int = Field(default=0, ge=0, le=3)
    disabled: bool = False


class StickerClip(BaseModel):
    id: str
    name: str = "贴纸"
    kind: Literal["emoji", "image"] = "emoji"
    content: str = "✨"
    file_path: Optional[str] = None
    timeline_start: float = 0.0
    duration: float = Field(default=3.0, ge=0.2, le=60.0)
    pos_x: float = 0.5
    pos_y: float = 0.35
    scale: float = Field(default=1.0, ge=0.2, le=4.0)
    rotation: float = 0.0
    opacity: float = Field(default=1.0, ge=0.0, le=1.0)
    disabled: bool = False


class TimelineMarker(BaseModel):
    id: str
    time: float
    label: str = ""
    color: str = "#00D4DA"


class MediaAsset(BaseModel):
    id: str
    name: str
    source_path: str
    proxy_url: Optional[str] = None
    image_url: Optional[str] = None
    thumbnail_url: Optional[str] = None
    filmstrip_url: Optional[str] = None
    waveform_url: Optional[str] = None
    duration: float = 0.0
    width: int = 1920
    height: int = 1080
    fps: float = 30.0
    codec: str = "h264"
    pix_fmt: str = "yuv420p"
    bit_depth: int = 8
    device_type: Literal["dji_action5_log", "phone_log", "standard"] = "standard"
    device_label: str = "标准视频"
    creation_time: str = ""
    tag: Literal["none", "highlight", "maybe", "reject"] = "none"
    ambient_protected: bool = False
    source_missing: bool = False
    has_audio: bool = True
    audio_wav_path: Optional[str] = None
    vocals_wav_path: Optional[str] = None
    background_wav_path: Optional[str] = None
    audio_url: Optional[str] = None
    vocals_url: Optional[str] = None
    background_url: Optional[str] = None
    proxy_status: Literal["pending", "running", "done", "error"] = "pending"
    separation_status: Literal["idle", "running", "done", "error"] = "idle"
    separation_model: Optional[str] = None
    transcription_status: Literal["idle", "running", "done", "error"] = "idle"
    default_lut_id: Optional[str] = None
    alpha_packed: bool = False
    media_type: Literal["video", "image"] = "video"
    folder: str = ""


class TimelineClip(BaseModel):
    id: str
    asset_id: str
    track: str = "V1"
    source_start: float = 0.0
    source_end: float = 0.0
    timeline_start: float = 0.0
    speed: float = Field(default=1.0, ge=0.25, le=8.0)
    speed_curve_preset: Literal["none", "montage", "hero", "bullet", "jump_cut", "flash_in", "flash_out", "custom"] = "none"
    speed_curve: List[SpeedCurvePoint] = Field(default_factory=list)
    disabled: bool = False
    is_silence: bool = False
    ambient_protected: bool = False
    audio: AudioClipSettings = Field(default_factory=AudioClipSettings)
    color: ColorSettings = Field(default_factory=ColorSettings)
    transform: TransformSettings = Field(default_factory=TransformSettings)
    transition_in: TransitionSettings = Field(default_factory=TransitionSettings)
    mask: MaskSettings = Field(default_factory=MaskSettings)
    chroma_key: ChromaKeySettings = Field(default_factory=ChromaKeySettings)
    keyframes: List[ClipKeyframe] = Field(default_factory=list)
    animation: ClipAnimation = Field(default_factory=ClipAnimation)
    optical_flow: bool = False
    overlay_audio_enabled: bool = True
    sync_master_id: Optional[str] = None
    is_compound: bool = False
    compound_label: str = ""
    compound_children: List[Dict[str, object]] = Field(default_factory=list)


class BgmClip(BaseModel):
    id: str
    name: str
    file_path: str
    audio_url: str
    duration: float
    timeline_start: float = 0.0
    source_start: float = 0.0
    source_end: float = 0.0
    volume: float = Field(default=0.35, ge=0.0, le=1.5)
    speed: float = Field(default=1.0, ge=0.5, le=3.0)
    ducking_enabled: bool = True
    ducking_volume: float = Field(default=0.12, ge=0.0, le=1.0)
    fade_in: float = Field(default=0.5, ge=0.0, le=10.0)
    fade_out: float = Field(default=1.0, ge=0.0, le=10.0)
    track_index: int = Field(default=0, ge=0, le=7)
    kind: Literal["bgm", "sfx", "extracted", "voiceover"] = "bgm"
    eq_preset: Literal["none", "telephone", "echo", "bass_boost", "radio", "bright"] = "none"
    volume_keyframes: List[AudioKeyframe] = Field(default_factory=list)
    beat_markers: List[float] = Field(default_factory=list)
    waveform_url: Optional[str] = None
    loop: bool = False
    disabled: bool = False


class TranscriptWord(BaseModel):
    word: str
    start: float
    end: float
    deleted: bool = False


class SubtitleSegment(BaseModel):
    id: str
    asset_id: str = ""
    speaker_id: str = Field(default="", max_length=48)
    source_start: float = 0.0
    source_end: float = 0.0
    timeline_start: Optional[float] = None
    timeline_end: Optional[float] = None
    track_index: int = Field(default=0, ge=0, le=9)
    text: str
    secondary_text: str = ""
    words: List[TranscriptWord] = Field(default_factory=list)
    is_silence: bool = False
    deleted: bool = False
    style_override: Optional[Dict[str, object]] = None


class SubtitleStyle(BaseModel):
    enabled: bool = True
    preset: Literal["classic", "box", "yellow", "minimal"] = "classic"
    font_family: str = "Microsoft YaHei"
    font_size: int = 44
    color: str = "#FFFFFF"
    outline_color: str = "#000000"
    outline_width: float = 2.5
    shadow_enabled: bool = True
    bg_color: str = "rgba(0,0,0,0.58)"
    bg_enabled: bool = False
    pos_y: float = Field(default=0.88, ge=0.05, le=0.96)
    animation: Literal["none", "karaoke", "pop", "highlight"] = "none"
    highlight_color: str = "#FFE047"
    secondary_enabled: bool = True
    secondary_font_size: int = 32
    secondary_color: str = "#E2E8F0"
    letter_spacing: int = 0
    bold: bool = True
    italic: bool = False


class GroupMember(BaseModel):
    kind: Literal["clip", "bgm", "vo", "sub", "ov", "adj", "fx", "stk"]
    id: str


class TimelineGroup(BaseModel):
    id: str
    members: List[GroupMember]


class TimelineSequence(BaseModel):
    # None marks pre-versioned timelines: inherit the project's saved values once.
    aspect_ratio: Optional[CanvasAspect] = None
    fps: Optional[float] = None
    normalize_loudness: Optional[bool] = None
    magnet_enabled: Optional[bool] = None
    track_locks: Optional[Dict[str, bool]] = None
    track_hidden: Optional[Dict[str, bool]] = None
    track_muted: Optional[Dict[str, bool]] = None
    track_solo: Optional[Dict[str, bool]] = None
    track_volumes: Optional[Dict[str, float]] = None
    track_pans: Optional[Dict[str, float]] = None
    master_volume: Optional[float] = Field(default=None, ge=0.0, le=2.0)
    subtitle_track_styles: Optional[Dict[str, Dict[str, object]]] = None
    subtitle_style: Optional[SubtitleStyle] = None
    id: str
    name: str = "时间线01"
    clips: List[TimelineClip] = Field(default_factory=list)
    bgm_clips: List[BgmClip] = Field(default_factory=list)
    voiceover_clips: List[VoiceoverClip] = Field(default_factory=list)
    text_overlays: List[TextOverlay] = Field(default_factory=list)
    adjustment_clips: List[AdjustmentClip] = Field(default_factory=list)
    effect_clips: List[EffectClip] = Field(default_factory=list)
    sticker_clips: List[StickerClip] = Field(default_factory=list)
    markers: List[TimelineMarker] = Field(default_factory=list)
    timeline_groups: List[TimelineGroup] = Field(default_factory=list)
    subtitles: List[SubtitleSegment] = Field(default_factory=list)
    video_track_count: int = Field(default=2, ge=1, le=8)
    audio_track_count: int = Field(default=2, ge=1, le=8)
    subtitle_track_count: int = Field(default=1, ge=1, le=6)


class ProjectState(BaseModel):
    id: str
    name: str
    created_at: str
    updated_at: str
    revision: int = 0
    aspect_ratio: CanvasAspect = "16:9"
    fps: float = 30.0
    normalize_loudness: bool = True
    magnet_enabled: bool = True
    track_locks: Dict[str, bool] = Field(default_factory=dict)
    track_hidden: Dict[str, bool] = Field(default_factory=dict)
    track_muted: Dict[str, bool] = Field(default_factory=dict)
    track_solo: Dict[str, bool] = Field(default_factory=dict)
    track_volumes: Dict[str, float] = Field(default_factory=dict)
    track_pans: Dict[str, float] = Field(default_factory=dict)
    master_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    subtitle_track_styles: Dict[str, Dict[str, object]] = Field(default_factory=dict)
    assets: List[MediaAsset] = Field(default_factory=list)
    media_folders: List[str] = Field(default_factory=list)
    clips: List[TimelineClip] = Field(default_factory=list)
    bgm_clips: List[BgmClip] = Field(default_factory=list)
    voiceover_clips: List[VoiceoverClip] = Field(default_factory=list)
    text_overlays: List[TextOverlay] = Field(default_factory=list)
    adjustment_clips: List[AdjustmentClip] = Field(default_factory=list)
    effect_clips: List[EffectClip] = Field(default_factory=list)
    sticker_clips: List[StickerClip] = Field(default_factory=list)
    markers: List[TimelineMarker] = Field(default_factory=list)
    timeline_groups: List[TimelineGroup] = Field(default_factory=list)
    subtitles: List[SubtitleSegment] = Field(default_factory=list)
    video_track_count: int = Field(default=2, ge=1, le=8)
    audio_track_count: int = Field(default=2, ge=1, le=8)
    subtitle_track_count: int = Field(default=1, ge=1, le=6)
    active_sequence_id: str = "seq_main"
    active_sequence_name: str = "时间线01"
    sequences: List[TimelineSequence] = Field(default_factory=list)
    subtitle_style: SubtitleStyle = Field(default_factory=SubtitleStyle)
    device_lut_rules: Dict[str, Optional[str]] = Field(
        default_factory=lambda: {
            "dji_action5_log": "Builtin_DJI_DLogM_to_Rec709.cube",
            "phone_log": "Builtin_PhoneLog_to_Rec709.cube",
            "standard": None,
        }
    )


    def snapshot_sequence(self) -> TimelineSequence:
        data = {key: getattr(self, key) for key in TimelineSequence.model_fields if key not in ("id", "name")}
        return TimelineSequence(id=self.active_sequence_id, name=self.active_sequence_name, **data).model_copy(deep=True)

    def for_sequence(self, sequence_id: Optional[str]) -> "ProjectState":
        if not sequence_id or sequence_id == self.active_sequence_id:
            return self
        seq = next((s for s in self.sequences if s.id == sequence_id), None)
        if seq is None:
            raise ValueError(f"找不到指定时间线 {sequence_id}")
        return self.model_copy(update={
            "active_sequence_id": seq.id, "active_sequence_name": seq.name,
            **{k: v for k, v in seq.model_copy(deep=True) if k not in ("id", "name") and v is not None},
        })


class ExtractAudioRequest(BaseModel):
    kind: Literal["original", "vocals", "background"] = "original"
    track_index: int = Field(default=0, ge=0, le=7)


class CreateProjectRequest(BaseModel):
    name: str = "未命名 Vlog 草稿"
    aspect_ratio: CanvasAspect = "16:9"


class ImportLocalPathsRequest(BaseModel):
    paths: List[str]
    auto_add_to_timeline: bool = True
    sort_by_creation_time: bool = True


class SeparateRequest(BaseModel):
    asset_ids: List[str]
    quality: Literal["fast", "high"] = "fast"


class TranscribeRequest(BaseModel):
    asset_ids: List[str] = Field(default_factory=list)
    clip_id: Optional[str] = Field(default=None, min_length=1)
    clip_ids: Optional[List[str]] = None
    model_size: Literal["auto", "qwen3-asr", "sensevoice", "small", "medium", "large-v3-turbo"] = "auto"
    language: Optional[str] = "zh"
    detect_silence: bool = True
    min_silence_sec: float = 0.65
    max_chars: Optional[int] = Field(default=None, ge=6, le=40)
    punctuation_mode: Literal["clean", "keep", "none"] = "clean"
    remove_fillers: bool = False
    denoise: bool = False
    clear_existing: bool = False
    clear_scope: Literal["clips", "timeline"] = "clips"
    bilingual_target: Optional[Literal["en", "zh-CN", "ja", "ko"]] = None


class MatchScriptRequest(BaseModel):
    script_text: str = Field(..., min_length=1, max_length=120_000)
    max_chars: int = Field(default=16, ge=6, le=32)
    punctuation_mode: Literal["clean", "keep", "none"] = "clean"
    clear_existing: bool = False
    retranscribe: bool = False
    model_size: Literal["auto", "qwen3-asr", "sensevoice", "small", "medium", "large-v3-turbo"] = "auto"
    language: Optional[str] = "zh"
    denoise: bool = False


class ExportMp4Request(BaseModel):
    filename: Optional[str] = None
    output_dir: Optional[str] = None
    resolution: Literal["480p", "720p", "1080p", "2k", "4k", "original"] = "1080p"
    fps: float = 30
    quality: Literal["high", "medium", "low"] = "high"
    bit_depth: Literal[8, 10] = 8
    codec: Literal["auto", "h264", "hevc", "prores", "av1", "dnxhr"] = "auto"
    bitrate_mode: Literal["quality", "vbr", "cbr"] = "quality"
    video_bitrate_kbps: Optional[int] = Field(default=None, ge=100, le=250000)
    audio_codec: Literal["aac", "pcm"] = "aac"
    audio_sample_rate: Literal[44100, 48000] = 48000
    fast_start: bool = True
    audio_bitrate: Literal["128k", "192k", "256k", "320k"] = "192k"
    custom_crf: Optional[int] = Field(default=None, ge=10, le=35)
    burn_subtitles: bool = True
    export_srt: bool = True
    use_hw_accel: bool = True
    export_format: Literal["mp4", "mov", "mxf", "mp3", "wav", "flac", "m4a", "gif"] = "mp4"
    range_start: Optional[float] = None
    range_end: Optional[float] = None
    sequence_id: Optional[str] = None

    @field_validator("fps")
    @classmethod
    def valid_export_rate(cls, value):
        if value not in (24, 25, 29.97, 30, 50, 59.94, 60, 120):
            raise ValueError("请选择支持的导出帧率")
        return value


class BeatDetectRequest(BaseModel):
    sensitivity: float = Field(default=0.55, ge=0.1, le=0.95)


class AddSfxRequest(BaseModel):
    sfx_id: str
    timeline_start: float = 0.0
    track_index: int = Field(default=1, ge=0, le=7)


class ExportJianyingRequest(BaseModel):
    draft_name: Optional[str] = None
    draft_root_dir: Optional[str] = None
    log_mode: Literal["raw_log", "lut_baked"] = "raw_log"
    include_subtitles: bool = True
    export_srt_copy: bool = True
    register_in_jianying: bool = True


class CropSaveImageRequest(BaseModel):
    top: float = Field(default=0.0, ge=0.0, le=0.48)
    bottom: float = Field(default=0.0, ge=0.0, le=0.48)
    left: float = Field(default=0.0, ge=0.0, le=0.48)
    right: float = Field(default=0.0, ge=0.0, le=0.48)
    rotation: float = 0.0
    flip_horizontal: bool = False
    ratio: Optional[str] = None
    ratio_label: str = "16x9"
    replace_clip_id: Optional[str] = None


class AgentActionItem(BaseModel):
    action: str
    params: Dict[str, object] = Field(default_factory=dict)


class AgentExecuteRequest(BaseModel):
    project_id: Optional[str] = None
    action: Optional[str] = None
    params: Dict[str, object] = Field(default_factory=dict)
    actions: Optional[List[AgentActionItem]] = None
    source: str = "local_ai"


class AgentActiveProjectRequest(BaseModel):
    project_id: str


class FreezeFrameRequest(BaseModel):
    clip_id: str
    source_time: float
    duration: float = Field(default=3.0, ge=0.5, le=15.0)


class TtsRequest(BaseModel):
    text: str
    voice: str = "win_local::auto"
    rate: str = "+0%"
    timeline_start: float = 0.0
    name: str = ""


class TranslateSubtitlesRequest(BaseModel):
    target_lang: Literal["en", "zh-CN", "ja", "ko"] = "en"


class StabilizeClipRequest(BaseModel):
    clip_id: str
    strength: Literal["mild", "medium", "strong"] = "medium"


class PortraitMattingRequest(BaseModel):
    clip_id: str
    mode: Literal["transparent", "bokeh", "green_screen"] = "transparent"
    blur_strength: int = Field(default=24, ge=6, le=60)


class GenerateChaptersRequest(BaseModel):
    max_chapters: int = Field(default=6, ge=2, le=12)


class RelinkAssetRequest(BaseModel):
    asset_id: Optional[str] = None
    new_path: str


class ReverseClipRequest(BaseModel):
    clip_id: str


class ColorMatchRequest(BaseModel):
    target_clip_id: str
    reference_clip_id: str
    strength: float = Field(default=0.85, ge=0.0, le=1.0)
    protect_skin_highlights: bool = True


class SaveCoverRequest(BaseModel):
    image_data_url: str
    filename: Optional[str] = None


class GlossaryUpdateRequest(BaseModel):
    terms: List[str] = Field(default_factory=list)
    replacements: List[Dict[str, str]] = Field(default_factory=list)


class AddPresetRequest(BaseModel):
    name: str
    payload: Dict[str, object]


class CleanCacheRequest(BaseModel):
    model_config = {"extra": "forbid"}
    targets: List[Literal["proxies", "thumbs", "exports"]] = Field(min_length=1, max_length=2)
    project_id: Optional[str] = Field(default=None, min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    token: Optional[str] = Field(default=None, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")


class AutoReframeRequest(BaseModel):
    clip_id: str
    smoothness: float = Field(default=0.72, ge=0.2, le=0.95)


class SubjectTrackRequest(BaseModel):
    clip_id: str
    overlay_id: Optional[str] = None
    label_text: str = "📍 跟随标记"
    target_mode: Literal["person", "point"] = "person"
    init_x: float = Field(default=0.5, ge=0.05, le=0.95)
    init_y: float = Field(default=0.35, ge=0.05, le=0.95)


class VisualSearchRequest(BaseModel):
    query: str
    top_k: int = Field(default=8, ge=1, le=20)


class AutoHighlightsRequest(BaseModel):
    max_shots: int = Field(default=6, ge=2, le=15)
    clip_len_sec: float = Field(default=4.0, ge=2.0, le=12.0)


class UpdateAssetRequest(BaseModel):
    name: Optional[str] = None
    folder: Optional[str] = None
    tag: Optional[Literal["none", "highlight", "maybe", "reject"]] = None
    ambient_protected: Optional[bool] = None
    creation_time: Optional[str] = None
    device_type: Optional[Literal["dji_action5_log", "phone_log", "standard"]] = None


class RebuildProxiesRequest(BaseModel):
    asset_ids: Optional[List[str]] = None
    force: bool = False


class RestoreBackupRequest(BaseModel):
    filename: Optional[str] = None


class DuplicateProjectRequest(BaseModel):
    new_name: Optional[str] = None


class ModelManageRequest(BaseModel):
    model_key: str


class StrictOfflineRequest(BaseModel):
    enabled: bool


class PrivacyBlurRequest(BaseModel):
    clip_id: str
    x: float = Field(default=0.5, ge=0.05, le=0.95)
    y: float = Field(default=0.35, ge=0.05, le=0.95)
    radius: float = Field(default=0.14, ge=0.04, le=0.4)
    strength: int = Field(default=24, ge=8, le=60)
    track_motion: bool = True


class ObjectRemovalRequest(BaseModel):
    clip_id: str
    x: float = Field(default=0.76, ge=0.0, le=0.96)
    y: float = Field(default=0.05, ge=0.0, le=0.96)
    w: float = Field(default=0.18, ge=0.02, le=0.7)
    h: float = Field(default=0.08, ge=0.02, le=0.7)
    mode: Literal["delogo", "tracked_patch"] = "delogo"


class ExportBatchSequencesRequest(BaseModel):
    sequence_ids: List[str] = Field(default_factory=list)
    export_opts: ExportMp4Request = Field(default_factory=ExportMp4Request)
