"""Compose timeline effects after video tracks and before captions / stickers."""
from models import EffectClip, EffectRegion

LOCAL_EFFECTS = ("mosaic", "region_blur", "spotlight")


def _blur(short, radius):
    # Some Windows gblur builds crash on tiny chroma planes. Use a bounded
    # two-pass box filter for small crops, including at the frame edges.
    if short < 8:
        return f"pixelize=w={short}:h={short}"
    if short < 64:
        radius = min(max(1, round(radius)), short // 2 - 1)
        chroma = min(radius // 2, short // 4 - 1)
        return f"boxblur=lr={radius}:lp=2:cr={chroma}:cp=2"
    return f"gblur=sigma={max(.5, radius):.3f}"


def _region(effect, width, height, pwl):
    region = effect.region or EffectRegion()

    def axis(attr, size, fraction):
        # Align the crop and the overlay to the same 4:2:0 chroma samples.
        span = max(2, min(size, 2 * round(size * fraction / 2)))
        values = [(effect.timeline_start + key.time, getattr(key, attr)) for key in region.keyframes]
        pos = pwl(values) if values else f"{getattr(region, attr):.6f}"
        offset = f"2*floor(clip(({pos})*{size}-{span // 2},0,{size - span})/2+.5)"
        return span, offset

    return axis("pos_x", width, region.width), axis("pos_y", height, region.height)


def _sepia(strength):
    matrix = ((.393, .769, .189), (.349, .686, .168), (.272, .534, .131))
    values = [f"{row}{column}={float(row == column)*(1-strength)+strength*value:.6f}"
              for row, line in zip("rgb", matrix) for column, value in zip("rgb", line)]
    return "colorchannelmixer=" + ":".join(values)


def build_effect(filters, source, effect: EffectClip, index, width, height, pix_fmt, ov_fmt, pwl):
    name = effect.effect_type
    start = max(0., effect.timeline_start)
    end = start + effect.duration
    active = f"enable='gte(t,{start:.6f})*lt(t,{end:.6f})'"
    strength = effect.intensity
    short = min(width, height)
    out = f"[v_ef_{index}]"
    rgb = "gbrp10le" if "10" in pix_fmt else "gbrp"

    if name == "cinema_bars":
        bar = max(1, round(height * .13 * strength))
        filters.append(f"{source}drawbox=x=0:y=0:w=iw:h={bar}:color=black:t=fill:{active},"
                       f"drawbox=x=0:y=ih-{bar}:w=iw:h={bar}:color=black:t=fill:{active}{out}")
        return out
    if name == "mono":
        filters.append(f"{source}hue=s={1-strength:.5f}:{active}{out}")
        return out
    if name == "blur":
        filters.append(f"{source}{_blur(short, strength*short*.022)}:{active}{out}")
        return out

    base, branch, result = f"[efb_{index}]", f"[efc_{index}]", f"[eff_{index}]"
    filters.append(f"{source}split=2{base}{branch}")
    if name in LOCAL_EFFECTS:
        (w, x), (h, y) = _region(effect, width, height, pwl)
        crop = f"crop={w}:{h}:x='{x}':y='{y}'"
        if name == "spotlight":
            dark = f"[efd_{index}]"
            # Both branches must retain the unmodified video outside this effect's interval.
            filters.append(f"{base}drawbox=w=iw:h=ih:color=black@{strength:.4f}:t=fill:{active}{dark}")
            base = dark
        if name == "mosaic":
            block = max(2, round(short * (.008 + .054*strength)))
            crop += f",pixelize=w={min(w, block)}:h={min(h, block)}:m=avg"
        elif name == "region_blur":
            crop += "," + _blur(min(w, h), strength*short*.032)
        filters.append(f"{branch}{crop}{result}")
        filters.append(f"{base}{result}overlay=x='{x}':y='{y}':{active}:eof_action=pass{ov_fmt}{out}")
        return out

    if name == "quad":
        left, right, row_a, row_b = [f"[efq{index}_{n}]" for n in range(4)]
        filters.append(f"{branch}scale={width//2}:{height//2},format={rgb},split=2{left}{right}")
        filters.append(f"{left}{right}hstack,split=2{row_a}{row_b}")
        filters.append(f"{row_a}{row_b}vstack,format={pix_fmt},setsar=1{result}")
    elif name == "glow":
        sharp, soft, bloom = [f"[efg{index}_{n}]" for n in range(3)]
        filters.append(f"{branch}format={rgb},split=2{sharp}{soft}")
        filters.append(f"{soft}{_blur(short,short*.018)}{bloom}")
        filters.append(f"{sharp}{bloom}blend=all_mode=screen:all_opacity={strength:.5f},format={pix_fmt}{result}")
    elif name == "sepia":
        filters.append(f"{branch}format={rgb},{_sepia(strength)},format={pix_fmt}{result}")
    elif name == "shake":
        x, y = max(1, round(width*.014*strength)), max(1, round(height*.014*strength))
        filters.append(f"{branch}scale={width+2*x}:{height+2*y},"
                       f"crop={width}:{height}:'{x}-{x}*sin(t*28)':'{y}-{y}*cos(t*23)',setsar=1{result}")
    elif name == "film_grain":
        filters.append(f"{branch}noise=alls={max(6, round(strength*35))}:allf=t+u{result}")
    elif name == "rgb_split":
        shift = max(1, round(strength*short*.014))
        filters.append(f"{branch}format={rgb},rgbashift=rh={shift}:bh=-{shift},format={pix_fmt}{result}")
    elif name == "flash":
        br = round(.15 + strength*.35, 3)
        filters.append(f"{branch}eq=brightness='{br}*abs(sin(t*12))':eval=frame,format={pix_fmt}{result}")
    elif name == "retro_vignette":
        angle = round(.4 + strength*.8, 2)
        filters.append(f"{branch}vignette=angle={angle},colorbalance=rs=0.06:bs=-0.06,format={pix_fmt}{result}")
    else:
        raise ValueError(f"无法渲染特效 {name}")
    filters.append(f"{base}{result}overlay=x=0:y=0:{active}:eof_action=pass{ov_fmt}{out}")
    return out
