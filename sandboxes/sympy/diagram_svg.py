"""Programmatic Physics, Mathematics & Physical Chemistry standalone SVG diagram emitter.

Accepts declarative geometry, plot, mechanics, optics, and circuit primitives and
produces sanitized, standalone SVG markup with an explicit viewBox and zero
<script>, event-handler, or external URL references.
"""

from __future__ import annotations

import ast
import math
import re
import xml.etree.ElementTree as ET
from collections.abc import Callable, Mapping, Sequence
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


class DiagramValidationError(SvgDiagramError):
    """Raised when a primitive is missing required fields or fails schema validation."""

    def __init__(
        self,
        message: str,
        *,
        ptype: str | None = None,
        missing_keys: Sequence[str] = (),
    ) -> None:
        super().__init__(message)
        self.ptype = ptype
        self.missing_keys = tuple(missing_keys)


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


_LATEX_TEXT_REPLACEMENTS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\\varepsilon_\{?0\}?(?![a-zA-Z0-9])"), "ε₀"),
    (re.compile(r"\\epsilon_\{?0\}?(?![a-zA-Z0-9])"), "ε₀"),
    (re.compile(r"\\mu_\{?0\}?(?![a-zA-Z0-9])"), "μ₀"),
    (re.compile(r"\\varepsilon(?![a-zA-Z])"), "ε"),
    (re.compile(r"\\epsilon(?![a-zA-Z])"), "ε"),
    (re.compile(r"\\omega(?![a-zA-Z])"), "ω"),
    (re.compile(r"\\Omega(?![a-zA-Z])"), "Ω"),
    (re.compile(r"\\theta(?![a-zA-Z])"), "θ"),
    (re.compile(r"\\Theta(?![a-zA-Z])"), "Θ"),
    (re.compile(r"\\mu(?![a-zA-Z])"), "μ"),
    (re.compile(r"\\rho(?![a-zA-Z])"), "ρ"),
    (re.compile(r"\\alpha(?![a-zA-Z])"), "α"),
    (re.compile(r"\\beta(?![a-zA-Z])"), "β"),
    (re.compile(r"\\gamma(?![a-zA-Z])"), "γ"),
    (re.compile(r"\\Gamma(?![a-zA-Z])"), "Γ"),
    (re.compile(r"\\lambda(?![a-zA-Z])"), "λ"),
    (re.compile(r"\\Lambda(?![a-zA-Z])"), "Λ"),
    (re.compile(r"\\Delta(?![a-zA-Z])"), "Δ"),
    (re.compile(r"\\delta(?![a-zA-Z])"), "δ"),
    (re.compile(r"\\pi(?![a-zA-Z])"), "π"),
    (re.compile(r"\\sigma(?![a-zA-Z])"), "σ"),
    (re.compile(r"\\phi(?![a-zA-Z])"), "φ"),
    (re.compile(r"\\Phi(?![a-zA-Z])"), "Φ"),
    (re.compile(r"\\tau(?![a-zA-Z])"), "τ"),
    (re.compile(r"\\eta(?![a-zA-Z])"), "η"),
    (re.compile(r"\\cdot(?![a-zA-Z])"), "·"),
    (re.compile(r"\\times(?![a-zA-Z])"), "×"),
    (re.compile(r"\^\{?\\circ\}?"), "°"),
    (re.compile(r"\\degree(?![a-zA-Z])"), "°"),
    (re.compile(r"\^\{-1\}|\^-1\b"), "⁻¹"),
    (re.compile(r"\^\{2\}|\^2\b"), "²"),
    (re.compile(r"\^\{3\}|\^3\b"), "³"),
    (re.compile(r"\^\{1\}|\^1\b"), "¹"),
    (re.compile(r"\^\{0\}|\^0\b"), "⁰"),
    (re.compile(r"_\{0\}|_0\b"), "₀"),
    (re.compile(r"_\{1\}|_1\b"), "₁"),
    (re.compile(r"_\{2\}|_2\b"), "₂"),
    (re.compile(r"_\{3\}|_3\b"), "₃"),
)

_REQUIRED_FIELDS_BY_TYPE: dict[str, tuple[str, ...]] = {
    "line": ("x1", "y1", "x2", "y2"),
    "arrow": ("x1", "y1", "x2", "y2"),
    "vector": ("x1", "y1", "x2", "y2"),
    "rect": ("x", "y", "width", "height"),
    "mass": ("x", "y", "width", "height"),
    "circle": ("cx", "cy", "r"),
    "pulley": ("cx", "cy", "r"),
    "ellipse": ("cx", "cy", "rx", "ry"),
    "polygon": ("points",),
    "polyline": ("points",),
    "curve": ("points",),
    "arc": ("cx", "cy", "r", "start_deg", "end_deg"),
    "angle_arc": ("vertex", "p1", "p2"),
    "parabola": ("start", "apex"),
    "text": ("x", "y"),
    "axes": ("origin", "x_range", "y_range"),
    "resistor": ("x1", "y1", "x2", "y2"),
    "spring": ("x1", "y1", "x2", "y2"),
    "capacitor": ("x1", "y1", "x2", "y2"),
    "inductor": ("x1", "y1", "x2", "y2"),
    "battery": ("x1", "y1", "x2", "y2"),
    "lens": ("cx", "cy"),
    "mirror": ("cx", "cy"),
    "plot_2d": ("x_range", "y_range", "curves"),
}


def sanitize_svg_label(label: Any) -> str:
    """Convert common inline LaTeX tokens into clean Unicode for standalone SVG text."""
    if label is None:
        return ""
    txt = _validate_safe_text(str(label), "label")
    txt = txt.replace("$", "")
    txt = txt.replace("\\,", " ").replace("\\;", " ").replace("\\:", " ").replace("\\!", "")
    for pattern, repl in _LATEX_TEXT_REPLACEMENTS:
        txt = pattern.sub(repl, txt)
    # Collapse leftover single-character braces around simple converted tokens if needed
    txt = re.sub(r"\\(?:text|mathrm)\{([^{}]*)\}", r"\1", txt)
    return txt


def _validate_required_fields(ptype: str, prim: Mapping[str, Any]) -> None:
    required = _REQUIRED_FIELDS_BY_TYPE.get(ptype)
    if required is None:
        return
    missing = []
    for key in required:
        if ptype == "arc" and key == "start_deg":
            has_val = (prim.get("start_deg") is not None) or (prim.get("start_angle") is not None)
        elif ptype == "arc" and key == "end_deg":
            has_val = (prim.get("end_deg") is not None) or (prim.get("end_angle") is not None)
        else:
            has_val = key in prim and prim[key] is not None
        if not has_val:
            missing.append(key)
    if ptype == "text" and prim.get("text") is None and prim.get("label") is None:
        missing.append("text")
    if missing:
        raise DiagramValidationError(
            f"Primitive '{ptype}' missing required field(s): {', '.join(missing)}",
            ptype=ptype,
            missing_keys=missing,
        )


def _validate_safe_text(text: Any, label: str = "text") -> str:
    if text is None:
        return ""
    if not isinstance(text, str):
        raise SvgDiagramError(f"{label} must be a string")
    if EXTERNAL_URL_RE.search(text):
        raise SvgDiagramError(f"External/script URL reference disallowed in {label}")
    return text


def _parse_point(raw_pt: Any, label: str = "point") -> tuple[float, float]:
    if (
        not isinstance(raw_pt, Sequence)
        or isinstance(raw_pt, (str, bytes))
        or len(raw_pt) != 2
    ):
        raise SvgDiagramError(f"{label} must be a 2-element [x, y] pair")
    return (_num(raw_pt[0], f"{label}[0]"), _num(raw_pt[1], f"{label}[1]"))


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


class _BBoxTracker:
    """Tracks the union axis-aligned bounding box of emitted geometry and text."""

    def __init__(self) -> None:
        self.min_x = math.inf
        self.min_y = math.inf
        self.max_x = -math.inf
        self.max_y = -math.inf

    def add_point(self, x: float, y: float, pad: float = 0.0) -> None:
        self.min_x = min(self.min_x, x - pad)
        self.min_y = min(self.min_y, y - pad)
        self.max_x = max(self.max_x, x + pad)
        self.max_y = max(self.max_y, y + pad)

    def add_box(self, x0: float, y0: float, x1: float, y1: float, pad: float = 0.0) -> None:
        lo_x, hi_x = min(x0, x1) - pad, max(x0, x1) + pad
        lo_y, hi_y = min(y0, y1) - pad, max(y0, y1) + pad
        self.min_x = min(self.min_x, lo_x)
        self.min_y = min(self.min_y, lo_y)
        self.max_x = max(self.max_x, hi_x)
        self.max_y = max(self.max_y, hi_y)

    def add_arc(
        self,
        cx: float,
        cy: float,
        r: float,
        start_rad_svg: float,
        delta_rad_svg: float,
    ) -> None:
        """Record exact bounds of a circular arc from start_rad_svg over delta_rad_svg (in SVG coords)."""
        self.add_point(cx + r * math.cos(start_rad_svg), cy + r * math.sin(start_rad_svg), pad=1.0)
        end_rad = start_rad_svg + delta_rad_svg
        self.add_point(cx + r * math.cos(end_rad), cy + r * math.sin(end_rad), pad=1.0)
        lo = min(start_rad_svg, end_rad)
        hi = max(start_rad_svg, end_rad)
        two_pi = 2.0 * math.pi
        for card in (0.0, math.pi / 2.0, math.pi, 1.5 * math.pi):
            k_start = math.floor((lo - card) / two_pi)
            for k in (k_start, k_start + 1):
                cand = card + k * two_pi
                if lo - 1e-6 <= cand <= hi + 1e-6:
                    self.add_point(cx + r * math.cos(cand), cy + r * math.sin(cand), pad=1.0)

    def bounds(self) -> tuple[float, float, float, float] | None:
        if not math.isfinite(self.min_x):
            return None
        return (self.min_x, self.min_y, self.max_x, self.max_y)


_SCRIPT_TOKEN_RE = re.compile(
    r"(_|\^)(?:\{([^{}]+)\}|([A-Za-z0-9α-ωΑ-ΩΔθμρωαβγλπΩε]+))"
)


def _tokenize_sub_super(txt: str) -> list[tuple[str, str]]:
    """Split sanitized SVG label text into plain/sub/sup segments without leaving literal _ or ^."""
    segments: list[tuple[str, str]] = []
    pos = 0
    for m in _SCRIPT_TOKEN_RE.finditer(txt):
        if m.start() > pos:
            segments.append(("plain", txt[pos : m.start()]))
        kind = "sub" if m.group(1) == "_" else "sup"
        payload = m.group(2) if m.group(2) is not None else (m.group(3) or "")
        if payload:
            segments.append((kind, payload))
        pos = m.end()
    if pos < len(txt):
        segments.append(("plain", txt[pos:]))
    if not segments:
        return [("plain", txt)]
    return segments


def _add_label(
    parent: ET.Element,
    x: float,
    y: float,
    label: Any,
    *,
    font_size: float = 13,
    fill: str = "#111827",
    anchor: str = "middle",
    bbox: _BBoxTracker | None = None,
    font_weight: str | None = None,
    rotate_deg: float | None = None,
) -> tuple[float, float, float, float] | None:
    if label is None or label == "":
        return None
    txt = sanitize_svg_label(label)
    if txt == "":
        return None
    valid_anchor = anchor if anchor in {"start", "middle", "end"} else "middle"
    attrs = {
        "x": _fmt(x),
        "y": _fmt(y),
        "font-size": _fmt(font_size),
        "font-family": "sans-serif",
        "fill": _color(fill),
        "text-anchor": valid_anchor,
    }
    if font_weight:
        attrs["font-weight"] = font_weight
    if rotate_deg is not None:
        attrs["transform"] = f"rotate({_fmt(rotate_deg)} {_fmt(x)} {_fmt(y)})"
    el = ET.SubElement(parent, _svg_tag("text"), attrs)

    segments = _tokenize_sub_super(txt)
    has_sub = any(kind == "sub" for kind, _ in segments)
    has_sup = any(kind == "sup" for kind, _ in segments)

    if len(segments) == 1 and segments[0][0] == "plain":
        el.text = segments[0][1]
        vis_chars = float(len(segments[0][1]))
    else:
        vis_chars = 0.0
        current_dy = 0.0
        wrote_el_text = False
        for idx, (kind, seg_txt) in enumerate(segments):
            vis_chars += len(seg_txt) * (0.78 if kind in {"sub", "sup"} else 1.0)
            if idx == 0 and kind == "plain" and not wrote_el_text:
                el.text = seg_txt
                wrote_el_text = True
                continue
            target_dy = 3.0 if kind == "sub" else (-4.0 if kind == "sup" else 0.0)
            delta_dy = target_dy - current_dy
            ts_attrs: dict[str, str] = {}
            if abs(delta_dy) > 1e-6:
                ts_attrs["dy"] = _fmt(delta_dy)
            if kind in {"sub", "sup"}:
                ts_attrs["font-size"] = "75%"
            ts = ET.SubElement(el, _svg_tag("tspan"), ts_attrs)
            ts.text = seg_txt
            current_dy = target_dy

    est_w = max(font_size * 0.8, vis_chars * font_size * 0.62)
    if valid_anchor == "start":
        dx0, dx1 = -2.0, est_w + 2.0
    elif valid_anchor == "end":
        dx0, dx1 = -est_w - 2.0, 2.0
    else:
        dx0, dx1 = -est_w / 2.0 - 2.0, est_w / 2.0 + 2.0
    dy0 = -font_size * 0.95 - (4.0 if has_sup else 0.0)
    dy1 = font_size * 0.35 + (4.0 if has_sub else 0.0)

    if rotate_deg is not None:
        rad = math.radians(rotate_deg)
        ca, sa = math.cos(rad), math.sin(rad)
        xs_r: list[float] = []
        ys_r: list[float] = []
        for rx, ry in ((dx0, dy0), (dx1, dy0), (dx1, dy1), (dx0, dy1)):
            px_r = x + rx * ca - ry * sa
            py_r = y + rx * sa + ry * ca
            xs_r.append(px_r)
            ys_r.append(py_r)
        rect_box = (min(xs_r), min(ys_r), max(xs_r), max(ys_r))
    else:
        rect_box = (x + dx0, y + dy0, x + dx1, y + dy1)

    if bbox is not None:
        bbox.add_box(*rect_box)
    return rect_box


def _estimate_label_box(
    x: float,
    y: float,
    label: Any,
    *,
    font_size: float = 12.0,
    anchor: str = "middle",
) -> tuple[float, float, float, float]:
    txt = sanitize_svg_label(label)
    segments = _tokenize_sub_super(txt) if txt else []
    has_sub = any(kind == "sub" for kind, _ in segments)
    has_sup = any(kind == "sup" for kind, _ in segments)
    vis_chars = (
        sum(len(seg_txt) * (0.78 if kind in {"sub", "sup"} else 1.0) for kind, seg_txt in segments)
        if segments
        else float(len(txt))
    )
    est_w = max(font_size * 0.8, vis_chars * font_size * 0.62)
    if anchor == "start":
        dx0, dx1 = -2.0, est_w + 2.0
    elif anchor == "end":
        dx0, dx1 = -est_w - 2.0, 2.0
    else:
        dx0, dx1 = -est_w / 2.0 - 2.0, est_w / 2.0 + 2.0
    dy0 = -font_size * 0.95 - (4.0 if has_sup else 0.0)
    dy1 = font_size * 0.35 + (4.0 if has_sub else 0.0)
    return (x + dx0, y + dy0, x + dx1, y + dy1)


def _point_to_segment_distance(
    px: float,
    py: float,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
) -> float:
    dx, dy = x1 - x0, y1 - y0
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-12:
        return math.hypot(px - x0, py - y0)
    t = max(0.0, min(1.0, ((px - x0) * dx + (py - y0) * dy) / len_sq))
    return math.hypot(px - (x0 + t * dx), py - (y0 + t * dy))


def _rect_to_segment_distance(
    rx0: float,
    ry0: float,
    rx1: float,
    ry1: float,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
) -> float:
    if _clip_segment_to_rect(x0, y0, x1, y1, rx0, rx1, ry0, ry1) is not None:
        return 0.0
    d_ep0 = math.hypot(max(rx0 - x0, 0.0, x0 - rx1), max(ry0 - y0, 0.0, y0 - ry1))
    d_ep1 = math.hypot(max(rx0 - x1, 0.0, x1 - rx1), max(ry0 - y1, 0.0, y1 - ry1))
    best = min(d_ep0, d_ep1)
    for cx, cy in ((rx0, ry0), (rx1, ry0), (rx1, ry1), (rx0, ry1)):
        best = min(best, _point_to_segment_distance(cx, cy, x0, y0, x1, y1))
    return best


def _boxes_overlap(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
    margin: float = 2.0,
) -> bool:
    return not (
        a[2] + margin <= b[0]
        or b[2] + margin <= a[0]
        or a[3] + margin <= b[1]
        or b[3] + margin <= a[1]
    )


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
        if key_l.startswith("on") and key_l not in {"orient", "origin", "opacity"}:
            raise SvgDiagramError(f"Disallowed event-like attribute in primitive: {key!r}")
        if key_l in {"href", "xlink:href", "script", "src", "style"}:
            raise SvgDiagramError(f"Disallowed unsafe attribute in primitive: {key!r}")
        if isinstance(val, str) and (EXTERNAL_URL_RE.search(val) or CSS_URL_RE.search(val)):
            raise SvgDiagramError(f"External or CSS url() reference disallowed in {key!r}")
        if isinstance(val, Mapping):
            _reject_unsafe_primitive_fields(val)
        elif isinstance(val, Sequence) and not isinstance(val, (str, bytes)):
            for item in val:
                if isinstance(item, Mapping):
                    _reject_unsafe_primitive_fields(item)
                elif isinstance(item, str) and (
                    EXTERNAL_URL_RE.search(item) or CSS_URL_RE.search(item)
                ):
                    raise SvgDiagramError(
                        f"External or CSS url() reference disallowed in {key!r}"
                    )


def _render_primitive(
    root: ET.Element,
    defs: ET.Element,
    prim: Mapping[str, Any],
    *,
    canvas_width: float = 500.0,
    canvas_height: float = 360.0,
    bbox: _BBoxTracker | None = None,
) -> None:
    if not isinstance(prim, Mapping):
        raise SvgDiagramError("Each primitive must be a dict/mapping")
    _reject_unsafe_primitive_fields(prim)

    ptype = str(prim.get("type") or "").strip().lower()
    if not ptype or ptype in DISALLOWED_TAGS:
        raise SvgDiagramError(f"Unsupported or disallowed primitive type: {ptype!r}")
    _validate_required_fields(ptype, prim)

    stroke = _color(prim.get("stroke"), "#111827")
    fill = _color(prim.get("fill"), "none")
    stroke_width = _fmt(_num(prim.get("stroke_width", 2), "stroke_width"))

    if ptype == "line":
        x1 = _num(prim["x1"], "line.x1")
        y1 = _num(prim["y1"], "line.y1")
        x2 = _num(prim["x2"], "line.x2")
        y2 = _num(prim["y2"], "line.y2")
        attrs = {
            "x1": _fmt(x1),
            "y1": _fmt(y1),
            "x2": _fmt(x2),
            "y2": _fmt(y2),
            "stroke": stroke,
            "stroke-width": stroke_width,
        }
        if prim.get("dashed"):
            attrs["stroke-dasharray"] = "6 4"
        ET.SubElement(root, _svg_tag("line"), attrs)
        if bbox is not None:
            bbox.add_box(x1, y1, x2, y2, pad=2.0)
        if prim.get("label"):
            mx = (x1 + x2) / 2
            my = (y1 + y2) / 2 - 8
            _add_label(root, mx, my, prim["label"], fill=stroke, bbox=bbox)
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
        if bbox is not None:
            bbox.add_point(x1, y1, pad=2.0)
            bbox.add_point(x2, y2, pad=6.0)
        if prim.get("label"):
            dx = _num(prim.get("label_dx", 0), "label_dx")
            dy = _num(prim.get("label_dy", -10), "label_dy")
            _add_label(root, (x1 + x2) / 2 + dx, (y1 + y2) / 2 + dy, prim["label"], fill=stroke, bbox=bbox)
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
        if bbox is not None:
            corners = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
            if "rotate" in prim:
                rad = math.radians(_num(prim["rotate"], "rect.rotate"))
                rcx, rcy = x + w / 2, y + h / 2
                ca, sa = math.cos(rad), math.sin(rad)
                for px_c, py_c in corners:
                    dx_c, dy_c = px_c - rcx, py_c - rcy
                    bbox.add_point(rcx + dx_c * ca - dy_c * sa, rcy + dx_c * sa + dy_c * ca, pad=2.0)
            else:
                bbox.add_box(x, y, x + w, y + h, pad=2.0)
        if prim.get("label"):
            _add_label(root, x + w / 2, y + h / 2 + 5, prim["label"], fill=stroke, bbox=bbox)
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
        if bbox is not None:
            bbox.add_box(cx - r, cy - r, cx + r, cy + r, pad=2.0)
        if prim.get("label"):
            _add_label(root, cx, cy - r - 8, prim["label"], fill=stroke, bbox=bbox)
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
        if bbox is not None:
            bbox.add_box(cx - rx, cy - ry, cx + rx, cy + ry, pad=2.0)
        return

    if ptype in {"polygon", "polyline", "curve"}:
        pts = _parse_points(prim["points"], f"{ptype}.points")
        if ptype == "polygon" and len(pts) < 3:
            raise SvgDiagramError("polygon requires at least 3 points")
        if bbox is not None:
            for px_pt, py_pt in pts:
                bbox.add_point(px_pt, py_pt, pad=2.0)

        use_smooth = ptype in {"polyline", "curve"} and bool(prim.get("smooth", False))
        corner_r = _num(prim.get("corner_radius", 0.0), f"{ptype}.corner_radius") if prim.get("corner_radius") is not None else 0.0
        if corner_r < 0:
            raise DiagramValidationError(f"{ptype}.corner_radius must be non-negative", ptype=ptype)

        if use_smooth and len(pts) >= 2:
            d_smooth = _catmull_rom_svg_path(pts)
            attrs = {
                "d": d_smooth,
                "stroke": stroke,
                "fill": "none",
                "stroke-width": stroke_width,
            }
            if prim.get("dashed"):
                attrs["stroke-dasharray"] = "6 4"
            ET.SubElement(root, _svg_tag("path"), attrs)
            return

        if corner_r > 0 and len(pts) >= 3:
            d_fillet = _rounded_corners_svg_path(pts, corner_r, closed=(ptype == "polygon"))
            attrs = {
                "d": d_fillet,
                "stroke": stroke,
                "fill": fill if ptype == "polygon" else "none",
                "stroke-width": stroke_width,
            }
            if prim.get("dashed"):
                attrs["stroke-dasharray"] = "6 4"
            ET.SubElement(root, _svg_tag("path"), attrs)
            return

        pts_str = " ".join(f"{_fmt(x)},{_fmt(y)}" for x, y in pts)
        tag = "polygon" if ptype == "polygon" else "polyline"
        attrs = {
            "points": pts_str,
            "stroke": stroke,
            "fill": fill if ptype == "polygon" else "none",
            "stroke-width": stroke_width,
        }
        if prim.get("dashed"):
            attrs["stroke-dasharray"] = "6 4"
        ET.SubElement(root, _svg_tag(tag), attrs)
        return

    if ptype == "arc":
        cx = _num(prim["cx"], "arc.cx")
        cy = _num(prim["cy"], "arc.cy")
        r = _num(prim["r"], "arc.r")
        if r <= 0:
            raise SvgDiagramError("arc radius must be positive")
        raw_start = prim["start_deg"] if prim.get("start_deg") is not None else prim["start_angle"]
        raw_end = prim["end_deg"] if prim.get("end_deg") is not None else prim["end_angle"]
        start_deg = _num(raw_start, "arc.start_deg")
        end_deg = _num(raw_end, "arc.end_deg")
        a1 = math.radians(start_deg)
        a2 = math.radians(end_deg)
        sx, sy = cx + r * math.cos(a1), cy - r * math.sin(a1)
        ex, ey = cx + r * math.cos(a2), cy - r * math.sin(a2)
        delta_raw = end_deg - start_deg
        if delta_raw < -180.0:
            # Wrap across 0 deg in standard CCW math convention (e.g., 330 -> 30 => +60 deg CCW)
            math_delta = delta_raw % 360.0
            sweep = 0
        elif delta_raw >= 0.0:
            math_delta = delta_raw
            sweep = 0
        else:
            # Short clockwise span in (-180, 0), e.g. 180 -> 150
            math_delta = delta_raw
            sweep = 1
        large_arc = 1 if abs(math_delta) > 180.0 else 0
        d = f"M {_fmt(sx)} {_fmt(sy)} A {_fmt(r)} {_fmt(r)} 0 {large_arc} {sweep} {_fmt(ex)} {_fmt(ey)}"
        ET.SubElement(
            root,
            _svg_tag("path"),
            {"d": d, "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
        )
        if bbox is not None:
            bbox.add_arc(cx, cy, r, -a1, -math.radians(math_delta))
        if prim.get("label"):
            mid_rad = math.radians(start_deg + math_delta / 2.0)
            _add_label(
                root,
                cx + (r + 16.0) * math.cos(mid_rad),
                cy - (r + 16.0) * math.sin(mid_rad),
                prim["label"],
                fill=stroke,
                bbox=bbox,
            )
        return

    if ptype == "angle_arc":
        vx, vy = _parse_point(prim["vertex"], "angle_arc.vertex")
        x1, y1 = _parse_point(prim["p1"], "angle_arc.p1")
        x2, y2 = _parse_point(prim["p2"], "angle_arc.p2")
        d1x, d1y = x1 - vx, y1 - vy
        d2x, d2y = x2 - vx, y2 - vy
        l1 = math.hypot(d1x, d1y)
        l2 = math.hypot(d2x, d2y)
        if l1 < 1e-6 or l2 < 1e-6:
            raise DiagramValidationError(
                "angle_arc requires p1 and p2 to be distinct from vertex",
                ptype="angle_arc",
            )
        u1x, u1y = d1x / l1, d1y / l1
        u2x, u2y = d2x / l2, d2y / l2

        if prim.get("radius") is not None:
            r = _num(prim["radius"], "angle_arc.radius")
            if r <= 0:
                raise DiagramValidationError("angle_arc.radius must be positive", ptype="angle_arc")
        else:
            r = max(min(12.0, 0.45 * min(l1, l2)), min(32.0, 0.35 * min(l1, l2)))

        dot = max(-1.0, min(1.0, u1x * u2x + u1y * u2y))
        theta = math.acos(dot)
        cross = u1x * u2y - u1y * u2x
        reflex = bool(prim.get("reflex", False))

        if theta >= 1e-4:
            sx, sy = vx + r * u1x, vy + r * u1y
            ex, ey = vx + r * u2x, vy + r * u2y
            # In SVG (+x right, +y down): cross > 0 turns CW (sweep=1); cross < 0 turns CCW (sweep=0)
            interior_sweep = 1 if cross > 0.0 else 0
            if reflex:
                large_arc = 1
                sweep = 1 - interior_sweep
                swept_span = 2.0 * math.pi - theta
            else:
                large_arc = 0
                sweep = interior_sweep
                swept_span = theta
            d = f"M {_fmt(sx)} {_fmt(sy)} A {_fmt(r)} {_fmt(r)} 0 {large_arc} {sweep} {_fmt(ex)} {_fmt(ey)}"
            ET.SubElement(
                root,
                _svg_tag("path"),
                {"d": d, "stroke": stroke, "fill": "none", "stroke-width": stroke_width},
            )
            if bbox is not None:
                start_svg = math.atan2(u1y, u1x)
                delta_svg = swept_span if sweep == 1 else -swept_span
                bbox.add_arc(vx, vy, r, start_svg, delta_svg)

        if prim.get("label"):
            bx, by = u1x + u2x, u1y + u2y
            blen = math.hypot(bx, by)
            if blen > 1e-6:
                bux, buy = bx / blen, by / blen
            else:
                # Opposite collinear rays: perpendicular on the swept side (CCW sweep=0 uses (u1y, -u1x))
                bux, buy = (u1y, -u1x) if cross <= 0.0 else (-u1y, u1x)
            if reflex:
                bux, buy = -bux, -buy
            label_r = r + 16.0
            _add_label(
                root,
                vx + label_r * bux,
                vy + label_r * buy + 4.0,
                prim["label"],
                fill=stroke,
                bbox=bbox,
            )
        return

    if ptype == "parabola":
        x0, y0 = _parse_point(prim["start"], "parabola.start")
        xa, ya = _parse_point(prim["apex"], "parabola.apex")
        end_pt = _parse_point(prim["end"], "parabola.end") if prim.get("end") is not None else None

        c1x, c1y = (x0 + xa) / 2.0, ya
        d_parts = [f"M {_fmt(x0)} {_fmt(y0)} Q {_fmt(c1x)} {_fmt(c1y)} {_fmt(xa)} {_fmt(ya)}"]
        if bbox is not None:
            bbox.add_point(x0, y0, pad=2.0)
            bbox.add_point(c1x, c1y, pad=2.0)
            bbox.add_point(xa, ya, pad=2.0)

        if end_pt is not None:
            x1, y1 = end_pt
            c2x, c2y = (xa + x1) / 2.0, ya
            d_parts.append(f"Q {_fmt(c2x)} {_fmt(c2y)} {_fmt(x1)} {_fmt(y1)}")
            if bbox is not None:
                bbox.add_point(c2x, c2y, pad=2.0)
                bbox.add_point(x1, y1, pad=2.0)

        attrs = {
            "d": " ".join(d_parts),
            "stroke": stroke,
            "fill": "none",
            "stroke-width": stroke_width,
        }
        if prim.get("dashed"):
            attrs["stroke-dasharray"] = "6 4"
        ET.SubElement(root, _svg_tag("path"), attrs)

        if prim.get("arrow"):
            arrow_at = str(prim.get("arrow_at", "midpoint")).lower()
            if arrow_at == "end":
                if end_pt is not None:
                    p0x, p0y, cx_ctrl, cy_ctrl, p1x, p1y = xa, ya, (xa + end_pt[0]) / 2.0, ya, end_pt[0], end_pt[1]
                else:
                    p0x, p0y, cx_ctrl, cy_ctrl, p1x, p1y = x0, y0, c1x, c1y, xa, ya
                t = 1.0
            else:
                p0x, p0y, cx_ctrl, cy_ctrl, p1x, p1y = x0, y0, c1x, c1y, xa, ya
                t = 0.5
            mt = 1.0 - t
            ax = mt * mt * p0x + 2.0 * mt * t * cx_ctrl + t * t * p1x
            ay = mt * mt * p0y + 2.0 * mt * t * cy_ctrl + t * t * p1y
            tx = 2.0 * mt * (cx_ctrl - p0x) + 2.0 * t * (p1x - cx_ctrl)
            ty = 2.0 * mt * (cy_ctrl - p0y) + 2.0 * t * (p1y - cy_ctrl)
            tlen = math.hypot(tx, ty)
            if tlen > 1e-6:
                ux, uy = tx / tlen, ty / tlen
                nx, ny = -uy, ux
                tip_x, tip_y = ax + ux * 6.0, ay + uy * 6.0
                left_x, left_y = ax - ux * 5.0 + nx * 4.5, ay - uy * 5.0 + ny * 4.5
                right_x, right_y = ax - ux * 5.0 - nx * 4.5, ay - uy * 5.0 - ny * 4.5
                ad = f"M {_fmt(tip_x)} {_fmt(tip_y)} L {_fmt(left_x)} {_fmt(left_y)} L {_fmt(right_x)} {_fmt(right_y)} Z"
                ET.SubElement(root, _svg_tag("path"), {"d": ad, "fill": stroke, "stroke": "none"})
                if bbox is not None:
                    bbox.add_point(tip_x, tip_y, pad=2.0)

        if prim.get("label"):
            dy_off = -16.0 if ya <= y0 else 18.0
            _add_label(root, xa, ya + dy_off, prim["label"], fill=stroke, bbox=bbox)
        return

    if ptype == "text":
        text_value = prim["text"] if prim.get("text") is not None else prim.get("label", "")
        _add_label(
            root,
            _num(prim["x"], "text.x"),
            _num(prim["y"], "text.y"),
            text_value,
            font_size=_num(prim.get("font_size", 14), "text.font_size"),
            fill=_color(prim.get("fill"), "#111827"),
            anchor=str(prim.get("anchor", "middle")),
            bbox=bbox,
        )
        return

    if ptype == "axes":
        x_range_raw = prim["x_range"]
        y_range_raw = prim["y_range"]
        if (
            not isinstance(x_range_raw, Sequence)
            or isinstance(x_range_raw, (str, bytes))
            or len(x_range_raw) != 2
        ):
            raise DiagramValidationError(
                "Primitive 'axes' requires 'x_range' as a 2-element [min, max] sequence",
                ptype="axes",
                missing_keys=("x_range",),
            )
        if (
            not isinstance(y_range_raw, Sequence)
            or isinstance(y_range_raw, (str, bytes))
            or len(y_range_raw) != 2
        ):
            raise DiagramValidationError(
                "Primitive 'axes' requires 'y_range' as a 2-element [min, max] sequence",
                ptype="axes",
                missing_keys=("y_range",),
            )
        ox, oy = _parse_points([prim["origin"], prim["origin"]], "axes.origin")[0]
        x_min, x_max = _num(x_range_raw[0], "x_range[0]"), _num(x_range_raw[1], "x_range[1]")
        y_min, y_max = _num(y_range_raw[0], "y_range[0]"), _num(y_range_raw[1], "y_range[1]")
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
        if bbox is not None:
            bbox.add_point(ox + x_min * sx, oy, pad=2.0)
            bbox.add_point(ox + x_max * sx, oy, pad=6.0)
            bbox.add_point(ox, oy - y_min * sy, pad=2.0)
            bbox.add_point(ox, oy - y_max * sy, pad=6.0)
        if prim.get("x_label"):
            _add_label(root, ox + x_max * sx + 12, oy + 4, prim["x_label"], fill=stroke, bbox=bbox)
        if prim.get("y_label"):
            _add_label(root, ox + 12, oy - y_max * sy, prim["y_label"], fill=stroke, bbox=bbox)
        return

    if ptype in {"resistor", "spring", "capacitor", "inductor", "battery"}:
        _render_two_terminal(root, ptype, prim, stroke, stroke_width, bbox=bbox)
        return

    if ptype in {"lens", "mirror"}:
        _render_optic(root, ptype, prim, stroke, stroke_width, bbox=bbox)
        return

    if ptype == "plot_2d":
        _render_plot_2d(
            root,
            prim,
            stroke,
            canvas_width=canvas_width,
            canvas_height=canvas_height,
            bbox=bbox,
        )
        return

    raise SvgDiagramError(f"Unsupported SVG primitive type: {ptype!r}")


_PLOT_ALLOWED_AST_NODES = (
    ast.Expression,
    ast.BinOp,
    ast.UnaryOp,
    ast.Call,
    ast.Name,
    ast.Constant,
    ast.Load,
    ast.Add,
    ast.Sub,
    ast.Mult,
    ast.Div,
    ast.Pow,
    ast.UAdd,
    ast.USub,
)
_PLOT_ALLOWED_FUNCS = frozenset({"sin", "cos", "tan", "exp", "log", "ln", "sqrt", "Abs"})
_PLOT_ALLOWED_NAMES = frozenset({"x", "pi", "E"}) | _PLOT_ALLOWED_FUNCS
_PLOT_SAFE_NAMESPACE: dict[str, Any] = {
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "exp": math.exp,
    "log": math.log,
    "ln": math.log,
    "sqrt": math.sqrt,
    "Abs": abs,
    "pi": math.pi,
    "E": math.e,
}


def _compile_plot_expr(expr_raw: Any) -> Callable[[float], float | None]:
    """Safely parse and compile a univariate f(x) SymPy expression without eval/builtins."""
    if not isinstance(expr_raw, str) or not expr_raw.strip():
        raise DiagramValidationError(
            "plot_2d curve 'expr' must be a non-empty string",
            ptype="plot_2d",
            missing_keys=("expr",),
        )
    expr_str = expr_raw.strip()
    if len(expr_str) > 500:
        raise DiagramValidationError("plot_2d curve 'expr' exceeds 500 chars", ptype="plot_2d")
    if "__" in expr_str or ";" in expr_str or any(ch in expr_str for ch in ("'", '"', "[", "]", "{", "}")):
        raise SvgDiagramError(f"Unsafe token disallowed in plot_2d expr: {expr_raw!r}")

    ast_candidate = expr_str.replace("^", "**")
    try:
        parsed_ast = ast.parse(ast_candidate, mode="eval")
    except SyntaxError as exc:
        raise DiagramValidationError(
            f"Invalid syntax in plot_2d expr {expr_raw!r}: {exc}",
            ptype="plot_2d",
        ) from exc

    for node in ast.walk(parsed_ast):
        if not isinstance(node, _PLOT_ALLOWED_AST_NODES):
            raise SvgDiagramError(
                f"Disallowed AST construct {type(node).__name__} in plot_2d expr: {expr_raw!r}"
            )
        if isinstance(node, ast.Name) and node.id not in _PLOT_ALLOWED_NAMES:
            raise SvgDiagramError(
                f"Disallowed identifier {node.id!r} in plot_2d expr; allowed: {sorted(_PLOT_ALLOWED_NAMES)}"
            )
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in _PLOT_ALLOWED_FUNCS:
                raise SvgDiagramError(f"Disallowed function call in plot_2d expr: {expr_raw!r}")
            if node.keywords:
                raise SvgDiagramError("Keyword arguments are disallowed in plot_2d expr calls")

    import sympy as sp
    from sympy.parsing.sympy_parser import (
        convert_xor,
        implicit_multiplication_application,
        parse_expr,
        standard_transformations,
    )

    x_sym = sp.Symbol("x", real=True)
    local_dict: dict[str, Any] = {
        "x": x_sym,
        "pi": sp.pi,
        "E": sp.E,
        "sin": sp.sin,
        "cos": sp.cos,
        "tan": sp.tan,
        "exp": sp.exp,
        "log": sp.log,
        "ln": sp.log,
        "sqrt": sp.sqrt,
        "Abs": sp.Abs,
    }
    try:
        sympy_expr = parse_expr(
            expr_str,
            local_dict=local_dict,
            global_dict={
                "Integer": sp.Integer,
                "Float": sp.Float,
                "Rational": sp.Rational,
            },
            transformations=standard_transformations
            + (implicit_multiplication_application, convert_xor),
            evaluate=True,
        )
    except Exception as exc:
        raise DiagramValidationError(
            f"Unable to parse plot_2d expr {expr_raw!r}: {exc}",
            ptype="plot_2d",
        ) from exc

    if not sympy_expr.free_symbols.issubset({x_sym}):
        extra = sorted(str(s) for s in (sympy_expr.free_symbols - {x_sym}))
        raise SvgDiagramError(
            f"plot_2d expr may only reference variable 'x', found unexpected symbol(s): {', '.join(extra)}"
        )

    fn = sp.lambdify(x_sym, sympy_expr, modules=[_PLOT_SAFE_NAMESPACE])

    def _evaluate(xv: float) -> float | None:
        try:
            raw_val = fn(xv)
            if isinstance(raw_val, complex):
                if abs(raw_val.imag) > 1e-9:
                    return None
                val = float(raw_val.real)
            else:
                val = float(raw_val)
            return val if math.isfinite(val) else None
        except (ValueError, ZeroDivisionError, OverflowError, TypeError, ArithmeticError):
            return None

    return _evaluate


def _parse_ordered_pair(raw: Any, label: str) -> tuple[float, float]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)) or len(raw) != 2:
        raise DiagramValidationError(
            f"plot_2d '{label}' must be a 2-element [min, max] sequence",
            ptype="plot_2d",
            missing_keys=(label,),
        )
    vmin = _num(raw[0], f"plot_2d.{label}[0]")
    vmax = _num(raw[1], f"plot_2d.{label}[1]")
    if vmin >= vmax:
        raise DiagramValidationError(
            f"plot_2d '{label}' requires min < max, got [{vmin}, {vmax}]",
            ptype="plot_2d",
        )
    return vmin, vmax


def _nice_ticks(vmin: float, vmax: float, target_count: int = 5) -> list[float]:
    span = vmax - vmin
    raw_step = span / max(2, target_count - 1)
    mag = 10 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    if norm <= 1.2:
        nice_norm = 1.0
    elif norm <= 2.2:
        nice_norm = 2.0
    elif norm <= 3.0:
        nice_norm = 2.5
    elif norm <= 5.5:
        nice_norm = 5.0
    else:
        nice_norm = 10.0
    step = nice_norm * mag
    start_k = math.ceil(vmin / step - 1e-9)
    end_k = math.floor(vmax / step + 1e-9)
    ticks: list[float] = []
    for k in range(start_k, end_k + 1):
        val = k * step
        if abs(val) < step * 1e-9:
            val = 0.0
        if vmin - 1e-9 <= val <= vmax + 1e-9:
            ticks.append(val)
    if len(ticks) < 2:
        return [vmin, vmax]
    return ticks[:12]


def _clip_segment_to_rect(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    xmin: float,
    xmax: float,
    ymin: float,
    ymax: float,
) -> tuple[float, float, float, float] | None:
    """Liang-Barsky line segment clipping against [xmin, xmax] x [ymin, ymax]."""
    dx = x1 - x0
    dy = y1 - y0
    t0 = 0.0
    t1 = 1.0
    for p, q in (
        (-dx, x0 - xmin),
        (dx, xmax - x0),
        (-dy, y0 - ymin),
        (dy, ymax - y0),
    ):
        if abs(p) < 1e-12:
            if q < 0:
                return None
        else:
            r = q / p
            if p < 0:
                if r > t1:
                    return None
                if r > t0:
                    t0 = r
            else:
                if r < t0:
                    return None
                if r < t1:
                    t1 = r
    return (x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy)


def _rounded_corners_svg_path(
    pts: Sequence[tuple[float, float]],
    radius: float,
    *,
    closed: bool = False,
) -> str:
    n = len(pts)
    if n < 3 or radius <= 0:
        return "M " + " L ".join(f"{_fmt(x)} {_fmt(y)}" for x, y in pts) + (" Z" if closed else "")

    parts: list[str] = []
    if closed:
        for i in range(n):
            p_prev = pts[(i - 1) % n]
            p_curr = pts[i]
            p_next = pts[(i + 1) % n]
            v1x, v1y = p_prev[0] - p_curr[0], p_prev[1] - p_curr[1]
            v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
            d1, d2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            t = min(radius, d1 * 0.45, d2 * 0.45) if d1 > 1e-6 and d2 > 1e-6 else 0.0
            if t > 1e-4:
                in_x, in_y = p_curr[0] + (v1x / d1) * t, p_curr[1] + (v1y / d1) * t
                out_x, out_y = p_curr[0] + (v2x / d2) * t, p_curr[1] + (v2y / d2) * t
                parts.append(f"{'M' if i == 0 else 'L'} {_fmt(in_x)} {_fmt(in_y)}")
                parts.append(f"Q {_fmt(p_curr[0])} {_fmt(p_curr[1])} {_fmt(out_x)} {_fmt(out_y)}")
            else:
                parts.append(f"{'M' if i == 0 else 'L'} {_fmt(p_curr[0])} {_fmt(p_curr[1])}")
        parts.append("Z")
        return " ".join(parts)

    parts.append(f"M {_fmt(pts[0][0])} {_fmt(pts[0][1])}")
    for i in range(1, n - 1):
        p_prev, p_curr, p_next = pts[i - 1], pts[i], pts[i + 1]
        v1x, v1y = p_prev[0] - p_curr[0], p_prev[1] - p_curr[1]
        v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
        d1, d2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
        t = min(radius, d1 * 0.45, d2 * 0.45) if d1 > 1e-6 and d2 > 1e-6 else 0.0
        if t > 1e-4:
            in_x, in_y = p_curr[0] + (v1x / d1) * t, p_curr[1] + (v1y / d1) * t
            out_x, out_y = p_curr[0] + (v2x / d2) * t, p_curr[1] + (v2y / d2) * t
            parts.append(f"L {_fmt(in_x)} {_fmt(in_y)}")
            parts.append(f"Q {_fmt(p_curr[0])} {_fmt(p_curr[1])} {_fmt(out_x)} {_fmt(out_y)}")
        else:
            parts.append(f"L {_fmt(p_curr[0])} {_fmt(p_curr[1])}")
    parts.append(f"L {_fmt(pts[-1][0])} {_fmt(pts[-1][1])}")
    return " ".join(parts)


def _catmull_rom_svg_path(
    px_points: Sequence[tuple[float, float]],
    *,
    box_x: float | None = None,
    box_y: float | None = None,
    box_w: float | None = None,
    box_h: float | None = None,
) -> str:
    if len(px_points) == 0:
        return ""
    if len(px_points) == 1:
        return ""
    if len(px_points) == 2:
        (x0, y0), (x1, y1) = px_points[0], px_points[1]
        return f"M {_fmt(x0)} {_fmt(y0)} L {_fmt(x1)} {_fmt(y1)}"

    clamp_x = (
        (lambda v: min(max(v, box_x), box_x + box_w))
        if box_x is not None and box_w is not None
        else (lambda v: v)
    )
    clamp_y = (
        (lambda v: min(max(v, box_y), box_y + box_h))
        if box_y is not None and box_h is not None
        else (lambda v: v)
    )
    parts = [f"M {_fmt(px_points[0][0])} {_fmt(px_points[0][1])}"]
    n = len(px_points)
    for i in range(n - 1):
        p0 = px_points[i - 1] if i > 0 else px_points[i]
        p1 = px_points[i]
        p2 = px_points[i + 1]
        p3 = px_points[i + 2] if i + 2 < n else px_points[i + 1]
        c1x = clamp_x(p1[0] + (p2[0] - p0[0]) / 6.0)
        c1y = clamp_y(p1[1] + (p2[1] - p0[1]) / 6.0)
        c2x = clamp_x(p2[0] - (p3[0] - p1[0]) / 6.0)
        c2y = clamp_y(p2[1] - (p3[1] - p1[1]) / 6.0)
        parts.append(
            f"C {_fmt(c1x)} {_fmt(c1y)}, {_fmt(c2x)} {_fmt(c2y)}, {_fmt(p2[0])} {_fmt(p2[1])}"
        )
    return " ".join(parts)


def _emit_direction_arrow(
    root: ET.Element,
    px0: float,
    py0: float,
    px1: float,
    py1: float,
    direction: str,
    color: str,
) -> None:
    dx = px1 - px0
    dy = py1 - py0
    seg_len = math.hypot(dx, dy)
    if seg_len < 1e-3:
        return
    ux, uy = dx / seg_len, dy / seg_len
    if direction == "reverse":
        ux, uy = -ux, -uy
    mx, my = (px0 + px1) / 2.0, (py0 + py1) / 2.0
    nx, ny = -uy, ux
    tip_x, tip_y = mx + ux * 6.0, my + uy * 6.0
    left_x, left_y = mx - ux * 5.0 + nx * 4.5, my - uy * 5.0 + ny * 4.5
    right_x, right_y = mx - ux * 5.0 - nx * 4.5, my - uy * 5.0 - ny * 4.5
    d = f"M {_fmt(tip_x)} {_fmt(tip_y)} L {_fmt(left_x)} {_fmt(left_y)} L {_fmt(right_x)} {_fmt(right_y)} Z"
    ET.SubElement(root, _svg_tag("path"), {"d": d, "fill": color, "stroke": "none"})


def _render_plot_2d(
    root: ET.Element,
    prim: Mapping[str, Any],
    default_stroke: str,
    *,
    canvas_width: float,
    canvas_height: float,
    bbox: _BBoxTracker | None = None,
) -> None:
    x_min, x_max = _parse_ordered_pair(prim["x_range"], "x_range")
    y_min, y_max = _parse_ordered_pair(prim["y_range"], "y_range")
    curves = prim["curves"]
    if (
        not isinstance(curves, Sequence)
        or isinstance(curves, (str, bytes))
        or len(curves) == 0
    ):
        raise DiagramValidationError(
            "plot_2d requires a non-empty 'curves' sequence",
            ptype="plot_2d",
            missing_keys=("curves",),
        )

    x_ticks_raw = prim.get("x_ticks")
    if x_ticks_raw is not None:
        if not isinstance(x_ticks_raw, Sequence) or isinstance(x_ticks_raw, (str, bytes)):
            raise DiagramValidationError("plot_2d.x_ticks must be a sequence of numbers", ptype="plot_2d")
        x_ticks = [
            _num(t, f"plot_2d.x_ticks[{i}]")
            for i, t in enumerate(x_ticks_raw)
            if x_min - 1e-9 <= _num(t, f"plot_2d.x_ticks[{i}]") <= x_max + 1e-9
        ]
    else:
        x_ticks = _nice_ticks(x_min, x_max)

    y_ticks_raw = prim.get("y_ticks")
    if y_ticks_raw is not None:
        if not isinstance(y_ticks_raw, Sequence) or isinstance(y_ticks_raw, (str, bytes)):
            raise DiagramValidationError("plot_2d.y_ticks must be a sequence of numbers", ptype="plot_2d")
        y_ticks = [
            _num(t, f"plot_2d.y_ticks[{i}]")
            for i, t in enumerate(y_ticks_raw)
            if y_min - 1e-9 <= _num(t, f"plot_2d.y_ticks[{i}]") <= y_max + 1e-9
        ]
    else:
        y_ticks = _nice_ticks(y_min, y_max)

    max_ytick_chars = max((len(_fmt(yt)) for yt in y_ticks), default=1)
    est_ytick_w = max(12.0, max_ytick_chars * 11.0 * 0.62)

    default_box_x = max(76.0, 48.0 + est_ytick_w + 18.0) if prim.get("y_label") else 64.0
    default_box_y = 52.0 if prim.get("title") else 38.0
    box_x = _num(prim.get("x", default_box_x), "plot_2d.x")
    box_y = _num(prim.get("y", default_box_y), "plot_2d.y")
    box_w = _num(prim.get("width", max(140.0, canvas_width - box_x - 32.0)), "plot_2d.width")
    box_h = _num(prim.get("height", max(120.0, canvas_height - box_y - 54.0)), "plot_2d.height")
    if box_w <= 0 or box_h <= 0:
        raise DiagramValidationError("plot_2d width and height must be positive", ptype="plot_2d")
    if bbox is not None:
        bbox.add_box(box_x - 5.0, box_y, box_x + box_w, box_y + box_h + 5.0, pad=2.0)

    x_span = x_max - x_min
    y_span = y_max - y_min

    def to_px(vx: float) -> float:
        return box_x + ((vx - x_min) / x_span) * box_w

    def to_py(vy: float) -> float:
        return box_y + box_h - ((vy - y_min) / y_span) * box_h

    # Plot background surface
    ET.SubElement(
        root,
        _svg_tag("rect"),
        {
            "x": _fmt(box_x),
            "y": _fmt(box_y),
            "width": _fmt(box_w),
            "height": _fmt(box_h),
            "fill": _color(prim.get("plot_fill"), "#ffffff"),
            "stroke": "none",
        },
    )

    if prim.get("grid", True):
        for xt in x_ticks:
            px = to_px(xt)
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(px),
                    "y1": _fmt(box_y),
                    "x2": _fmt(px),
                    "y2": _fmt(box_y + box_h),
                    "stroke": "#e5e7eb",
                    "stroke-width": "1",
                },
            )
        for yt in y_ticks:
            py = to_py(yt)
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(box_x),
                    "y1": _fmt(py),
                    "x2": _fmt(box_x + box_w),
                    "y2": _fmt(py),
                    "stroke": "#e5e7eb",
                    "stroke-width": "1",
                },
            )

    if prim.get("show_zero_axes", True):
        if x_min <= 0.0 <= x_max:
            zx = to_px(0.0)
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(zx),
                    "y1": _fmt(box_y),
                    "x2": _fmt(zx),
                    "y2": _fmt(box_y + box_h),
                    "stroke": "#64748b",
                    "stroke-width": "1.2",
                    "stroke-dasharray": "4 3",
                },
            )
        if y_min <= 0.0 <= y_max:
            zy = to_py(0.0)
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(box_x),
                    "y1": _fmt(zy),
                    "x2": _fmt(box_x + box_w),
                    "y2": _fmt(zy),
                    "stroke": "#64748b",
                    "stroke-width": "1.2",
                    "stroke-dasharray": "4 3",
                },
            )

    # Pre-compile curve evaluators for curve-referenced shaded regions
    compiled_curve_fns: list[Callable[[float], float | None] | None] = []
    for c_idx, curve in enumerate(curves):
        if not isinstance(curve, Mapping):
            raise DiagramValidationError(
                f"plot_2d.curves[{c_idx}] must be a dict/mapping",
                ptype="plot_2d",
            )
        if "expr" in curve and curve["expr"] is not None:
            compiled_curve_fns.append(_compile_plot_expr(curve["expr"]))
        elif "points" in curve and curve["points"] is not None:
            compiled_curve_fns.append(None)
        else:
            raise DiagramValidationError(
                f"plot_2d.curves[{c_idx}] must provide either 'expr' or 'points'",
                ptype="plot_2d",
                missing_keys=("expr", "points"),
            )

    def _resolve_region_bound_fn(spec: Any, default_const: float = 0.0) -> Callable[[float], float | None]:
        if spec is None:
            return lambda _x: default_const
        if isinstance(spec, (int, float)) and not isinstance(spec, bool):
            const_v = _num(spec, "plot_2d.region.bound")
            if isinstance(spec, int) and "curves_index" == "exact":
                return lambda _x: const_v
            return lambda _x: const_v
        if isinstance(spec, str):
            return _compile_plot_expr(spec)
        raise DiagramValidationError("Invalid bound in plot_2d region", ptype="plot_2d")

    regions = prim.get("regions") or []
    if not isinstance(regions, Sequence) or isinstance(regions, (str, bytes)):
        raise DiagramValidationError("plot_2d.regions must be a sequence", ptype="plot_2d")

    for r_idx, region in enumerate(regions):
        if not isinstance(region, Mapping):
            raise DiagramValidationError(f"plot_2d.regions[{r_idx}] must be a mapping", ptype="plot_2d")
        reg_fill = _color(region.get("fill"), "#bfdbfe")
        reg_opacity = _num(region.get("opacity", 0.4), f"plot_2d.regions[{r_idx}].opacity")
        reg_opacity = min(max(reg_opacity, 0.05), 1.0)

        if "points" in region and region["points"] is not None:
            pts = _parse_points(region["points"], f"plot_2d.regions[{r_idx}].points")
            if len(pts) < 3:
                raise DiagramValidationError(
                    f"plot_2d.regions[{r_idx}].points requires at least 3 points",
                    ptype="plot_2d",
                )
            clamped_px = [
                (
                    to_px(min(max(vx, x_min), x_max)),
                    to_py(min(max(vy, y_min), y_max)),
                )
                for vx, vy in pts
            ]
            pts_str = " ".join(f"{_fmt(px)},{_fmt(py)}" for px, py in clamped_px)
            ET.SubElement(
                root,
                _svg_tag("polygon"),
                {
                    "points": pts_str,
                    "fill": reg_fill,
                    "fill-opacity": _fmt(reg_opacity),
                    "stroke": "none",
                },
            )
            continue

        dom_raw = region.get("domain") or region.get("x_range")
        if dom_raw is not None:
            da, db = _parse_ordered_pair(dom_raw, "region.domain")
            da, db = max(da, x_min), min(db, x_max)
        else:
            da, db = x_min, x_max
        if da >= db:
            continue

        top_spec = region.get("y_top", region.get("expr", region.get("curve")))
        bot_spec = region.get("y_bottom", region.get("baseline", 0))
        if isinstance(top_spec, int) and not isinstance(top_spec, bool) and "curve_index" in region:
            fn_top = compiled_curve_fns[top_spec] if 0 <= top_spec < len(compiled_curve_fns) else None
            if fn_top is None:
                raise DiagramValidationError("plot_2d region curve_index out of range", ptype="plot_2d")
        elif "curve_index" in region and top_spec is None:
            c_idx = int(region["curve_index"])
            fn_top = compiled_curve_fns[c_idx] if 0 <= c_idx < len(compiled_curve_fns) else None
            if fn_top is None:
                raise DiagramValidationError("plot_2d region curve_index requires an expr curve", ptype="plot_2d")
        else:
            fn_top = _resolve_region_bound_fn(top_spec, y_max)
        fn_bot = _resolve_region_bound_fn(bot_spec, 0.0)

        reg_samples = 96
        top_pts: list[tuple[float, float]] = []
        bot_pts: list[tuple[float, float]] = []
        for i in range(reg_samples):
            vx = da + ((db - da) * i) / (reg_samples - 1)
            yt = fn_top(vx)
            yb = fn_bot(vx)
            if yt is None or yb is None:
                continue
            top_pts.append((to_px(vx), to_py(min(max(yt, y_min), y_max))))
            bot_pts.append((to_px(vx), to_py(min(max(yb, y_min), y_max))))
        if len(top_pts) >= 2:
            ring = top_pts + list(reversed(bot_pts))
            d_ring = "M " + " L ".join(f"{_fmt(px)} {_fmt(py)}" for px, py in ring) + " Z"
            ET.SubElement(
                root,
                _svg_tag("path"),
                {
                    "d": d_ring,
                    "fill": reg_fill,
                    "fill-opacity": _fmt(reg_opacity),
                    "stroke": "none",
                },
            )

    axis_segments_px: list[tuple[float, float, float, float]] = [
        (box_x, box_y, box_x + box_w, box_y),
        (box_x, box_y + box_h, box_x + box_w, box_y + box_h),
        (box_x, box_y, box_x, box_y + box_h),
        (box_x + box_w, box_y, box_x + box_w, box_y + box_h),
    ]
    if prim.get("show_zero_axes", True):
        if x_min <= 0.0 <= x_max:
            zx = to_px(0.0)
            axis_segments_px.append((zx, box_y, zx, box_y + box_h))
        if y_min <= 0.0 <= y_max:
            zy = to_py(0.0)
            axis_segments_px.append((box_x, zy, box_x + box_w, zy))

    plotted_segments_px: list[tuple[float, float, float, float]] = []
    occupied_label_boxes: list[tuple[float, float, float, float]] = []

    palette = ("#2563eb", "#dc2626", "#059669", "#7c3aed", "#d97706")
    for c_idx, curve in enumerate(curves):
        c_stroke = _color(curve.get("stroke"), palette[c_idx % len(palette)])
        c_width = _fmt(_num(curve.get("stroke_width", 2.2), f"plot_2d.curves[{c_idx}].stroke_width"))
        c_dashed = bool(curve.get("dashed", False))
        arrow_dir = curve.get("arrow_direction")
        if arrow_dir is not None and str(arrow_dir) not in {"forward", "reverse"}:
            raise DiagramValidationError(
                f"plot_2d.curves[{c_idx}].arrow_direction must be 'forward' or 'reverse'",
                ptype="plot_2d",
            )

        longest_px_seg: tuple[float, float, float, float] | None = None
        label_anchor: tuple[float, float] | None = None

        eval_fn = compiled_curve_fns[c_idx]
        if eval_fn is not None:
            dom_raw = curve.get("domain")
            if dom_raw is not None:
                da, db = _parse_ordered_pair(dom_raw, f"curves[{c_idx}].domain")
                da, db = max(da, x_min), min(db, x_max)
            else:
                da, db = x_min, x_max
            samples = int(curve.get("samples", 140))
            if samples < 2 or samples > 2000:
                raise DiagramValidationError(
                    "plot_2d curve 'samples' must be within [2, 2000]",
                    ptype="plot_2d",
                )

            xs = [da + ((db - da) * i) / (samples - 1) for i in range(samples)] if da < db else []
            ys = [eval_fn(xv) for xv in xs]

            # Build clipped pixel subpaths, breaking across undefined samples or vertical asymptote jumps
            subpaths: list[list[tuple[float, float]]] = []
            current_run: list[tuple[float, float]] = []
            y_mid = (y_min + y_max) / 2.0

            for i in range(len(xs) - 1):
                x0, y0 = xs[i], ys[i]
                x1, y1 = xs[i + 1], ys[i + 1]
                if y0 is None or y1 is None:
                    if len(current_run) >= 2:
                        subpaths.append(current_run)
                    current_run = []
                    continue

                # Asymptote / steep discontinuity guard (e.g. 1/x across 0, tan(x) across pi/2)
                dy_data = abs(y1 - y0)
                if dy_data > y_span * 0.85 and (
                    (y0 > y_mid and y1 < y_mid)
                    or (y0 < y_mid and y1 > y_mid)
                    or dy_data > y_span * 1.4
                ):
                    if len(current_run) >= 2:
                        subpaths.append(current_run)
                    current_run = []
                    continue

                clipped = _clip_segment_to_rect(x0, y0, x1, y1, x_min, x_max, y_min, y_max)
                if clipped is None:
                    if len(current_run) >= 2:
                        subpaths.append(current_run)
                    current_run = []
                    continue

                cx0, cy0, cx1, cy1 = clipped
                p0_px = (to_px(cx0), to_py(cy0))
                p1_px = (to_px(cx1), to_py(cy1))
                if not current_run:
                    current_run.append(p0_px)
                elif math.hypot(p0_px[0] - current_run[-1][0], p0_px[1] - current_run[-1][1]) > 1.5:
                    if len(current_run) >= 2:
                        subpaths.append(current_run)
                    current_run = [p0_px]
                current_run.append(p1_px)

            if len(current_run) >= 2:
                subpaths.append(current_run)

            if subpaths:
                d_parts = [
                    "M " + " L ".join(f"{_fmt(px)} {_fmt(py)}" for px, py in run)
                    for run in subpaths
                ]
                attrs = {
                    "d": " ".join(d_parts),
                    "stroke": c_stroke,
                    "fill": "none",
                    "stroke-width": c_width,
                }
                if c_dashed:
                    attrs["stroke-dasharray"] = "6 4"
                ET.SubElement(root, _svg_tag("path"), attrs)
                for run in subpaths:
                    for r_idx in range(len(run) - 1):
                        plotted_segments_px.append(
                            (run[r_idx][0], run[r_idx][1], run[r_idx + 1][0], run[r_idx + 1][1])
                        )

                mid_run = max(subpaths, key=len)
                mid_i = max(0, (len(mid_run) - 2) // 2)
                s0, s1 = mid_run[mid_i], mid_run[mid_i + 1]
                longest_px_seg = (s0[0], s0[1], s1[0], s1[1])
                label_anchor = ((s0[0] + s1[0]) / 2.0, (s0[1] + s1[1]) / 2.0)
        else:
            raw_pts = _parse_points(curve["points"], f"plot_2d.curves[{c_idx}].points")
            use_smooth = bool(curve.get("smooth", False))
            if use_smooth:
                px_pts = [
                    (
                        to_px(min(max(vx, x_min), x_max)),
                        to_py(min(max(vy, y_min), y_max)),
                    )
                    for vx, vy in raw_pts
                ]
                d_smooth = _catmull_rom_svg_path(
                    px_pts,
                    box_x=box_x,
                    box_y=box_y,
                    box_w=box_w,
                    box_h=box_h,
                )
                if d_smooth:
                    attrs = {
                        "d": d_smooth,
                        "stroke": c_stroke,
                        "fill": "none",
                        "stroke-width": c_width,
                    }
                    if c_dashed:
                        attrs["stroke-dasharray"] = "6 4"
                    ET.SubElement(root, _svg_tag("path"), attrs)
                    for r_idx in range(len(px_pts) - 1):
                        plotted_segments_px.append(
                            (px_pts[r_idx][0], px_pts[r_idx][1], px_pts[r_idx + 1][0], px_pts[r_idx + 1][1])
                        )
                    mid_i = max(0, (len(px_pts) - 2) // 2)
                    s0, s1 = px_pts[mid_i], px_pts[mid_i + 1]
                    longest_px_seg = (s0[0], s0[1], s1[0], s1[1])
                    label_anchor = ((s0[0] + s1[0]) / 2.0, (s0[1] + s1[1]) / 2.0)
            else:
                segs: list[tuple[float, float, float, float]] = []
                for i in range(len(raw_pts) - 1):
                    x0, y0 = raw_pts[i]
                    x1, y1 = raw_pts[i + 1]
                    clipped = _clip_segment_to_rect(x0, y0, x1, y1, x_min, x_max, y_min, y_max)
                    if clipped is not None:
                        cx0, cy0, cx1, cy1 = clipped
                        segs.append((to_px(cx0), to_py(cy0), to_px(cx1), to_py(cy1)))
                if segs:
                    d_parts: list[str] = []
                    for seg_idx, (px0, py0, px1, py1) in enumerate(segs):
                        if seg_idx == 0 or math.hypot(px0 - segs[seg_idx - 1][2], py0 - segs[seg_idx - 1][3]) > 1.5:
                            d_parts.append(f"M {_fmt(px0)} {_fmt(py0)} L {_fmt(px1)} {_fmt(py1)}")
                        else:
                            d_parts.append(f"L {_fmt(px1)} {_fmt(py1)}")
                    attrs = {
                        "d": " ".join(d_parts),
                        "stroke": c_stroke,
                        "fill": "none",
                        "stroke-width": c_width,
                    }
                    if c_dashed:
                        attrs["stroke-dasharray"] = "6 4"
                    ET.SubElement(root, _svg_tag("path"), attrs)
                    plotted_segments_px.extend(segs)
                    longest_px_seg = max(
                        segs,
                        key=lambda s: math.hypot(s[2] - s[0], s[3] - s[1]),
                    )
                    label_anchor = (
                        (longest_px_seg[0] + longest_px_seg[2]) / 2.0,
                        (longest_px_seg[1] + longest_px_seg[3]) / 2.0,
                    )

        if arrow_dir is not None and longest_px_seg is not None:
            _emit_direction_arrow(
                root,
                longest_px_seg[0],
                longest_px_seg[1],
                longest_px_seg[2],
                longest_px_seg[3],
                str(arrow_dir),
                c_stroke,
            )

        if curve.get("label") and label_anchor is not None:
            lx = min(max(label_anchor[0], box_x + 28.0), box_x + box_w - 28.0)
            ly = label_anchor[1] - 16.0
            if ly < box_y + 14.0:
                ly = min(box_y + box_h - 14.0, label_anchor[1] + 20.0)
            c_box = _add_label(root, lx, ly, curve["label"], font_size=12, fill=c_stroke, bbox=bbox)
            if c_box is not None:
                occupied_label_boxes.append(c_box)

    # Plot border frame (drawn over shaded regions and curve ends)
    ET.SubElement(
        root,
        _svg_tag("rect"),
        {
            "x": _fmt(box_x),
            "y": _fmt(box_y),
            "width": _fmt(box_w),
            "height": _fmt(box_h),
            "fill": "none",
            "stroke": default_stroke,
            "stroke-width": "1.5",
        },
    )

    # Tick marks & tick labels outside plot frame
    for xt in x_ticks:
        px = to_px(xt)
        ET.SubElement(
            root,
            _svg_tag("line"),
            {
                "x1": _fmt(px),
                "y1": _fmt(box_y + box_h),
                "x2": _fmt(px),
                "y2": _fmt(box_y + box_h + 5),
                "stroke": default_stroke,
                "stroke-width": "1.2",
            },
        )
        xt_box = _add_label(
            root, px, box_y + box_h + 18, _fmt(xt), font_size=11, fill=default_stroke, bbox=bbox
        )
        if xt_box is not None:
            occupied_label_boxes.append(xt_box)

    for yt in y_ticks:
        py = to_py(yt)
        ET.SubElement(
            root,
            _svg_tag("line"),
            {
                "x1": _fmt(box_x - 5),
                "y1": _fmt(py),
                "x2": _fmt(box_x),
                "y2": _fmt(py),
                "stroke": default_stroke,
                "stroke-width": "1.2",
            },
        )
        yt_box = _add_label(
            root,
            box_x - 9,
            py + 4,
            _fmt(yt),
            font_size=11,
            fill=default_stroke,
            anchor="end",
            bbox=bbox,
        )
        if yt_box is not None:
            occupied_label_boxes.append(yt_box)

    # Render title and axis labels BEFORE marker placement so collision checks can avoid them too.
    if prim.get("title"):
        t_box = _add_label(
            root,
            box_x + box_w / 2.0,
            box_y - 24.0,
            prim["title"],
            font_size=14,
            fill=default_stroke,
            bbox=bbox,
            font_weight="600",
        )
        if t_box is not None:
            occupied_label_boxes.append(t_box)
    if prim.get("x_label"):
        xl_box = _add_label(
            root,
            box_x + box_w / 2.0,
            box_y + box_h + 40.0,
            prim["x_label"],
            font_size=13,
            fill=default_stroke,
            bbox=bbox,
        )
        if xl_box is not None:
            occupied_label_boxes.append(xl_box)
    if prim.get("y_label"):
        y_label_x = box_x - 9.0 - est_ytick_w - 38.0
        y_label_y = box_y + box_h / 2.0
        yl_box = _add_label(
            root,
            y_label_x,
            y_label_y,
            prim["y_label"],
            font_size=13,
            fill=default_stroke,
            anchor="middle",
            bbox=bbox,
            rotate_deg=-90.0,
        )
        if yl_box is not None:
            occupied_label_boxes.append(yl_box)

    # Markers (rendered above border/curves with slope/clearance-aware quadrant label placement)
    markers = prim.get("markers") or []
    if not isinstance(markers, Sequence) or isinstance(markers, (str, bytes)):
        raise DiagramValidationError("plot_2d.markers must be a sequence", ptype="plot_2d")
    for m_idx, marker in enumerate(markers):
        if not isinstance(marker, Mapping):
            raise DiagramValidationError(f"plot_2d.markers[{m_idx}] must be a mapping", ptype="plot_2d")
        if "x" not in marker or marker["x"] is None or "y" not in marker or marker["y"] is None:
            raise DiagramValidationError(
                f"plot_2d.markers[{m_idx}] missing required field(s): x, y",
                ptype="plot_2d",
                missing_keys=("x", "y"),
            )
        mx = _num(marker["x"], f"plot_2d.markers[{m_idx}].x")
        my = _num(marker["y"], f"plot_2d.markers[{m_idx}].y")
        if not (x_min - 1e-9 <= mx <= x_max + 1e-9 and y_min - 1e-9 <= my <= y_max + 1e-9):
            continue
        px, py = to_px(mx), to_py(my)
        m_color = _color(marker.get("color", marker.get("fill")), "#dc2626")
        drop_segments: list[tuple[float, float, float, float]] = []
        if marker.get("dashed_to_axes"):
            drop_v = (px, py, px, box_y + box_h)
            drop_h = (px, py, box_x, py)
            drop_segments.extend((drop_v, drop_h))
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(px),
                    "y1": _fmt(py),
                    "x2": _fmt(px),
                    "y2": _fmt(box_y + box_h),
                    "stroke": "#64748b",
                    "stroke-width": "1.1",
                    "stroke-dasharray": "4 3",
                },
            )
            ET.SubElement(
                root,
                _svg_tag("line"),
                {
                    "x1": _fmt(px),
                    "y1": _fmt(py),
                    "x2": _fmt(box_x),
                    "y2": _fmt(py),
                    "stroke": "#64748b",
                    "stroke-width": "1.1",
                    "stroke-dasharray": "4 3",
                },
            )
        ET.SubElement(
            root,
            _svg_tag("circle"),
            {
                "cx": _fmt(px),
                "cy": _fmt(py),
                "r": "3.8",
                "fill": m_color,
                "stroke": "#ffffff",
                "stroke-width": "1.2",
            },
        )
        if marker.get("label"):
            m_label = marker["label"]
            # Estimate local curve tangent at nearby segments so normal directions are rewarded.
            nearby_tangents: list[tuple[float, float]] = []
            for seg in plotted_segments_px:
                if _point_to_segment_distance(px, py, *seg) <= 32.0:
                    sdx, sdy = seg[2] - seg[0], seg[3] - seg[1]
                    slen = math.hypot(sdx, sdy)
                    if slen > 1e-6:
                        nearby_tangents.append((sdx / slen, sdy / slen))

            candidates: tuple[tuple[float, float, str], ...] = (
                (px + 14.0, py - 14.0, "start"),
                (px - 14.0, py - 14.0, "end"),
                (px + 14.0, py + 22.0, "start"),
                (px - 14.0, py + 22.0, "end"),
            )
            best_choice: tuple[float, float, str] = candidates[0]
            best_score = -math.inf
            all_aux_segs = axis_segments_px + drop_segments

            for cand_x, cand_y, cand_anchor in candidates:
                cbox = _estimate_label_box(
                    cand_x, cand_y, m_label, font_size=12.0, anchor=cand_anchor
                )
                curve_clear = (
                    min(_rect_to_segment_distance(*cbox, *seg) for seg in plotted_segments_px)
                    if plotted_segments_px
                    else 999.0
                )
                aux_clear = (
                    min(_rect_to_segment_distance(*cbox, *seg) for seg in all_aux_segs)
                    if all_aux_segs
                    else 999.0
                )
                # Keep marker label strictly inside plot frame boundaries cleanly away from ticks.
                overflow = (
                    max(0.0, (box_x + 2.0) - cbox[0])
                    + max(0.0, cbox[2] - (box_x + box_w - 2.0))
                    + max(0.0, (box_y + 2.0) - cbox[1])
                    + max(0.0, cbox[3] - (box_y + box_h - 2.0))
                )
                overlaps_existing = any(
                    _boxes_overlap(cbox, obox, margin=2.0) for obox in occupied_label_boxes
                )
                # Orthogonal projection away from nearby curve tangent breaks ties toward normal side.
                tangent_bonus = 0.0
                if nearby_tangents:
                    bcx = (cbox[0] + cbox[2]) / 2.0 - px
                    bcy = (cbox[1] + cbox[3]) / 2.0 - py
                    blen = math.hypot(bcx, bcy)
                    if blen > 1e-6:
                        bux, buy = bcx / blen, bcy / blen
                        ortho = min(abs(bux * (-ty) + buy * tx) for tx, ty in nearby_tangents)
                        tangent_bonus = ortho * 12.0

                score = (
                    min(curve_clear, 60.0) * 2.0
                    + min(aux_clear, 40.0)
                    + tangent_bonus
                    - overflow * 25.0
                    - (1_000.0 if overlaps_existing else 0.0)
                )
                if score > best_score:
                    best_score = score
                    best_choice = (cand_x, cand_y, cand_anchor)

            m_box = _add_label(
                root,
                best_choice[0],
                best_choice[1],
                m_label,
                font_size=12,
                fill=default_stroke,
                anchor=best_choice[2],
                bbox=bbox,
            )
            if m_box is not None:
                occupied_label_boxes.append(m_box)


def _render_two_terminal(
    root: ET.Element,
    ptype: str,
    prim: Mapping[str, Any],
    stroke: str,
    stroke_width: str,
    *,
    bbox: _BBoxTracker | None = None,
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

    if bbox is not None:
        spread = 18.0
        bbox.add_box(min(x1, x2) - abs(px) * spread, min(y1, y2) - abs(py) * spread, max(x1, x2) + abs(px) * spread, max(y1, y2) + abs(py) * spread, pad=2.0)

    if prim.get("label"):
        _add_label(
            root,
            (x1 + x2) / 2 + px * 18,
            (y1 + y2) / 2 + py * 18,
            prim["label"],
            fill=stroke,
            bbox=bbox,
        )


def _render_optic(
    root: ET.Element,
    ptype: str,
    prim: Mapping[str, Any],
    stroke: str,
    stroke_width: str,
    *,
    bbox: _BBoxTracker | None = None,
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
    if bbox is not None:
        bbox.add_box(cx - 16.0, cy - half_h, cx + 16.0, cy + half_h, pad=2.0)
    if prim.get("label"):
        _add_label(root, cx, cy + half_h + 18, prim["label"], fill=stroke, bbox=bbox)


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
    vb_nums = [float(x) for x in viewbox.split()]
    vb_x, vb_y, vb_w, vb_h = vb_nums[0], vb_nums[1], vb_nums[2], vb_nums[3]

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

    bg_rect: ET.Element | None = None
    if spec.get("background"):
        bg_color = _color(spec["background"], "#ffffff")
        bg_rect = ET.SubElement(
            root,
            _svg_tag("rect"),
            {
                "x": _fmt(vb_x),
                "y": _fmt(vb_y),
                "width": _fmt(vb_w),
                "height": _fmt(vb_h),
                "fill": bg_color,
            },
        )

    bbox = _BBoxTracker()
    for prim in primitives:
        _render_primitive(
            root,
            defs,
            prim,
            canvas_width=width,
            canvas_height=height,
            bbox=bbox,
        )

    # Dedicated top header band above all geometry when title is present
    if spec.get("title"):
        same_as_single_plot_title = (
            len(primitives) == 1
            and isinstance(primitives[0], Mapping)
            and str(primitives[0].get("type") or "").strip().lower() == "plot_2d"
            and str(primitives[0].get("title") or "").strip() == str(spec.get("title") or "").strip()
        )
        if not same_as_single_plot_title:
            bounds_before_title = bbox.bounds()
            if bounds_before_title is not None:
                gx0, gy0, gx1, _ = bounds_before_title
                header_cx = vb_x + vb_w / 2.0 if (gx0 >= vb_x and gx1 <= vb_x + vb_w) else (gx0 + gx1) / 2.0
                header_y = min(vb_y + 38.0, gy0 - 22.0)
            else:
                header_cx = vb_x + vb_w / 2.0
                header_y = vb_y + 38.0
            _add_label(
                root,
                header_cx,
                header_y,
                spec["title"],
                font_size=14,
                fill="#111827",
                anchor="middle",
                bbox=bbox,
                font_weight="600",
            )

    content_bounds = bbox.bounds()
    if content_bounds is not None:
        cx0, cy0, cx1, cy1 = content_bounds
        pad = 24.0
        final_x0 = min(vb_x, cx0 - pad)
        final_y0 = min(vb_y, cy0 - pad)
        final_x1 = max(vb_x + vb_w, cx1 + pad)
        final_y1 = max(vb_y + vb_h, cy1 + pad)
        final_w = final_x1 - final_x0
        final_h = final_y1 - final_y0
        expanded = (
            abs(final_x0 - vb_x) > 1e-4
            or abs(final_y0 - vb_y) > 1e-4
            or abs(final_w - vb_w) > 1e-4
            or abs(final_h - vb_h) > 1e-4
        )
        if expanded:
            root.set("viewBox", " ".join(_fmt(n) for n in (final_x0, final_y0, final_w, final_h)))
            root.set("width", _fmt(max(width, final_w)))
            root.set("height", _fmt(max(height, final_h)))
            if bg_rect is not None:
                bg_rect.set("x", _fmt(final_x0))
                bg_rect.set("y", _fmt(final_y0))
                bg_rect.set("width", _fmt(final_w))
                bg_rect.set("height", _fmt(final_h))

    if len(defs) == 0:
        root.remove(defs)

    svg_str = ET.tostring(root, encoding="unicode")
    validate_svg_security(svg_str)
    return svg_str
