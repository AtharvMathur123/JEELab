"""Isolated child-process RDKit chemistry & SVG sandbox runner for jeelab-rdkit-sandbox.

Enforces Section 5 Rules 2 & 3:
- Validates SMILES syntax and atomic valency explicitly via ``Chem.SanitizeMol``
  (hard failure on malformed SMILES or valency errors; never silent skips).
- Executes single- and multi-step reaction transformations via
  ``AllChem.ReactionFromSmarts`` and ``RunReactants`` with sanitized product validation.
- Assigns R/S and E/Z stereocenters via ``Chem.AssignCIPLabels(mol, maxRecursiveIterations=100)``
  with the recursive iteration limit strictly capped at 100 to prevent CPU hangs
  on high-symmetry molecules.
- Renders deterministic, security-validated 2D molecular and reaction-scheme SVGs
  via ``rdMolDraw2D.MolDraw2DSVG`` with explicit ``viewBox`` and zero scripts/external URLs.
"""

from __future__ import annotations

import contextlib
import io
import json
import math
import os
import re
import signal
import subprocess
import sys
import time
import traceback
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

SANDBOX_DIR = str(Path(__file__).resolve().parent)
if SANDBOX_DIR not in sys.path:
    sys.path.insert(0, SANDBOX_DIR)

from rdkit import Chem, rdBase  # noqa: E402
from rdkit.Chem import AllChem, rdCIPLabeler, rdMolDescriptors  # noqa: E402
from rdkit.Chem.Draw import rdMolDraw2D  # noqa: E402

MAX_CIP_RECURSIVE_ITERATIONS = 100
DEFAULT_INTERNAL_TIMEOUT_SECONDS = 8.5
MAX_INTERNAL_TIMEOUT_SECONDS = 9.5
MIN_INTERNAL_TIMEOUT_SECONDS = 0.05
MAX_REACTION_PRODUCTS = 256
MAX_CAPTURED_OUTPUT_CHARS = 32_768
DEFAULT_MOL_SVG_WIDTH = 420
DEFAULT_MOL_SVG_HEIGHT = 280
LABEL_STRIP_HEIGHT = 34
DEFAULT_RXN_SVG_WIDTH = 720
DEFAULT_RXN_SVG_HEIGHT = 260
MAX_SVG_DIMENSION = 4096

VALID_QUESTION_TYPES = frozenset(
    {"single_choice", "multi_correct", "numerical", "match_list", "paragraph"}
)

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

EXTERNAL_URL_RE = re.compile(
    r"(?:https?://|ftp://|//|javascript:|vbscript:|data:|file:)", re.IGNORECASE
)
CSS_URL_RE = re.compile(r"url\s*\(", re.IGNORECASE)

DISALLOWED_SVG_TAGS = frozenset(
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


class RdkitSandboxError(Exception):
    """Base hard-failure exception for the RDKit sandbox."""

    @property
    def error_type(self) -> str:
        return type(self).__name__


class InputError(RdkitSandboxError):
    """Raised on malformed stdin JSON or invalid top-level payload structure."""


class ValidationError(RdkitSandboxError):
    """Raised when option uniqueness, answer matching, or payload schema checks fail."""


class InvalidSmilesError(RdkitSandboxError):
    """Raised when SMILES parsing fails or Chem.SanitizeMol rejects valency/structure."""


class ReactionError(RdkitSandboxError):
    """Raised when reaction SMARTS parsing, reactant matching, or product sanitization fails."""


class CipRecursionCapError(RdkitSandboxError, RuntimeError):
    """Raised when CIP maxRecursiveIterations is invalid (>100 or <=0) or exceeded."""


class SvgRenderError(RdkitSandboxError):
    """Raised when SVG parameters are invalid or output SVG violates security invariants."""


class ScriptExitError(RdkitSandboxError):
    """Raised when an executed script calls sys.exit/SystemExit."""


class ScriptTimeoutError(BaseException):
    """Raised via SIGALRM when a sandboxed job exceeds its internal timeout."""


_RAW_ASSIGN_CIP_LABELS = rdCIPLabeler.AssignCIPLabels


def _truncate_output(text: str) -> str:
    if len(text) <= MAX_CAPTURED_OUTPUT_CHARS:
        return text
    return text[:MAX_CAPTURED_OUTPUT_CHARS] + "\n...[truncated]"


def _build_restricted_env() -> dict[str, str]:
    """Construct a minimal child environment stripping host secrets/API keys."""
    safe_path = os.environ.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    return {
        "PATH": safe_path,
        "HOME": "/tmp",
        "TMPDIR": "/tmp",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONPATH": SANDBOX_DIR,
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }


def _resolve_timeout(raw_timeout: Any) -> float:
    if raw_timeout is None:
        env_default = os.environ.get("RDKIT_INTERNAL_TIMEOUT_SECONDS")
        val = float(env_default) if env_default else DEFAULT_INTERNAL_TIMEOUT_SECONDS
    elif isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)):
        raise InputError(f"timeout_seconds must be a number, got {type(raw_timeout).__name__}")
    else:
        val = float(raw_timeout)
    if not math.isfinite(val) or val <= 0:
        raise InputError(f"timeout_seconds must be positive and finite, got {raw_timeout!r}")
    return max(MIN_INTERNAL_TIMEOUT_SECONDS, min(val, MAX_INTERNAL_TIMEOUT_SECONDS))


def validate_cip_iteration_cap(raw_cap: Any) -> int:
    """Validate and enforce the strict Rule 3 maxRecursiveIterations <= 100 ceiling."""
    if raw_cap is None:
        return MAX_CIP_RECURSIVE_ITERATIONS
    if isinstance(raw_cap, bool) or not isinstance(raw_cap, int):
        raise CipRecursionCapError(
            f"maxRecursiveIterations must be an integer in [1, {MAX_CIP_RECURSIVE_ITERATIONS}], "
            f"got {type(raw_cap).__name__}"
        )
    if raw_cap <= 0 or raw_cap > MAX_CIP_RECURSIVE_ITERATIONS:
        raise CipRecursionCapError(
            f"maxRecursiveIterations={raw_cap} violates Section 5 Rule 3 cap "
            f"(must be between 1 and {MAX_CIP_RECURSIVE_ITERATIONS})"
        )
    return raw_cap


@contextlib.contextmanager
def _capture_rdkit_logs():
    """Capture RDKit C++ diagnostic logs without leaking across invocations."""
    rdBase.WrapLogs()
    buf = io.StringIO()
    with contextlib.redirect_stderr(buf):
        yield buf


def validate_and_sanitize_smiles(
    smiles: Any,
    *,
    label: str = "smiles",
    compute_2d: bool = False,
) -> Chem.Mol:
    """Parse SMILES without auto-sanitization, then explicitly run Chem.SanitizeMol.

    Raises InvalidSmilesError on non-string/empty input, SMILES parse failure,
    zero-atom graphs, or any valency/kekulization/sanitization failure.
    """
    if not isinstance(smiles, str) or not smiles.strip():
        raise InvalidSmilesError(f"{label} must be a non-empty SMILES string, got {smiles!r}")
    cleaned = smiles.strip()

    with _capture_rdkit_logs() as log_buf:
        mol = Chem.MolFromSmiles(cleaned, sanitize=False)
        if mol is None:
            log_detail = log_buf.getvalue().strip()
            suffix = f" ({log_detail})" if log_detail else ""
            raise InvalidSmilesError(f"Malformed SMILES for {label}: {cleaned!r}{suffix}")

        if mol.GetNumAtoms() == 0:
            raise InvalidSmilesError(f"SMILES for {label} contains zero atoms: {cleaned!r}")

        problems = Chem.DetectChemistryProblems(mol)
        try:
            Chem.SanitizeMol(mol)
        except Exception as exc:
            problem_msgs = "; ".join(p.Message() for p in problems) if problems else ""
            log_detail = log_buf.getvalue().strip()
            detail = problem_msgs or log_detail or str(exc)
            raise InvalidSmilesError(
                f"Sanitization/valency failure for {label} ({cleaned!r}): {detail}"
            ) from exc

        # Populate double-bond stereo from '/' '\\' directions and strip achiral tags,
        # matching MolFromSmiles(..., sanitize=True) before capped AssignCIPLabels runs.
        Chem.AssignStereochemistry(mol, cleanIt=True, force=True)

        if compute_2d:
            AllChem.Compute2DCoords(mol, clearConfs=True)

    return mol


def assign_cip_stereocenters(
    mol: Chem.Mol,
    *,
    max_recursive_iterations: int | None = MAX_CIP_RECURSIVE_ITERATIONS,
    strict: bool = True,
) -> dict[str, Any]:
    """Assign R/S and E/Z CIP labels using capped Chem.AssignCIPLabels."""
    if mol is None:
        raise InvalidSmilesError("Cannot assign CIP labels to None molecule")
    cap = validate_cip_iteration_cap(max_recursive_iterations)

    # Clear any legacy _CIPCode properties so only capped AssignCIPLabels output is recorded.
    for atom in mol.GetAtoms():
        if atom.HasProp("_CIPCode"):
            atom.ClearProp("_CIPCode")
    for bond in mol.GetBonds():
        if bond.HasProp("_CIPCode"):
            bond.ClearProp("_CIPCode")

    try:
        _RAW_ASSIGN_CIP_LABELS(mol, None, None, cap)
    except RuntimeError as exc:
        if strict:
            raise CipRecursionCapError(
                f"CIP stereocenter assignment exceeded maxRecursiveIterations={cap}: {exc}"
            ) from exc
        return {
            "cip_cap_exceeded": True,
            "max_recursive_iterations": cap,
            "chiral_centers": [],
            "double_bond_stereo": [],
            "cip_labels": {},
            "bond_cip_labels": {},
        }

    chiral_centers: list[dict[str, Any]] = []
    for atom in mol.GetAtoms():
        has_cip = atom.HasProp("_CIPCode")
        chiral_tag = atom.GetChiralTag()
        if has_cip or chiral_tag != Chem.rdchem.ChiralType.CHI_UNSPECIFIED:
            cip_code = atom.GetProp("_CIPCode") if has_cip else None
            chiral_centers.append(
                {
                    "atom_idx": atom.GetIdx(),
                    "symbol": atom.GetSymbol(),
                    "cip_label": cip_code,
                    "chiral_tag": str(chiral_tag),
                }
            )

    double_bond_stereo: list[dict[str, Any]] = []
    stereo_bond_types = {
        Chem.rdchem.BondStereo.STEREOE,
        Chem.rdchem.BondStereo.STEREOZ,
        Chem.rdchem.BondStereo.STEREOCIS,
        Chem.rdchem.BondStereo.STEREOTRANS,
        Chem.rdchem.BondStereo.STEREOANY,
    }
    for bond in mol.GetBonds():
        has_cip = bond.HasProp("_CIPCode")
        stereo = bond.GetStereo()
        if has_cip or stereo in stereo_bond_types:
            bond_cip = bond.GetProp("_CIPCode") if has_cip else None
            double_bond_stereo.append(
                {
                    "bond_idx": bond.GetIdx(),
                    "begin_atom_idx": bond.GetBeginAtomIdx(),
                    "end_atom_idx": bond.GetEndAtomIdx(),
                    "cip_label": bond_cip,
                    "stereo": str(stereo),
                }
            )

    return {
        "cip_cap_exceeded": False,
        "max_recursive_iterations": cap,
        "chiral_centers": chiral_centers,
        "double_bond_stereo": double_bond_stereo,
        "cip_labels": {
            str(entry["atom_idx"]): entry["cip_label"]
            for entry in chiral_centers
            if entry["cip_label"] is not None
        },
        "bond_cip_labels": {
            str(entry["bond_idx"]): entry["cip_label"]
            for entry in double_bond_stereo
            if entry["cip_label"] is not None
        },
    }


def _summarize_sanitized_mol(
    mol: Chem.Mol,
    *,
    input_smiles: str | None = None,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> dict[str, Any]:
    cip_info = assign_cip_stereocenters(
        mol,
        max_recursive_iterations=max_recursive_iterations,
        strict=strict_cip,
    )
    canonical_smiles = Chem.MolToSmiles(mol, isomericSmiles=True, canonical=True)
    return {
        "input_smiles": input_smiles if input_smiles is not None else canonical_smiles,
        "canonical_smiles": canonical_smiles,
        "molecular_formula": rdMolDescriptors.CalcMolFormula(mol),
        "num_atoms": mol.GetNumAtoms(),
        "num_heavy_atoms": mol.GetNumHeavyAtoms(),
        **cip_info,
    }


def analyze_smiles(
    smiles: str,
    *,
    label: str = "smiles",
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> dict[str, Any]:
    """Validate SMILES with Chem.SanitizeMol and compute capped CIP stereochemistry summary."""
    mol = validate_and_sanitize_smiles(smiles, label=label)
    return _summarize_sanitized_mol(
        mol,
        input_smiles=smiles.strip(),
        max_recursive_iterations=max_recursive_iterations,
        strict_cip=strict_cip,
    )


def _parse_reaction_smarts(reaction_smarts: Any) -> AllChem.ChemicalReaction:
    if not isinstance(reaction_smarts, str) or not reaction_smarts.strip():
        raise ReactionError("reaction_smarts must be a non-empty string")
    cleaned = reaction_smarts.strip()
    if ">>" not in cleaned:
        raise ReactionError(f"reaction_smarts must contain '>>' separator: {cleaned!r}")

    with _capture_rdkit_logs() as log_buf:
        try:
            rxn = AllChem.ReactionFromSmarts(cleaned)
        except Exception as exc:
            detail = log_buf.getvalue().strip() or str(exc)
            raise ReactionError(f"Failed to parse reaction SMARTS {cleaned!r}: {detail}") from exc

        if rxn is None:
            detail = log_buf.getvalue().strip()
            suffix = f" ({detail})" if detail else ""
            raise ReactionError(f"AllChem.ReactionFromSmarts returned None for {cleaned!r}{suffix}")

        n_warnings, n_errors = rxn.Validate()
        if n_errors > 0:
            detail = log_buf.getvalue().strip()
            raise ReactionError(
                f"Reaction SMARTS validation failed with {n_errors} error(s) "
                f"(warnings={n_warnings}) for {cleaned!r}: {detail}"
            )
    return rxn


def run_reaction_step(
    reaction_smarts: str,
    reactants: Sequence[str],
    *,
    explicit_hs: bool = False,
    max_products: int = MAX_REACTION_PRODUCTS,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
    step_label: str | None = None,
) -> dict[str, Any]:
    """Execute one chemical reaction step via ReactionFromSmarts/RunReactants and sanitize products."""
    if not isinstance(reactants, Sequence) or isinstance(reactants, (str, bytes)):
        raise ReactionError("reactants must be a sequence of SMILES strings")
    if len(reactants) == 0:
        raise ReactionError("reactants must contain at least one SMILES string")
    if isinstance(max_products, bool) or not isinstance(max_products, int) or max_products <= 0:
        raise ReactionError(f"max_products must be a positive integer, got {max_products!r}")

    cap = validate_cip_iteration_cap(max_recursive_iterations)
    rxn = _parse_reaction_smarts(reaction_smarts)
    reactant_mols = [
        validate_and_sanitize_smiles(smi, label=f"reactants[{idx}]")
        for idx, smi in enumerate(reactants)
    ]

    expected_reactants = rxn.GetNumReactantTemplates()
    if len(reactant_mols) != expected_reactants:
        raise ReactionError(
            f"Reaction requires {expected_reactants} reactant(s), got {len(reactant_mols)}"
        )

    exec_mols = tuple(Chem.AddHs(m) if explicit_hs else m for m in reactant_mols)
    bounded_max = min(max_products, MAX_REACTION_PRODUCTS)

    with _capture_rdkit_logs():
        raw_product_sets = rxn.RunReactants(exec_mols, maxProducts=bounded_max)

    if not raw_product_sets:
        raise ReactionError(
            f"Reaction SMARTS {reaction_smarts.strip()!r} produced zero matches for reactants {list(reactants)!r}"
        )

    unique_sets: list[list[dict[str, Any]]] = []
    seen_canonical_tuples: set[tuple[str, ...]] = set()

    for set_idx, product_tuple in enumerate(raw_product_sets):
        sanitized_details: list[dict[str, Any]] = []
        canonical_key: list[str] = []
        for prod_idx, prod_mol in enumerate(product_tuple):
            mol_copy = Chem.Mol(prod_mol)
            try:
                Chem.SanitizeMol(mol_copy)
                if explicit_hs:
                    mol_copy = Chem.RemoveHs(mol_copy)
                    Chem.SanitizeMol(mol_copy)
                Chem.AssignStereochemistry(mol_copy, cleanIt=True, force=True)
            except Exception as exc:
                raise ReactionError(
                    f"Generated product[{set_idx}][{prod_idx}] failed Chem.SanitizeMol: {exc}"
                ) from exc

            summary = _summarize_sanitized_mol(
                mol_copy,
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            sanitized_details.append(summary)
            canonical_key.append(summary["canonical_smiles"])

        key_tuple = tuple(canonical_key)
        if key_tuple not in seen_canonical_tuples:
            seen_canonical_tuples.add(key_tuple)
            unique_sets.append(sanitized_details)

    primary_details = unique_sets[0]
    return {
        "reaction_smarts": reaction_smarts.strip(),
        "label": step_label,
        "reactants": [Chem.MolToSmiles(m, isomericSmiles=True, canonical=True) for m in reactant_mols],
        "num_raw_product_sets": len(raw_product_sets),
        "product_sets": unique_sets,
        "primary_products": [item["canonical_smiles"] for item in primary_details],
        "primary_product_details": primary_details,
    }


def run_reaction_pipeline(
    steps: Sequence[Mapping[str, Any]],
    *,
    initial_reactants: Sequence[str] | None = None,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> dict[str, Any]:
    """Execute a sequential multi-step organic synthesis pipeline."""
    if not isinstance(steps, Sequence) or isinstance(steps, (str, bytes)) or len(steps) == 0:
        raise ReactionError("steps must be a non-empty sequence of reaction step objects")

    cap = validate_cip_iteration_cap(max_recursive_iterations)
    carried_products: list[str] | None = list(initial_reactants) if initial_reactants is not None else None
    step_results: list[dict[str, Any]] = []

    for idx, step in enumerate(steps):
        if not isinstance(step, Mapping):
            raise ReactionError(f"steps[{idx}] must be an object/mapping")
        smarts = step.get("reaction_smarts")
        explicit_hs = bool(step.get("explicit_hs", False))
        max_products = step.get("max_products", MAX_REACTION_PRODUCTS)
        step_label = step.get("label") or step.get("reagent_label")

        if step.get("reactants") is not None:
            step_reactants = list(step["reactants"])
        elif carried_products is not None:
            co_reactants = step.get("co_reactants") or step.get("reagent_smiles") or []
            if isinstance(co_reactants, (str, bytes)) or not isinstance(co_reactants, Sequence):
                raise ReactionError(f"steps[{idx}].co_reactants must be a sequence of SMILES")
            if idx == 0:
                step_reactants = list(carried_products) + list(co_reactants)
            else:
                set_idx = step.get("select_set_index", 0)
                prod_idx = step.get("select_product_index", 0)
                prev_sets = step_results[-1]["product_sets"]
                if not isinstance(set_idx, int) or set_idx < 0 or set_idx >= len(prev_sets):
                    raise ReactionError(f"steps[{idx}].select_set_index={set_idx} out of range")
                prev_prods = prev_sets[set_idx]
                if not isinstance(prod_idx, int) or prod_idx < 0 or prod_idx >= len(prev_prods):
                    raise ReactionError(f"steps[{idx}].select_product_index={prod_idx} out of range")
                step_reactants = [prev_prods[prod_idx]["canonical_smiles"], *co_reactants]
        else:
            raise ReactionError(
                f"steps[{idx}] has no reactants and no initial_reactants/previous step output"
            )

        res = run_reaction_step(
            smarts,
            step_reactants,
            explicit_hs=explicit_hs,
            max_products=max_products,
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
            step_label=str(step_label) if step_label is not None else None,
        )
        step_results.append(res)
        carried_products = res["primary_products"]

    last_step = step_results[-1]
    return {
        "steps": step_results,
        "final_products": last_step["primary_products"],
        "final_product_details": last_step["primary_product_details"],
    }


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _validate_svg_dimensions(width: Any, height: Any) -> tuple[int, int]:
    for name, val in (("width", width), ("height", height)):
        if isinstance(val, bool) or not isinstance(val, int) or val <= 0 or val > MAX_SVG_DIMENSION:
            raise SvgRenderError(
                f"SVG {name} must be an integer in [1, {MAX_SVG_DIMENSION}], got {val!r}"
            )
    return width, height


def validate_svg_security(svg_markup: str) -> None:
    """Assert standalone SVG has explicit valid viewBox and zero scripts or external URLs."""
    if not isinstance(svg_markup, str) or not svg_markup.strip():
        raise SvgRenderError("SVG markup must be a non-empty string")
    lower = svg_markup.lower()
    if "<!doctype" in lower or "<!entity" in lower:
        raise SvgRenderError("DOCTYPE and ENTITY declarations are forbidden in SVG")

    try:
        root = ET.fromstring(svg_markup)
    except ET.ParseError as exc:
        raise SvgRenderError(f"Malformed SVG XML: {exc}") from exc

    if _local_name(root.tag) != "svg":
        raise SvgRenderError(f"Root element must be <svg>, got <{root.tag}>")

    vb = root.attrib.get("viewBox")
    if not vb:
        raise SvgRenderError("SVG root element must define an explicit viewBox")
    vb_parts = vb.split()
    if len(vb_parts) != 4:
        raise SvgRenderError(f"Invalid SVG viewBox {vb!r}")
    try:
        _, _, vb_w, vb_h = (float(part) for part in vb_parts)
    except ValueError as exc:
        raise SvgRenderError(f"Non-numeric SVG viewBox {vb!r}") from exc
    if not (math.isfinite(vb_w) and math.isfinite(vb_h) and vb_w > 0 and vb_h > 0):
        raise SvgRenderError(f"SVG viewBox dimensions must be positive, got {vb!r}")

    for elem in root.iter():
        lname = _local_name(elem.tag)
        if lname in DISALLOWED_SVG_TAGS or lname not in ALLOWED_SVG_TAGS:
            raise SvgRenderError(f"Disallowed SVG tag <{lname}> detected")

        for attr_name, attr_val in elem.attrib.items():
            attr_l = _local_name(attr_name)
            if attr_l.startswith("on"):
                raise SvgRenderError(f"Disallowed SVG event handler attribute: {attr_name!r}")
            if attr_l in {"href", "xlink:href", "src"} and not attr_val.startswith("#"):
                raise SvgRenderError(f"External reference disallowed in {attr_name!r}")
            if EXTERNAL_URL_RE.search(attr_val):
                raise SvgRenderError(
                    f"External URL or script URI disallowed in attribute {attr_name!r}"
                )
            if CSS_URL_RE.search(attr_val):
                inner = attr_val[attr_val.lower().find("url(") + 4 :].strip()
                if not inner.startswith(("#", "'#", '"#')):
                    raise SvgRenderError(
                        f"Non-local CSS url() reference disallowed in {attr_name!r}: {attr_val!r}"
                    )


def _clean_and_validate_rdkit_svg(raw_svg: str, width: int, height: int) -> str:
    """Normalize MolDraw2DSVG XML to deterministic standalone SVG and enforce security invariants."""
    if not isinstance(raw_svg, str) or not raw_svg.strip():
        raise SvgRenderError("MolDraw2DSVG produced empty SVG output")
    try:
        root = ET.fromstring(raw_svg)
    except ET.ParseError as exc:
        raise SvgRenderError(f"MolDraw2DSVG produced invalid XML: {exc}") from exc

    if not root.attrib.get("viewBox"):
        root.set("viewBox", f"0 0 {width} {height}")

    cleaned_svg = ET.tostring(root, encoding="unicode")
    validate_svg_security(cleaned_svg)
    return cleaned_svg


def _configure_draw_options(drawer: rdMolDraw2D.MolDraw2DSVG, *, include_cip_labels: bool) -> None:
    opts = drawer.drawOptions()
    opts.addStereoAnnotation = bool(include_cip_labels)
    opts.addAtomIndices = False
    opts.dummiesAreAttachments = True
    opts.fixedBondLength = 30.0
    opts.padding = 0.06


def _append_svg_caption(
    raw_svg: str,
    width: int,
    mol_height: int,
    total_height: int,
    caption: str,
) -> str:
    """Extend `raw_svg` vertically to `total_height` and draw a centered `<text>` caption."""
    try:
        root = ET.fromstring(raw_svg)
    except ET.ParseError as exc:
        raise SvgRenderError(f"MolDraw2DSVG produced invalid XML: {exc}") from exc

    root.set("width", f"{width}px")
    root.set("height", f"{total_height}px")
    root.set("viewBox", f"0 0 {width} {total_height}")

    ET.SubElement(
        root,
        f"{{{SVG_NS}}}rect",
        {
            "x": "0.0",
            "y": f"{mol_height:.1f}",
            "width": f"{width:.1f}",
            "height": f"{total_height - mol_height:.1f}",
            "style": "opacity:1.0;fill:#FFFFFF;stroke:none",
        },
    )
    text_el = ET.SubElement(
        root,
        f"{{{SVG_NS}}}text",
        {
            "x": f"{width / 2:.1f}",
            "y": f"{mol_height + 23:.1f}",
            "text-anchor": "middle",
            "font-family": "sans-serif",
            "font-size": "16",
            "font-weight": "600",
            "fill": "#111111",
        },
    )
    text_el.text = caption
    return ET.tostring(root, encoding="unicode")


def render_molecule_svg(
    smiles: str,
    *,
    width: int = DEFAULT_MOL_SVG_WIDTH,
    height: int = DEFAULT_MOL_SVG_HEIGHT,
    legend: str = "",
    include_cip_labels: bool = True,
    highlight_atoms: Sequence[int] | None = None,
    kekulize: bool = True,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> str:
    """Render a deterministic 2D molecular SVG using MolDraw2DSVG."""
    w, h = _validate_svg_dimensions(width, height)
    if not isinstance(legend, str):
        raise SvgRenderError(f"legend must be a string, got {type(legend).__name__}")
    if EXTERNAL_URL_RE.search(legend):
        raise SvgRenderError("External URL references are forbidden in SVG legend")

    clean_legend = legend.strip()
    mol = validate_and_sanitize_smiles(smiles, label="render_smiles", compute_2d=True)
    if include_cip_labels:
        assign_cip_stereocenters(
            mol,
            max_recursive_iterations=max_recursive_iterations,
            strict=strict_cip,
        )

    prepared = rdMolDraw2D.PrepareMolForDrawing(mol, kekulize=kekulize)
    hl_list: list[int] = []
    if highlight_atoms is not None:
        if isinstance(highlight_atoms, (str, bytes)) or not isinstance(highlight_atoms, Sequence):
            raise SvgRenderError("highlight_atoms must be a sequence of atom indices")
        num_atoms = prepared.GetNumAtoms()
        for idx in highlight_atoms:
            if isinstance(idx, bool) or not isinstance(idx, int) or idx < 0 or idx >= num_atoms:
                raise SvgRenderError(
                    f"highlight_atoms index {idx!r} out of bounds for molecule with {num_atoms} atoms"
                )
            hl_list.append(idx)

    use_caption_strip = bool(clean_legend) and h > LABEL_STRIP_HEIGHT + 40
    mol_h = h - LABEL_STRIP_HEIGHT if use_caption_strip else h
    drawer = rdMolDraw2D.MolDraw2DSVG(w, mol_h)
    _configure_draw_options(drawer, include_cip_labels=include_cip_labels)
    drawer.DrawMolecule(
        prepared,
        legend="" if use_caption_strip else clean_legend,
        highlightAtoms=hl_list,
    )
    drawer.FinishDrawing()
    raw_svg = drawer.GetDrawingText()
    if use_caption_strip:
        raw_svg = _append_svg_caption(raw_svg, w, mol_h, h, clean_legend)
    return _clean_and_validate_rdkit_svg(raw_svg, w, h)


def render_molecules_grid_svg(
    targets: Sequence[tuple[str, str]],
    *,
    panel_width: int = DEFAULT_MOL_SVG_WIDTH,
    panel_height: int = DEFAULT_MOL_SVG_HEIGHT,
    include_cip_labels: bool = True,
    kekulize: bool = True,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> str:
    """Render one or more stem/reactant 2D molecules into a single standalone SVG."""
    if not targets:
        raise SvgRenderError("render_molecules_grid_svg requires at least one SMILES target")
    if len(targets) == 1:
        smi, legend = targets[0]
        return render_molecule_svg(
            smi,
            width=panel_width,
            height=panel_height,
            legend=legend,
            include_cip_labels=include_cip_labels,
            kekulize=kekulize,
            max_recursive_iterations=max_recursive_iterations,
            strict_cip=strict_cip,
        )

    pw, ph = _validate_svg_dimensions(panel_width, panel_height)
    cap = validate_cip_iteration_cap(max_recursive_iterations)
    cols = min(len(targets), 2)
    rows = math.ceil(len(targets) / cols)
    total_w = cols * pw
    total_h = rows * ph

    grid_root = ET.Element(
        f"{{{SVG_NS}}}svg",
        {
            "version": "1.1",
            "width": f"{total_w}px",
            "height": f"{total_h}px",
            "viewBox": f"0 0 {total_w} {total_h}",
        },
    )
    ET.SubElement(
        grid_root,
        f"{{{SVG_NS}}}rect",
        {
            "x": "0.0",
            "y": "0.0",
            "width": f"{total_w:.1f}",
            "height": f"{total_h:.1f}",
            "style": "opacity:1.0;fill:#FFFFFF;stroke:none",
        },
    )

    for idx, (smi, legend) in enumerate(targets):
        if not isinstance(legend, str):
            raise SvgRenderError(f"legend must be a string, got {type(legend).__name__}")
        if EXTERNAL_URL_RE.search(legend):
            raise SvgRenderError("External URL references are forbidden in SVG legend")
        tile_svg = render_molecule_svg(
            smi,
            width=pw,
            height=ph,
            legend=legend,
            include_cip_labels=include_cip_labels,
            kekulize=kekulize,
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
        )
        tile_root = ET.fromstring(tile_svg)
        col = idx % cols
        row = idx // cols
        group = ET.SubElement(
            grid_root,
            f"{{{SVG_NS}}}g",
            {"transform": f"translate({col * pw}, {row * ph})"},
        )
        for child in list(tile_root):
            group.append(child)

    return _clean_and_validate_rdkit_svg(
        ET.tostring(grid_root, encoding="unicode"),
        total_w,
        total_h,
    )


def render_reaction_svg(
    *,
    reaction_smarts: str | None = None,
    reactants: Sequence[str] | None = None,
    products: Sequence[str] | None = None,
    agents: Sequence[str] | None = None,
    explicit_hs: bool = False,
    width: int = DEFAULT_RXN_SVG_WIDTH,
    height: int = DEFAULT_RXN_SVG_HEIGHT,
    highlight_by_reactant: bool = False,
    include_cip_labels: bool = True,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
    strict_cip: bool = True,
) -> str:
    """Render a deterministic 2D chemical reaction-scheme SVG using MolDraw2DSVG."""
    w, h = _validate_svg_dimensions(width, height)
    cap = validate_cip_iteration_cap(max_recursive_iterations)

    resolved_products = list(products) if products is not None else None
    if reactants is not None and resolved_products is None and reaction_smarts is not None:
        rxn_res = run_reaction_step(
            reaction_smarts,
            reactants,
            explicit_hs=explicit_hs,
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
        )
        resolved_products = rxn_res["primary_products"]

    if reactants is not None or resolved_products is not None:
        if not reactants or not resolved_products:
            raise SvgRenderError(
                "Rendering a concrete reaction SVG requires non-empty reactants and products "
                "(or reactants + reaction_smarts)"
            )
        rxn_obj = AllChem.ChemicalReaction()
        for idx, smi in enumerate(reactants):
            rmol = validate_and_sanitize_smiles(smi, label=f"reactants[{idx}]", compute_2d=True)
            if include_cip_labels:
                assign_cip_stereocenters(rmol, max_recursive_iterations=cap, strict=strict_cip)
            rxn_obj.AddReactantTemplate(rdMolDraw2D.PrepareMolForDrawing(rmol))

        for idx, smi in enumerate(agents or []):
            amol = validate_and_sanitize_smiles(smi, label=f"agents[{idx}]", compute_2d=True)
            rxn_obj.AddAgentTemplate(rdMolDraw2D.PrepareMolForDrawing(amol))

        for idx, smi in enumerate(resolved_products):
            pmol = validate_and_sanitize_smiles(smi, label=f"products[{idx}]", compute_2d=True)
            if include_cip_labels:
                assign_cip_stereocenters(pmol, max_recursive_iterations=cap, strict=strict_cip)
            rxn_obj.AddProductTemplate(rdMolDraw2D.PrepareMolForDrawing(pmol))
    elif reaction_smarts is not None:
        rxn_obj = _parse_reaction_smarts(reaction_smarts)
    else:
        raise SvgRenderError(
            "render_reaction_svg requires either reaction_smarts or concrete reactants + products"
        )

    drawer = rdMolDraw2D.MolDraw2DSVG(w, h)
    _configure_draw_options(drawer, include_cip_labels=include_cip_labels)
    drawer.DrawReaction(rxn_obj, highlightByReactant=bool(highlight_by_reactant))
    drawer.FinishDrawing()
    return _clean_and_validate_rdkit_svg(drawer.GetDrawingText(), w, h)


def _validate_smiles_options(
    options: Mapping[str, Any],
    *,
    correct_answer_smiles: str | Sequence[str] | None = None,
    max_recursive_iterations: int = MAX_CIP_RECURSIVE_ITERATIONS,
) -> dict[str, Any]:
    """Validate SMILES options with Chem.SanitizeMol and enforce canonical uniqueness."""
    if not isinstance(options, Mapping) or len(options) < 2:
        raise ValidationError("options_smiles must be a mapping with at least 2 options")

    analyzed: dict[str, dict[str, Any]] = {}
    canonical_to_key: dict[str, str] = {}
    for key, smi in options.items():
        if not isinstance(key, str) or not key.strip():
            raise ValidationError(f"Option key must be a non-empty string, got {key!r}")
        summary = analyze_smiles(
            smi,
            label=f"options[{key!r}]",
            max_recursive_iterations=max_recursive_iterations,
        )
        canon = summary["canonical_smiles"]
        if canon in canonical_to_key:
            raise ValidationError(
                f"Duplicate molecule across options {canonical_to_key[canon]!r} and {key!r}: {canon}"
            )
        canonical_to_key[canon] = key
        analyzed[key] = summary

    if correct_answer_smiles is not None:
        expected_list = (
            [correct_answer_smiles]
            if isinstance(correct_answer_smiles, str)
            else list(correct_answer_smiles)
        )
        expected_canon = {
            analyze_smiles(
                smi,
                label="correct_answer_smiles",
                max_recursive_iterations=max_recursive_iterations,
            )["canonical_smiles"]
            for smi in expected_list
        }
        missing = expected_canon - set(canonical_to_key.keys())
        if missing:
            raise ValidationError(
                f"correct_answer_smiles {sorted(missing)} not found among options_smiles"
            )

    return {"options": analyzed, "unique_canonical_smiles": list(canonical_to_key.keys())}


def _install_script_cip_cap_guard() -> None:
    """Wrap Chem.AssignCIPLabels inside script mode so maxRecursiveIterations <= 100 cannot be bypassed."""

    def _capped_assign_cip_labels(
        mol: Chem.Mol,
        atomsToLabel: Any = None,
        bondsToLabel: Any = None,
        maxRecursiveIterations: Any = None,
    ) -> None:
        cap = validate_cip_iteration_cap(maxRecursiveIterations)
        try:
            _RAW_ASSIGN_CIP_LABELS(mol, atomsToLabel, bondsToLabel, cap)
        except RuntimeError as exc:
            raise CipRecursionCapError(
                f"CIP stereocenter assignment exceeded maxRecursiveIterations={cap}: {exc}"
            ) from exc

    Chem.AssignCIPLabels = _capped_assign_cip_labels
    rdCIPLabeler.AssignCIPLabels = _capped_assign_cip_labels


def _validate_input_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        raise InputError("Stdin JSON payload must be a JSON object")

    question_type = payload.get("question_type")
    if question_type is not None:
        if not isinstance(question_type, str) or question_type not in VALID_QUESTION_TYPES:
            raise InputError(
                f"Invalid question_type {question_type!r}; expected one of {sorted(VALID_QUESTION_TYPES)}"
            )

    script = payload.get("script")
    if script is not None and (not isinstance(script, str) or not script.strip()):
        raise InputError("'script' must be a non-empty Python/RDKit source string when provided")

    cap = validate_cip_iteration_cap(payload.get("max_recursive_iterations"))
    timeout_seconds = _resolve_timeout(payload.get("timeout_seconds"))

    has_declarative_work = any(
        payload.get(k) is not None
        for k in (
            "smiles",
            "stem_smiles",
            "molecules",
            "reaction_smarts",
            "steps",
            "reactants",
            "products",
            "render",
            "options_smiles",
        )
    )
    if script is None and not has_declarative_work:
        raise InputError(
            "Payload must supply 'script' or a declarative RDKit task "
            "(smiles, stem_smiles, molecules, reaction_smarts, steps, render, options_smiles)"
        )

    out = dict(payload)
    out["max_recursive_iterations"] = cap
    out["timeout_seconds"] = timeout_seconds
    return out


VALID_MOLECULE_ROLES = frozenset({"reactant", "product"})


def _analyze_molecule_entry(
    entry: Any,
    *,
    label: str,
    max_recursive_iterations: int,
    strict_cip: bool,
) -> tuple[dict[str, Any], str, str | None, str | None]:
    """Analyze either a SMILES string or a `{smiles, role, label}` molecule descriptor."""
    if isinstance(entry, str):
        summary = analyze_smiles(
            entry,
            label=label,
            max_recursive_iterations=max_recursive_iterations,
            strict_cip=strict_cip,
        )
        return summary, entry, None, None

    if isinstance(entry, Mapping):
        smi = entry.get("smiles")
        if not isinstance(smi, str) or not smi.strip():
            raise InputError(f"{label}.smiles must be a non-empty SMILES string")
        role = entry.get("role")
        if role not in VALID_MOLECULE_ROLES:
            raise InputError(
                f"{label}.role must be 'reactant' or 'product', got {role!r}"
            )
        mol_label = entry.get("label")
        if mol_label is not None and not isinstance(mol_label, str):
            raise InputError(f"{label}.label must be a string when provided")
        summary = analyze_smiles(
            smi,
            label=label,
            max_recursive_iterations=max_recursive_iterations,
            strict_cip=strict_cip,
        )
        summary["role"] = role
        if mol_label:
            summary["label"] = mol_label
        return summary, smi, role, mol_label

    raise InputError(
        f"{label} must be a SMILES string or a {{smiles, role}} object"
    )


def _filter_non_product_stem_targets(
    targets: Sequence[tuple[str, str]],
    *,
    forbidden_product_canonicals: set[str],
    max_recursive_iterations: int,
    strict_cip: bool,
) -> list[tuple[str, str]]:
    """Exclude any molecule whose canonical SMILES matches a verified product."""
    if not forbidden_product_canonicals:
        return list(targets)
    kept: list[tuple[str, str]] = []
    for idx, (smi, legend) in enumerate(targets):
        canon = analyze_smiles(
            smi,
            label=f"stem_target[{idx}]",
            max_recursive_iterations=max_recursive_iterations,
            strict_cip=strict_cip,
        )["canonical_smiles"]
        if canon not in forbidden_product_canonicals:
            kept.append((smi, legend))
    return kept


def _execute_declarative_job(payload: dict[str, Any]) -> dict[str, Any]:
    cap = int(payload["max_recursive_iterations"])
    strict_cip = bool(payload.get("strict_cip", True))
    render_flag = bool(payload.get("render_svg", False))
    stem_only_svg = bool(payload.get("stem_only_svg", False))
    render_spec = payload.get("render")
    if render_spec is not None and not isinstance(render_spec, Mapping):
        raise InputError("'render' must be a JSON object when provided")

    response: dict[str, Any] = {
        "ok": True,
        "status": "passed",
        "cip_max_recursive_iterations": cap,
    }
    if payload.get("question_type") is not None:
        response["question_type"] = payload["question_type"]

    stem_targets: list[tuple[str, str]] = []
    role_reactant_targets: list[tuple[str, str]] = []
    has_explicit_stem_smiles = payload.get("stem_smiles") is not None
    has_role_annotated_molecules = False
    forbidden_product_canonicals: set[str] = set()

    if payload.get("smiles") is not None:
        mol_summary = analyze_smiles(
            payload["smiles"],
            label="smiles",
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
        )
        response["molecule"] = mol_summary
        if (
            render_flag
            and render_spec is None
            and not stem_only_svg
            and not has_explicit_stem_smiles
        ):
            response["diagram_svg"] = render_molecule_svg(
                payload["smiles"],
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )

    if has_explicit_stem_smiles:
        raw_stem = payload["stem_smiles"]
        if isinstance(raw_stem, (str, bytes)) or not isinstance(raw_stem, Sequence):
            raise InputError("'stem_smiles' must be a list of SMILES strings")
        stem_summaries: list[dict[str, Any]] = []
        for idx, smi in enumerate(raw_stem):
            summary = analyze_smiles(
                smi,
                label=f"stem_smiles[{idx}]",
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            stem_summaries.append(summary)
            stem_targets.append((smi, ""))
        response["stem_molecules"] = stem_summaries

    label_by_canonical: dict[str, str] = {}

    if payload.get("molecules") is not None:
        raw_mols = payload["molecules"]
        if isinstance(raw_mols, Mapping):
            analyzed_map: dict[str, dict[str, Any]] = {}
            svg_targets_map: dict[str, tuple[str, str]] = {}
            for k, entry in raw_mols.items():
                key_str = str(k)
                summary, smi, role, mol_label = _analyze_molecule_entry(
                    entry,
                    label=f"molecules[{key_str!r}]",
                    max_recursive_iterations=cap,
                    strict_cip=strict_cip,
                )
                analyzed_map[key_str] = summary
                clean_label = mol_label.strip() if mol_label else ""
                if clean_label:
                    label_by_canonical.setdefault(summary["canonical_smiles"], clean_label)
                if role is not None:
                    has_role_annotated_molecules = True
                    if role == "reactant":
                        role_reactant_targets.append((smi, clean_label))
                        svg_targets_map[key_str] = (
                            smi,
                            clean_label or f"Compound {len(svg_targets_map) + 1}",
                        )
                    else:
                        forbidden_product_canonicals.add(summary["canonical_smiles"])
                elif not stem_only_svg and not has_explicit_stem_smiles:
                    svg_targets_map[key_str] = (smi, clean_label)
            response["molecules"] = analyzed_map
            if render_flag and svg_targets_map and (not stem_only_svg or has_role_annotated_molecules):
                response["molecule_svgs"] = {
                    k: render_molecule_svg(
                        smi,
                        legend=mol_caption,
                        max_recursive_iterations=cap,
                        strict_cip=strict_cip,
                    )
                    for k, (smi, mol_caption) in svg_targets_map.items()
                }
        elif isinstance(raw_mols, Sequence) and not isinstance(raw_mols, (str, bytes)):
            analyzed_list: list[dict[str, Any]] = []
            svg_targets_list: list[tuple[str, str]] = []
            for idx, entry in enumerate(raw_mols):
                summary, smi, role, mol_label = _analyze_molecule_entry(
                    entry,
                    label=f"molecules[{idx}]",
                    max_recursive_iterations=cap,
                    strict_cip=strict_cip,
                )
                analyzed_list.append(summary)
                clean_label = mol_label.strip() if mol_label else ""
                if clean_label:
                    label_by_canonical.setdefault(summary["canonical_smiles"], clean_label)
                if role is not None:
                    has_role_annotated_molecules = True
                    if role == "reactant":
                        role_reactant_targets.append((smi, clean_label))
                        svg_targets_list.append(
                            (smi, clean_label or f"Compound {len(svg_targets_list) + 1}")
                        )
                    else:
                        forbidden_product_canonicals.add(summary["canonical_smiles"])
                elif not stem_only_svg and not has_explicit_stem_smiles:
                    svg_targets_list.append((smi, clean_label))
            response["molecules"] = analyzed_list
            if render_flag and svg_targets_list and (not stem_only_svg or has_role_annotated_molecules):
                response["molecule_svgs"] = [
                    render_molecule_svg(
                        smi,
                        legend=mol_caption,
                        max_recursive_iterations=cap,
                        strict_cip=strict_cip,
                    )
                    for smi, mol_caption in svg_targets_list
                ]
        else:
            raise InputError("'molecules' must be a list or mapping of SMILES strings or molecule objects")

    if payload.get("products") is not None:
        raw_products = payload["products"]
        if isinstance(raw_products, (str, bytes)) or not isinstance(raw_products, Sequence):
            raise InputError("'products' must be a list of SMILES strings")
        explicit_product_details: list[dict[str, Any]] = []
        for idx, smi in enumerate(raw_products):
            p_summary = analyze_smiles(
                smi,
                label=f"products[{idx}]",
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            explicit_product_details.append(p_summary)
            forbidden_product_canonicals.add(p_summary["canonical_smiles"])
        if payload.get("steps") is None and payload.get("reaction_smarts") is None:
            response["products"] = [p["canonical_smiles"] for p in explicit_product_details]
            response["product_details"] = explicit_product_details

    allow_reaction_svg = (
        not stem_only_svg
        and not has_explicit_stem_smiles
        and not has_role_annotated_molecules
    )

    if payload.get("steps") is not None:
        pipeline_res = run_reaction_pipeline(
            payload["steps"],
            initial_reactants=payload.get("reactants")
            or ([payload["smiles"]] if payload.get("smiles") is not None else None),
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
        )
        response["pipeline"] = pipeline_res
        response["products"] = pipeline_res["final_products"]
        response["product_details"] = pipeline_res["final_product_details"]
        for p_detail in pipeline_res["final_product_details"]:
            forbidden_product_canonicals.add(p_detail["canonical_smiles"])
        if render_flag and render_spec is None and allow_reaction_svg:
            first_step = pipeline_res["steps"][0]
            last_step = pipeline_res["steps"][-1]
            response["reaction_svg"] = render_reaction_svg(
                reactants=first_step["reactants"],
                products=last_step["primary_products"],
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            response["diagram_svg"] = response["reaction_svg"]
    elif payload.get("reaction_smarts") is not None:
        if payload.get("reactants") is not None:
            rxn_res = run_reaction_step(
                payload["reaction_smarts"],
                payload["reactants"],
                explicit_hs=bool(payload.get("explicit_hs", False)),
                max_products=payload.get("max_products", MAX_REACTION_PRODUCTS),
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            response["reaction"] = rxn_res
            response["products"] = rxn_res["primary_products"]
            response["product_details"] = rxn_res["primary_product_details"]
            for p_detail in rxn_res["primary_product_details"]:
                forbidden_product_canonicals.add(p_detail["canonical_smiles"])
            if render_flag and render_spec is None and allow_reaction_svg:
                response["reaction_svg"] = render_reaction_svg(
                    reactants=rxn_res["reactants"],
                    products=rxn_res["primary_products"],
                    agents=payload.get("agents"),
                    max_recursive_iterations=cap,
                    strict_cip=strict_cip,
                )
                response["diagram_svg"] = response["reaction_svg"]
        else:
            # Validate reaction SMARTS syntax even when reactants are omitted.
            _parse_reaction_smarts(payload["reaction_smarts"])
            response["reaction_smarts"] = payload["reaction_smarts"].strip()
            if render_flag and render_spec is None and allow_reaction_svg:
                response["reaction_svg"] = render_reaction_svg(
                    reaction_smarts=payload["reaction_smarts"],
                    max_recursive_iterations=cap,
                    strict_cip=strict_cip,
                )
                response["diagram_svg"] = response["reaction_svg"]

    if payload.get("options_smiles") is not None:
        opts_out = _validate_smiles_options(
            payload["options_smiles"],
            correct_answer_smiles=payload.get("correct_answer_smiles"),
            max_recursive_iterations=cap,
        )
        response["options_validation"] = opts_out
        response["distractors_verified"] = True

    if (
        stem_only_svg
        and payload.get("correct_answer_smiles") is not None
        and (
            payload.get("steps") is not None
            or payload.get("reaction_smarts") is not None
            or has_role_annotated_molecules
            or payload.get("products") is not None
        )
    ):
        ans_smiles = payload["correct_answer_smiles"]
        ans_list = [ans_smiles] if isinstance(ans_smiles, str) else list(ans_smiles)
        for idx, smi in enumerate(ans_list):
            forbidden_product_canonicals.add(
                analyze_smiles(
                    smi,
                    label=f"correct_answer_smiles[{idx}]",
                    max_recursive_iterations=cap,
                    strict_cip=strict_cip,
                )["canonical_smiles"]
            )

    if (
        (stem_only_svg or has_explicit_stem_smiles or has_role_annotated_molecules)
        and render_flag
        and render_spec is None
    ):
        designated_targets = (
            stem_targets
            if has_explicit_stem_smiles
            else role_reactant_targets
            if has_role_annotated_molecules
            else []
        )
        safe_targets = _filter_non_product_stem_targets(
            designated_targets,
            forbidden_product_canonicals=forbidden_product_canonicals,
            max_recursive_iterations=cap,
            strict_cip=strict_cip,
        )
        if safe_targets:
            labeled_targets: list[tuple[str, str]] = []
            for idx, (smi, explicit_label) in enumerate(safe_targets):
                resolved_label = explicit_label.strip() if isinstance(explicit_label, str) else ""
                if not resolved_label and label_by_canonical:
                    stem_summary = analyze_smiles(
                        smi,
                        label=f"stem_caption[{idx}]",
                        max_recursive_iterations=cap,
                        strict_cip=strict_cip,
                    )
                    resolved_label = label_by_canonical.get(stem_summary["canonical_smiles"], "")
                if not resolved_label:
                    resolved_label = f"Compound {idx + 1}"
                labeled_targets.append((smi, resolved_label))
            response["diagram_svg"] = render_molecules_grid_svg(
                labeled_targets,
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
        else:
            response.pop("diagram_svg", None)
        response.pop("reaction_svg", None)

    if render_spec is not None:
        kind = render_spec.get("kind", "molecule")
        if kind == "molecule":
            target_smiles = render_spec.get("smiles") or payload.get("smiles")
            svg = render_molecule_svg(
                target_smiles,
                width=render_spec.get("width", DEFAULT_MOL_SVG_WIDTH),
                height=render_spec.get("height", DEFAULT_MOL_SVG_HEIGHT),
                legend=render_spec.get("legend", ""),
                include_cip_labels=bool(render_spec.get("include_cip_labels", True)),
                highlight_atoms=render_spec.get("highlight_atoms"),
                kekulize=bool(render_spec.get("kekulize", True)),
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            response["diagram_svg"] = svg
        elif kind == "reaction":
            if stem_only_svg:
                raise SvgRenderError(
                    "Reaction SVG rendering is forbidden when stem_only_svg=True (answer-leak prevention)"
                )
            svg = render_reaction_svg(
                reaction_smarts=render_spec.get("reaction_smarts") or payload.get("reaction_smarts"),
                reactants=render_spec.get("reactants") or payload.get("reactants"),
                products=render_spec.get("products") or response.get("products"),
                agents=render_spec.get("agents") or payload.get("agents"),
                explicit_hs=bool(render_spec.get("explicit_hs", payload.get("explicit_hs", False))),
                width=render_spec.get("width", DEFAULT_RXN_SVG_WIDTH),
                height=render_spec.get("height", DEFAULT_RXN_SVG_HEIGHT),
                highlight_by_reactant=bool(render_spec.get("highlight_by_reactant", False)),
                include_cip_labels=bool(render_spec.get("include_cip_labels", True)),
                max_recursive_iterations=cap,
                strict_cip=strict_cip,
            )
            response["reaction_svg"] = svg
            response["diagram_svg"] = svg
        else:
            raise SvgRenderError(f"Unsupported render.kind {kind!r}; expected 'molecule' or 'reaction'")

    return response


def _execute_script_job(payload: dict[str, Any]) -> dict[str, Any]:
    cap = int(payload["max_recursive_iterations"])
    stem_only_svg = bool(payload.get("stem_only_svg", False))
    _install_script_cip_cap_guard()

    script_globals: dict[str, Any] = {
        "__name__": "__main__",
        "__builtins__": __builtins__,
        "MAX_CIP_RECURSIVE_ITERATIONS": cap,
    }
    code = compile(payload["script"], "<llm_rdkit_script>", "exec")
    exec(code, script_globals, script_globals)

    result_obj = script_globals.get("RESULT")
    if result_obj is not None and not isinstance(result_obj, Mapping):
        raise ValidationError(
            f"Script 'RESULT' must be a dict/mapping when defined, got {type(result_obj).__name__}"
        )

    question_type = payload.get("question_type")
    if question_type is not None and (
        not isinstance(result_obj, Mapping)
        or (
            result_obj.get("correct_answer") is None
            and result_obj.get("correct_answer_smiles") is None
            and result_obj.get("products") is None
        )
    ):
        raise ValidationError(
            f"Script finished without producing RESULT answer/products for question_type={question_type!r}"
        )

    response: dict[str, Any] = {
        "ok": True,
        "status": "passed",
        "cip_max_recursive_iterations": cap,
    }
    if question_type is not None:
        response["question_type"] = question_type

    if isinstance(result_obj, Mapping):
        res_out: dict[str, Any] = {}
        if result_obj.get("smiles") is not None:
            res_out["molecule"] = analyze_smiles(
                result_obj["smiles"],
                label="RESULT.smiles",
                max_recursive_iterations=cap,
            )
        if result_obj.get("options_smiles") is not None:
            res_out["options_validation"] = _validate_smiles_options(
                result_obj["options_smiles"],
                correct_answer_smiles=result_obj.get("correct_answer_smiles"),
                max_recursive_iterations=cap,
            )
            res_out["distractors_verified"] = True

        forbidden_canonicals: set[str] = set()
        for prod_field in ("products", "correct_answer_smiles"):
            val = result_obj.get(prod_field)
            if val is not None:
                seq = [val] if isinstance(val, str) else list(val)
                for idx, smi in enumerate(seq):
                    if isinstance(smi, str) and smi.strip():
                        forbidden_canonicals.add(
                            analyze_smiles(
                                smi,
                                label=f"RESULT.{prod_field}[{idx}]",
                                max_recursive_iterations=cap,
                            )["canonical_smiles"]
                        )

        if result_obj.get("stem_smiles") is not None:
            raw_stem = result_obj["stem_smiles"]
            if isinstance(raw_stem, (str, bytes)) or not isinstance(raw_stem, Sequence):
                raise InputError("RESULT['stem_smiles'] must be a list of SMILES strings")
            stem_targets: list[tuple[str, str]] = []
            stem_summaries: list[dict[str, Any]] = []
            for idx, smi in enumerate(raw_stem):
                stem_summaries.append(
                    analyze_smiles(
                        smi,
                        label=f"RESULT.stem_smiles[{idx}]",
                        max_recursive_iterations=cap,
                    )
                )
                stem_targets.append((smi, ""))
            res_out["stem_molecules"] = stem_summaries
            safe_targets = _filter_non_product_stem_targets(
                stem_targets,
                forbidden_product_canonicals=forbidden_canonicals,
                max_recursive_iterations=cap,
                strict_cip=True,
            )
            if safe_targets:
                res_out["diagram_svg"] = render_molecules_grid_svg(
                    safe_targets,
                    max_recursive_iterations=cap,
                )
        elif not stem_only_svg:
            if result_obj.get("diagram_svg") is not None:
                svg_val = result_obj["diagram_svg"]
                validate_svg_security(svg_val)
                res_out["diagram_svg"] = svg_val
            elif result_obj.get("diagram_smiles") is not None:
                res_out["diagram_svg"] = render_molecule_svg(
                    result_obj["diagram_smiles"],
                    max_recursive_iterations=cap,
                )
            elif result_obj.get("diagram_reaction") is not None:
                dr = result_obj["diagram_reaction"]
                if not isinstance(dr, Mapping):
                    raise SvgRenderError("RESULT['diagram_reaction'] must be a mapping")
                res_out["diagram_svg"] = render_reaction_svg(
                    reaction_smarts=dr.get("reaction_smarts"),
                    reactants=dr.get("reactants"),
                    products=dr.get("products"),
                    agents=dr.get("agents"),
                    max_recursive_iterations=cap,
                )
        for passthrough in ("correct_answer", "correct_answer_smiles", "products", "cip_labels"):
            if passthrough in result_obj:
                res_out[passthrough] = result_obj[passthrough]
        response["result"] = res_out
        if "diagram_svg" in res_out:
            response["diagram_svg"] = res_out["diagram_svg"]
        if "distractors_verified" in res_out:
            response["distractors_verified"] = res_out["distractors_verified"]

    return response


def _execute_in_child(payload: dict[str, Any]) -> dict[str, Any]:
    started = time.monotonic()
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    timeout_seconds = float(payload["timeout_seconds"])

    def _handle_alarm(signum: int, frame: Any) -> None:
        raise ScriptTimeoutError(
            f"RDKit job exceeded internal timeout of {timeout_seconds:.2f}s"
        )

    old_handler = signal.signal(signal.SIGALRM, _handle_alarm)
    try:
        rdBase.WrapLogs()
        signal.setitimer(signal.ITIMER_REAL, timeout_seconds)
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            if payload.get("script") is not None:
                response = _execute_script_job(payload)
            else:
                response = _execute_declarative_job(payload)
        signal.setitimer(signal.ITIMER_REAL, 0.0)
        response["stdout"] = _truncate_output(stdout_buf.getvalue())
        response["stderr"] = _truncate_output(stderr_buf.getvalue())
        response["duration_ms"] = int((time.monotonic() - started) * 1000)
        return response

    except BaseException as exc:
        signal.setitimer(signal.ITIMER_REAL, 0.0)
        duration_ms = int((time.monotonic() - started) * 1000)
        if isinstance(exc, SystemExit):
            err_type = "ScriptExitError"
            err_msg = f"Script attempted to terminate via SystemExit({exc.code!r})"
        elif isinstance(exc, ScriptTimeoutError):
            err_type = "ScriptTimeoutError"
            err_msg = str(exc)
        elif isinstance(exc, RdkitSandboxError):
            err_type = exc.error_type
            err_msg = str(exc)
        else:
            err_type = type(exc).__name__
            err_msg = str(exc) or err_type

        return {
            "ok": False,
            "status": "timeout" if isinstance(exc, ScriptTimeoutError) else "error",
            "error_type": err_type,
            "error": err_msg,
            "traceback": traceback.format_exc(),
            "stdout": _truncate_output(stdout_buf.getvalue()),
            "stderr": _truncate_output(stderr_buf.getvalue()),
            "duration_ms": duration_ms,
        }
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0.0)
        signal.signal(signal.SIGALRM, old_handler)


def run_sandbox_job(raw_payload: Mapping[str, Any]) -> dict[str, Any]:
    """Validate input JSON and execute the RDKit verification/rendering job in a clean child process."""
    started = time.monotonic()
    try:
        normalized = _validate_input_payload(raw_payload)
    except RdkitSandboxError as exc:
        return {
            "ok": False,
            "status": "error",
            "error_type": exc.error_type,
            "error": str(exc),
            "traceback": traceback.format_exc(),
            "stdout": "",
            "stderr": "",
            "duration_ms": int((time.monotonic() - started) * 1000),
        }

    timeout_seconds = float(normalized["timeout_seconds"])
    child_cmd = [sys.executable, "-B", os.path.abspath(__file__), "--child"]

    proc = subprocess.Popen(
        child_cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=_build_restricted_env(),
        start_new_session=True,
    )

    try:
        out_text, err_text = proc.communicate(
            input=json.dumps(normalized),
            timeout=timeout_seconds + 1.0,
        )
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out_text, err_text = proc.communicate()
        return {
            "ok": False,
            "status": "timeout",
            "error_type": "ScriptTimeoutError",
            "error": f"RDKit child process forcefully killed after exceeding {timeout_seconds:.2f}s timeout",
            "traceback": f"TimeoutExpired after {timeout_seconds:.2f}s (SIGKILL sent to process group)",
            "stdout": _truncate_output(out_text or ""),
            "stderr": _truncate_output(err_text or ""),
            "duration_ms": int((time.monotonic() - started) * 1000),
        }

    if not out_text.strip():
        return {
            "ok": False,
            "status": "error",
            "error_type": "ChildProcessCrash",
            "error": f"Child RDKit process exited with code {proc.returncode} and no JSON output",
            "traceback": _truncate_output(err_text or ""),
            "stdout": "",
            "stderr": _truncate_output(err_text or ""),
            "duration_ms": int((time.monotonic() - started) * 1000),
        }

    try:
        parsed = json.loads(out_text)
    except json.JSONDecodeError as exc:
        return {
            "ok": False,
            "status": "error",
            "error_type": "MalformedRunnerOutput",
            "error": f"Child process returned invalid JSON (exit code {proc.returncode}): {exc}",
            "traceback": _truncate_output(err_text or out_text),
            "stdout": _truncate_output(out_text),
            "stderr": _truncate_output(err_text or ""),
            "duration_ms": int((time.monotonic() - started) * 1000),
        }

    if proc.returncode != 0 and parsed.get("ok") is True:
        parsed["ok"] = False
        parsed["status"] = "error"
        parsed.setdefault("error_type", "NonZeroChildExit")
        parsed.setdefault("error", f"Child exited with code {proc.returncode}")

    return parsed


def _child_main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        err_resp = {
            "ok": False,
            "status": "error",
            "error_type": "InputError",
            "error": f"Invalid child JSON payload: {exc}",
            "traceback": traceback.format_exc(),
            "stdout": "",
            "stderr": "",
            "duration_ms": 0,
        }
        sys.stdout.write(json.dumps(err_resp))
        return 1

    result = _execute_in_child(payload)
    sys.stdout.write(json.dumps(result))
    if result.get("ok"):
        return 0
    return 124 if result.get("status") == "timeout" else 1


def main(argv: Sequence[str] | None = None) -> int:
    args = list(argv) if argv is not None else sys.argv[1:]
    if args == ["--child"]:
        return _child_main()

    raw_stdin = sys.stdin.read()
    if not raw_stdin.strip():
        result = {
            "ok": False,
            "status": "error",
            "error_type": "InputError",
            "error": "Empty stdin: expected JSON job payload",
            "traceback": "",
            "stdout": "",
            "stderr": "",
            "duration_ms": 0,
        }
        sys.stdout.write(json.dumps(result) + "\n")
        return 1

    try:
        payload = json.loads(raw_stdin)
    except json.JSONDecodeError as exc:
        result = {
            "ok": False,
            "status": "error",
            "error_type": "InputError",
            "error": f"Invalid JSON on stdin: {exc}",
            "traceback": traceback.format_exc(),
            "stdout": "",
            "stderr": "",
            "duration_ms": 0,
        }
        sys.stdout.write(json.dumps(result) + "\n")
        return 1

    result = run_sandbox_job(payload)
    sys.stdout.write(json.dumps(result) + "\n")
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
