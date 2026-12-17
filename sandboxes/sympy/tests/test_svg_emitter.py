"""Tests for Task 2.3: programmatic sanitized SVG diagram emitter."""

from __future__ import annotations

import textwrap
import xml.etree.ElementTree as ET

import pytest

from diagram_svg import (
    DiagramValidationError,
    SvgDiagramError,
    emit_svg,
    sanitize_svg,
    sanitize_svg_label,
    validate_svg_security,
)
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


def test_sanitizes_latex_tokens_to_unicode_in_svg_text_elements():
    assert sanitize_svg_label(r"$\omega_0, \theta, \mu, \rho$") == "ω₀, θ, μ, ρ"
    assert (
        sanitize_svg_label(r"$\alpha + \beta - \gamma, \lambda, \Delta, \pi$")
        == "α + β - γ, λ, Δ, π"
    )
    assert sanitize_svg_label(r"$R = 10\,\Omega, \varepsilon_0, \epsilon_0, r^2$") == (
        "R = 10 Ω, ε₀, ε₀, r²"
    )

    svg = emit_svg(
        {
            "width": 480,
            "height": 280,
            "primitives": [
                {"type": "circle", "cx": 160, "cy": 140, "r": 40, "label": r"$\omega_0$"},
                {"type": "arc", "cx": 160, "cy": 140, "r": 25, "start_deg": 0, "end_deg": 45, "label": r"$\theta$"},
                {"type": "resistor", "x1": 240, "y1": 100, "x2": 380, "y2": 100, "label": r"$R = 5 \Omega$"},
                {"type": "text", "x": 240, "y": 200, "text": r"$\sigma / (2\varepsilon_0) + \Delta v^2, \mu, \rho, \alpha, \beta, \gamma, \lambda, \pi, \epsilon_0$"},
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    texts = [el.text or "" for el in root.iter("{http://www.w3.org/2000/svg}text")]
    joined = " | ".join(texts)
    assert "$" not in joined
    for sym in ("ω₀", "θ", "Ω", "ε₀", "Δ", "²", "μ", "ρ", "α", "β", "γ", "λ", "π", "σ"):
        assert sym in joined


@pytest.mark.parametrize(
    ("primitive", "expected_missing"),
    [
        ({"type": "resistor", "x1": 100, "y1": 100}, ("x2", "y2")),
        ({"type": "capacitor", "x1": 100, "y2": 200}, ("y1", "x2")),
        ({"type": "mass", "x": 50, "y": 50, "height": 40}, ("width",)),
        ({"type": "pulley", "cx": 120, "cy": 120}, ("r",)),
        ({"type": "arc", "cx": 100, "cy": 100, "r": 20, "start_deg": 0}, ("end_deg",)),
        ({"type": "polygon"}, ("points",)),
        ({"type": "axes", "origin": [100, 200], "x_range": [0, 5]}, ("y_range",)),
        ({"type": "text", "x": 100, "y": 100}, ("text",)),
    ],
)
def test_raises_descriptive_diagram_validation_error_for_missing_required_fields(
    primitive, expected_missing
):
    with pytest.raises(DiagramValidationError) as exc_info:
        emit_svg({"width": 400, "height": 300, "primitives": [primitive]})

    err = exc_info.value
    assert isinstance(err, SvgDiagramError)
    for key in expected_missing:
        assert key in err.missing_keys
        assert key in str(err)


def test_plot_2d_pv_cycle_with_arrows_and_shaded_work_region():
    svg = emit_svg(
        {
            "width": 520,
            "height": 340,
            "background": "#ffffff",
            "primitives": [
                {
                    "type": "plot_2d",
                    "title": r"$\Delta W$ for Carnot P-V Cycle",
                    "x_range": [0, 6],
                    "y_range": [0, 6],
                    "x_label": r"$V (\mathrm{L})$",
                    "y_label": r"$P (\mathrm{atm})$",
                    "grid": True,
                    "regions": [
                        {
                            "points": [[1, 1], [1, 4], [4, 4], [4, 1]],
                            "fill": "#bfdbfe",
                            "opacity": 0.4,
                        }
                    ],
                    "curves": [
                        {"points": [[1, 1], [1, 4]], "stroke": "#2563eb", "arrow_direction": "forward"},
                        {"points": [[1, 4], [4, 4]], "stroke": "#dc2626", "arrow_direction": "forward", "label": r"$\Delta Q$"},
                        {"points": [[4, 4], [4, 1]], "stroke": "#2563eb", "arrow_direction": "reverse"},
                        {"points": [[4, 1], [1, 1]], "stroke": "#dc2626", "arrow_direction": "forward"},
                    ],
                    "markers": [
                        {"x": 1, "y": 4, "label": "A", "dashed_to_axes": True},
                    ],
                }
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    polys = [el for el in root.iter("{http://www.w3.org/2000/svg}polygon")]
    paths = [el for el in root.iter("{http://www.w3.org/2000/svg}path")]
    assert any(p.attrib.get("fill-opacity") == "0.4" for p in polys)
    # 4 curve paths + 4 directional midpoint arrowhead triangles
    assert len(paths) >= 8


def test_plot_2d_expr_splits_asymptote_and_sanitizes_unicode_labels():
    svg = emit_svg(
        {
            "width": 520,
            "height": 340,
            "primitives": [
                {
                    "type": "plot_2d",
                    "title": r"$\theta$-axis & Asymptote $1/x$",
                    "x_range": [-2, 2],
                    "y_range": [-5, 5],
                    "x_label": r"$\lambda (\text{nm})$",
                    "y_label": r"$\varepsilon_0 E^2$",
                    "curves": [
                        {"expr": "1/x", "samples": 120, "stroke": "#2563eb"},
                        {"expr": "2*exp(-x)", "domain": [0, 2], "stroke": "#dc2626", "label": r"$2e^{-x}$"},
                    ],
                    "markers": [
                        {"x": 1, "y": 1, "label": r"$(\omega_0, r^2)$", "dashed_to_axes": True},
                    ],
                }
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    paths = [el.attrib.get("d", "") for el in root.iter("{http://www.w3.org/2000/svg}path")]
    # 1/x must split into two disconnected M ... segments around x = 0 asymptote
    assert any(d.count("M ") >= 2 for d in paths)

    texts = " | ".join((el.text or "") for el in root.iter("{http://www.w3.org/2000/svg}text"))
    assert "$" not in texts
    for expected_sym in ("θ", "λ", "ε₀", "²", "ω₀"):
        assert expected_sym in texts


def test_plot_2d_rejects_unsafe_expressions_and_missing_required_keys():
    with pytest.raises(SvgDiagramError):
        emit_svg(
            {
                "width": 400,
                "height": 300,
                "primitives": [
                    {
                        "type": "plot_2d",
                        "x_range": [0, 5],
                        "y_range": [0, 5],
                        "curves": [{"expr": "__import__('os').system('echo pwned')"}],
                    }
                ],
            }
        )

    with pytest.raises(SvgDiagramError):
        emit_svg(
            {
                "width": 400,
                "height": 300,
                "primitives": [
                    {
                        "type": "plot_2d",
                        "x_range": [0, 5],
                        "y_range": [0, 5],
                        "curves": [{"expr": "open('/etc/passwd')"}],
                    }
                ],
            }
        )

    with pytest.raises(DiagramValidationError) as exc_info:
        emit_svg(
            {
                "width": 400,
                "height": 300,
                "primitives": [{"type": "plot_2d", "x_range": [0, 5]}],
            }
        )
    assert "y_range" in exc_info.value.missing_keys
    assert "curves" in exc_info.value.missing_keys


def test_angle_arc_stays_strictly_inside_left_right_wedges_and_downward_prism():
    import re

    svg = emit_svg(
        {
            "width": 640,
            "height": 340,
            "primitives": [
                # Right-facing wedge: bottom-left vertex (80, 260) -> (240, 260) & (240, 160)
                {
                    "type": "angle_arc",
                    "vertex": [80, 260],
                    "p1": [240, 260],
                    "p2": [240, 160],
                    "radius": 36,
                    "label": "θ_R",
                },
                # Left-facing wedge: bottom-right vertex (440, 260) -> (280, 260) & (280, 160)
                {
                    "type": "angle_arc",
                    "vertex": [440, 260],
                    "p1": [280, 260],
                    "p2": [280, 160],
                    "radius": 36,
                    "label": "θ_L",
                },
                # Downward prism apex at (540, 70) -> (480, 210) & (600, 210)
                {
                    "type": "angle_arc",
                    "vertex": [540, 70],
                    "p1": [480, 210],
                    "p2": [600, 210],
                    "radius": 32,
                    "label": "A",
                },
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    paths = [el.attrib["d"] for el in root.iter("{http://www.w3.org/2000/svg}path")]
    assert len(paths) == 3

    # Right wedge: cross < 0 -> sweep=0 (CCW on screen: east up to north-east), label y < 260
    assert " A 36 36 0 0 0 " in paths[0]
    # Left wedge: cross > 0 -> sweep=1 (CW on screen: west up to north-west), label y < 260
    assert " A 36 36 0 0 1 " in paths[1]
    # Downward prism: cross < 0 -> sweep=0 (CCW on screen: SW via bottom to SE), label y > 70
    assert " A 32 32 0 0 0 " in paths[2]

    arc_nums_0 = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", paths[0])]
    arc_nums_1 = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", paths[1])]
    # Endpoints lie strictly above/on the floor (y <= 260)
    assert arc_nums_0[1] <= 260.0 and arc_nums_0[-1] < 260.0
    assert arc_nums_1[1] <= 260.0 and arc_nums_1[-1] < 260.0

    texts = list(root.iter("{http://www.w3.org/2000/svg}text"))
    assert len(texts) == 3
    assert float(texts[0].attrib["y"]) < 260.0 and float(texts[0].attrib["x"]) > 80.0
    assert float(texts[1].attrib["y"]) < 260.0 and float(texts[1].attrib["x"]) < 440.0
    assert float(texts[2].attrib["y"]) > 70.0 and abs(float(texts[2].attrib["x"]) - 540.0) < 1e-3


def test_parabola_emits_quadratic_bezier_with_horizontal_apex_and_smooth_polyline():
    svg = emit_svg(
        {
            "width": 520,
            "height": 320,
            "primitives": [
                {
                    "type": "parabola",
                    "start": [80, 260],
                    "apex": [240, 100],
                    "end": [400, 260],
                    "arrow": True,
                    "label": "Trajectory",
                },
                {
                    "type": "polyline",
                    "points": [[60, 220], [120, 220], [120, 140], [180, 140]],
                    "corner_radius": 12,
                },
                {
                    "type": "curve",
                    "points": [[300, 220], [340, 180], [380, 160], [420, 150]],
                    "smooth": True,
                },
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    paths = [el.attrib.get("d", "") for el in root.iter("{http://www.w3.org/2000/svg}path")]
    # Segment 1 ctrl: ((80+240)/2, 100) = (160, 100); Segment 2 ctrl: ((240+400)/2, 100) = (320, 100)
    assert "M 80 260 Q 160 100 240 100 Q 320 100 400 260" in paths
    # Fillet polyline emitted Q corners, smooth curve emitted cubic C path
    assert any("Q 120 220" in d for d in paths)
    assert any(" C " in d for d in paths)


def test_tspan_subscripts_remove_literal_underscores():
    svg = emit_svg(
        {
            "width": 400,
            "height": 220,
            "primitives": [
                {"type": "text", "x": 160, "y": 90, "text": r"$\mu_L + \mu_{liq} = F_m e^{-kt}$"},
                {"type": "line", "x1": 60, "y1": 150, "x2": 280, "y2": 150, "label": "h_c"},
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    text_elems = list(root.iter("{http://www.w3.org/2000/svg}text"))
    assert len(text_elems) == 2
    for el in text_elems:
        full_text = "".join(el.itertext())
        assert "_" not in full_text
        assert "{" not in full_text
        assert "}" not in full_text
        tspans = list(el.iter("{http://www.w3.org/2000/svg}tspan"))
        assert len(tspans) >= 1
        assert any(ts.attrib.get("font-size") == "75%" for ts in tspans)

    joined_first = "".join(text_elems[0].itertext())
    assert "μL + μliq = Fm e-kt" == joined_first
    assert "".join(text_elems[1].itertext()) == "hc"


def test_viewbox_auto_padding_and_title_header_band_prevent_clipping_and_overlap():
    svg = emit_svg(
        {
            "width": 520,
            "height": 320,
            "background": "#ffffff",
            "title": "Tall Optical Lens Setup",
            "primitives": [
                {"type": "lens", "cx": 260, "cy": 100, "height": 180, "kind": "convex", "label": "f"},
                {"type": "text", "x": 495, "y": 312, "text": "Ground (z = 0)", "anchor": "start"},
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    vb_x, vb_y, vb_w, vb_h = [float(v) for v in root.attrib["viewBox"].split()]
    # Lens top = 100 - 90 = 10; header title sits above lens top and viewBox expands upward (< 0)
    assert vb_y < 0.0
    # Ground label at x=495 anchor=start extends past 520 -> viewBox expands right with >= 24px pad
    assert vb_x + vb_w > 540.0
    assert vb_y + vb_h >= 336.0
    # Visible title text placed strictly above lens top (y = 10)
    title_texts = [
        el
        for el in root.iter("{http://www.w3.org/2000/svg}text")
        if "".join(el.itertext()) == "Tall Optical Lens Setup"
    ]
    assert len(title_texts) == 1
    assert float(title_texts[0].attrib["y"]) < 10.0


def test_plot_2d_photoelectric_rotates_y_label_clears_title_and_avoids_line_and_axis_overlap():
    from diagram_svg import _boxes_overlap, _rect_to_segment_distance

    svg = emit_svg(
        {
            "width": 520,
            "height": 340,
            "background": "#ffffff",
            "primitives": [
                {
                    "type": "plot_2d",
                    "title": "Stopping Potential V_0 vs Frequency ν",
                    "x_range": [0, 10],
                    "y_range": [0, 4],
                    "x_label": "ν (10^14 Hz)",
                    "y_label": "V_0 (Volts)",
                    "grid": True,
                    "curves": [{"points": [[4, 0], [10, 3]], "stroke": "#2563eb"}],
                    "markers": [
                        {"x": 4, "y": 0, "label": "ν_0"},
                        {"x": 8, "y": 2, "label": "(ν₁, V₁)", "dashed_to_axes": True},
                    ],
                }
            ],
        }
    )
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    texts = list(root.iter("{http://www.w3.org/2000/svg}text"))

    def approx_box(el: ET.Element) -> tuple[float, float, float, float]:
        x = float(el.attrib["x"])
        y = float(el.attrib["y"])
        fs = float(el.attrib.get("font-size", "13"))
        anchor = el.attrib.get("text-anchor", "middle")
        txt = "".join(el.itertext())
        w = max(fs * 0.8, len(txt) * fs * 0.62)
        dx0, dx1 = (
            (-2.0, w + 2.0)
            if anchor == "start"
            else ((-w - 2.0, 2.0) if anchor == "end" else (-w / 2.0 - 2.0, w / 2.0 + 2.0))
        )
        dy0, dy1 = -fs * 0.95, fs * 0.35
        tf = el.attrib.get("transform", "")
        if "rotate(-90" in tf:
            # Rotated -90deg around (x, y): horizontal dx maps to vertical (-dx), dy maps to x
            return (x + dy0, y - dx1, x + dy1, y - dx0)
        return (x + dx0, y + dy0, x + dx1, y + dy1)

    title_el = next(el for el in texts if "Stopping Potential" in "".join(el.itertext()))
    ylabel_el = next(el for el in texts if "Volts" in "".join(el.itertext()))
    nu0_el = next(el for el in texts if "".join(el.itertext()) == "ν₀")
    pt_el = next(el for el in texts if "(ν₁, V₁)" in "".join(el.itertext()))

    # 1. Y-axis label must be rotated -90 deg in the left margin >= 36px left of y-ticks
    assert ylabel_el.attrib.get("transform", "").startswith("rotate(-90 ")
    ytick_boxes = [
        approx_box(el)
        for el in texts
        if el.attrib.get("text-anchor") == "end" and el.attrib.get("font-size") == "11"
    ]
    min_ytick_left = min(b[0] for b in ytick_boxes)
    assert min_ytick_left - float(ylabel_el.attrib["x"]) >= 36.0

    # 2. Title and Y-axis label never overlap, and title sits comfortably above plot frame top
    title_box = approx_box(title_el)
    ylabel_box = approx_box(ylabel_el)
    assert not _boxes_overlap(title_box, ylabel_box, margin=4.0)
    # Border frame is the second <rect> (first is plot background / svg background)
    rects = list(root.iter("{http://www.w3.org/2000/svg}rect"))
    frame_rect = next(r for r in rects if r.attrib.get("fill") == "none")
    frame_top = float(frame_rect.attrib["y"])
    frame_bottom = frame_top + float(frame_rect.attrib["height"])
    assert title_box[3] < frame_top - 10.0

    # 3. Marker labels avoid plotted line segment (px=78+0.4*410..488) and axes/ticks
    box_x = float(frame_rect.attrib["x"])
    box_w = float(frame_rect.attrib["width"])
    p_start = (box_x + 0.4 * box_w, frame_bottom)
    p_end = (box_x + 1.0 * box_w, frame_top + 0.25 * (frame_bottom - frame_top))

    for marker_el in (nu0_el, pt_el):
        mbox = approx_box(marker_el)
        assert not _boxes_overlap(mbox, title_box, margin=2.0)
        assert not _boxes_overlap(mbox, ylabel_box, margin=2.0)
        for ytb in ytick_boxes:
            assert not _boxes_overlap(mbox, ytb, margin=2.0)
        assert _rect_to_segment_distance(*mbox, p_start[0], p_start[1], p_end[0], p_end[1]) >= 8.0
        # Marker labels remain strictly above x-axis line (not colliding with x-axis or x-ticks)
        assert mbox[3] < frame_bottom
