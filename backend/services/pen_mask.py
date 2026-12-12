"""Rasterize normalized, closed cubic paths in output canvas coordinates."""
import math
from fractions import Fraction

import av
import cv2
import numpy as np


def validate_pen(mask):
    if len(mask.points) < 3:
        raise ValueError("钢笔蒙版需要至少 3 个锚点，请补全路径或关闭蒙版")
    if any(k.points and len(k.points) != len(mask.points) for k in mask.keyframes):
        raise ValueError("钢笔蒙版各关键帧的锚点数量需要一致")


def _values(nodes):
    return np.asarray([[p.x, p.y, p.dx, p.dy] for p in nodes], dtype=np.float64)


def _evaluate(keys, t):
    for i, (end, right, feather) in enumerate(keys):
        if t <= end:
            if not i:
                return right, feather
            start, left, blur = keys[i-1]
            f = (t-start)/max(1e-6, end-start)
            return left+(right-left)*f, blur+(feather-blur)*f
    return keys[-1][1:]


def raster_pen(points, w, h, feather, invert):
    start = points[:, :2]
    end = np.roll(start, -1, axis=0)
    c1 = start + points[:, 2:]
    c2 = end - np.roll(points[:, 2:], -1, axis=0)
    t = np.arange(40)[None, :, None] / 40
    path = ((1-t)**3*start[:, None, :] + 3*(1-t)**2*t*c1[:, None, :] +
            3*(1-t)*t*t*c2[:, None, :] + t**3*end[:, None, :])
    xy = np.rint(path.reshape((-1, 2))*[w*16, h*16]).astype(np.int32)
    img = np.zeros((h, w), dtype=np.uint8)
    cv2.fillPoly(img, [xy], 255, lineType=cv2.LINE_AA, shift=4)
    sigma = feather * min(w, h) * 0.15
    if sigma > 0.1:
        # Large radii cost dramatically less at a lower working resolution.
        factor = max(1, int(sigma/3))
        if factor > 1:
            img = cv2.resize(img, (max(1, w//factor), max(1, h//factor)), interpolation=cv2.INTER_AREA)
        img = cv2.GaussianBlur(img, (0, 0), sigma/factor, borderType=cv2.BORDER_CONSTANT)
        if factor > 1:
            img = cv2.resize(img, (w, h))
    return 255-img if invert else img


def write_pen(path, mask, width, height, fps, duration, cancel=None):
    validate_pen(mask)
    keys = sorted([(k.time, _values(k.points or mask.points), k.feather)
                   for k in mask.keyframes], key=lambda item: item[0])
    if not keys:
        keys = [(0, _values(mask.points), mask.feather)]
    count = 1 if len(keys) <= 1 else max(1, math.ceil(min(duration, keys[-1][0]) * fps) + 1)
    # One frame for static paths. FFmpeg repeats it through the end of the shot.
    with av.open(str(path), "w", format="nut") as container:
        stream = container.add_stream("ffv1", rate=fps)
        stream.width, stream.height, stream.pix_fmt = width, height, "gray"
        for index in range(count):
            if cancel and cancel():
                raise RuntimeError("任务已取消")
            points, blur = _evaluate(keys, index / fps)
            pixels = raster_pen(points, width, height, blur, mask.invert)
            frame = av.VideoFrame.from_ndarray(pixels, format="gray")
            frame.pts, frame.time_base = index, Fraction(1, fps)
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
