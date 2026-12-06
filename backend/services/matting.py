"""
SVIP Wave-2 Local AI Portrait Matting (No Green Screen) & DSLR Background Bokeh Engine:
  - Primary Engine: RobustVideoMatting TorchScript (rvm_mobilenetv3_fp32.torchscript) running
    natively on RTX 4060 CUDA (PyTorch cu124) at 60+ FPS with zero flicker!
  - Automatic Fallback: ONNX Runtime (rvm_mobilenetv3_fp32.onnx) if CUDA is unavailable.
  - All model weights cached strictly inside F:\\vlogcut-studio\\models\\matting (never Drive C).
  - Supports 3 modes:
      1. transparent:  Top-Bottom Alpha-Packed H.264 NVENC MP4 (RGB top + 8-bit soft Alpha bottom)
                       for zero-drift 60fps WebGL alpha overlay, FFmpeg alphamerge export, and ProRes 4444 Jianying export.
      2. bokeh:        DSLR shallow depth-of-field background blur (person sharp, background creamy bokeh).
      3. green_screen: Composites person onto pure #00FF00 green screen for manual chroma workflows.
"""
import os
import re
import subprocess
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Callable, Optional, Tuple

import numpy as np
from PIL import Image, ImageFilter

from config import FFMPEG_BIN, MODELS_DIR
from models import MediaAsset, TimelineClip
from services.media import _run_cmd, check_nvenc_support
from services.storage import project_dir
from services.vram_manager import acquire_vram_slot, register_vram_model

MATTING_DIR = MODELS_DIR / "matting"
RVM_TS_URL = "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.torchscript"
RVM_TS_PATH = MATTING_DIR / "rvm_mobilenetv3_fp32.torchscript"
RVM_ONNX_URL = "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx"
RVM_ONNX_PATH = MATTING_DIR / "rvm_mobilenetv3_fp32.onnx"

_ts_model = None
_ort_session = None


def _unload_matting() -> None:
    global _ts_model, _ort_session
    _ts_model = None
    _ort_session = None


register_vram_model("rvm", _unload_matting)


def _download_file(
    url: str,
    dst: Path,
    min_bytes: int,
    label: str,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() and dst.stat().st_size > min_bytes:
        return dst
    if os.environ.get("HF_HUB_OFFLINE", "0") == "1":
        raise RuntimeError(f"严格离线模式已开启，本地未找到 {label}，请先在模型中心下载。")
    if progress_cb:
        progress_cb(4, f"首次使用：正在下载 {label} (~15MB 到 F 盘)...")
    tmp = dst.with_suffix(".downloading")
    req = urllib.request.Request(url, headers={"User-Agent": "VlogCut-Studio/2.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        total = int(resp.headers.get("Content-Length") or 15_501_891)
        done = 0
        with tmp.open("wb") as out:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                if progress_cb and total > 0:
                    pct = 4.0 + min(10.0, (done / total) * 10.0)
                    progress_cb(pct, f"下载抠像模型 {done / 1024 / 1024:.1f} / {total / 1024 / 1024:.1f} MB...")
    tmp.replace(dst)
    return dst


def _get_matting_engine(progress_cb: Optional[Callable[[float, str], None]] = None):
    """Return ('torch_cuda', model) on RTX GPU, else ('onnx_cpu', session)."""
    global _ts_model, _ort_session
    try:
        import torch

        if torch.cuda.is_available():
            if _ts_model is None:
                acquire_vram_slot("rvm", evict_others=True)
                ts_path = _download_file(
                    RVM_TS_URL, RVM_TS_PATH, 10_000_000, "RVM CUDA 人像抠像模型", progress_cb
                )
                model = torch.jit.load(str(ts_path), map_location="cuda")
                model.eval()
                _ts_model = model
            return "torch_cuda", _ts_model
    except Exception:
        pass

    import onnxruntime as ort

    if _ort_session is None:
        onnx_path = _download_file(
            RVM_ONNX_URL, RVM_ONNX_PATH, 10_000_000, "RVM ONNX 人像抠像模型", progress_cb
        )
        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        _ort_session = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])
    return "onnx_cpu", _ort_session


def _pick_working_dims(src_w: int, src_h: int, is_cuda: bool = True) -> Tuple[int, int, float]:
    """Keep matting fast & crisp (1920px on CUDA GPU, 1280px on CPU) with optimal RVM downsample ratio."""
    long_edge = max(src_w, src_h)
    max_edge = 1920 if is_cuda else 1280
    if long_edge > max_edge:
        scale = max_edge / float(long_edge)
        w = max(64, int(round(src_w * scale)) // 2 * 2)
        h = max(64, int(round(src_h * scale)) // 2 * 2)
    else:
        w = max(64, (src_w // 2) * 2)
        h = max(64, (src_h // 2) * 2)
    short_side = min(w, h)
    ratio = min(0.5, max(0.20, 320.0 / max(1.0, float(short_side))))
    return w, h, float(round(ratio, 3))


def run_portrait_matting(
    project_id: str,
    src_asset: MediaAsset,
    clip: TimelineClip,
    mode: str = "transparent",
    blur_strength: int = 24,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    proc_cb: Optional[Callable[[subprocess.Popen], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Tuple[Path, bool]:
    """
    Execute RTX 4060 CUDA RVM video matting on [clip.source_start, clip.source_end].
    Returns (output_mp4_path, is_alpha_packed).
    """
    backend_kind, engine = _get_matting_engine(progress_cb=progress_cb)
    pdir = project_dir(project_id)
    media_dir = pdir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)

    ts = datetime.now().strftime("%H%M%S")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", Path(src_asset.name).stem)[:24]
    tag = {"transparent": "MatteAlpha", "bokeh": "BokehBlur", "green_screen": "GreenScreen"}.get(mode, "Matte")
    out_mp4 = media_dir / f"{tag}_{safe_stem}_{ts}.mp4"
    tmp_video = media_dir / f".tmp_{tag}_{ts}.mp4"

    s = max(0.0, clip.source_start)
    dur = max(0.15, clip.source_end - clip.source_start)
    fps = float(src_asset.fps or 30.0)
    if fps > 60.0:
        fps = 60.0
    est_frames = max(1, int(round(dur * fps)))

    w, h, ds_ratio = _pick_working_dims(src_asset.width, src_asset.height, is_cuda=(backend_kind == "torch_cuda"))
    is_alpha_packed = mode == "transparent"
    out_h = h * 2 if is_alpha_packed else h

    if progress_cb:
        dev_lbl = "RTX 4060 CUDA GPU" if backend_kind == "torch_cuda" else "CPU ONNX"
        progress_cb(15, f"正在使用 {dev_lbl} 执行无绿幕 AI 人像抠像 ({w}×{h}, {mode})...")

    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

    dec_cmd = [
        FFMPEG_BIN,
        "-loglevel",
        "error",
        "-ss",
        f"{s:.4f}",
        "-t",
        f"{dur:.4f}",
        "-i",
        src_asset.source_path,
        "-vf",
        f"fps={fps:.3f},scale={w}:{h}:flags=lanczos",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]

    nvenc = check_nvenc_support()
    if nvenc.get("h264_nvenc"):
        v_enc = ["-c:v", "h264_nvenc", "-preset", "p3", "-cq", "19", "-pix_fmt", "yuv420p"]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "fast", "-crf", "19", "-pix_fmt", "yuv420p"]

    enc_cmd = [
        FFMPEG_BIN,
        "-y",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{w}x{out_h}",
        "-r",
        f"{fps:.3f}",
        "-i",
        "-",
        *v_enc,
        "-movflags",
        "+faststart",
        str(tmp_video),
    ]

    dec_proc = subprocess.Popen(
        dec_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
    )
    enc_proc = subprocess.Popen(
        enc_cmd,
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
    )
    if proc_cb:
        proc_cb(dec_proc)
        proc_cb(enc_proc)

    frame_bytes = w * h * 3
    green_bg = np.array([0.0, 255.0, 0.0], dtype=np.float32).reshape(1, 1, 3)

    if backend_kind == "torch_cuda":
        import torch
        import torch.nn.functional as F

        r1: Optional[torch.Tensor] = None
        r2: Optional[torch.Tensor] = None
        r3: Optional[torch.Tensor] = None
        r4: Optional[torch.Tensor] = None
        green_t = torch.tensor([0.0, 1.0, 0.0], device="cuda", dtype=torch.float32).view(1, 3, 1, 1)
    else:
        rec = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
        ds_arr = np.array([ds_ratio], dtype=np.float32)
        in_names = [inp.name for inp in engine.get_inputs()]
        out_names = [o.name for o in engine.get_outputs()]

    processed = 0
    cancelled = False
    try:
        assert dec_proc.stdout is not None and enc_proc.stdin is not None
        while True:
            if cancel_check and cancel_check():
                cancelled = True
                break
            raw = dec_proc.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break

            rgb_u8 = np.frombuffer(raw, dtype=np.uint8).reshape((h, w, 3))

            if backend_kind == "torch_cuda":
                with torch.no_grad():
                    src_t = (
                        torch.from_numpy(rgb_u8.copy())
                        .to("cuda", non_blocking=True)
                        .permute(2, 0, 1)
                        .unsqueeze(0)
                        .float()
                        / 255.0
                    )
                    fgr_t, pha_t, r1, r2, r3, r4 = engine(src_t, r1, r2, r3, r4, ds_ratio)
                    pha_t = pha_t.clamp(0.0, 1.0)
                    fgr_t = fgr_t.clamp(0.0, 1.0)

                    if mode == "transparent":
                        top_t = (fgr_t * (pha_t * 1.15).clamp(0.0, 1.0)).clamp(0.0, 1.0)
                        bot_t = pha_t.expand(-1, 3, -1, -1)
                        packed_t = torch.cat([top_t, bot_t], dim=2)  # [1, 3, 2H, W]
                        out_u8 = (
                            (packed_t[0].permute(1, 2, 0) * 255.0)
                            .byte()
                            .contiguous()
                            .cpu()
                            .numpy()
                        )
                    elif mode == "bokeh":
                        # Blazing-fast GPU multi-pass downsample bokeh blur!
                        scale_div = max(4, min(14, blur_strength // 3))
                        sw = max(16, w // scale_div)
                        sh = max(16, h // scale_div)
                        bg_small = F.interpolate(src_t, size=(sh, sw), mode="bilinear", align_corners=False)
                        bg_small = F.avg_pool2d(bg_small, kernel_size=3, stride=1, padding=1)
                        bg_blur = F.interpolate(bg_small, size=(h, w), mode="bilinear", align_corners=False)
                        comp_t = (fgr_t * pha_t + bg_blur * (1.0 - pha_t)).clamp(0.0, 1.0)
                        out_u8 = (
                            (comp_t[0].permute(1, 2, 0) * 255.0)
                            .byte()
                            .contiguous()
                            .cpu()
                            .numpy()
                        )
                    else:
                        comp_t = (fgr_t * pha_t + green_t * (1.0 - pha_t)).clamp(0.0, 1.0)
                        out_u8 = (
                            (comp_t[0].permute(1, 2, 0) * 255.0)
                            .byte()
                            .contiguous()
                            .cpu()
                            .numpy()
                        )
                enc_proc.stdin.write(out_u8.tobytes())
            else:
                src_tensor = np.transpose(rgb_u8.astype(np.float32) / 255.0, (2, 0, 1))[None, ...]
                feed = {
                    in_names[0]: src_tensor,
                    in_names[1]: rec[0],
                    in_names[2]: rec[1],
                    in_names[3]: rec[2],
                    in_names[4]: rec[3],
                    in_names[5]: ds_arr,
                }
                outputs = engine.run(out_names, feed)
                fgr, pha = outputs[0], outputs[1]
                rec = [outputs[2], outputs[3], outputs[4], outputs[5]]

                alpha = np.clip(pha[0, 0], 0.0, 1.0)
                fgr_rgb = np.clip(np.transpose(fgr[0], (1, 2, 0)) * 255.0, 0.0, 255.0)
                a3 = alpha[:, :, None]

                if mode == "transparent":
                    top_rgb = np.clip(fgr_rgb * np.clip(a3 * 1.15, 0.0, 1.0), 0.0, 255.0).astype(np.uint8)
                    alpha_u8 = np.clip(alpha * 255.0, 0.0, 255.0).astype(np.uint8)
                    bot_rgb = np.repeat(alpha_u8[:, :, None], 3, axis=2)
                    packed = np.vstack([top_rgb, bot_rgb])
                    enc_proc.stdin.write(packed.tobytes())
                elif mode == "bokeh":
                    pil_img = Image.fromarray(rgb_u8)
                    bg_blur = (
                        pil_img.resize((max(32, w // 2), max(32, h // 2)), Image.Resampling.BILINEAR)
                        .filter(ImageFilter.GaussianBlur(radius=max(2.0, blur_strength / 2.2)))
                        .resize((w, h), Image.Resampling.BILINEAR)
                    )
                    comp = np.clip(fgr_rgb * a3 + np.asarray(bg_blur, dtype=np.float32) * (1.0 - a3), 0.0, 255.0).astype(np.uint8)
                    enc_proc.stdin.write(comp.tobytes())
                else:
                    comp = np.clip(fgr_rgb * a3 + green_bg * (1.0 - a3), 0.0, 255.0).astype(np.uint8)
                    enc_proc.stdin.write(comp.tobytes())

            processed += 1
            if progress_cb and (processed % 10 == 0 or processed == 1):
                pct = 15.0 + min(72.0, (processed / max(1, est_frames)) * 72.0)
                progress_cb(pct, f"AI 人像抠像推理中 {processed}/{est_frames} 帧...")
    finally:
        if enc_proc.stdin:
            try:
                enc_proc.stdin.close()
            except Exception:
                pass
        if cancelled or (cancel_check and cancel_check()):
            for p in (dec_proc, enc_proc):
                try:
                    if p.poll() is None:
                        p.terminate()
                        p.wait(timeout=2)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass
            if tmp_video.exists():
                try:
                    tmp_video.unlink()
                except Exception:
                    pass
            raise RuntimeError("任务已取消")
        dec_proc.wait()
        enc_err = enc_proc.stderr.read().decode("utf-8", errors="replace") if enc_proc.stderr else ""
        enc_proc.wait()
        if enc_proc.returncode != 0:
            if tmp_video.exists():
                try:
                    tmp_video.unlink()
                except Exception:
                    pass
            raise RuntimeError(f"AI 抠像视频编码失败: {enc_err[-500:]}")

    if processed == 0:
        raise RuntimeError("未能从素材片段解码到任何视频帧")

    if src_asset.has_audio and mode != "transparent":
        if progress_cb:
            progress_cb(90, "正在回灌原片段音轨...")
        _run_cmd(
            [
                FFMPEG_BIN,
                "-y",
                "-i",
                str(tmp_video),
                "-ss",
                f"{s:.4f}",
                "-t",
                f"{dur:.4f}",
                "-i",
                src_asset.source_path,
                "-map",
                "0:v:0",
                "-map",
                "1:a:0?",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-shortest",
                "-movflags",
                "+faststart",
                str(out_mp4),
            ]
        )
        try:
            tmp_video.unlink()
        except Exception:
            pass
    else:
        tmp_video.replace(out_mp4)

    if progress_cb:
        progress_cb(95, "AI 抠像完成，正在生成代理与时间轴轨道...")
    return out_mp4, is_alpha_packed


def convert_alpha_packed_to_prores4444(src_packed_mp4: Path, out_mov: Path) -> Path:
    """Convert Top-Bottom Alpha-Packed MP4 into true transparent ProRes 4444 .mov for Jianying Pro."""
    out_mov.parent.mkdir(parents=True, exist_ok=True)
    _run_cmd(
        [
            FFMPEG_BIN,
            "-y",
            "-i",
            str(src_packed_mp4),
            "-filter_complex",
            "[0:v]split=2[top][bot];[top]crop=iw:ih/2:0:0,format=rgba[rgb];[bot]crop=iw:ih/2:0:ih/2,format=gray[a];[rgb][a]alphamerge,format=yuva444p10le[out]",
            "-map",
            "[out]",
            "-c:v",
            "prores_ks",
            "-profile:v",
            "4444",
            "-pix_fmt",
            "yuva444p10le",
            "-qscale:v",
            "11",
            "-an",
            str(out_mov),
        ]
    )
    return out_mov
