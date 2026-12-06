"""
Non-destructive Universal Selection Package Exporter for VlogCut Studio.

Produces the canonical Section 6.3 folder structure:
    Vlog_Selection_YYYY-MM-DD[_HHMMSS]/
    ├── 01_精选视频/
    ├── 02_待定视频/
    ├── 03_精选照片/
    ├── 04_保留音频/
    ├── 05_缩略图/
    ├── selection_manifest.json
    ├── selection_report.html
    ├── selection_list.csv
    └── README.txt

Guarantees:
- Never modifies, overwrites, or deletes any original source media file.
- Supports `reference_only`, `stream_copy` (with safe fallback to standard MP4),
  and `standard_mp4` (CFR H.264/AAC, NVENC when available).
- Optional Jianying draft handoff via versioned `JianyingDraftAdapter` never
  blocks universal Selection Package delivery.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from PIL import Image, ImageOps

from config import FFMPEG_BIN
from inspection_schemas import (
    ExportSelectionPackageRequest,
    MediaAssetInspectionMeta,
    ReviewFeedbackRecord,
    SceneSegment,
    SelectionManifest,
    SelectionManifestEntry,
    sec_to_us,
    us_to_sec,
)
from models import MediaAsset, ProjectState
from selection.jianying_adapter import JianyingDraftAdapter
from selection.manifest import write_selection_manifest_and_reports
from selection.selection_service import build_selection_summary
from services.media import check_nvenc_support
from services.storage import now_iso, project_dir
from services.tasks import TaskCancelledError

DIR_KEEP_VIDEO = "01_精选视频"
DIR_MAYBE_VIDEO = "02_待定视频"
DIR_KEEP_PHOTOS = "03_精选照片"
DIR_RETAINED_AUDIO = "04_保留音频"
DIR_THUMBNAILS = "05_缩略图"

_UNSAFE_WIN_CHARS_RE = re.compile(r'[\\/:*?"<>|\r\n\t]+')
_DATE_RE = re.compile(r"(\d{4})[-/_.]?(\d{2})[-/_.]?(\d{2})")
_STANDARD_FPS_CANDIDATES = (24.0, 25.0, 30.0, 50.0, 60.0)


def _sanitize_name(raw: str, default: str = "clip", max_len: int = 60) -> str:
    cleaned = _UNSAFE_WIN_CHARS_RE.sub("_", (raw or "").strip())
    cleaned = re.sub(r"\s+", "_", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned).strip(" ._")
    if not cleaned:
        return default
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" ._") or default
    return cleaned


def _extract_date_tag(capture_time: str, src_path: Optional[Path]) -> str:
    if capture_time:
        m = _DATE_RE.search(capture_time)
        if m:
            y, mo, d = m.group(1), m.group(2), m.group(3)
            if 1990 <= int(y) <= 2100 and 1 <= int(mo) <= 12 and 1 <= int(d) <= 31:
                return f"{y}{mo}{d}"
    if src_path and src_path.exists():
        try:
            return datetime.fromtimestamp(src_path.stat().st_mtime).strftime("%Y%m%d")
        except Exception:
            pass
    return datetime.now().strftime("%Y%m%d")


def _compute_file_sha256(path: Path, cache: Dict[str, str]) -> str:
    key = str(path)
    if key in cache:
        return cache[key]
    if not path.exists() or not path.is_file():
        return ""
    h = hashlib.sha256()
    try:
        with path.open("rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
        digest = h.hexdigest()
    except Exception:
        digest = ""
    cache[key] = digest
    return digest


def _run_ffmpeg(cmd: List[str]) -> Tuple[int, str]:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=creationflags,
    )
    return proc.returncode, (proc.stderr or "").strip()


def _pick_cfr_fps(meta: Optional[MediaAssetInspectionMeta], asset: Optional[MediaAsset], project: ProjectState) -> int:
    raw_fps = 0.0
    if meta and meta.fps > 1.0:
        raw_fps = float(meta.fps)
    elif asset and asset.fps > 1.0:
        raw_fps = float(asset.fps)
    elif project.fps > 1.0:
        raw_fps = float(project.fps)
    if raw_fps <= 1.0:
        return 30
    nearest = min(_STANDARD_FPS_CANDIDATES, key=lambda cand: abs(cand - raw_fps))
    if abs(nearest - raw_fps) <= 3.0:
        return int(round(nearest))
    return max(24, min(60, int(round(raw_fps))))


def _ensure_not_overwriting_source(src: Path, dst: Path) -> None:
    try:
        if src.resolve() == dst.resolve():
            raise ValueError(f"安全拦截：禁止覆盖原始素材文件 {src}")
    except FileNotFoundError:
        pass


def _transcode_standard_mp4(
    src_path: Path,
    dest_path: Path,
    start_sec: float,
    dur_sec: float,
    fps: int,
    preserve_audio: bool,
    use_nvenc: bool,
) -> Tuple[bool, str]:
    _ensure_not_overwriting_source(src_path, dest_path)

    def _build_cmd(hw: bool) -> List[str]:
        cmd = [
            FFMPEG_BIN,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            f"{max(0.0, start_sec):.4f}",
            "-i",
            str(src_path),
            "-t",
            f"{max(0.05, dur_sec):.4f}",
            "-fps_mode",
            "cfr",
            "-r",
            str(fps),
            "-pix_fmt",
            "yuv420p",
        ]
        if hw:
            cmd.extend(["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "20"])
        else:
            cmd.extend(["-c:v", "libx264", "-preset", "fast", "-crf", "18"])

        if preserve_audio:
            cmd.extend(["-c:a", "aac", "-b:a", "192k", "-ar", "48000"])
        else:
            cmd.append("-an")

        cmd.extend(["-movflags", "+faststart", str(dest_path)])
        return cmd

    if use_nvenc:
        rc, err = _run_ffmpeg(_build_cmd(hw=True))
        if rc == 0 and dest_path.exists() and dest_path.stat().st_size > 256:
            return True, ""
        if dest_path.exists():
            try:
                dest_path.unlink()
            except Exception:
                pass

    rc, err = _run_ffmpeg(_build_cmd(hw=False))
    if rc == 0 and dest_path.exists() and dest_path.stat().st_size > 256:
        return True, ""
    return False, err[-600:] if err else "FFmpeg standard_mp4 transcode failed"


def _stream_copy_trimmed_video(
    src_path: Path,
    dest_path: Path,
    start_sec: float,
    dur_sec: float,
) -> Tuple[bool, str]:
    _ensure_not_overwriting_source(src_path, dest_path)
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.4f}",
        "-i",
        str(src_path),
        "-t",
        f"{max(0.05, dur_sec):.4f}",
        "-c",
        "copy",
        "-avoid_negative_ts",
        "make_zero",
    ]
    if dest_path.suffix.lower() in {".mp4", ".mov", ".m4v"}:
        cmd.extend(["-movflags", "+faststart"])
    cmd.append(str(dest_path))

    rc, err = _run_ffmpeg(cmd)
    if rc == 0 and dest_path.exists() and dest_path.stat().st_size > 512:
        return True, ""
    if dest_path.exists():
        try:
            dest_path.unlink()
        except Exception:
            pass
    return False, err[-600:] if err else "FFmpeg stream copy failed"


def _extract_audio_wav(
    src_path: Path,
    dest_wav: Path,
    start_sec: float,
    dur_sec: float,
) -> Tuple[bool, str]:
    _ensure_not_overwriting_source(src_path, dest_wav)
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.4f}",
        "-i",
        str(src_path),
        "-t",
        f"{max(0.05, dur_sec):.4f}",
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        str(dest_wav),
    ]
    rc, err = _run_ffmpeg(cmd)
    if rc == 0 and dest_wav.exists() and dest_wav.stat().st_size > 128:
        return True, ""
    if dest_wav.exists():
        try:
            dest_wav.unlink()
        except Exception:
            pass
    return False, err[-400:] if err else "Audio extraction failed"


def _export_thumbnail(
    project_id: str,
    seg: SceneSegment,
    asset: Optional[MediaAsset],
    src_path: Optional[Path],
    dest_jpg: Path,
    midpoint_sec: float,
) -> bool:
    """Copy or generate a representative JPEG thumbnail into 05_缩略图/."""
    candidates: List[Path] = []
    if seg.keyframe_paths:
        existing_kfs = [Path(p) for p in seg.keyframe_paths if p and Path(p).exists()]
        if existing_kfs:
            # Prefer middle keyframe for better representativeness, fallback to first
            mid_idx = len(existing_kfs) // 2
            candidates.append(existing_kfs[mid_idx])
            if mid_idx != 0:
                candidates.append(existing_kfs[0])

    pdir = project_dir(project_id)
    if asset is not None:
        if asset.thumbnail_url:
            candidates.append(pdir / "thumbs" / Path(asset.thumbnail_url).name)
        candidates.append(pdir / "thumbs" / f"{asset.id}_thumb.jpg")
        candidates.append(pdir / "thumbs" / f"{asset.id}_preview.jpg")

    for cand in candidates:
        if cand.exists() and cand.is_file():
            try:
                _ensure_not_overwriting_source(cand, dest_jpg)
                if cand.suffix.lower() in {".jpg", ".jpeg"}:
                    shutil.copy2(cand, dest_jpg)
                else:
                    with Image.open(cand) as im:
                        im = ImageOps.exif_transpose(im).convert("RGB")
                        im.thumbnail((640, 360), Image.Resampling.LANCZOS)
                        im.save(dest_jpg, format="JPEG", quality=86)
                return dest_jpg.exists()
            except Exception:
                continue

    if src_path and src_path.exists():
        if seg.media_type == "image":
            try:
                _ensure_not_overwriting_source(src_path, dest_jpg)
                with Image.open(src_path) as im:
                    im = ImageOps.exif_transpose(im).convert("RGB")
                    im.thumbnail((640, 360), Image.Resampling.LANCZOS)
                    im.save(dest_jpg, format="JPEG", quality=86)
                return dest_jpg.exists()
            except Exception:
                return False
        else:
            cmd = [
                FFMPEG_BIN,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{max(0.0, midpoint_sec):.3f}",
                "-i",
                str(src_path),
                "-frames:v",
                "1",
                "-vf",
                "scale=640:-2",
                "-q:v",
                "4",
                str(dest_jpg),
            ]
            rc, _ = _run_ffmpeg(cmd)
            return rc == 0 and dest_jpg.exists() and dest_jpg.stat().st_size > 128

    return False


def _resolve_package_dir(project: ProjectState, req: ExportSelectionPackageRequest) -> Path:
    base_dir = Path(req.output_dir) if req.output_dir else (project_dir(project.id) / "exports")
    base_dir.mkdir(parents=True, exist_ok=True)

    now = datetime.now()
    if req.package_name and req.package_name.strip():
        base_name = _sanitize_name(req.package_name.strip(), default=f"Vlog_Selection_{now.strftime('%Y-%m-%d')}", max_len=80)
    else:
        base_name = f"Vlog_Selection_{now.strftime('%Y-%m-%d')}"

    cand = base_dir / base_name
    if not cand.exists():
        return cand

    with_time = base_dir / f"{base_name}_{now.strftime('%H%M%S')}"
    if not with_time.exists():
        return with_time

    for suffix in range(2, 1000):
        numbered = base_dir / f"{base_name}_{now.strftime('%H%M%S')}_{suffix}"
        if not numbered.exists():
            return numbered
    return with_time


def _is_full_untrimmed_asset(
    eff_start_us: int,
    eff_end_us: int,
    meta: Optional[MediaAssetInspectionMeta],
    asset: Optional[MediaAsset],
) -> bool:
    asset_dur_us = 0
    if meta and meta.duration_us > 0:
        asset_dur_us = int(meta.duration_us)
    elif asset and asset.duration > 0:
        asset_dur_us = sec_to_us(asset.duration)

    if eff_start_us > 50_000:  # > 0.05s from start => trimmed
        return False
    if asset_dur_us <= 0:
        return True
    return eff_end_us >= (asset_dur_us - 100_000)


def export_selection_package(
    project: ProjectState,
    segments: List[SceneSegment],
    metas_by_asset: Dict[str, MediaAssetInspectionMeta],
    feedback_by_seg: Dict[str, List[ReviewFeedbackRecord]],
    req: ExportSelectionPackageRequest,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    """
    Export the universal non-destructive VlogCut Selection Package and optional Jianying draft.
    """
    if cancel_check and cancel_check():
        raise TaskCancelledError("任务已取消")

    if progress_cb:
        progress_cb(3.0, "正在汇总选片清单与初始化交付包目录...")

    summary = build_selection_summary(
        project=project,
        segments=segments,
        metas_by_asset=metas_by_asset,
        include_maybe=req.include_maybe,
        order_mode=req.order_mode,
    )

    items = list(summary.items)
    if not req.include_photos:
        items = [it for it in items if it.media_type != "image"]

    package_dir = _resolve_package_dir(project, req)
    keep_video_dir = package_dir / DIR_KEEP_VIDEO
    maybe_video_dir = package_dir / DIR_MAYBE_VIDEO
    photos_dir = package_dir / DIR_KEEP_PHOTOS
    audio_dir = package_dir / DIR_RETAINED_AUDIO
    thumbs_dir = package_dir / DIR_THUMBNAILS

    for sub in (keep_video_dir, maybe_video_dir, photos_dir, audio_dir, thumbs_dir):
        sub.mkdir(parents=True, exist_ok=True)

    segments_by_id: Dict[str, SceneSegment] = {s.segment_id: s for s in segments}
    assets_by_id: Dict[str, MediaAsset] = {a.id: a for a in project.assets}
    hash_cache: Dict[str, str] = {}
    warnings: List[str] = []

    use_nvenc = False
    if req.copy_mode in ("standard_mp4", "stream_copy"):
        try:
            use_nvenc = bool(check_nvenc_support().get("h264_nvenc", False))
        except Exception:
            use_nvenc = False

    entries: List[SelectionManifestEntry] = []
    photo_count = 0
    audio_count = 0
    total = len(items)

    for idx_zero, item in enumerate(items):
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")

        seq_idx = idx_zero + 1
        seg = segments_by_id[item.segment_id]
        meta = metas_by_asset.get(item.asset_id)
        asset = assets_by_id.get(item.asset_id)

        src_path = Path(item.source_path) if item.source_path else None
        src_exists = bool(src_path and src_path.exists() and src_path.is_file())

        eff_start_us = int(item.effective_start_us)
        eff_end_us = int(item.effective_end_us)
        eff_start = us_to_sec(eff_start_us)
        eff_end = us_to_sec(eff_end_us)
        eff_dur = max(0.0, eff_end - eff_start)

        if progress_cb:
            pct = 8.0 + (idx_zero / max(1, total)) * 74.0
            progress_cb(pct, f"正在导出精选条目 {seq_idx}/{total}: {item.asset_name}")

        file_hash = item.file_hash or (meta.file_hash if meta else "")
        if not file_hash and src_exists and src_path is not None:
            file_hash = _compute_file_sha256(src_path, hash_cache)

        raw_stem = Path(item.asset_name).stem or item.asset_id
        safe_stem = _sanitize_name(raw_stem, default=item.asset_id)
        date_tag = _extract_date_tag(item.capture_time, src_path if src_exists else None)

        # Representative thumbnail -> 05_缩略图/
        thumb_name = f"{seq_idx:03d}_{safe_stem}.jpg"
        thumb_path = thumbs_dir / thumb_name
        midpoint_sec = eff_start + eff_dur * 0.5
        thumb_ok = _export_thumbnail(
            project_id=project.id,
            seg=seg,
            asset=asset,
            src_path=src_path if src_exists else None,
            dest_jpg=thumb_path,
            midpoint_sec=midpoint_sec,
        )
        thumb_rel_path: Optional[str] = f"{DIR_THUMBNAILS}/{thumb_name}" if thumb_ok else None

        exported_rel_path = ""
        audio_rel_path: Optional[str] = None
        entry_copy_mode = req.copy_mode

        if item.media_type == "image":
            photo_count += 1

        if req.copy_mode == "reference_only":
            exported_rel_path = ""
        elif not src_exists or src_path is None:
            warnings.append(f"原文件不存在，已仅写入清单引用: {item.asset_name} ({item.source_path})")
            entry_copy_mode = "reference_only"
        elif item.media_type == "image":
            ext = src_path.suffix.lower() or ".jpg"
            out_name = f"{seq_idx:03d}_{date_tag}_{safe_stem}{ext}"
            dest_photo = photos_dir / out_name
            _ensure_not_overwriting_source(src_path, dest_photo)
            shutil.copy2(src_path, dest_photo)
            exported_rel_path = f"{DIR_KEEP_PHOTOS}/{out_name}"
        else:
            target_dir_name = DIR_KEEP_VIDEO if item.review_status == "KEEP" else DIR_MAYBE_VIDEO
            target_dir = keep_video_dir if item.review_status == "KEEP" else maybe_video_dir
            orig_ext = src_path.suffix.lower() or ".mp4"
            target_fps = _pick_cfr_fps(meta, asset, project)

            if req.copy_mode == "stream_copy":
                if _is_full_untrimmed_asset(eff_start_us, eff_end_us, meta, asset):
                    out_name = f"{seq_idx:03d}_{date_tag}_{safe_stem}{orig_ext}"
                    dest_vid = target_dir / out_name
                    _ensure_not_overwriting_source(src_path, dest_vid)
                    shutil.copy2(src_path, dest_vid)
                    exported_rel_path = f"{target_dir_name}/{out_name}"
                else:
                    copy_ext = orig_ext if orig_ext in {".mp4", ".mov", ".m4v", ".mkv"} else ".mp4"
                    out_name = f"{seq_idx:03d}_{date_tag}_{safe_stem}{copy_ext}"
                    dest_vid = target_dir / out_name
                    ok_copy, err_copy = _stream_copy_trimmed_video(
                        src_path=src_path,
                        dest_path=dest_vid,
                        start_sec=eff_start,
                        dur_sec=max(0.05, eff_dur),
                    )
                    if ok_copy:
                        exported_rel_path = f"{target_dir_name}/{out_name}"
                    else:
                        # Safe automatic fallback to standard_mp4
                        fb_name = f"{seq_idx:03d}_{date_tag}_{safe_stem}.mp4"
                        fb_dest = target_dir / fb_name
                        ok_fb, err_fb = _transcode_standard_mp4(
                            src_path=src_path,
                            dest_path=fb_dest,
                            start_sec=eff_start,
                            dur_sec=max(0.05, eff_dur),
                            fps=target_fps,
                            preserve_audio=item.preserve_audio,
                            use_nvenc=use_nvenc,
                        )
                        if ok_fb:
                            exported_rel_path = f"{target_dir_name}/{fb_name}"
                            entry_copy_mode = "standard_mp4"
                            warnings.append(
                                f"片段 {item.asset_name} Stream Copy 失败，已自动降级为标准 MP4 导出 ({err_copy[:120]})"
                            )
                        else:
                            warnings.append(
                                f"片段 {item.asset_name} 视频导出失败（已保留清单引用）: {err_fb[:160]}"
                            )
                            entry_copy_mode = "reference_only"
            else:
                # standard_mp4: CFR H.264/AAC MP4 ready for Jianying import
                out_name = f"{seq_idx:03d}_{date_tag}_{safe_stem}.mp4"
                dest_vid = target_dir / out_name
                ok_mp4, err_mp4 = _transcode_standard_mp4(
                    src_path=src_path,
                    dest_path=dest_vid,
                    start_sec=eff_start,
                    dur_sec=max(0.05, eff_dur),
                    fps=target_fps,
                    preserve_audio=item.preserve_audio,
                    use_nvenc=use_nvenc,
                )
                if ok_mp4:
                    exported_rel_path = f"{target_dir_name}/{out_name}"
                else:
                    warnings.append(
                        f"片段 {item.asset_name} 标准 MP4 转码失败（已保留清单引用）: {err_mp4[:160]}"
                    )
                    entry_copy_mode = "reference_only"

            # Extract retained WAV audio slice for KEEP video segments with audio
            if (
                req.export_retained_audio
                and item.review_status == "KEEP"
                and item.preserve_audio
                and eff_dur >= 0.05
            ):
                wav_name = f"{seq_idx:03d}_{safe_stem}.wav"
                wav_dest = audio_dir / wav_name
                ok_wav, err_wav = _extract_audio_wav(
                    src_path=src_path,
                    dest_wav=wav_dest,
                    start_sec=eff_start,
                    dur_sec=eff_dur,
                )
                if ok_wav:
                    audio_rel_path = f"{DIR_RETAINED_AUDIO}/{wav_name}"
                    audio_count += 1
                else:
                    warnings.append(f"片段 {item.asset_name} 未提取到可用音频轨: {err_wav[:120]}")

        fb_records = feedback_by_seg.get(item.segment_id, []) or []
        fb_dicts = [
            fb.model_dump() if hasattr(fb, "model_dump") else dict(fb)
            for fb in fb_records
        ]

        entries.append(
            SelectionManifestEntry(
                index=seq_idx,
                segment_id=item.segment_id,
                asset_id=item.asset_id,
                asset_name=item.asset_name,
                media_type=item.media_type,
                original_path=item.source_path,
                file_hash=file_hash,
                source_start_us=eff_start_us,
                source_end_us=eff_end_us,
                source_start=eff_start,
                source_end=eff_end,
                review_status=item.review_status,
                is_favorite=item.is_favorite,
                ai_score=item.score,
                score_breakdown=dict(item.score_breakdown),
                reasons=list(item.reasons),
                tags=list(item.tags),
                summary=item.summary,
                quality_issues=list(item.quality_issues),
                user_feedback_history=fb_dicts,
                exported_rel_path=exported_rel_path,
                audio_rel_path=audio_rel_path,
                thumbnail_rel_path=thumb_rel_path,
                copy_mode=entry_copy_mode,
            )
        )

    # Optional Jianying Pro draft handoff (NEVER blocks universal package success)
    jianying_handoff: Optional[Dict[str, Any]] = None
    if req.also_export_jianying_draft:
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")
        if progress_cb:
            progress_cb(86.0, "正在通过适配层生成可选剪映草稿...")
        jianying_handoff = JianyingDraftAdapter.export_from_selection_entries(
            project=project,
            entries=entries,
            draft_name=req.jianying_draft_name,
            draft_root_dir=req.jianying_draft_root_dir,
            register_in_jianying=req.register_in_jianying,
        )
        for w in jianying_handoff.get("warnings") or []:
            warnings.append(str(w))

    if progress_cb:
        progress_cb(94.0, "正在生成 selection_manifest.json / HTML 报告 / CSV / README...")

    summary_dict: Dict[str, Any] = {
        "total_segments": summary.total_segments,
        "keep_count": summary.keep_count,
        "maybe_count": summary.maybe_count,
        "reject_count": summary.reject_count,
        "unreviewed_count": summary.unreviewed_count,
        "favorite_count": summary.favorite_count,
        "exported_count": len(entries),
        "photo_count": photo_count,
        "audio_count": audio_count,
        "original_total_duration": summary.original_total_duration,
        "selected_keep_duration": summary.selected_keep_duration,
        "selected_maybe_duration": summary.selected_maybe_duration,
        "reduction_ratio": summary.reduction_ratio,
    }

    manifest = SelectionManifest(
        schema_version="1.0",
        project_id=project.id,
        project_name=project.name or "未命名工程",
        exported_at=now_iso(),
        package_dir=str(package_dir),
        order_mode=req.order_mode,
        copy_mode=req.copy_mode,
        summary=summary_dict,
        entries=entries,
        jianying_handoff=jianying_handoff,
    )

    report_files = write_selection_manifest_and_reports(package_dir, manifest)

    if progress_cb:
        progress_cb(100.0, f"精选素材包「{package_dir.name}」导出完成（共 {len(entries)} 条）")

    return {
        "ok": True,
        "package_dir": str(package_dir),
        "package_name": package_dir.name,
        "copy_mode": req.copy_mode,
        "order_mode": req.order_mode,
        "exported_count": len(entries),
        "keep_count": summary.keep_count,
        "maybe_count": summary.maybe_count,
        "photo_count": photo_count,
        "audio_count": audio_count,
        "files": report_files,
        "summary": summary_dict,
        "jianying_handoff": jianying_handoff,
        "warnings": warnings,
    }
