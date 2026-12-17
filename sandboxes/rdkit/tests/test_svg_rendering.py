"""Tests for Task 2.4: deterministic & security-validated 2D SVG rendering via MolDraw2DSVG."""

from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest

from runner import (
    InvalidSmilesError,
    ReactionError,
    SvgRenderError,
    render_molecule_svg,
    render_reaction_svg,
    validate_svg_security,
)


def _assert_clean_standalone_svg(svg: str, expected_viewbox: str) -> None:
    assert isinstance(svg, str) and len(svg) > 0
    validate_svg_security(svg)
    root = ET.fromstring(svg)
    assert root.tag == "{http://www.w3.org/2000/svg}svg"
    assert root.attrib["viewBox"] == expected_viewbox
    assert "<script" not in svg.lower()
    svg_no_default_ns = svg.replace('xmlns="http://www.w3.org/2000/svg"', "")
    assert "http://" not in svg_no_default_ns.lower()
    assert "https://" not in svg_no_default_ns.lower()
    assert "javascript:" not in svg_no_default_ns.lower()


def test_renders_deterministic_2d_molecule_svg_with_cip_annotations(run_runner_cli):
    smiles = "CC[C@@H](C)O"
    svg_a = render_molecule_svg(smiles, width=360, height=240, legend="(R)-2-butanol")
    svg_b = render_molecule_svg(smiles, width=360, height=240, legend="(R)-2-butanol")
    assert svg_a == svg_b
    _assert_clean_standalone_svg(svg_a, "0 0 360 240")

    # Stereo annotation option produces visible CIP annotation paths
    svg_no_cip = render_molecule_svg(
        smiles, width=360, height=240, legend="(R)-2-butanol", include_cip_labels=False
    )
    assert svg_a != svg_no_cip

    # Cross-process determinism via CLI
    code1, out1 = run_runner_cli(
        {
            "smiles": smiles,
            "render": {"kind": "molecule", "width": 360, "height": 240, "highlight_atoms": [2]},
        }
    )
    code2, out2 = run_runner_cli(
        {
            "smiles": smiles,
            "render": {"kind": "molecule", "width": 360, "height": 240, "highlight_atoms": [2]},
        }
    )
    assert code1 == 0 and code2 == 0
    assert out1["diagram_svg"] == out2["diagram_svg"]
    _assert_clean_standalone_svg(out1["diagram_svg"], "0 0 360 240")


def test_renders_deterministic_reaction_scheme_svgs(run_runner_cli):
    # Direct concrete reactants + products
    rsvg1 = render_reaction_svg(
        reactants=["CC(=O)O", "CCN"],
        products=["CC(=O)NCC", "O"],
        width=680,
        height=240,
    )
    rsvg2 = render_reaction_svg(
        reactants=["CC(=O)O", "CCN"],
        products=["CC(=O)NCC", "O"],
        width=680,
        height=240,
    )
    assert rsvg1 == rsvg2
    _assert_clean_standalone_svg(rsvg1, "0 0 680 240")

    # Reaction SMARTS + concrete reactants via CLI auto-computes products and renders reaction SVG
    code, out = run_runner_cli(
        {
            "reaction_smarts": "[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O",
            "reactants": ["CC(=O)O", "CCN"],
            "render_svg": True,
        }
    )
    assert code == 0
    assert out["ok"] is True
    assert out["reaction_svg"] == out["diagram_svg"]
    _assert_clean_standalone_svg(out["reaction_svg"], "0 0 720 260")

    # SMARTS-only reaction template SVG
    smarts_svg = render_reaction_svg(
        reaction_smarts="[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O",
        width=640,
        height=220,
    )
    _assert_clean_standalone_svg(smarts_svg, "0 0 640 220")


def test_renders_multistep_pipeline_reaction_svg_via_cli(run_runner_cli):
    code, out = run_runner_cli(
        {
            "reactants": ["CC(=O)OC"],
            "steps": [
                {
                    "reaction_smarts": "[C:1](=[O:2])[O:3][C:4]>>[C:1](=[O:2])[OH].[O:3][C:4]",
                },
                {
                    "reaction_smarts": "[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O",
                    "co_reactants": ["CCN"],
                },
            ],
            "render": {"kind": "reaction", "width": 700, "height": 250, "highlight_by_reactant": True},
        }
    )
    assert code == 0
    assert out["ok"] is True
    _assert_clean_standalone_svg(out["reaction_svg"], "0 0 700 250")


@pytest.mark.parametrize(
    "unsafe_svg",
    [
        "",
        "not xml",
        '<!DOCTYPE svg SYSTEM "http://evil.example/x.dtd"><svg viewBox="0 0 10 10"/>',
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',  # missing viewBox
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 10"></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><foreignObject/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="url(https://evil.example/x)"/></svg>',
    ],
)
def test_validate_svg_security_rejects_unsafe_markup(unsafe_svg):
    with pytest.raises(SvgRenderError):
        validate_svg_security(unsafe_svg)


def test_svg_rendering_rejects_invalid_inputs():
    with pytest.raises(SvgRenderError):
        render_molecule_svg("CCO", width=0, height=200)
    with pytest.raises(SvgRenderError):
        render_molecule_svg("CCO", width=300, height=True)  # type: ignore[arg-type]
    with pytest.raises(SvgRenderError):
        render_molecule_svg("CCO", highlight_atoms=[99])
    with pytest.raises(SvgRenderError):
        render_molecule_svg("CCO", legend="https://evil.example")
    with pytest.raises(InvalidSmilesError):
        render_molecule_svg("C(C)(C)(C)(C)C")
    with pytest.raises(SvgRenderError):
        render_reaction_svg(reactants=["CCO"])
    with pytest.raises(ReactionError):
        render_reaction_svg(reaction_smarts="not_a_reaction")


def test_stem_only_svg_verifies_products_without_leaking_them_into_diagram_svg(run_runner_cli):
    # Role-annotated molecules + reaction_smarts + stem_only_svg=True verifies ALL molecules,
    # emits zero reaction_svg, and renders ONLY the reactant into diagram_svg.
    code_role, out_role = run_runner_cli(
        {
            "molecules": [
                {"smiles": "C[C@H](Br)CC", "role": "reactant", "label": "Substrate"},
                {"smiles": "C[C@@H](F)CC", "role": "product", "label": "Product"},
            ],
            "reaction_smarts": "[C:1][Br:2]>>[C:1][F:2]",
            "options_smiles": {
                "A": "C[C@@H](F)CC",
                "B": "C[C@H](F)CC",
            },
            "correct_answer_smiles": "C[C@@H](F)CC",
            "render_svg": True,
            "stem_only_svg": True,
        }
    )
    assert code_role == 0
    assert out_role["ok"] is True
    assert len(out_role["molecules"]) == 2
    assert out_role["molecules"][0]["role"] == "reactant"
    assert out_role["molecules"][1]["role"] == "product"
    assert out_role["distractors_verified"] is True
    assert "reaction_svg" not in out_role

    # The rendered diagram_svg must match standalone rendering of ONLY the reactant (not reaction/product)
    reactant_only_svg = render_molecule_svg("C[C@H](Br)CC", legend="Substrate")
    assert out_role["diagram_svg"] == reactant_only_svg

    # If stem_smiles accidentally includes the product alongside reactant, product is excluded
    code_leak_guard, out_leak_guard = run_runner_cli(
        {
            "stem_smiles": ["C[C@H](Br)CC", "C[C@@H](F)CC"],
            "molecules": [
                {"smiles": "C[C@H](Br)CC", "role": "reactant"},
                {"smiles": "C[C@@H](F)CC", "role": "product"},
            ],
            "render_svg": True,
            "stem_only_svg": True,
        }
    )
    assert code_leak_guard == 0
    assert out_leak_guard["diagram_svg"] == render_molecule_svg(
        "C[C@H](Br)CC", legend="Compound 1"
    )
    assert ">Compound 1<" in out_leak_guard["diagram_svg"]

    # Multiple stem molecules without explicit labels get Compound 1..3 <text> captions,
    # and explicit molecule labels override defaults cleanly without leaking products.
    code_multi, out_multi = run_runner_cli(
        {
            "stem_smiles": ["CC=O", "CC(=O)C", "c1ccccc1"],
            "render_svg": True,
            "stem_only_svg": True,
        }
    )
    assert code_multi == 0
    for expected_caption in ("Compound 1", "Compound 2", "Compound 3"):
        assert f">{expected_caption}<" in out_multi["diagram_svg"]
    assert "<text " in out_multi["diagram_svg"]

    code_custom, out_custom = run_runner_cli(
        {
            "molecules": [
                {"smiles": "CC=O", "role": "reactant", "label": "Aldehyde X"},
                {"smiles": "CC(=O)C", "role": "reactant", "label": "Ketone Y"},
                {"smiles": "CC(O)CC(=O)C", "role": "product", "label": "Aldol Z"},
            ],
            "render_svg": True,
            "stem_only_svg": True,
        }
    )
    assert code_custom == 0
    assert ">Aldehyde X<" in out_custom["diagram_svg"]
    assert ">Ketone Y<" in out_custom["diagram_svg"]
    assert "Aldol Z" not in out_custom["diagram_svg"]

    # When NO stem molecules are designated (e.g., product-only or un-roled reaction),
    # RDKit verifies everything but returns NO diagram_svg.
    code_none, out_none = run_runner_cli(
        {
            "molecules": [{"smiles": "C[C@@H](F)CC", "role": "product"}],
            "options_smiles": {
                "A": "C[C@@H](F)CC",
                "B": "C[C@H](F)CC",
            },
            "correct_answer_smiles": "C[C@@H](F)CC",
            "render_svg": True,
            "stem_only_svg": True,
        }
    )
    assert code_none == 0
    assert out_none["ok"] is True
    assert "diagram_svg" not in out_none
    assert "reaction_svg" not in out_none
