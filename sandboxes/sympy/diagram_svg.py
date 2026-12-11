"""Programmatic Physics, Mathematics & Physical Chemistry standalone SVG diagram emitter.

Accepts declarative geometry, plot, mechanics, optics, and circuit primitives and
produces sanitized, standalone SVG markup with an explicit viewBox and zero
<script>, event-handler, or external URL references.
"""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from typing import Any

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
NAMED_COLOR_RE = re.compile(r"^[a-zA-Z]{1,24}$")
EXTERNAL_URL_RE = re.compile(
    r"(?:https?://|ftp://|//|javascript:|vbscript:|data:|file:)", re.IGNORECASE
)
CSS_URL_RE = re.compile(r"url\s*\(", re.IGNORECASE)

DISALLOWED_TAGS = frozenset(
    {
        "script",
        "foreignobject",
        "iframe",
        "object",
        "embed",
        "image",
        "a",
        "audio",
        "video",
        "canvas",
        "meta",
        "link",
        "base",
    }
)

ALLOWED_SVG_TAGS = frozenset(
    {
        "svg",
        "title",
        "desc",
        "defs",
        "marker",
        "g",
        "line",
        "rect",
        "circle",
        "ellipse",
        "polygon",
        "polyline",
        "path",
        "text",
        "tspan",
    }
)


class SvgDiagramError(ValueError):
    """Raised when diagram specification or SVG output fails validation/security."""


def _svg_tag(name: str) -> str:
    return f"{{{SVG_NS}}}{name}"


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _num(val: Any, label: str) -> float:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise SvgDiagramError(f"{label} must be a finite int or float, got {type(val).__name__}")
    fval = float(val)
    if not math.isfinite(fval):
        raise SvgDiagramError(f"{label} must be finite, got {val!r}")
    return fval


def _fmt(val: float) -> str:
    if abs(val) < 1e-9:
        val = 0.0
    rounded = round(val, 4)
    if rounded.is_integer():
        return str(int(rounded))
    return f"{rounded:.4f}".rstrip("0").rstrip(".")


def _color(val: Any, default: str = "#111827") -> str:
    if val is None:
        return default
    if not isinstance(val, str):
        raise SvgDiagramError(f"Color must be a string, got {type(val).__name__}")
    cleaned = val.strip()
    if cleaned.lower() in {"none", "currentcolor", "transparent"}:
        return "currentColor" if cleaned.lower() == "currentcolor" else cleaned.lower()
    if HEX_COLOR_RE.match(cleaned) or NAMED_COLOR_RE.match(cleaned):
        return cleaned
    raise SvgDiagramError(f"Unsafe or unsupported SVG color value: {val!r}")


def _validate_safe_text(text: Any, label: str = "text") -> str:
    if text is None:
        return ""
    if not isinstance(text, str):
        raise SvgDiagramError(f"{label} must be a string")
    if EXTERNAL_URL_RE.search(text):
        raise SvgDiagramError(f"External/script URL reference disallowed in {label}")
    return text


def _parse_points(raw_points: Any, label: str = "points") -> list[tuple[float, float]]:
    if not isinstance(raw_points, Sequence) or isinstance(raw_points, (str, bytes)):
        raise SvgDiagramError(f"{label} must be a sequence of [x, y] pairs")
    if len(raw_points) < 2:
        raise SvgDiagramError(f"{label} requires at least 2 points")
    pts: list[tuple[float, float]] = []
    for idx, pt in enumerate(raw_points):
        if (
            not isinstance(pt, Sequence)
            or isinstance(pt, (str, bytes))
            or len(pt) != 2
        ):
            raise SvgDiagramError(f"{label}[{idx}] must be a 2-element [x, y] pair")
        pts.append((_num(pt[0], f"{label}[{idx}][0]"), _num(pt[1], f"{label}[{idx}][1]")))
    return pts


def _parse_viewbox(raw_vb: Any, width: float, height: float) -> str:
    if raw_vb is None:
        return f"0 0 {_fmt(width)} {_fmt(height)}"
    if isinstance(raw_vb, str):
        parts = raw_vb.strip().split()
        if len(parts) != 4:
            raise SvgDiagramError(f"viewBox must have 4 numeric fields, got {raw_vb!r}")
        try:
            nums = [float(p) for p in parts]
        except ValueError as exc:
            raise SvgDiagramError(f"viewBox contains non-numeric values: {raw_vb!r}") from exc
    elif isinstance(raw_vb, Sequence) and not isinstance(raw_vb, (str, bytes)) and len(raw_vb) == 4:
        nums = [_num(p, f"viewBox[{i}]") for i, p in enumerate(raw_vb)]
    else:
        raise SvgDiagramError(f"Invalid viewBox format: {raw_vb!r}")

    if not all(math.isfinite(n) for n in nums):
        raise SvgDiagramError("viewBox numbers must be finite")
    if nums[2] <= 0 or nums[3] <= 0:
        raise SvgDiagramError("viewBox width and height must be positive")
    return " ".join(_fmt(n) for n in nums)


def _add_label(
    parent: ET.Element,
    x: float,
    y: float,
    label: Any,
    *,
    font_size: float = 13,
    fill: str = "#111827",
    anchor: str = "middle",
) -> None:
    if label is None or label == "":
        return
    txt = _validate_safe_text(str(label), "label")
    el = ET.SubElement(
        parent,
        _svg_tag("text"),
        {
            "x": _fmt(x),
            "y": _fmt(y),
            "font-size": _fmt(font_size),
            "font-family": "sans-serif",
            "fill": _color(fill),
            "text-anchor": anchor if anchor in {"start", "middle", "end"} else "middle",
        },
    )
    el.text = txt


def _ensure_arrow_marker(defs: ET.Element, color: str = "#111827") -> str:
    safe_color = _color(color)
    marker_id = "jeelab-arrow-" + re.sub(r"[^a-zA-Z0-9_-]", "", safe_color)
    for existing in defs:
        if existing.attrib.get("id") == marker_id:
            return marker_id
    marker = ET.SubElement(
        defs,
        _svg_tag("marker"),
        {
            "id": marker_id,
            "viewBox": "0 0 10 10",
            "refX": "8",
            "refY": "5",
            "markerWidth": "6",
            "markerHeight": "6",
            "orient": "auto-start-reverse",
        },
    )
    ET.SubElement(
        marker,
        _svg_tag("path"),
        {"d": "M 0 1 L 10 5 L 0 9 z", "fill": safe_color},
    )
    return marker_id


def _reject_unsafe_primitive_fields(prim: Mapping[str, Any]) -> None:
    for key, val in prim.items():
        key_l = str(key).lower()
        if key_l.startswith("on") and key_l not in {"orient", "origin"}:
            raise SvgDiagramError(f"Disallowed event-like attribute in primitive: {key!r}")
        if key_l in {"href", "xlink:href", "script", "src", "style"}:
            raise SvgDiagramError(f"Disallowed unsafe attribute in primitive: {key!r}")
        if isinstance(val, str) and (EXTERNAL_URL_RE.search(val) or CSS_URL_RE.search(val)):
            raise SvgDiagramError(f"External or CSS url() reference disallowed in {key!r}")


def _render_primitive(root: ET.Element, defs: ET.Element, prim: Mapping[str, Any]) -> None:
    if not isinstance(prim, Mapping):
        raise SvgDiagramError("Each primitive must be a dict/mapping")
    _reject_unsafe_primitive_fields(prim)

    ptype = str(prim.get("type") or "").strip().lower()
    if not ptype or ptype in DISALLOWED_TAGS:
        raise SvgDiagramError(f"Unsupported or disallowed primitive type: {ptype!r}")

    stroke = _color(prim.get("stroke"), "#111827")
    fill = _color(prim.get("fill"), "none")
    stroke_width = _fmt(_num(prim.get("stroke_width", 2), "stroke_width"))

    if ptype == "line":
        attrs = {
            "x1": _fmt(_num(prim["x1"], "line.x1")),
            "y1": _fmt(_num(prim["y1"], "line.y1")),
            "x2": _fmt(_num(prim["x2"], "line.x2")),
            "y2": _fmt(_num(prim["y2"], "line.y2")),
            "stroke": stroke,
            "stroke-width": stroke_width,
        }
        if prim.get("dashed"):
            attrs["stroke-dasharray"] = "6 4"
        ET.SubElement(root, _svg_tag("line"), attrs)
        if prim.get("label"):
            mx = (_num(prim["x1"], "x1") + _num(prim["x2"], "x2")) / 2
            my = (_num(prim["y1"], "y1") + _num(prim["y2"], "y2")) / 2 - 8
            _add_label(root, mx, my, prim["label"], fill=stroke)
        return

    if ptype in {"arrow", "vector"}:
        x1 = _num(prim["x1"], f"{ptype}.x1")
        y1 = _num(prim["y1"], f"{ptype}.y1")
        x2 = _num(prim["x2"], f"{ptype}.x2")
        y2 = _num(prim["y2"], f"{ptype}.y2")
        marker_id = _ensure_arrow_marker(defs, stroke)
        attrs = {
            "x1": _fmt(x1),
            "y1": _fmt(y1),
            "x2": _fmt(x2),
            "y2": _fmt(y2),
            "stroke": stroke,
            "stroke-width": stroke_width,
            "marker-end": f"url(#{marker_id})",
        }
        if prim.get("dashed"):
            attrs["stroke-dasharray"] = "6 4"
        ET.SubElement(root, _svg_tag("line"), attrs)
        if prim.get("label"):
            dx = _num(prim.get("label_dx", 0), "label_dx")
            dy = _num(prim.get("label_dy", -10), "label_dy")
            _add_label(root, (x1 + x2) / 2 + dx, (y1 + y2) / 2 + dy, prim["label"], fill=stroke)
        return

    if ptype in {"rect", "mass"}:
        x = _num(prim["x"], f"{ptype}.x")
        y = _num(prim["y"], f"{ptype}.y")
        w = _num(prim["width"], f"{ptype}.width")
        h = _num(prim["height"], f"{ptype}.height")
        if w <= 0 or h <= 0:
            raise SvgDiagramError(f"{ptype} width and height must be positive")
        attrs = {
            "x": _fmt(x),
            "y": _fmt(y),
            "width": _fmt(w),
            "height": _fmt(h),
            "stroke": stroke,
            "fill": _color(prim.get("fill"), "#e5e7eb" if ptype == "mass" else "none"),
            "stroke-width": stroke_width,
        }
        if "rx" in prim:
            attrs["rx"] = _fmt(_num(prim["rx"], "rect.rx"))
        if "rotate" in prim:
            deg = _num(prim["rotate"], "rect.rotate")
            cx, cy = x + w / 2, y + h / 2
            attrs["transform"] = f"rotate({_fmt(deg)} {_fmt(cx)} {_fmt(cy)})"
        ET.SubElement(root, _svg_tag("rect"), attrs)
        if prim.get("label"):
            _add_label(root, x + w / 2, y + h / 2 + 5, prim["label"], fill=stroke)
        return

    if ptype in {"circle", "pulley"}:
        cx = _num(prim["cx"], f"{ptype}.cx")
        cy = _num(prim["cy"], f"{ptype}.cy")
        r = _num(prim["r"], f"{ptype}.r")
        if r <= 0:
            raise SvgDiagramError(f"{ptype} radius must be positive")
        default_fill = "#f3f4f6" if ptype == "pulley" else "none"
        ET.SubElement(
            root,
            _svg_tag("circle"),
            {
                "cx": _fmt(cx),
                "cy": _fmt(cy),
                "r": _fmt(r),
                "stroke": stroke,
                "fill": _color(prim.get("fill"), default_fill),
                "stroke-width": stroke_width,
            },
        )
        if ptype == "pulley":
            ET.SubElement(
                root,
                _svg_tag("circle"),
                {"cx": _fmt(cx), "cy": _fmt(cy), "r": "3", "fill": stroke},
            )
        if prim.get("label"):
            _add_label(root, cx, cy - r - 8, prim["label"], fill=stroke)
        return

    if ptype == "ellipse":
        cx = _num(prim["cx"], "ellipse.cx")
        cy = _num(prim["cy"], "ellipse.cy")
        rx = _num(prim["rx"], "ellipse.rx")
        ry = _num(prim["ry"], "ellipse.ry")
        if rx <= 0 or ry <= 0:
            raise SvgDiagramError("ellipse radii must be positive")
        ET.SubElement(
            root,
            _svg_tag("ellipse"),
            {
                "cx": _fmt(cx),
                "cy": _fmt(cy),
                "rx": _fmt(rx),
                "ry": _fmt(ry),
                "stroke": stroke,
                "fill": fill,
                "stroke-width": stroke_width,
            },
        )
        return

    if ptype in {"polygon", "polyline", "curve"}:
        pts = _parse_points(prim["points"], f"{ptype}.points")
        if ptype == "polygon" and len(pts) < 3:
            raise SvgDiagramError("polygon requires at least 3 points")
        pts_str = " ".join(f"{_fmt(x)},{_fmt(y)}" for x, y in pts)
        tag = "polygon" if ptype == "polygon" else "polyline"
        ET.SubElement(
            root,
            _svg_tag(tag),
            {
                "points": pts_str,
                "stroke": stroke,
                "fill": fill if ptype == "polygon" else "none",
                "stroke-width": stroke_width,
            },
        )
        return

    if ptype == "arc":
        cx = _num(prim["cx"], "arc.cx")
        cy = _num(prim["cy"], "arc.cy")
        r = _num(prim["r"], "arc.r")
        if r <= 0:
            raise SvgDiagramError("arc radius must be positive")
        start_deg = _num(prim["start_deg"], "arc.start_deg")
        end_deg = _num(prim["end_deg"], "arc.end_deg")
        a1 = math.radians(start_deg)
        a2 = math.radians(end_deg)
        sx, sy = cx + r * math.cos(a1), cy - r * math.sin(a1)
        ex, ey = cx + r * math.cos(a2), cy - r * math.sin(a2)
        large_arc = 1 if abs(end_deg - start_deg) > 180 else 0
        sweep = 0 if end_deg >= start_deg else 1
        d = f"M {_fmt(sx)} {_fmt(sy)} A {_fmt(r)} {_fmt(r)} 0 {large_arc} {sweep} {_fmt(ex)} {_fmt(ey)}"
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": d, "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
        )
        if prim.get("label"):
            mid_rad = math.radians((start_deg + end_deg) / 2)
            _add_label(
                root,
                cx + (r + 14) * math.cos(mid_rad),
                cy - (r + 14) * math.sin(mid_rad),
                prim["label"],
                fill=stroke,
            )
        return

    if ptype == "text":
        _add_label(
            root,
            _num(prim["x"], "text.x"),
            _num(prim["y"], "text.y"),
            prim.get("text", ""),
            font_size=_num(prim.get("font_size", 14), "text.font_size"),
            fill=_color(prim.get("fill"), "#111827"),
            anchor=str(prim.get("anchor", "middle")),
        )
        return

    if ptype == "axes":
        ox, oy = _parse_points([prim["origin"], prim["origin"]], "axes.origin")[0]
        x_min, x_max = _num(prim["x_range"][0], "x_range[0]"), _num(prim["x_range"][1], "x_range[1]")
        y_min, y_max = _num(prim["y_range"][0], "y_range[0]"), _num(prim["y_range"][1], "y_range[1]")
        sx = _num(prim.get("scale_x", 30), "axes.scale_x")
        sy = _num(prim.get("scale_y", 30), "axes.scale_y")
        if x_min >= x_max or y_min >= y_max or sx <= 0 or sy <= 0:
            raise SvgDiagramError("axes ranges and scales must be ordered and positive")
        marker_id = _ensure_arrow_marker(defs, stroke)
        ET.SubElement(
            root,
            _svg_tag("line"),
            {
                "x1": _fmt(ox + x_min * sx),
                "y1": _fmt(oy),
                "x2": _fmt(ox + x_max * sx),
                "y2": _fmt(oy),
                "stroke": stroke,
                "stroke-width": stroke_width,
                "marker-end": f"url(#{marker_id})",
            },
        )
        ET.SubElement(
            root,
            _svg_tag("line"),
            {
                "x1": _fmt(ox),
                "y1": _fmt(oy - y_min * sy),
                "x2": _fmt(ox),
                "y2": _fmt(oy - y_max * sy),
                "stroke": stroke,
                "stroke-width": stroke_width,
                "marker-end": f"url(#{marker_id})",
            },
        )
        if prim.get("x_label"):
            _add_label(root, ox + x_max * sx + 12, oy + 4, prim["x_label"], fill=stroke)
        if prim.get("y_label"):
            _add_label(root, ox + 12, oy - y_max * sy, prim["y_label"], fill=stroke)
        return

    if ptype in {"resistor", "spring", "capacitor", "inductor", "battery"}:
        _render_two_terminal(root, ptype, prim, stroke, stroke_width)
        return

    if ptype in {"lens", "mirror"}:
        _render_optic(root, ptype, prim, stroke, stroke_width)
        return

    raise SvgDiagramError(f"Unsupported SVG primitive type: {ptype!r}")


def _render_two_terminal(
    root: ET.Element,
    ptype: str,
    prim: Mapping[str, Any],
    stroke: str,
    stroke_width: str,
) -> None:
    x1 = _num(prim["x1"], f"{ptype}.x1")
    y1 = _num(prim["y1"], f"{ptype}.y1")
    x2 = _num(prim["x2"], f"{ptype}.x2")
    y2 = _num(prim["y2"], f"{ptype}.y2")
    dx, dy = x2 - x1, y2 - y1
    length = math.hypot(dx, dy)
    if length < 1e-3:
        raise SvgDiagramError(f"{ptype} endpoints must not coincide")
    ux, uy = dx / length, dy / length
    px, py = -uy, ux

    lead = length * 0.25
    body = length * 0.5

    if ptype in {"resistor", "spring"}:
        peaks = int(prim.get("coils", 6))
        amp = _num(prim.get("amplitude", 8), f"{ptype}.amplitude")
        if peaks < 2 or peaks > 24 or amp <= 0:
            raise SvgDiagramError(f"{ptype} coils must be 2..24 and amplitude > 0")
        points: list[tuple[float, float]] = [(x1, y1), (x1 + ux * lead, y1 + uy * lead)]
        step = body / peaks
        for i in range(peaks):
            dist = lead + (i + 0.5) * step
            sign = 1.0 if i % 2 == 0 else -1.0
            points.append((x1 + ux * dist + px * amp * sign, y1 + uy * dist + py * amp * sign))
        points.append((x1 + ux * (lead + body), y1 + uy * (lead + body)))
        points.append((x2, y2))
        d = "M " + " L ".join(f"{_fmt(x)} {_fmt(y)}" for x, y in points)
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": d, "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
        )
    elif ptype == "capacitor":
        gap = min(10.0, length * 0.12)
        plate_h = _num(prim.get("plate_size", 14), "capacitor.plate_size")
        mid1 = length / 2 - gap / 2
        mid2 = length / 2 + gap / 2
        for seg in (
            (x1, y1, x1 + ux * mid1, y1 + uy * mid1),
            (x1 + ux * mid2, y1 + uy * mid2, x2, y2),
            (
                x1 + ux * mid1 - px * plate_h,
                y1 + uy * mid1 - py * plate_h,
                x1 + ux * mid1 + px * plate_h,
                y1 + uy * mid1 + py * plate_h,
            ),
            (
                x1 + ux * mid2 - px * plate_h,
                y1 + uy * mid2 - py * plate_h,
                x1 + ux * mid2 + px * plate_h,
                y1 + uy * mid2 + py * plate_h,
            ),
        ):
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(seg[0]),
                    "y1": _fmt(seg[1]),
                    "x2": _fmt(seg[2]),
                    "y2": _fmt(seg[3]),
                    "stroke": stroke,
                    "stroke-width": stroke_width,
                },
            )
    elif ptype == "battery":
        gap = min(10.0, length * 0.12)
        long_h = _num(prim.get("plate_size", 16), "battery.plate_size")
        short_h = long_h * 0.55
        mid1 = length / 2 - gap / 2
        mid2 = length / 2 + gap / 2
        for seg, sw in (
            ((x1, y1, x1 + ux * mid1, y1 + uy * mid1), stroke_width),
            ((x1 + ux * mid2, y1 + uy * mid2, x2, y2), stroke_width),
            (
                (
                    x1 + ux * mid1 - px * long_h,
                    y1 + uy * mid1 - py * long_h,
                    x1 + ux * mid1 + px * long_h,
                    y1 + uy * mid1 + py * long_h,
                ),
                stroke_width,
            ),
            (
                (
                    x1 + ux * mid2 - px * short_h,
                    y1 + uy * mid2 - py * short_h,
                    x1 + ux * mid2 + px * short_h,
                    y1 + uy * mid2 + py * short_h,
                ),
                _fmt(float(stroke_width) + 1.5),
            ),
        ):
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(seg[0]),
                    "y1": _fmt(seg[1]),
                    "x2": _fmt(seg[2]),
                    "y2": _fmt(seg[3]),
                    "stroke": stroke,
                    "stroke-width": sw,
                },
            )
    elif ptype == "inductor":
        loops = int(prim.get("loops", 4))
        if loops < 2 or loops > 12:
            raise SvgDiagramError("inductor loops must be between 2 and 12")
        r = body / (2 * loops)
        d_parts = [f"M {_fmt(x1)} {_fmt(y1)}", f"L {_fmt(x1 + ux * lead)} {_fmt(y1 + uy * lead)}"]
        for i in range(loops):
            end_dist = lead + (i + 1) * 2 * r
            ex, ey = x1 + ux * end_dist, y1 + uy * end_dist
            d_parts.append(f"A {_fmt(r)} {_fmt(r)} 0 0 1 {_fmt(ex)} {_fmt(ey)}")
        d_parts.append(f"L {_fmt(x2)} {_fmt(y2)}")
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": " ".join(d_parts), "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
        )

    if prim.get("label"):
        _add_label(
            root,
            (x1 + x2) / 2 + px * 18,
            (y1 + y2) / 2 + py * 18,
            prim["label"],
            fill=stroke,
        )


def _render_optic(
    root: ET.Element,
    ptype: str,
    prim: Mapping[str, Any],
    stroke: str,
    stroke_width: str,
) -> None:
    cx = _num(prim["cx"], f"{ptype}.cx")
    cy = _num(prim["cy"], f"{ptype}.cy")
    h = _num(prim.get("height", 120), f"{ptype}.height")
    if h <= 0:
        raise SvgDiagramError(f"{ptype} height must be positive")
    kind = str(prim.get("kind", "convex" if ptype == "lens" else "concave")).lower()
    half_h = h / 2
    curve_dx = 14.0 if kind == "convex" else -14.0
    if ptype == "lens":
        d = (
            f"M {_fmt(cx)} {_fmt(cy - half_h)} "
            f"Q {_fmt(cx + curve_dx)} {_fmt(cy)} {_fmt(cx)} {_fmt(cy + half_h)} "
            f"Q {_fmt(cx - curve_dx)} {_fmt(cy)} {_fmt(cx)} {_fmt(cy - half_h)} Z"
        )
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": d, "stroke": stroke, "fill": "#e0f2fe", "stroke-width": stroke_width},
        )
    else:
        d = (
            f"M {_fmt(cx)} {_fmt(cy - half_h)} "
            f"Q {_fmt(cx - curve_dx)} {_fmt(cy)} {_fmt(cx)} {_fmt(cy + half_h)}"
        )
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": d, "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
        )
    if prim.get("label"):
        _add_label(root, cx, cy + half_h + 18, prim["label"], fill=stroke)


def validate_svg_security(svg_markup: str) -> None:
    """Assert standalone SVG has explicit valid viewBox and zero scripts or external URLs."""
    if not isinstance(svg_markup, str) or not svg_markup.strip():
        raise SvgDiagramError("SVG markup must be a non-empty string")
    lower = svg_markup.lower()
    if "<!doctype" in lower or "<!entity" in lower:
        raise SvgDiagramError("DOCTYPE and ENTITY declarations are forbidden in SVG")

    try:
        root = ET.fromstring(svg_markup)
    except ET.ParseError as exc:
        raise SvgDiagramError(f"Malformed SVG XML: {exc}") from exc

    if _local_name(root.tag) != "svg":
        raise SvgDiagramError(f"Root element must be <svg>, got <{root.tag}>")

    vb = root.attrib.get("viewBox")
    if not vb:
        raise SvgDiagramError("SVG root element must define an explicit viewBox")
    _parse_viewbox(vb, 1.0, 1.0)

    for elem in root.iter():
        lname = _local_name(elem.tag)
        if lname in DISALLOWED_TAGS or lname not in ALLOWED_SVG_TAGS:
            raise SvgDiagramError(f"Disallowed SVG tag <{lname}> detected")

        for attr_name, attr_val in elem.attrib.items():
            attr_l = _local_name(attr_name)
            if attr_l.startswith("on"):
                raise SvgDiagramError(f"Disallowed SVG event handler attribute: {attr_name!r}")
            if attr_l in {"href", "xlink:href", "src"}:
                if not attr_val.startswith("#"):
                    raise SvgDiagramError(f"External reference disallowed in {attr_name!r}")
            if EXTERNAL_URL_RE.search(attr_val):
                raise SvgDiagramError(
                    f"External URL or script URI disallowed in attribute {attr_name!r}"
                )
            if CSS_URL_RE.search(attr_val):
                # Only local fragment references like url(#jeelab-arrow-...) are allowed.
                inner = attr_val[attr_val.lower().find("url(") + 4 :].strip()
                if not inner.startswith("#") and not inner.startswith("'#") and not inner.startswith('"#') :
                    raise SvgDiagramError(
                        f"Non-local CSS url() reference disallowed in {attr_name!r}: {attr_val!r}"
                    )


def sanitize_svg(svg_markup: str) -> str:
    """Parse SVG markup, strip unsafe elements/attributes, enforce viewBox, and re-serialize."""
    if not isinstance(svg_markup, str) or not svg_markup.strip():
        raise SvgDiagramError("SVG markup must be a non-empty string")
    lower = svg_markup.lower()
    if "<!doctype" in lower or "<!entity" in lower:
        raise SvgDiagramError("DOCTYPE and ENTITY declarations are forbidden in SVG")
    try:
        root = ET.fromstring(svg_markup)
    except ET.ParseError as exc:
        raise SvgDiagramError(f"Malformed SVG XML: {exc}") from exc

    if _local_name(root.tag) != "svg":
        raise SvgDiagramError(f"Root element must be <svg>, got <{root.tag}>")

    if not root.attrib.get("viewBox"):
        w_raw = root.attrib.get("width")
        h_raw = root.attrib.get("height")
        if w_raw is not None and h_raw is not None:
            try:
                w = float(str(w_raw).rstrip("px"))
                h = float(str(h_raw).rstrip("px"))
                root.set("viewBox", _parse_viewbox(None, w, h))
            except ValueError as exc:
                raise SvgDiagramError("SVG missing valid viewBox") from exc
        else:
            raise SvgDiagramError("SVG missing explicit viewBox")

    def _clean_element(elem: ET.Element) -> None:
        kept_children: list[ET.Element] = []
        for child in list(elem):
            cname = _local_name(child.tag)
            if cname in DISALLOWED_TAGS or cname not in ALLOWED_SVG_TAGS:
                continue
            _clean_element(child)
            kept_children.append(child)
        elem[:] = kept_children

        for attr_name in list(elem.attrib.keys()):
            attr_l = _local_name(attr_name)
            attr_val = elem.attrib[attr_name]
            if attr_l.startswith("on") or attr_l == "style" and EXTERNAL_URL_RE.search(attr_val):
                del elem.attrib[attr_name]
            elif attr_l in {"href", "src"} and not attr_val.startswith("#"):
                del elem.attrib[attr_name]
            elif EXTERNAL_URL_RE.search(attr_val):
                del elem.attrib[attr_name]
            elif CSS_URL_RE.search(attr_val):
                inner = attr_val[attr_val.lower().find("url(") + 4 :].strip()
                if not inner.startswith(("#", "'#", '"#')):
                    del elem.attrib[attr_name]

    _clean_element(root)
    cleaned_svg = ET.tostring(root, encoding="unicode")
    validate_svg_security(cleaned_svg)
    return cleaned_svg


def emit_svg(spec: Mapping[str, Any]) -> str:
    """Emit sanitized, standalone SVG markup from declarative geometry/plot/circuit primitives."""
    if not isinstance(spec, Mapping):
        raise SvgDiagramError(f"Diagram spec must be a mapping, got {type(spec).__name__}")
    _reject_unsafe_primitive_fields(spec)

    width = _num(spec.get("width", 500), "width")
    height = _num(spec.get("height", 360), "height")
    if width <= 0 or height <= 0:
        raise SvgDiagramError("Diagram width and height must be positive")

    viewbox = _parse_viewbox(spec.get("viewBox"), width, height)

    primitives = spec.get("primitives", [])
    if not isinstance(primitives, Sequence) or isinstance(primitives, (str, bytes)):
        raise SvgDiagramError("'primitives' must be a sequence of primitive dicts")

    root = ET.Element(
        _svg_tag("svg"),
        {
            "viewBox": viewbox,
            "width": _fmt(width),
            "height": _fmt(height),
            "role": "img",
        },
    )

    if spec.get("title"):
        title_el = ET.SubElement(root, _svg_tag("title"))
        title_el.text = _validate_safe_text(str(spec["title"]), "title")

    defs = ET.SubElement(root, _svg_tag("defs"))

    if spec.get("background"):
        bg_color = _color(spec["background"], "#ffffff")
        vb_nums = [float(x) for x in viewbox.split()]
        ET.SubElement(
            root,
            _svg_tag("rect"),
            {
                "x": _fmt(vb_nums[0]),
                "y": _fmt(vb_nums[1]),
                "width": _fmt(vb_nums[2]),
                "height": _fmt(vb_nums[3]),
                "fill": bg_color,
            },
        )

    for prim in primitives:
        _render_primitive(root, defs, prim)

    if len(defs) == 0:
        root.remove(defs)

    svg_str = ET.tostring(root, encoding="unicode")
    validate_svg_security(svg_str)
    return svg_str
