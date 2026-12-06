"""
100% Local Offline RTX 4060 Smart Vision & Rough-Cut Intelligence (`vision_ai.py`):
  1. Auto-Reframe 9:16 Subject Tracking (RVM CUDA alpha centroid -> smooth editable pos_x keyframes)
  2. Subject / Object Tracking (RVM person head/torso OR NCC template patch tracking -> TextOverlay keyframes)
  3. Local Offline Semantic Video Search (OFA-Sys/chinese-clip-vit-base-patch16 on RTX 4060 CUDA + transcript hybrid)
  4. Auto Highlight Shot Picker (sharpness + vibrancy + pleasant motion + speech/highlight score -> candidate reel)
All models cached strictly in F:\\vlogcut-studio\\models\\ (zero cloud uploads).
"""
import json
import os
import subprocess
import uuid
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

from config import FFMPEG_BIN, MODELS_DIR
from models import (
    ClipKeyframe,
    MediaAsset,
    OverlayTrackKeyframe,
    ProjectState,
    TimelineClip,
)
from services.matting import _get_matting_engine
from services.storage import clip_effective_duration, project_dir, source_offset_to_timeline_offset

_cn_clip_cache: Optional[Tuple[object, object, str]] = None
CN_CLIP_MODEL_ID = "OFA-Sys/chinese-clip-vit-base-patch16"


def _extract_sampled_frames(
    src_path: str,
    start_sec: float,
    dur_sec: float,
    sample_fps: float,
    w: int,
    h: int,
) -> List[np.ndarray]:
    """Decode sampled RGB24 frames via FFmpeg pipe into numpy (H, W, 3) uint8 arrays."""
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    cmd = [
        FFMPEG_BIN,
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.3f}",
        "-t",
        f"{max(0.15, dur_sec):.3f}",
        "-i",
        src_path,
        "-vf",
        f"fps={sample_fps:.3f},scale={w}:{h}:flags=bilinear",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creationflags)
    raw = proc.stdout
    frame_bytes = w * h * 3
    count = len(raw) // frame_bytes
    frames: List[np.ndarray] = []
    for i in range(count):
        arr = np.frombuffer(raw[i * frame_bytes : (i + 1) * frame_bytes], dtype=np.uint8).reshape((h, w, 3))
        frames.append(arr.copy())
    return frames


def _smooth_series(vals: List[float], alpha: float = 0.35) -> List[float]:
    """Zero-phase forward-backward EMA smoothing for buttery camera motion."""
    if len(vals) <= 2:
        return list(vals)
    fwd = [vals[0]]
    for v in vals[1:]:
        fwd.append(alpha * v + (1.0 - alpha) * fwd[-1])
    bwd = [fwd[-1]]
    for v in reversed(fwd[:-1]):
        bwd.append(alpha * v + (1.0 - alpha) * bwd[-1])
    bwd.reverse()
    return bwd


def _extract_person_centroids_rvm(frames: List[np.ndarray]) -> List[Tuple[float, float, float]]:
    """
    Use local RTX 4060 RVM model to compute (cx, top_y, area_ratio) in [0,1] for each sampled frame.
    Falls back to visual gradient saliency center if subject area is tiny.
    """
    if not frames:
        return []
    backend_kind, engine = _get_matting_engine()
    h, w, _ = frames[0].shape
    results: List[Tuple[float, float, float]] = []

    if backend_kind == "torch_cuda":
        import torch

        r1 = r2 = r3 = r4 = None
        for f in frames:
            with torch.no_grad():
                t = (
                    torch.from_numpy(f)
                    .to("cuda", non_blocking=True)
                    .permute(2, 0, 1)
                    .unsqueeze(0)
                    .float()
                    / 255.0
                )
                _, pha, r1, r2, r3, r4 = engine(t, r1, r2, r3, r4, 0.5)
                alpha = pha[0, 0].clamp(0.0, 1.0).cpu().numpy()
            results.append(_alpha_to_centroid(alpha, f))
    else:
        rec = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
        ds_arr = np.array([0.5], dtype=np.float32)
        in_names = [inp.name for inp in engine.get_inputs()]
        out_names = [o.name for o in engine.get_outputs()]
        for f in frames:
            src_t = np.transpose(f.astype(np.float32) / 255.0, (2, 0, 1))[None, ...]
            outs = engine.run(
                out_names,
                {
                    in_names[0]: src_t,
                    in_names[1]: rec[0],
                    in_names[2]: rec[1],
                    in_names[3]: rec[2],
                    in_names[4]: rec[3],
                    in_names[5]: ds_arr,
                },
            )
            alpha = np.clip(outs[1][0, 0], 0.0, 1.0)
            rec = [outs[2], outs[3], outs[4], outs[5]]
            results.append(_alpha_to_centroid(alpha, f))
    return results


def _alpha_to_centroid(alpha: np.ndarray, rgb: np.ndarray) -> Tuple[float, float, float]:
    h, w = alpha.shape
    mask = alpha > 0.35
    area = float(np.mean(mask))
    if area >= 0.015:
        ys, xs = np.where(mask)
        weights = alpha[ys, xs]
        cx = float(np.average(xs, weights=weights)) / max(1.0, float(w))
        # Upper-body / head height (~20th percentile of subject Y)
        top_y = float(np.percentile(ys, 20)) / max(1.0, float(h))
        return cx, top_y, area
    # Fallback: visual gradient energy centroid
    gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    gx = np.abs(np.diff(gray, axis=1, prepend=gray[:, :1]))
    gy = np.abs(np.diff(gray, axis=0, prepend=gray[:1, :]))
    mag = gx + gy + 1e-4
    xs = np.linspace(0.0, 1.0, w)[None, :]
    ys = np.linspace(0.0, 1.0, h)[:, None]
    cx = float(np.sum(mag * xs) / np.sum(mag))
    cy = float(np.sum(mag * ys) / np.sum(mag))
    return cx, max(0.2, min(0.7, cy)), 0.0


def auto_reframe_clip(
    asset: MediaAsset,
    clip: TimelineClip,
    smoothness: float = 0.72,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> List[ClipKeyframe]:
    """Generate smooth horizontal tracking keyframes to reframe landscape clip cleanly into 9:16 portrait."""
    s = max(0.0, clip.source_start)
    src_dur = max(0.3, clip.source_end - clip.source_start)
    sample_fps = 2.0 if src_dur <= 45.0 else 1.0

    if progress_cb:
        progress_cb(18, f"正在采样分析 {asset.name} 画面主体位置...")
    frames = _extract_sampled_frames(asset.source_path, s, src_dur, sample_fps, 320, 180)
    if not frames:
        raise RuntimeError("未能从素材解码到画面帧")

    if progress_cb:
        progress_cb(45, f"RTX GPU 正在追踪人物中心 ({len(frames)} 帧)...")
    centroids = _extract_person_centroids_rvm(frames)
    raw_cx = [c[0] for c in centroids]
    ema_alpha = max(0.08, min(0.7, 1.0 - smoothness))
    sm_cx = _smooth_series(raw_cx, alpha=ema_alpha)

    out_dur = clip_effective_duration(clip)
    n = len(sm_cx)
    # Thin keyframes cleanly (keep start, end, and <= 18 representative motion points)
    step = max(1, n // 16)
    indices = sorted(set(list(range(0, n, step)) + [n - 1]))
    kfs: List[ClipKeyframe] = []
    for i in indices:
        t_local = round((i / max(1, n - 1)) * out_dur, 3) if n > 1 else 0.0
        # Map subject cx in [0..1] to pos_x shift in [-0.45..+0.45]
        pos_x = round(max(-0.45, min(0.45, (0.5 - sm_cx[i]) * 1.15)), 3)
        kfs.append(
            ClipKeyframe(
                id=f"kf_rf_{uuid.uuid4().hex[:6]}",
                time=t_local,
                scale=max(1.0, clip.transform.scale),
                pos_x=pos_x,
                pos_y=clip.transform.pos_y,
                rotation=float(clip.transform.rotation),
                opacity=clip.transform.opacity,
            )
        )
    if progress_cb:
        progress_cb(100, f"横转竖自动追人完成（生成 {len(kfs)} 个平滑跟踪关键帧）")
    return kfs


def _track_patch_ncc(
    frames: List[np.ndarray], init_x: float, init_y: float
) -> List[Tuple[float, float]]:
    """Lightweight Normalized Cross-Correlation local patch tracker for arbitrary objects."""
    if not frames:
        return []
    h, w, _ = frames[0].shape
    grays = [
        (0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2]).astype(np.float32)
        for f in frames
    ]
    ph, pw = 18, 18
    cx = int(round(max(0.08, min(0.92, init_x)) * (w - 1)))
    cy = int(round(max(0.08, min(0.92, init_y)) * (h - 1)))

    def crop_patch(img: np.ndarray, x: int, y: int) -> np.ndarray:
        y0 = max(0, min(h - 2 * ph, y - ph))
        x0 = max(0, min(w - 2 * pw, x - pw))
        p = img[y0 : y0 + 2 * ph, x0 : x0 + 2 * pw]
        p = p - float(np.mean(p))
        norm = float(np.linalg.norm(p)) + 1e-5
        return p / norm

    tmpl = crop_patch(grays[0], cx, cy)
    coords: List[Tuple[float, float]] = [(cx / float(w), cy / float(h))]
    search_r = 26
    stride = 3

    for g in grays[1:]:
        best_score = -2.0
        best_x, best_y = cx, cy
        y_min = max(ph, cy - search_r)
        y_max = min(h - ph - 1, cy + search_r)
        x_min = max(pw, cx - search_r)
        x_max = min(w - pw - 1, cx + search_r)
        for yy in range(y_min, y_max + 1, stride):
            for xx in range(x_min, x_max + 1, stride):
                cand = crop_patch(g, xx, yy)
                sc = float(np.sum(tmpl * cand))
                if sc > best_score:
                    best_score = sc
                    best_x, best_y = xx, yy
        cx, cy = best_x, best_y
        if best_score > 0.55:
            tmpl = 0.85 * tmpl + 0.15 * crop_patch(g, cx, cy)
        coords.append((cx / float(w), cy / float(h)))

    xs = _smooth_series([c[0] for c in coords], alpha=0.35)
    ys = _smooth_series([c[1] for c in coords], alpha=0.35)
    return list(zip(xs, ys))


def track_subject_in_clip(
    asset: MediaAsset,
    clip: TimelineClip,
    target_mode: str = "person",
    init_x: float = 0.5,
    init_y: float = 0.35,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> List[OverlayTrackKeyframe]:
    """Track moving person (RVM GPU) or object point (NCC) across clip for TextOverlay following."""
    s = max(0.0, clip.source_start)
    src_dur = max(0.3, clip.source_end - clip.source_start)
    sample_fps = 3.0 if src_dur <= 30.0 else 1.5

    if progress_cb:
        progress_cb(20, f"正在采样 {asset.name} 准备主体跟踪...")
    frames = _extract_sampled_frames(asset.source_path, s, src_dur, sample_fps, 320, 180)
    if not frames:
        raise RuntimeError("未能解码画面帧")

    if target_mode == "person":
        if progress_cb:
            progress_cb(50, f"RTX GPU 正在执行人物主体跟踪 ({len(frames)} 帧)...")
        cents = _extract_person_centroids_rvm(frames)
        xs = _smooth_series([c[0] for c in cents], alpha=0.3)
        ys = _smooth_series([max(0.08, min(0.85, c[1] - 0.04)) for c in cents], alpha=0.3)
        pts = list(zip(xs, ys))
    else:
        if progress_cb:
            progress_cb(50, f"正在执行指定点目标跟踪 ({len(frames)} 帧)...")
        pts = _track_patch_ncc(frames, init_x, init_y)

    out_dur = clip_effective_duration(clip)
    n = len(pts)
    step = max(1, n // 24)
    indices = sorted(set(list(range(0, n, step)) + [n - 1]))
    kfs: List[OverlayTrackKeyframe] = []
    for i in indices:
        t_local = round((i / max(1, n - 1)) * out_dur, 3) if n > 1 else 0.0
        kfs.append(
            OverlayTrackKeyframe(
                time=t_local,
                pos_x=round(max(0.04, min(0.92, pts[i][0])), 3),
                pos_y=round(max(0.05, min(0.9, pts[i][1])), 3),
            )
        )
    if progress_cb:
        progress_cb(100, f"主体跟踪完成（已绑定 {len(kfs)} 个平滑跟踪点）")
    return kfs


# ---------------- Local Offline Chinese-CLIP Semantic Video Search ---------------- #
def _load_cn_clip(progress_cb: Optional[Callable[[float, str], None]] = None):
    global _cn_clip_cache
    if _cn_clip_cache is not None:
        return _cn_clip_cache

    import torch
    from transformers import ChineseCLIPModel, ChineseCLIPProcessor

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if progress_cb:
        progress_cb(12, "正在加载本地中文 CLIP 视觉语义检索模型 (F 盘)...")
    try:
        proc = ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
        mdl = ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID, local_files_only=True)
    except Exception:
        if progress_cb:
            progress_cb(18, "首次建立视觉索引：下载中文 CLIP 离线模型到 F 盘（完成后可永久断网搜索）...")
        proc = ChineseCLIPProcessor.from_pretrained(CN_CLIP_MODEL_ID)
        mdl = ChineseCLIPModel.from_pretrained(CN_CLIP_MODEL_ID)

    mdl = mdl.to(device)
    mdl.eval()
    _cn_clip_cache = (proc, mdl, device)
    return _cn_clip_cache


def index_project_visuals(
    project: ProjectState,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict:
    """Build compact local Chinese-CLIP frame embedding index on F: drive for semantic shot search."""
    import torch

    proc, mdl, device = _load_cn_clip(progress_cb=progress_cb)
    pdir = project_dir(project.id)
    idx_npz = pdir / "visual_index.npz"
    idx_meta = pdir / "visual_index_meta.json"

    valid_assets = [a for a in project.assets if Path(a.source_path).exists() and a.duration > 0.1]
    if not valid_assets:
        raise ValueError("当前工程没有可用的本地视频素材")

    all_embs: List[np.ndarray] = []
    meta_rows: List[Dict] = []

    for ai, asset in enumerate(valid_assets):
        if progress_cb:
            pct = 25.0 + (ai / max(1, len(valid_assets))) * 68.0
            progress_cb(pct, f"建立本地视觉索引 [{ai + 1}/{len(valid_assets)}]: {asset.name}")
        sample_fps = 0.5 if asset.duration <= 60.0 else 0.25
        frames = _extract_sampled_frames(asset.source_path, 0.0, asset.duration, sample_fps, 224, 224)
        if not frames:
            continue
        pil_imgs = [Image.fromarray(f) for f in frames]
        # Encode in mini-batches of 16 on RTX 4060
        for bs in range(0, len(pil_imgs), 16):
            batch = pil_imgs[bs : bs + 16]
            inputs = proc(images=batch, return_tensors="pt").to(device)
            with torch.no_grad():
                feats = mdl.get_image_features(**inputs)
                feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                embs = feats.float().cpu().numpy()
            for bi in range(embs.shape[0]):
                f_idx = bs + bi
                t_sec = round(min(asset.duration, f_idx / sample_fps), 2)
                all_embs.append(embs[bi])
                meta_rows.append(
                    {
                        "asset_id": asset.id,
                        "asset_name": asset.name,
                        "source_time": t_sec,
                        "thumbnail_url": asset.thumbnail_url,
                    }
                )

    if not all_embs:
        raise RuntimeError("未能为任何视频素材提取画面帧")

    mat = np.stack(all_embs, axis=0).astype(np.float32)
    np.savez_compressed(str(idx_npz), embeddings=mat)
    idx_meta.write_text(json.dumps(meta_rows, ensure_ascii=False, indent=2), encoding="utf-8")

    if progress_cb:
        progress_cb(100, f"本地视觉语义索引构建完成（共索引 {len(meta_rows)} 个关键画面帧）")
    return {"indexed_frames": len(meta_rows), "asset_count": len(valid_assets)}


def search_project_visuals(project: ProjectState, query: str, top_k: int = 8) -> Dict:
    """Search local Vlog shots by Chinese/English semantic query (CLIP visual + transcript hybrid)."""
    q = (query or "").strip()
    if not q:
        return {"hits": [], "indexed": False}

    pdir = project_dir(project.id)
    idx_npz = pdir / "visual_index.npz"
    idx_meta = pdir / "visual_index_meta.json"
    hits: List[Dict] = []

    def map_src_to_tl(aid: str, src_t: float) -> Optional[float]:
        for c in project.clips:
            if c.track == "V1" and not c.disabled and c.asset_id == aid:
                if c.source_start - 0.1 <= src_t <= c.source_end + 0.1:
                    return round(c.timeline_start + source_offset_to_timeline_offset(c, src_t - c.source_start), 2)
        return None

    # 1. Transcript lexical hits (instant even without visual index!)
    q_low = q.lower()
    for sub in project.subtitles:
        if sub.is_silence or sub.deleted:
            continue
        if q_low in sub.text.lower() or q_low in (sub.secondary_text or "").lower():
            asset = next((a for a in project.assets if a.id == sub.asset_id), None)
            if asset:
                hits.append(
                    {
                        "asset_id": asset.id,
                        "asset_name": asset.name,
                        "source_time": round(sub.source_start, 2),
                        "timeline_time": map_src_to_tl(asset.id, sub.source_start),
                        "score": 0.95,
                        "reason": f"台词命中：「{sub.text.strip()[:22]}」",
                        "thumbnail_url": asset.thumbnail_url,
                    }
                )

    # 2. Local Chinese-CLIP visual embedding similarity
    has_index = idx_npz.exists() and idx_meta.exists()
    if has_index:
        import torch

        proc, mdl, device = _load_cn_clip()
        embs = np.load(str(idx_npz))["embeddings"]
        meta_rows = json.loads(idx_meta.read_text(encoding="utf-8"))
        inputs = proc(text=[q], return_tensors="pt", padding=True).to(device)
        with torch.no_grad():
            text_out = mdl.text_model(
                input_ids=inputs["input_ids"],
                attention_mask=inputs.get("attention_mask"),
                token_type_ids=inputs.get("token_type_ids"),
                return_dict=True,
            )
            cls_hidden = (
                text_out.pooler_output
                if text_out.pooler_output is not None
                else text_out.last_hidden_state[:, 0, :]
            )
            t_feat = mdl.text_projection(cls_hidden)
            t_feat = t_feat / t_feat.norm(dim=-1, keepdim=True).clamp(min=1e-6)
            q_vec = t_feat[0].float().cpu().numpy()

        sims = embs @ q_vec
        order = np.argsort(-sims)
        picked_per_asset: Dict[str, List[float]] = {}
        for idx in order:
            row = meta_rows[int(idx)]
            aid = row["asset_id"]
            st = float(row["source_time"])
            # Avoid duplicate hits within 4s of same asset
            if any(abs(st - prev_t) < 4.0 for prev_t in picked_per_asset.get(aid, [])):
                continue
            picked_per_asset.setdefault(aid, []).append(st)
            sc = float(sims[int(idx)])
            hits.append(
                {
                    "asset_id": aid,
                    "asset_name": row["asset_name"],
                    "source_time": st,
                    "timeline_time": map_src_to_tl(aid, st),
                    "score": round(sc, 3),
                    "reason": f"本地视觉语义匹配 ({int(max(0.0, min(1.0, (sc - 0.12) / 0.25)) * 100)}%)",
                    "thumbnail_url": row.get("thumbnail_url"),
                }
            )
            if len(hits) >= top_k + 4:
                break

    hits.sort(key=lambda x: -x["score"])
    return {"hits": hits[:top_k], "indexed": has_index}


# ---------------- Local Auto Highlight Shot Picker (Stage 4) ---------------- #
def analyze_highlight_shots(
    project: ProjectState,
    max_shots: int = 6,
    clip_len_sec: float = 4.0,
) -> Dict:
    """Score non-rejected local assets by sharpness, vibrancy, smooth motion & speech to propose highlight reel."""
    candidates: List[Dict] = []
    valid_assets = [a for a in project.assets if a.tag != "reject" and Path(a.source_path).exists() and a.duration >= 1.0]

    speech_by_asset: Dict[str, List[Tuple[float, float]]] = {}
    for s in project.subtitles:
        if not s.is_silence and not s.deleted:
            speech_by_asset.setdefault(s.asset_id, []).append((s.source_start, s.source_end))

    for asset in valid_assets:
        frames = _extract_sampled_frames(asset.source_path, 0.0, min(asset.duration, 120.0), 1.0, 240, 135)
        if not frames:
            continue
        frame_scores: List[Tuple[float, str]] = []
        prev_gray: Optional[np.ndarray] = None
        for fi, f in enumerate(frames):
            rgb = f.astype(np.float32) / 255.0
            gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
            # 1. Laplacian sharpness (in-focus check)
            lap = (
                -4.0 * gray[1:-1, 1:-1]
                + gray[:-2, 1:-1]
                + gray[2:, 1:-1]
                + gray[1:-1, :-2]
                + gray[1:-1, 2:]
            )
            sharp = float(np.var(lap)) * 450.0
            # 2. Color vibrancy + contrast
            maxc = np.max(rgb, axis=2)
            minc = np.min(rgb, axis=2)
            sat = float(np.mean(np.where(maxc > 1e-4, (maxc - minc) / (maxc + 1e-4), 0.0)))
            contrast = float(np.std(gray))
            # 3. Motion sweet-spot (pleasant camera movement without violent drop/shake)
            motion = float(np.mean(np.abs(gray - prev_gray))) if prev_gray is not None else 0.05
            prev_gray = gray
            motion_score = 1.0 - abs(motion - 0.07) * 5.0
            motion_score = max(0.0, min(1.0, motion_score))

            # 4. Speech & manual highlight tag bonus
            t_sec = float(fi)
            has_speech = any(ss <= t_sec <= se for ss, se in speech_by_asset.get(asset.id, []))
            tag_bonus = 0.22 if asset.tag == "highlight" else 0.0

            score = (
                min(1.0, sharp) * 0.36
                + min(1.0, sat * 1.8) * 0.22
                + min(1.0, contrast * 3.5) * 0.18
                + motion_score * 0.14
                + (0.14 if has_speech else 0.0)
                + tag_bonus
            )
            reasons = []
            if sharp > 0.35:
                reasons.append("画面清晰锐利")
            if sat > 0.28:
                reasons.append("色彩饱满")
            if has_speech:
                reasons.append("含口播内容")
            if asset.tag == "highlight":
                reasons.append("已标高光")
            if not reasons:
                reasons.append("平稳构图镜头")
            frame_scores.append((score, " · ".join(reasons[:2])))

        # Pick best window(s) per asset
        win_len = max(1, int(round(clip_len_sec)))
        best_start = 0
        best_avg = -1.0
        best_reason = "平稳构图镜头"
        for start_i in range(0, max(1, len(frame_scores) - win_len + 1)):
            seg = frame_scores[start_i : start_i + win_len]
            avg = sum(x[0] for x in seg) / len(seg)
            if avg > best_avg:
                best_avg = avg
                best_start = start_i
                best_reason = seg[len(seg) // 2][1]

        s_sec = float(best_start)
        e_sec = min(asset.duration, s_sec + clip_len_sec)
        if e_sec - s_sec < 1.0:
            s_sec = 0.0
            e_sec = asset.duration
        candidates.append(
            {
                "asset_id": asset.id,
                "asset_name": asset.name,
                "source_start": round(s_sec, 2),
                "source_end": round(e_sec, 2),
                "score": round(min(0.99, best_avg), 3),
                "reason": best_reason,
                "thumbnail_url": asset.thumbnail_url,
            }
        )

    candidates.sort(key=lambda x: -x["score"])
    return {"highlights": candidates[:max_shots]}
