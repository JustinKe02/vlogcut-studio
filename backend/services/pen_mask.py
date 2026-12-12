"""Raster masks in output canvas coordinates, shared by the main and overlay tracks."""
import math
from fractions import Fraction
from functools import lru_cache

import av
import cv2
import numpy as np


def validate_pen(mask):
    if len(mask.points) < 3:
        raise ValueError("钢笔蒙版需要至少 3 个锚点，请补全路径或关闭蒙版")
    if any(k.points and len(k.points) != len(mask.points) for k in mask.keyframes):
        raise ValueError("钢笔蒙版各关键帧的锚点数量需要一致")


@lru_cache(maxsize=16)
def text_glyph(text, family, bold):
    """Tightly cropped coverage. Preview and export use the very same glyphs."""
    from PIL import Image, ImageDraw
    from services.overlay_renderer import _load_pil_font

    text = text.replace("\r", "").strip()
    if not text or len(text.splitlines()) > 3:
        raise ValueError("文字蒙版需要 1 至 3 行可见文字，请补充内容或关闭蒙版")
    draw = ImageDraw.Draw(Image.new("L", (1, 1)))

    def measure(size):
        style = dict(font=_load_pil_font(family, size, bold), spacing=round(size * .12), align="center")
        x, y, right, bottom = draw.multiline_textbbox((0, 0), text, **style)
        return style, x, y, max(1, math.ceil(right - x)), max(1, math.ceil(bottom - y))

    _, _, _, w, h = measure(128)
    style, x, y, w, h = measure(max(12, int(128 * min(3072 / w, 1536 / h))))
    if w * h > 8192 * 2048:
        raise ValueError("文字蒙版超出绘制范围，请缩短文字")
    img = Image.new("L", (w, h))
    ImageDraw.Draw(img).multiline_text((-x, -y), text, fill=255, **style)
    bounds = img.getbbox()
    if not bounds:
        raise ValueError("无法绘制文字蒙版，请检查文字和字体")
    return np.asarray(img.crop(bounds))


def preview_text(mask):
    pixels = text_glyph(mask.text, mask.text_font, mask.text_bold)
    rgba = np.full((*pixels.shape, 4), 255, dtype=np.uint8)
    rgba[:, :, 3] = pixels
    ok, data = cv2.imencode(".png", rgba, [cv2.IMWRITE_PNG_COMPRESSION, 3])
    if not ok:
        raise ValueError("文字蒙版预览生成失败")
    return data.tobytes(), pixels.shape[1], pixels.shape[0]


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
    return _finish(img, feather, invert)


def raster_text(glyph, placement, w, h, feather, invert):
    x, y, size, angle = placement
    gh, gw = glyph.shape
    scale = size * min(w / gw, h / gh)
    # A low-pass resize keeps small titles legible when the source is a 3K glyph.
    if scale < .65:
        glyph = cv2.resize(glyph, (max(1, round(gw * scale * 1.5)), max(1, round(gh * scale * 1.5))),
                           interpolation=cv2.INTER_AREA)
        gh, gw = glyph.shape
        scale = size * min(w / gw, h / gh)
    matrix = cv2.getRotationMatrix2D(((gw-1)/2, (gh-1)/2), float(angle), float(scale))
    matrix[:, 2] += (w*x - gw/2, h*y - gh/2)
    pixels = cv2.warpAffine(glyph, matrix, (w, h), flags=cv2.INTER_LINEAR)
    return _finish(pixels, feather, invert)


def _finish(img, feather, invert):
    h, w = img.shape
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
    if mask.type == "text":
        glyph = text_glyph(mask.text, mask.text_font, mask.text_bold)
        def geometry(k):
            return np.asarray([k.center_x, k.center_y, k.size, k.angle])
    else:
        validate_pen(mask)
        def geometry(k):
            return _values(k.points or mask.points)
    keys = sorted([(k.time, geometry(k), k.feather) for k in mask.keyframes], key=lambda item: item[0])
    if not keys:
        keys = [(0, geometry(mask), mask.feather)]
    fps = Fraction(fps).limit_denominator(1001)
    count = 1 if len(keys) <= 1 else max(1, math.ceil(min(duration, keys[-1][0]) * fps) + 1)
    # One frame for static paths. FFmpeg repeats it through the end of the shot.
    with av.open(str(path), "w", format="nut") as container:
        stream = container.add_stream("ffv1", rate=fps)
        stream.width, stream.height, stream.pix_fmt = width, height, "gray"
        for index in range(count):
            if cancel and cancel():
                raise RuntimeError("任务已取消")
            points, blur = _evaluate(keys, index / fps)
            if mask.type == "text":
                pixels = raster_text(glyph, points, width, height, blur, mask.invert)
            else:
                pixels = raster_pen(points, width, height, blur, mask.invert)
            frame = av.VideoFrame.from_ndarray(pixels, format="gray")
            frame.pts, frame.time_base = index, 1 / fps
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
