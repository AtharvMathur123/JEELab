"""Tests for Task 2.3: programmatic sanitized SVG diagram emitter."""

from __future__ import annotations

import textwrap
import xml.etree.ElementTree as ET

import pytest

from diagram_svg import SvgDiagramError, emit_svg, sanitize_svg, validate_svg_security
from runner import run_sandbox_job


def test_emits_standalone_physics_and_circuit_svg_with_explicit_viewbox():
    svg = emit_svg(
        {
            "width": 600,
            "height": 400,
            "background": "#ffffff",
            "title": "Pulley and circuit schematic",
            "primitives": [
                {"type": "polygon", "points": [[60, 320], [360, 320], [360, 140]], "fill": "#f8fafc"},
                {"type": "mass", "x": 180, "y": 190, "width": 50, "height": 34, "rotate": -31, "label": "m"},
                {"type": "pulley", "cx": 360, "cy": 125, "r": 18, "label": "P"},
                {"type": "arrow", "x1": 205, "y1": 207, "x2": 265, "y2": 171, "stroke": "#dc2626", "label": "T"},
                {"type": "spring", "x1": 90, "y1": 280, "x2": 180, "y2": 225, "coils": 6, "label": "k"},
                {"type": "resistor", "x1": 420, "y1": 100, "x2": 540, "y2": 100, "label": "R1"},
                {"type": "capacitor", "x1": 420, "y1": 180, "x2": 540, "y2": 180, "label": "C"},
                {"type": "inductor", "x1": 420, "y1": 250, "x2": 540, "y2": 250, "label": "L"},
                {"type": "battery", "x1": 420, "y1": 310, "x2": 540, "y2": 310, "label": "V"},
            ],
        }
    )

    root = ET.fromstring(svg)
    assert root.tag == "{http://www.w3.org/2000/svg}svg"
    assert root.attrib["viewBox"] == "0 0 600 400"
    assert "<script" not in svg.lower()
    svg_no_ns = svg.replace('xmlns="http://www.w3.org/2000/svg"', "")
    assert "http://" not in svg_no_ns.lower()
    assert "https://" not in svg_no_ns.lower()
    validate_svg_security(svg)


def test_emits_math_axes_curve_arc_and_optics_primitives():
    svg = emit_svg(
        {
            "viewBox": "0 0 500 350",
            "primitives": [
                {"type": "axes", "origin": [120, 220], "x_range": [-2, 6], "y_range": [-2, 4], "x_label": "x", "y_label": "y"},
                {"type": "curve", "points": [[60, 260], [120, 220], [180, 140], [240, 80]], "stroke": "#2563eb"},
                {"type": "arc", "cx": 120, "cy": 220, "r": 30, "start_deg": 0, "end_deg": 45, "label": "theta"},
                {"type": "lens", "cx": 360, "cy": 175, "height": 120, "kind": "convex", "label": "f"},
                {"type": "mirror", "cx": 440, "cy": 175, "height": 110, "kind": "concave"},
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    assert root.attrib["viewBox"] == "0 0 500 350"


def test_escapes_script_markup_in_text_labels_safely():
    svg = emit_svg(
        {
            "width": 300,
            "height": 200,
            "primitives": [
                {"type": "text", "x": 150, "y": 100, "text": "<script>alert(1)</script>"},
            ],
        }
    )
    root = ET.fromstring(svg)
    # Must contain zero <script> elements; text is XML-escaped inside <text>.
    tags = [el.tag.rsplit("}", 1)[-1].lower() for el in root.iter()]
    assert "script" not in tags
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in svg
    validate_svg_security(svg)


@pytest.mark.parametrize(
    "bad_spec",
    [
        {"primitives": [{"type": "script"}]},
        {"primitives": [{"type": "foreignObject"}]},
        {"primitives": [{"type": "image", "href": "https://evil.example/x.png"}]},
        {"primitives": [{"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 10, "onclick": "alert(1)"}]},
        {"primitives": [{"type": "circle", "cx": 10, "cy": 10, "r": 5, "fill": "url(https://evil.com/a)"}]},
        {"primitives": [{"type": "text", "x": 10, "y": 10, "text": "https://evil.example"}]},
        {"viewBox": "0 0 0 100", "primitives": []},
        {"viewBox": "bad", "primitives": []},
        {"primitives": [{"type": "line", "x1": float("nan"), "y1": 0, "x2": 10, "y2": 10}]},
    ],
)
def test_rejects_unsafe_or_malformed_diagram_specs(bad_spec):
    with pytest.raises(SvgDiagramError):
        emit_svg(bad_spec)


def test_sanitize_svg_and_security_validator():
    dirty = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" onload="evil()">'
        '<script>fetch("https://evil.example")</script>'
        '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>'
        '<a href="https://evil.example"><rect x="10" y="10" width="20" height="20"/></a>'
        '<circle cx="50" cy="50" r="20" fill="#2563eb" onclick="alert(1)"/>'
        "</svg>"
    )
    with pytest.raises(SvgDiagramError):
        validate_svg_security(dirty)

    cleaned = sanitize_svg(dirty)
    validate_svg_security(cleaned)
    assert "<script" not in cleaned.lower()
    assert "onload" not in cleaned.lower()
    assert "onclick" not in cleaned.lower()
    assert "https://" not in cleaned.lower()
    assert 'viewBox="0 0 200 100"' in cleaned

    with pytest.raises(SvgDiagramError):
        sanitize_svg('<!DOCTYPE svg SYSTEM "http://evil.example/xxe.dtd"><svg viewBox="0 0 10 10"/>')


def test_runner_renders_and_validates_diagram_primitives():
    script = textwrap.dedent(
        """
        import sympy as sp

        theta = sp.pi / 6
        RESULT = {
            "correct_answer": "A",
            "options": {
                "A": sp.sin(theta),
                "B": sp.cos(theta),
                "C": sp.tan(theta),
                "D": sp.Integer(1),
            },
            "diagram_primitives": {
                "width": 400,
                "height": 240,
                "primitives": [
                    {"type": "polygon", "points": [[40, 200], [320, 200], [320, 40]]},
                    {"type": "arc", "cx": 40, "cy": 200, "r": 35, "start_deg": 0, "end_deg": 30, "label": "30 deg"},
                ],
            },
        }
        """
    )
    res = run_sandbox_job({"script": script, "question_type": "single_choice"})
    assert res["ok"] is True
    assert isinstance(res["diagram_svg"], str)
    validate_svg_security(res["diagram_svg"])
