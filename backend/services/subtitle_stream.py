"""One sparse lossless alpha-video input for all caption tracks and animations."""
from collections import defaultdict
from fractions import Fraction
from functools import lru_cache
import math
from pathlib import Path
from typing import Callable, Optional

import av
from PIL import Image

from models import SubtitleStyle
from services.overlay_renderer import _load_pil_font, layout_subtitle


def _visible(text: str) -> str:
    return "".join(text.split())


def karaoke_steps(text: str, words: list, start: float, end: float):
    """Emit (time, cumulative non-space characters). Never restore stale ASR text."""
    visible = _visible(text)
    if words and _visible("".join(w["word"] for w in words)) == visible:
        count = 0
        for word in words:
            count += len(_visible(word["word"]))
            yield max(start, word["start"]), count
    else:
        for idx in range(len(visible)):
            yield start + (end - start) * idx / len(visible), idx + 1


def write_subtitle_stream(
    path: Path,
    mapped: list[dict],
    style: SubtitleStyle,
    track_styles: dict,
    width: int,
    height: int,
    fps: float,
    range_start: float,
    range_end: float,
    cancel_check: Optional[Callable[[], bool]] = None,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Optional[tuple[int, int]]:
    """Render only changed frames, using the output frame clock and an even crop.

    FFmpeg's overlay holds each frame until the next timestamp. An explicit empty
    frame at zero and at cue ends prevents early starts and stale frames in gaps.
    PTS remain absolute because the main graph trims the requested range later.
    """
    def tick(t: float) -> int:
        return math.ceil(t * fps - 1e-7)

    def check_cancel():
        if cancel_check and cancel_check():
            raise RuntimeError("字幕渲染已取消")

    first, last = tick(range_start), tick(range_end)
    load_font = lru_cache(maxsize=32)(_load_pil_font)
    events = defaultdict(dict)
    cards = {}
    for idx, sub in enumerate(mapped):
        check_cancel()
        start, end = sub["start"], sub["end"]
        begin, stop = max(tick(start), first), min(tick(end), last)
        if stop <= begin:
            continue
        text = sub.get("primary_text", sub["text"])
        card = layout_subtitle(
            text, sub.get("secondary_text", ""), style, width, height,
            sub.get("track_index", 0), track_styles, sub.get("style_override"), load_font,
        )
        cards[idx] = card
        events[begin][idx] = (0, 1.0)
        if card.animation == "karaoke":
            for when, count in karaoke_steps(text, sub.get("words") or [], start, end):
                frame = max(begin, tick(when))
                if frame < stop:
                    events[frame][idx] = (count, 1.0)
        elif card.animation == "pop":
            ramp = min(0.18, (end - start) * 0.35)
            for frame in range(begin, min(stop, tick(start + ramp) + 1)):
                scale = 0.86 + 0.14 * min(1.0, max(0.0, (frame / fps - start) / ramp))
                events[frame][idx] = (0, scale)
        events[stop][idx] = None
    if not cards:
        return None

    # Crop to the union of the cards so even a 4K film typically needs only a
    # small strip of transparent video. Keep origins chroma-aligned for 4:2:0.
    left = max(0, (width - max(c.width for c in cards.values())) // 4 * 2)
    top = min(c.y for c in cards.values()) // 2 * 2
    bottom = min(height, (max(c.y + c.height for c in cards.values()) + 1) // 2 * 2)
    size = width - 2 * left, bottom - top
    active = {}
    events.setdefault(0, {})
    with av.open(str(path), "w", format="mov") as mux:
        rate = Fraction(fps).limit_denominator(1001)
        stream = mux.add_stream("qtrle", rate=rate)
        stream.width, stream.height = size
        stream.pix_fmt = "argb"
        clock = 1 / rate
        stream.codec_context.time_base = clock
        for step, frame_no in enumerate(sorted(events)):
            check_cancel()
            if progress_cb and step % 25 == 0:
                progress_cb(13 + step / len(events) * 14, f"正在合成字幕动画 {step + 1}/{len(events)}")
            for idx, state in events[frame_no].items():
                if state is None:
                    active.pop(idx, None)
                    continue
                count, scale = state
                card = cards[idx]
                img = card.paint(count)
                if scale < 1:
                    img = img.resize((round(img.width * scale), round(img.height * scale)), Image.Resampling.LANCZOS)
                active[idx] = (img, card.y + (card.height - img.height) // 2 - top)
            layer = Image.new("RGBA", size)
            for idx in sorted(active):
                img, y = active[idx]
                layer.alpha_composite(img, ((size[0] - img.width) // 2, y))
            frame = av.VideoFrame(size[0], size[1], "rgba")
            plane = frame.planes[0]
            plane.update(layer.tobytes("raw", "RGBA", plane.line_size))
            frame.pts, frame.time_base = frame_no, clock
            mux.mux(stream.encode(frame))
        mux.mux(stream.encode(None))
    return left, top
