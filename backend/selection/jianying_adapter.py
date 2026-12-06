"""
Versioned Jianying Pro Draft Adapter (v1.0).

Decouples VlogCut Studio's universal Selection Package export from
`services.jianying_export.export_to_jianying_draft` so any Jianying schema change,
missing dependency, or export exception NEVER blocks Selection Package delivery.
"""
from __future__ import annotations

import math
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from inspection_schemas import SelectionManifestEntry
from models import (
    ColorSettings,
    ExportJianyingRequest,
    MediaAsset,
    ProjectState,
    TimelineClip,
)
from services.storage import recompute_v1_timeline


class JianyingDraftAdapter:
    """Versioned adapter isolating Jianying draft generation from selection exports."""

    ADAPTER_VERSION = "1.0"

    @classmethod
    def export_from_selection_entries(
        cls,
        project: ProjectState,
        entries: List[SelectionManifestEntry],
        draft_name: Optional[str] = None,
        draft_root_dir: Optional[str] = None,
        register_in_jianying: bool = False,
        progress_cb: Optional[Callable[[float, str], None]] = None,
    ) -> Dict[str, Any]:
        """
        Build a non-destructive in-memory ProjectState clone containing V1 clips strictly
        for KEEP video/photo entries (preserving exact source_start/source_end) and
        delegate to `services.jianying_export.export_to_jianying_draft`.

        Never raises: any exception is captured and returned with `ok=False`.
        """
        warnings: List[str] = []
        try:
            keep_entries = [
                e
                for e in entries
                if e.review_status == "KEEP" and e.media_type in ("video", "image")
            ]
            if not keep_entries:
                return {
                    "ok": False,
                    "adapter_version": cls.ADAPTER_VERSION,
                    "draft_path": None,
                    "error": "没有可用于生成剪映草稿的 KEEP 精选视频或照片片段",
                    "warnings": ["当前精选列表中不包含 KEEP 状态的视频/照片片段，已跳过剪映草稿生成"],
                }

            # Non-destructive deep clone of ProjectState
            temp_project = project.model_copy(deep=True)
            temp_project.magnet_enabled = True
            temp_project.clips = []
            temp_project.bgm_clips = []
            temp_project.voiceover_clips = []
            temp_project.text_overlays = []
            temp_project.adjustment_clips = []
            temp_project.effect_clips = []
            temp_project.sticker_clips = []

            assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in temp_project.assets}
            v1_clips: List[TimelineClip] = []

            for idx, entry in enumerate(keep_entries):
                asset = assets_by_id.get(entry.asset_id)
                if asset is None:
                    asset = MediaAsset(
                        id=entry.asset_id,
                        name=entry.asset_name or Path(entry.original_path).name,
                        source_path=entry.original_path,
                        media_type=entry.media_type,
                        duration=(
                            max(0.5, float(entry.source_end))
                            if entry.media_type == "video"
                            else max(0.5, float(entry.source_end - entry.source_start) or 4.0)
                        ),
                        has_audio=(entry.media_type == "video"),
                    )
                    temp_project.assets.append(asset)
                    assets_by_id[asset.id] = asset
                elif entry.original_path and not Path(asset.source_path).exists():
                    if Path(entry.original_path).exists():
                        asset.source_path = entry.original_path

                if not asset.source_path or not Path(asset.source_path).exists():
                    warnings.append(f"原文件不存在，已跳过剪映轨道片段: {entry.asset_name} ({entry.segment_id})")
                    continue

                if entry.media_type == "image":
                    span = float(entry.source_end) - float(entry.source_start)
                    dur = max(0.5, span) if span >= 0.2 else 4.0
                    src_start = 0.0
                    src_end = dur
                else:
                    src_start = max(0.0, float(entry.source_start))
                    src_end = max(src_start, float(entry.source_end))
                    # pyJianYingDraft's VideoMaterial truncates duration to whole ms (or video stream end),
                    # which can be ~1-15ms shorter than FFprobe's container duration on real phone HEVC clips.
                    if asset.duration and asset.duration > 0.2:
                        safe_max_end = max(0.05, math.floor(float(asset.duration) * 1000.0) / 1000.0 - 0.015)
                        if src_end > safe_max_end:
                            src_end = safe_max_end
                    if src_end - src_start < 0.05:
                        warnings.append(f"片段时长过短 (<0.05s)，已跳过: {entry.asset_name} ({entry.segment_id})")
                        continue

                clip = TimelineClip(
                    id=f"sel_{idx:03d}_{uuid.uuid4().hex[:6]}",
                    asset_id=asset.id,
                    track="V1",
                    source_start=round(src_start, 4),
                    source_end=round(src_end, 4),
                    timeline_start=0.0,
                    speed=1.0,
                    color=ColorSettings(
                        lut_id=asset.default_lut_id,
                        lut_enabled=bool(asset.default_lut_id),
                        lut_intensity=1.0,
                    ),
                )
                v1_clips.append(clip)

            if not v1_clips:
                return {
                    "ok": False,
                    "adapter_version": cls.ADAPTER_VERSION,
                    "draft_path": None,
                    "error": "所有 KEEP 精选片段的原始文件均不可用或时长无效",
                    "warnings": warnings,
                }

            temp_project.clips = v1_clips
            recompute_v1_timeline(temp_project.clips, True)

            # Lazy import so pyJianYingDraft issues never break core selection package loading
            from services.jianying_export import export_to_jianying_draft

            jy_req = ExportJianyingRequest(
                draft_name=draft_name or f"{project.name}_精选粗剪",
                draft_root_dir=draft_root_dir,
                log_mode="raw_log",
                include_subtitles=True,
                export_srt_copy=True,
                register_in_jianying=bool(register_in_jianying),
            )
            res = export_to_jianying_draft(temp_project, jy_req, progress_cb=progress_cb)
            merged_warnings = list(res.get("warnings") or []) + warnings

            return {
                "ok": True,
                "adapter_version": cls.ADAPTER_VERSION,
                "draft_name": res.get("draft_name"),
                "draft_path": res.get("draft_dir"),
                "clip_count": res.get("clip_count", len(v1_clips)),
                "duration": res.get("duration", 0.0),
                "registered_in_jianying": bool(res.get("registered_in_jianying", False)),
                "cover_path": res.get("cover_path"),
                "srt_path": res.get("srt_path"),
                "error": None,
                "warnings": merged_warnings,
            }
        except Exception as exc:
            warnings.append(
                f"剪映草稿适配层 v{cls.ADAPTER_VERSION} 导出失败，已安全降级（通用精选素材包不受影响）: {exc}"
            )
            return {
                "ok": False,
                "adapter_version": cls.ADAPTER_VERSION,
                "draft_path": None,
                "error": str(exc),
                "warnings": warnings,
            }
