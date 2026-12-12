"""Translate transform curves into balanced FFmpeg expressions in clip or sequence time."""

import math
from dataclasses import dataclass

DEFAULT_BEZIER = (.3, .1, .7, .9)


def _cubic(p, a, b):
    return 3 * p * (1-p) ** 2 * a + 3 * (1-p) * p ** 2 * b + p ** 3


def _ease(x, mode, controls=None):
    if x <= 0 or x >= 1:
        return min(1., max(0., x))
    if mode == "hold":
        return 0.
    if mode == "linear":
        return x
    if mode == "ease_in":
        return x*x
    if mode == "ease_out":
        return 1 - (1-x)**2
    if mode == "bezier":
        x1,y1,x2,y2 = controls or DEFAULT_BEZIER
        low,high = 0.,1.
        for _ in range(24):
            p = (low+high)*.5
            if _cubic(p,x1,x2) < x:
                low = p
            else:
                high = p
        return _cubic((low+high)*.5,y1,y2)
    return 2*x*x if x < .5 else 1 - 2*(1-x)**2


def _value(x):
    return f"{x:.9f}".rstrip("0").rstrip(".") or "0"


def _piecewise(segments, var):
    # Binary search avoids FFmpeg's expression depth limit on long tracking shots.
    def branch(start, end):
        if end == start + 1:
            return segments[start][1]
        mid = (start + end)//2
        # Rational frame timestamps (e.g. 4/24) can fall just below their
        # nine-decimal representation. A hold must switch on the keyframe.
        boundary = _value(segments[mid][0] - 1e-9)
        return (f"if(lt({var},{boundary}),"
                f"{branch(start,mid)},{branch(mid,end)})")
    return branch(0,len(segments))


def _linear(t, a, t_next, b, var):
    if abs(b-a) < 1e-8 or t_next-t < 1e-8:
        return _value(a)
    return f"({_value(a)}+({_value((b-a)/(t_next-t))})*({var}-{_value(t)}))"


def linear_expr(points, var="t"):
    # Use the last edit at a duplicated time, matching a normal keyframe replacement.
    pts = sorted(dict(points).items())
    if not pts:
        return "0"
    if len(pts)==1 or all(y==pts[0][1] for _,y in pts):
        return _value(pts[0][1])
    parts = [(at,_linear(at,a,bt,b,var)) for (at,a),(bt,b) in zip(pts,pts[1:])]
    parts.append((pts[-1][0],_value(pts[-1][1])))
    return f"if(lt({var},{_value(pts[0][0])}),{_value(pts[0][1])},{_piecewise(parts,var)})"


def motion_expr(keys, getter, time_offset=0., var="t"):
    """Standard easing is exact. Sample custom control curves in parameter space."""
    pairs = sorted({float(k.time)+time_offset:k for k in keys}.items())
    if not pairs:
        return "0"
    first = _value(getter(pairs[0][1]))
    if len(pairs)==1 or all(_value(getter(k))==first for _,k in pairs):
        return first
    parts = []
    for (start,k),(end,nxt) in zip(pairs,pairs[1:]):
        a,b = getter(k),getter(nxt)
        mode = k.easing or "ease_in_out"
        if mode=="hold" or abs(a-b) < 1e-8 or end-start<1e-8:
            parts.append((start,_value(a)))
        elif mode=="linear":
            parts.append((start,_linear(start,a,end,b,var)))
        elif mode=="bezier":
            x1,y1,x2,y2 = k.bezier or DEFAULT_BEZIER
            # Adaptive subdivision handles flat tangents and very steep curves.
            def append(u0,t0,v0,u1,t1,v1,depth=0):
                u = (u0+u1)*.5
                t = start+(end-start)*_cubic(u,x1,x2)
                v = a+(b-a)*_cubic(u,y1,y2)
                err = abs(v-(v0+(v1-v0)*(t-t0)/max(t1-t0,1e-12)))
                if depth < 2 or (depth<7 and err>abs(b-a)*.0004):
                    append(u0,t0,v0,u,t,v,depth+1)
                    append(u,t,v,u1,t1,v1,depth+1)
                else:
                    parts.append((t0,_linear(t0,v0,t1,v1,var)))
            append(0.,start,a,1.,end,b)
        else:
            u=f"(({var}-{_value(start)})/{_value(end-start)})"
            if mode=="ease_in":
                shape=f"pow({u},2)"
            elif mode=="ease_out":
                shape=f"1-pow(1-{u},2)"
            else:
                shape=f"if(lt({u},0.5),2*pow({u},2),1-2*pow(1-{u},2))"
            parts.append((start,f"({_value(a)}+({_value(b-a)})*({shape}))"))
    parts.append((pairs[-1][0],_value(getter(pairs[-1][1]))))
    return f"if(lt({var},{_value(pairs[0][0])}),{first},{_piecewise(parts,var)})"


@dataclass(frozen=True)
class Motion:
    scale: str
    pos_x: str
    pos_y: str
    rotation: str
    opacity: str


def clip_motion(clip, duration, time_offset=0.):
    """Compose the keyframed pose and the preview's cubic slide/zoom animation."""
    keys = clip.keyframes
    anim = clip.animation
    phases = []
    if anim and duration > .05:
        phases = [
            (anim.in_type, anim.in_duration, f"(t-{_value(time_offset)})", 1),
            (anim.out_type, anim.out_duration, f"({_value(time_offset + duration)}-t)", -1),
        ]
    if not keys and not any(kind.startswith(("slide_", "zoom_")) for kind, *_ in phases):
        return None

    def expr(getter, var="t"):
        if not keys:
            return _value(getter(clip.transform))
        return motion_expr(keys, getter, time_offset, var)

    scale = expr(lambda k: max(.2, min(4., k.scale)))
    x, y = expr(lambda k: k.pos_x), expr(lambda k: k.pos_y)
    for kind, length, remaining, sign in phases:
        if not kind.startswith(("slide_", "zoom_")):
            continue
        span = max(.08, min(length, duration * .48))
        weight = f"pow(1-clip({remaining}/{_value(span)},0,1),3)"
        if kind.startswith("zoom_"):
            scale = f"({scale})*(1-0.18*{weight})"
        else:
            # Position is in half-canvas units. Slide travel is 65% of the canvas.
            delta = 1.3 * sign * (1 if kind in ("slide_left", "slide_up") else -1)
            if kind in ("slide_left", "slide_right"):
                x = f"({x})+({delta})*{weight}"
            else:
                y = f"({y})+({delta})*{weight}"
    return Motion(scale, x, y, expr(lambda k: math.radians(k.rotation)),
                  expr(lambda k: max(0., min(1., k.opacity)), "T"))
