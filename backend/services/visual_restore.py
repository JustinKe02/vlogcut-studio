"""Local FSRCNN 2x, RIFE interpolation, denoising, deflicker and MI-GAN inpainting."""
from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
import uuid
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from config import FFMPEG_BIN, MODELS_DIR
from services.storage import project_dir
from services.tasks import TaskCancelledError

WEIGHTS = {
    "x2": ("FSRCNN_x2.pb", "366b33f0084c7b3f2bf6724f0a2c77bca94fcec9d7b6d72389d330073b380d5c",
           "https://raw.githubusercontent.com/Saafke/FSRCNN_Tensorflow/master/models/FSRCNN_x2.pb"),
    "erase": ("migan_pipeline_v2.onnx", "6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b",
              "https://huggingface.co/andraniksargsyan/migan/resolve/406830d0fa60666da0071c342ad2fbc8f30c5c64/migan_pipeline_v2.onnx"),
    # Practical-RIFE (https://github.com/hzwer/Practical-RIFE), ONNX export by
    # yuvraj108c. Pinned, self-contained graph with standard ONNX operators only.
    "rife": ("rife49.onnx", "76e4cef9ab42fa7dd4e8f6e4aba47462051e3faa969e4bca6479784fbab0ac6f",
             "https://huggingface.co/yuvraj108c/rife-onnx/resolve/64de7265b6a06637c2f2c6a92ecd1972326499fe/rife49_ensemble_True_scale_1_sim.onnx?download=true"),
}
ROOT = MODELS_DIR / "visual_restore"


@lru_cache(maxsize=8)
def _digest(path, size, mtime):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def ready(key):
    file, checksum, _ = WEIGHTS[key]
    path = ROOT / file
    try:
        st = path.stat()
        return _digest(path, st.st_size, st.st_mtime_ns) == checksum
    except OSError:
        return False


def fetch_model(key, progress, cancelled):
    """Explicit manual model preparation only. Inference never downloads anything."""
    import urllib.request
    from services.svip_ai import get_strict_offline_mode

    if get_strict_offline_mode():
        raise ValueError("严格离线锁已开启，不能下载模型")
    name, digest, url = WEIGHTS[key]
    ROOT.mkdir(exist_ok=True, parents=True)
    dest = ROOT / name
    if dest.exists():
        if ready(key):
            return
        raise ValueError(f"{name} 校验失败，请先移走该文件再重新下载")
    tmp = ROOT / f"{uuid.uuid4().hex}.downloading"
    try:
        with urllib.request.urlopen(url, timeout=90) as response, tmp.open("xb") as output:
            total = int(response.headers.get("Content-Length", 0))
            while block := response.read(256 * 1024):
                if cancelled() or get_strict_offline_mode():
                    raise TaskCancelledError("下载已取消")
                output.write(block)
                if output.tell() > 32 * 1024**2:
                    raise ValueError("模型大小异常")
                progress(min(98, output.tell() * 100 / max(total, 1)), f"正在下载 {name}")
        if hashlib.sha256(tmp.read_bytes()).hexdigest() != digest:
            raise ValueError("模型 SHA-256 校验失败")
        tmp.rename(dest)
    finally:
        tmp.unlink(missing_ok=True)
    progress(100, f"{name} 本地校验通过")


def night_filter(frame, previous, strength):
    """Edge-aware smoothing in BGR with temporal accumulation only for similar pixels."""
    import cv2
    sigma = 12 + 42 * strength
    cleaned = cv2.bilateralFilter(frame, 5, sigma, 3)
    if previous is None:
        return cv2.addWeighted(frame, 1 - strength, cleaned, strength, 0)
    # A conservative motion gate prevents carrying bright trails across a scene cut.
    diff = cv2.absdiff(cleaned, previous).max(axis=2)
    alpha = np.clip(1 - diff.astype(np.float32) / (10 + 30 * strength), 0, 1) * 0.72
    mixed = cv2.blendLinear(previous, cleaned, alpha, 1 - alpha)
    return cv2.addWeighted(frame, 1 - strength, mixed, strength, 0)


def upscale_tiles(model, frame, cancelled, tile=384):
    # The overlapping halo covers the convolution receptive field on both sides.
    h, w = frame.shape[:2]
    dst = np.empty((2*h, 2*w, 3), dtype=np.uint8)
    for y in range(0, h, tile):
        for x in range(0, w, tile):
            if cancelled():
                raise TaskCancelledError()
            left, top = max(0, x-16), max(0, y-16)
            right, bottom = min(w, x+tile), min(h, y+tile)
            out = model.upsample(frame[top:bottom+16, left:right+16])
            dst[2*y:2*bottom, 2*x:2*right] = out[
                2*(y-top):2*(bottom-top), 2*(x-left):2*(right-left)
            ]
    return dst


class FlickerScan:
    """Measure exposure shifts using row-wise consensus, never average source frames."""

    WIDTH, HEIGHT = 80, 144

    def __init__(self):
        self.rows = []
        self.cuts = [0]
        self.prev = None

    def add(self, gray):
        import cv2
        if gray.shape != (self.HEIGHT, self.WIDTH):
            gray = cv2.resize(gray, (self.WIDTH, self.HEIGHT), interpolation=cv2.INTER_AREA)
        prev, self.prev = self.prev, gray
        if prev is None:
            self.rows.append(np.zeros(self.HEIGHT, dtype=np.float32))
            return
        # Ignore clipped highlights, letterbox bars and deep shadows when estimating
        # exposure. A foreground object moving through a few cells cannot dominate.
        usable = (gray > 12) & (prev > 12) & (gray < 247) & (prev < 247)
        delta = np.log((gray.astype(np.float32)+1) / (prev.astype(np.float32)+1))
        global_change = float(np.median(delta[usable])) if usable.any() else 0
        delta[~usable] = global_change
        row = np.median(delta, axis=1)
        agree = (np.abs(delta-row[:, None]) < .065) & usable
        confidence = agree.sum(axis=1) / np.maximum(usable.sum(axis=1), self.WIDTH*.45)
        valid = confidence > .58
        if valid.mean() < .42 or abs(global_change) > .53 or np.median(np.abs(row)) > .48:
            # Significant motion/cut. Never estimate a gain through this boundary.
            self.cuts.append(len(self.rows))
            row.fill(0)
        else:
            # A stripe must vary consistently across most of its row. Reject rows
            # that disagree and use the dominant exposure change in their place.
            row[~valid] = np.median(row[valid])
        self.rows.append(row)

    def gains(self, strength, bands):
        from scipy.ndimage import gaussian_filter1d, uniform_filter1d

        gains = np.ones((len(self.rows), self.HEIGHT), np.float32)
        for start, end in zip(self.cuts, self.cuts[1:]+[len(self.rows)]):
            if end-start < 6:
                continue
            # Process in bounded chunks with overlapping context, even on hour-long shots.
            for lo in range(start, end, 512):
                hi = min(lo+512, end)
                first, last = max(start, lo-24), min(end, hi+24)
                change = np.stack(self.rows[first:last])
                global_change = np.median(change, axis=1, keepdims=True)
                movement = global_change
                if bands:
                    detail = change-global_change
                    # Reject vertical motion of a horizon or an isolated horizontal
                    # edge. Only correct banding which spans many different rows.
                    # Count threshold crossings rather than sign products: with
                    # quantised luma a perfect sine often crosses via exactly zero.
                    above = detail > .01
                    waves = (above[:, 1:] != above[:, :-1]).sum(axis=1)
                    significant = (np.abs(detail) > .012).mean(axis=1)
                    valid = (waves >= 2) & (significant > .25)
                    detail[~valid] = 0
                    movement = global_change + gaussian_filter1d(detail, 1, axis=1)
                exposure = np.cumsum(movement, axis=0)
                # Suppress only repeating changes. A single lighting step or a
                # gradual fade should not be mistaken for LED flicker.
                up, down = movement > .009, movement < -.009
                repeats = np.minimum(uniform_filter1d(up.astype(np.float32), 15, axis=0, mode="constant"),
                                     uniform_filter1d(down.astype(np.float32), 15, axis=0, mode="constant"))
                active = repeats > 1.5/15
                target = gaussian_filter1d(exposure, 2.3, axis=0)
                correction = np.clip(target-exposure, -.29, .29) * active
                correction[np.abs(correction) < .004] = 0
                gains[lo:hi] = np.exp(strength * correction[lo-first:hi-first])
        return gains

    @staticmethod
    def apply(frame, gain):
        import cv2
        if np.all(gain == 1):
            return frame
        h = frame.shape[0]
        profile = cv2.resize(gain[:, None], (1, h), interpolation=cv2.INTER_LINEAR)
        # Broadcast a common multiplier to all three channels. Never warp a
        # moving subject, and bound scratch space independently of frame height.
        out = np.empty_like(frame)
        for row in range(0, h, 128):
            strip = frame[row:row+128] * profile[row:row+128, :, None]
            out[row:row+128] = np.minimum(strip+0.5, 255)
        return out


def _scan_flicker(base, input_args, fps, duration, flags, req, progress, register, cancelled):
    scan = FlickerScan()
    vf = f"fps={fps:.8f},scale={scan.WIDTH}:{scan.HEIGHT}:flags=area"
    cmd = base + input_args + ["-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=flags)
    try:
        register(proc)
        while True:
            if cancelled():
                raise TaskCancelledError()
            data = proc.stdout.read(scan.HEIGHT*scan.WIDTH)
            if not data:
                break
            scan.add(np.frombuffer(data, np.uint8).reshape(scan.HEIGHT, scan.WIDTH))
            if len(scan.rows) % 10 == 0:
                progress(4+min(26, 26*len(scan.rows)/(fps*duration)), "正在分析亮度周期与横向条纹…")
        if proc.wait() or not scan.rows:
            raise ValueError("去频闪分析失败，请检查视频帧")
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        proc.stdout.close()
    return scan.gains(req.deflicker_strength, req.correct_bands)


class BoxTracker:
    """Framewise forward/backward Lucas-Kanade with local template re-acquisition."""
    def __init__(self, region, guarded=False):
        self.region = region
        self.gray = None
        self.uncertain = 0
        self.guarded = guarded
        self.trusted = True
        self.fast_motion = False

    def step(self, frame):
        import cv2
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        self.trusted = True
        self.fast_motion = False
        h, w = gray.shape
        x, y, rw, rh = self.region
        if self.gray is not None:
            roi = self.gray[y:y+rh, x:x+rw]
            corners = cv2.goodFeaturesToTrack(roi, 48, 0.02, 3)
            candidate = None
            if corners is not None:
                corners += np.array([x, y], dtype=np.float32)
                forward, st, _ = cv2.calcOpticalFlowPyrLK(self.gray, gray, corners, None)
                back, rev, _ = cv2.calcOpticalFlowPyrLK(gray, self.gray, forward, None)
                good = (st & rev).ravel().astype(bool) & (np.linalg.norm(corners-back, axis=2).ravel() < 1.5)
                if np.sum(good) >= 3:
                    shifts = (forward-corners)[good, 0]
                    candidate = np.median(shifts, axis=0)
                    if self.guarded and (np.linalg.norm(shifts-candidate, axis=1) < 3).mean() < .65:
                        candidate = None
            # A fallback using the entire patch also handles tiny boxes with few good corners.
            pad = min(160, max(36, rw, rh)) if self.guarded else min(128, max(20, rw//2, rh//2))
            x0, y0 = max(0, x-pad), max(0, y-pad)
            search = gray[y0:y+rh+pad, x0:x+rw+pad]
            if roi.std() > 2:
                score = cv2.matchTemplate(search, roi, cv2.TM_CCOEFF_NORMED)
                _, corr, _, pt = cv2.minMaxLoc(score)
                if corr >= (0.85 if candidate is not None else (0.73 if self.guarded else 0.56)):
                    candidate = (x0+pt[0]-x, y0+pt[1]-y)
            if candidate is not None and self.guarded:
                # Verify the proposed target itself. Flow on background corners
                # can remain plausible even after the foreground object leaves.
                nx, ny = x+round(candidate[0]), y+round(candidate[1])
                self.fast_motion = max(abs(candidate[0])/rw, abs(candidate[1])/rh) > .3
                if nx < 0 or ny < 0 or nx+rw > w or ny+rh > h:
                    candidate = None
                else:
                    proposal = gray[ny:ny+rh, nx:nx+rw]
                    corr = float(cv2.matchTemplate(proposal, roi, cv2.TM_CCOEFF_NORMED)[0, 0])
                    if corr < (.76 if self.fast_motion else .48):
                        candidate = None
            if candidate is None or np.max(np.abs(candidate)) > pad*2:
                self.uncertain += 1
                self.trusted = False
                if self.guarded:
                    return self.region  # do not train the tracker on an occluder
            else:
                x = int(np.clip(round(x+candidate[0]), 0, w-rw))
                y = int(np.clip(round(y+candidate[1]), 0, h-rh))
            self.region = (x, y, rw, rh)
        self.gray = gray
        return self.region


class RifeInterpolator:
    """Stream midpoint frames. Do not interpolate across hard cuts or duplicate frames."""

    def __init__(self):
        import onnxruntime as ort

        if not ready("rife"):
            raise ValueError("请先下载并校验 RIFE 4.9 模型")
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(6, os.cpu_count() or 1)
        self.session = ort.InferenceSession(str(ROOT / WEIGHTS["rife"][0]), options,
                                            providers=["CPUExecutionProvider"])
        self.inserted = self.cuts = self.still = 0

    @staticmethod
    def _tensor(frame):
        import cv2
        h, w = frame.shape[:2]
        padded = cv2.copyMakeBorder(frame, 0, (-h) % 32, 0, (-w) % 32, cv2.BORDER_REPLICATE)
        return np.ascontiguousarray(padded[:, :, ::-1].transpose(2, 0, 1)[None], np.float32) / 255

    def midpoint(self, a, b, cancelled):
        import cv2
        small_a, small_b = (cv2.resize(f, (96, 54), interpolation=cv2.INTER_AREA) for f in (a, b))
        diff = cv2.absdiff(small_a, small_b).mean(axis=2)
        if diff.max() < 1.5 and diff.mean() < .15:
            self.still += 1
            return a
        corr = cv2.matchTemplate(small_b, small_a, cv2.TM_CCOEFF_NORMED)[0, 0]
        if (diff > 45).mean() > .55 or diff.mean() > 62 or (diff.mean() > 15 and corr < .2):
            self.cuts += 1
            return a
        # Keep peak memory bounded for full HD frames. The overlapping context
        # supplies motion information at tile edges without changing the size.
        h, w = a.shape[:2]
        result = np.empty_like(a)
        for y in range(0, h, 640):
            for x in range(0, w, 640):
                if cancelled():
                    raise TaskCancelledError()
                left, top = max(0, x-64), max(0, y-64)
                bottom, right = min(h, y+640), min(w, x+640)
                inputs = [self._tensor(f[top:bottom+64, left:right+64]) for f in (a, b)]
                out = self.session.run(["output"], {
                    "img0": inputs[0], "img1": inputs[1], "timestep": np.array([.5], np.float32)
                })[0]
                rgb = out[0, :, y-top:bottom-top, x-left:right-left].transpose(1, 2, 0)
                if not np.isfinite(rgb).all():
                    raise ValueError("补帧模型输出异常，请检查输入视频")
                result[y:bottom, x:right] = np.clip(rgb[:, :, ::-1]*255 + .5, 0, 255)
        self.inserted += 1
        return result


class RestoreEngine:
    def __init__(self, req, w, h):
        import cv2
        self.req = req
        self.prev = None
        self.tracker = None
        self.frames = 0
        self.skipped = 0
        self.stop_reason = ""
        self.first_skip = None
        self.last_scene = None
        self.prev_region = None
        self.misses = 0
        if req.mode in WEIGHTS and not ready(req.mode):
            raise ValueError("请先下载并校验对应的本地修复模型")
        if req.mode == "x2":
            self.sr = cv2.dnn_superres.DnnSuperResImpl_create()
            self.sr.readModel(str(ROOT / WEIGHTS["x2"][0]))
            self.sr.setModel("fsrcnn", 2)
        if req.mode == "erase":
            import onnxruntime as ort
            options = ort.SessionOptions()
            options.intra_op_num_threads = min(6, os.cpu_count() or 1)
            self.session = ort.InferenceSession(str(ROOT / WEIGHTS["erase"][0]), options,
                                                providers=["CPUExecutionProvider"])
            x, y, bw, bh = req.box
            x, y = int(x*w), int(y*h)
            rw, rh = min(w-x, round(bw*w)), min(h-y, round(bh*h))
            if min(rw, rh) < 4:
                raise ValueError("选区过小，请框选至少 4 × 4 像素的区域")
            self.tracker = BoxTracker((x, y, rw, rh), guarded=True)

    def process(self, frame, cancelled):
        if self.req.mode == "erase":
            return self._guarded_erase(frame)
        if self.req.mode in ("night", "x2") and self.req.denoise > 0:
            frame = night_filter(frame, self.prev, self.req.denoise)
            self.prev = frame
        if self.req.mode == "x2":
            return upscale_tiles(self.sr, frame, cancelled)
        return frame

    def _guarded_erase(self, frame):
        import cv2
        self.frames += 1
        if not self.stop_reason:
            thumb = cv2.resize(frame, (64, 36), interpolation=cv2.INTER_AREA)
            if self.last_scene is not None:
                # Check tone, chroma and structure to catch cuts between shots
                # of similar average brightness without triggering on small edits.
                difference = cv2.absdiff(thumb, self.last_scene).mean(axis=2)
                match = cv2.matchTemplate(thumb, self.last_scene, cv2.TM_CCOEFF_NORMED)[0, 0]
                if ((difference > 42).mean() > .56 or difference.mean() > 58
                        or (difference.mean() > 17 and match < .18)):
                    self.stop_reason = "画面突变"
            self.last_scene = thumb
        if not self.stop_reason:
            region = self.tracker.step(frame) if self.req.follow else self.tracker.region
            if self.tracker.trusted:
                self.misses = 0
                if self.tracker.fast_motion:
                    self.prev = None
                return self._inpaint(frame, region)
            self.misses += 1
            if self.misses >= 3:
                self.stop_reason = "连续跟丢目标"

        # Keep the full original frame under uncertainty. A cut invalidates
        # the target identity for the remainder, even for a fixed box.
        self.prev = None
        if self.first_skip is None:
            self.first_skip = self.frames-1
        self.skipped += 1
        return frame

    def _inpaint(self, frame, region):
        import cv2
        x, y, w, h = region
        # Keep full-resolution source pixels outside the requested box untouched.
        margin = max(128, w, h)
        left, top = max(0, x-margin), max(0, y-margin)
        patch = frame[top:y+h+margin, left:x+w+margin]
        ox, oy = x-left, y-top
        mask = np.full((1, 1, *patch.shape[:2]), 255, np.uint8)
        mask[:, :, oy:oy+h, ox:ox+w] = 0
        image = np.ascontiguousarray(patch[:, :, ::-1].transpose(2, 0, 1)[None])
        generated = self.session.run(None, {"image": image, "mask": mask})[0]
        fill = np.ascontiguousarray(generated[0, :, oy:oy+h, ox:ox+w].transpose(1, 2, 0)[:, :, ::-1])
        # Blend against the previous repair in **frame coordinates**, not object
        # coordinates. Reject mismatched pixels to prevent trails on fast pans.
        if self.prev is not None:
            old = self.prev[y:y+h, x:x+w]
            delta = cv2.absdiff(old, fill).max(axis=2).astype(np.float32)
            alpha = 0.56 * np.clip(1 - delta/42, 0, 1)
            # Blend only where the last frame had already been repaired.
            px, py, _, _ = self.prev_region
            if x < px:
                alpha[:, :px-x] = 0
            elif x > px:
                alpha[:, max(0, w+px-x):] = 0
            if y < py:
                alpha[:py-y, :] = 0
            elif y > py:
                alpha[max(0, h+py-y):, :] = 0
            fill = cv2.blendLinear(old, fill, alpha, 1-alpha)
        result = frame.copy()
        result[y:y+h, x:x+w] = fill
        self.prev = result
        self.prev_region = region
        return result


def _process_video(asset, clip, req, output, progress, register, cancelled):
    w, h = asset.width, asset.height
    engine = RestoreEngine(req, w, h)
    scale = 2 if req.mode == "x2" else 1
    duration = min(10 if req.sample else float("inf"), clip.source_end-clip.source_start)
    fps = float(asset.fps or 30)
    if not 1 <= fps <= 240:
        raise ValueError("帧率超出支持范围，请先转换为恒定帧率")
    interpolator = RifeInterpolator() if req.mode == "rife" else None
    output_fps = fps * (2 if interpolator else 1)
    previous = None
    input_args = ["-ss", f"{clip.source_start:.6f}", "-t", f"{duration:.6f}", "-i", asset.source_path]
    base = [FFMPEG_BIN, "-nostdin", "-loglevel", "error"]
    decode = base + input_args + ["-an", "-vf", f"scale={w}:{h},fps={fps:.8f}",
                                  "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"]
    encode = base + ["-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w*scale}x{h*scale}",
                     "-framerate", f"{output_fps:.8f}", "-i", "pipe:0"] + input_args + [
        "-map", "0:v:0", "-map", "1:a:0?", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v", "libx264", "-crf", "16", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-n", str(output),
    ]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    frames = 0
    gains = None
    if req.mode == "deflicker":
        gains = _scan_flicker(base, input_args, fps, duration, flags, req, progress, register, cancelled)
    # Never pipe stderr unread: a decoder with many bad frames can fill the pipe and hang.
    with tempfile.TemporaryFile() as errors:
        procs = []
        try:
            dec = subprocess.Popen(decode, stdout=subprocess.PIPE, stderr=errors, creationflags=flags)
            procs.append(dec)
            register(dec)
            enc = subprocess.Popen(encode, stdin=subprocess.PIPE, stderr=errors, creationflags=flags)
            procs.append(enc)
            register(enc)
            while not cancelled():
                data = dec.stdout.read(h*w*3)
                if not data:
                    break
                if len(data) != h*w*3:
                    raise ValueError("视频帧不完整，已停止处理")
                frame = np.frombuffer(data, dtype=np.uint8).reshape(h, w, 3)
                if interpolator is not None:
                    if previous is not None:
                        mid = interpolator.midpoint(previous, frame, cancelled)
                        enc.stdin.write(mid.tobytes())
                    previous = frame
                if gains is not None:
                    if frames >= len(gains):
                        raise ValueError("去频闪扫描与输出帧数不一致，请重新选择区间")
                    out = FlickerScan.apply(frame, gains[frames])
                else:
                    out = engine.process(frame, cancelled)
                enc.stdin.write(out.tobytes())
                frames += 1
                if frames == 1 or frames % 5 == 0 or interpolator is not None:
                    start = 31 if gains is not None else 5
                    progress(start + (84-start)*min(1, frames/(fps*duration)), f"已处理 {frames} 帧")
            if cancelled():
                raise TaskCancelledError()
            if interpolator is not None and previous is not None:
                # N input frames produce N originals, N-1 middle samples and one
                # held final half-frame. Same running time and original audio.
                enc.stdin.write(previous.tobytes())
            enc.stdin.close()
            if dec.wait() or enc.wait() or not frames:
                raise BrokenPipeError()
        except BrokenPipeError as exc:
            errors.seek(0)
            raise ValueError("画面修复编解码失败 " + errors.read().decode("utf8", "replace")[-500:]) from exc
        finally:
            for proc in procs:
                if proc.poll() is None:
                    proc.kill()
                proc.wait()
                for stream in (proc.stdin, proc.stdout):
                    if stream:
                        try:
                            stream.close()
                        except OSError:
                            pass
    if gains is not None and frames != len(gains):
        raise ValueError("视频解码帧数变化，已中止去频闪")
    return {
        "uncertain_frames": engine.skipped,
        "first_skipped_time": None if engine.first_skip is None else round(engine.first_skip/fps, 3),
        "stop_reason": engine.stop_reason,
        "corrected_frames": int(np.any(gains != 1, axis=1).sum()) if gains is not None else 0,
        "total_frames": frames * (2 if interpolator else 1),
        "interpolated_frames": interpolator.inserted if interpolator else 0,
        "protected_cuts": interpolator.cuts if interpolator else 0,
        "still_pairs": interpolator.still if interpolator else 0,
    }


def render_visual_copy(pid, asset, clip, req, progress, register, cancelled):
    from services.media import generate_proxy_and_assets, probe_media
    from models import MediaAsset

    if clip.is_compound or asset.alpha_packed:
        raise ValueError("请先选中单个原始片段")
    image = asset.media_type == "image"
    if image and req.mode in ("deflicker", "rife"):
        raise ValueError("去频闪与补帧仅支持视频")
    if req.mode == "rife" and (asset.width*asset.height > 4096*2160//4 or asset.fps > 60.01):
        raise ValueError("本地 CPU 补帧支持 1080p、60 fps 及以下输入，请先生成较小的片段")
    if min(asset.width, asset.height) < 16 or (not image and clip.source_end <= clip.source_start):
        raise ValueError("素材尺寸或片段时长无效")
    if req.mode == "x2" and asset.width*asset.height > 4096*2160//4:
        raise ValueError("2× 超分仅支持 1080p 及以下输入，避免生成过大的视频或图片")
    folder = project_dir(pid) / "media"
    folder.mkdir(exist_ok=True, parents=True)
    uid = uuid.uuid4().hex[:12]
    stem = {"x2": "FSRCNN", "erase": "MIGAN", "night": "Night", "deflicker": "Deflicker", "rife": "RIFE49"}[req.mode]
    output = folder / f"{stem}_{uid}{'.png' if image else '.mp4'}"
    progress(3, "正在初始化本地修复引擎")
    try:
        stats = {"uncertain_frames": 0}
        if image:
            with Image.open(asset.source_path) as im:
                rgb = np.asarray(ImageOps.exif_transpose(im).convert("RGB"))
            engine = RestoreEngine(req, rgb.shape[1], rgb.shape[0])
            enhanced = engine.process(np.ascontiguousarray(rgb[:, :, ::-1]), cancelled)
            Image.fromarray(enhanced[:, :, ::-1]).save(output)
        else:
            stats = _process_video(asset, clip, req, output, progress, register, cancelled)
        if cancelled():
            raise TaskCancelledError()
        meta = probe_media(output)
        meta.update(device_type=asset.device_type, device_label=stem)
        new = MediaAsset(id="asset_"+uid, name=output.name, source_path=str(output.resolve()),
                         default_lut_id=clip.color.lut_id, **meta)
        progress(86, "正在准备本地预览")
        new = generate_proxy_and_assets(pid, new, proc_cb=register, cancel_check=cancelled)
        if cancelled():
            raise TaskCancelledError()
    except Exception:
        output.unlink(missing_ok=True)
        for key, suffixes in {"audio": ["_orig.wav", "_waveform.json"],
                              "thumbs": ["_thumb.jpg", "_strip.jpg", "_preview.jpg", "_preview.png"],
                              "proxies": ["_proxy.mp4"]}.items():
            for suffix in suffixes:
                (project_dir(pid)/key/f"asset_{uid}{suffix}").unlink(missing_ok=True)
        raise
    msg = "修复副本已保存到工程 media 目录，请在属性面板预览后应用"
    if stats["uncertain_frames"]:
        msg += f"。有 {stats['uncertain_frames']} 帧保留原画，请检查"
    if req.mode == "deflicker":
        msg += f"。已校正 {stats['corrected_frames']}/{stats['total_frames']} 帧"
    if req.mode == "rife":
        msg += f"。生成 {stats['interpolated_frames']} 个中间帧，保护 {stats['protected_cuts']} 处切镜"
    progress(100, msg)
    return {"asset": new.model_dump(), "source_id": asset.id, "clip_id": clip.id, "mode": req.mode,
            "source_start": clip.source_start, "source_end": clip.source_end,
            "sample": req.sample and not image and clip.source_end - clip.source_start > 10,
            **stats, "url": f"/api/projects/{pid}/files/media/{output.name}"}
