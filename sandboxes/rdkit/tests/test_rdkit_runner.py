"""Tests for Task 2.4: RDKit SMILES sanitization, reaction execution, and sandbox isolation."""

from __future__ import annotations

import os
import shutil
import textwrap
from pathlib import Path

import pytest

from runner import (
    InvalidSmilesError,
    ReactionError,
    ValidationError,
    analyze_smiles,
    run_reaction_pipeline,
    run_reaction_step,
    run_sandbox_job,
    validate_and_sanitize_smiles,
)


def test_valid_smiles_pass_sanitize_and_assign_cip():
    r_but = analyze_smiles("CC[C@@H](C)O")
    assert r_but["canonical_smiles"] == "CC[C@@H](C)O"
    assert r_but["molecular_formula"] == "C4H10O"
    assert r_but["cip_labels"] == {"2": "R"}

    s_but = analyze_smiles("CC[C@H](C)O")
    assert s_but["cip_labels"] == {"2": "S"}

    e_butene = analyze_smiles("C/C=C/C")
    assert e_butene["bond_cip_labels"] == {"1": "E"}

    z_butene = analyze_smiles("C/C=C\\C")
    assert z_butene["bond_cip_labels"] == {"1": "Z"}

    # Symmetric achiral carbon falsely tagged '@' is cleaned without crashing CIP
    achiral = analyze_smiles("CC[C@H](C)C")
    assert achiral["cip_labels"] == {}


@pytest.mark.parametrize(
    "bad_smiles",
    [
        "",
        "   ",
        "not_a_smiles",
        "C1CC",  # unclosed ring
        "C(C",  # unbalanced parenthesis
        "C(C)(C)(C)(C)C",  # pentavalent carbon (AtomValenceException)
        "c1cccc1",  # unkekulizable neutral 5-membered aromatic ring
        "CF(C)C",  # hypervalent fluorine
        "CN(=O)(=O)=O",  # pentavalent neutral nitrogen
    ],
)
def test_invalid_valency_and_malformed_smiles_fail_hard(bad_smiles, run_runner_cli):
    with pytest.raises(InvalidSmilesError):
        validate_and_sanitize_smiles(bad_smiles)

    code, out = run_runner_cli({"smiles": bad_smiles})
    assert code != 0
    assert out["ok"] is False
    assert out["status"] == "error"
    assert out["error_type"] == "InvalidSmilesError"


def test_single_step_amide_coupling_reaction_via_cli(run_runner_cli):
    code, out = run_runner_cli(
        {
            "reaction_smarts": "[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O",
            "reactants": ["CC(=O)O", "CCN"],
        }
    )
    assert code == 0
    assert out["ok"] is True
    assert out["status"] == "passed"
    assert out["products"] == ["CCNC(C)=O", "O"]
    assert out["reaction"]["num_raw_product_sets"] >= 1


def test_sn2_stereochemical_inversion_flips_r_to_s(run_runner_cli):
    code, out = run_runner_cli(
        {
            "reaction_smarts": "[C@:1]([*:2])([*:3])([*:4])[Br]>>[C@@:1]([*:2])([*:3])([*:4])O",
            "reactants": ["CC[C@@H](C)Br"],
            "explicit_hs": True,
        }
    )
    assert code == 0
    assert out["ok"] is True
    assert out["products"] == ["CC[C@H](C)O"]
    details = out["product_details"][0]
    assert list(details["cip_labels"].values()) == ["S"]


def test_multi_step_reaction_pipeline_carries_products_forward(run_runner_cli):
    # Step 1: Ester hydrolysis (methyl acetate -> acetic acid + methanol)
    # Step 2: Amide formation using Step 1 primary product (acetic acid) + ethylamine -> N-ethylacetamide + water
    code, out = run_runner_cli(
        {
            "reactants": ["CC(=O)OC"],
            "steps": [
                {
                    "label": "acidic_hydrolysis",
                    "reaction_smarts": "[C:1](=[O:2])[O:3][C:4]>>[C:1](=[O:2])[OH].[O:3][C:4]",
                },
                {
                    "label": "amide_coupling",
                    "reaction_smarts": "[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3].O",
                    "co_reactants": ["CCN"],
                    "select_product_index": 0,
                },
            ],
        }
    )
    assert code == 0
    assert out["ok"] is True
    assert len(out["pipeline"]["steps"]) == 2
    assert out["products"] == ["CCNC(C)=O", "O"]


def test_reaction_failures_are_hard_errors():
    # Malformed reaction SMARTS
    with pytest.raises(ReactionError):
        run_reaction_step("not_a_reaction", ["CCO"])

    with pytest.raises(ReactionError):
        run_reaction_step("[C:1]>>[bad_smarts", ["CCO"])

    # Reactant count mismatch
    with pytest.raises(ReactionError):
        run_reaction_step("[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3]", ["CC(=O)O"])

    # Zero matching reactants (alkane cannot undergo acyl amide coupling)
    with pytest.raises(ReactionError):
        run_reaction_step("[C:1](=[O:2])[OH].[N:3]>>[C:1](=[O:2])[N:3]", ["CCC", "CCN"])

    # Generated product fails Chem.SanitizeMol (tries to create pentavalent carbon product)
    with pytest.raises(ReactionError):
        run_reaction_step("[C:1][O:2]>>[C:1](C)(C)(C)(C)[O:2]", ["CCO"])

    # Invalid step index in pipeline
    with pytest.raises(ReactionError):
        run_reaction_pipeline(
            [
                {"reaction_smarts": "[C:1]O>>[C:1]Cl", "reactants": ["CCO"]},
                {"reaction_smarts": "[C:1]Cl>>[C:1]Br", "select_product_index": 5},
            ]
        )


def test_options_smiles_rejects_duplicate_and_invalid_structures(run_runner_cli):
    # Equivalent SMILES representations of 2-butanol must be caught as duplicates
    code_dup, out_dup = run_runner_cli(
        {
            "smiles": "CC[C@@H](C)O",
            "options_smiles": {
                "A": "CC(O)CC",
                "B": "CCC(C)O",
                "C": "CCCCO",
                "D": "CC(C)(C)O",
            },
        }
    )
    assert code_dup != 0
    assert out_dup["ok"] is False
    assert out_dup["error_type"] == "ValidationError"

    # Distinct stereoisomers pass cleanly
    code_ok, out_ok = run_runner_cli(
        {
            "smiles": "CC[C@@H](C)O",
            "options_smiles": {
                "A": "CC[C@@H](C)O",
                "B": "CC[C@H](C)O",
                "C": "CCCCO",
                "D": "CC(C)(C)O",
            },
            "correct_answer_smiles": "CC[C@@H](C)O",
        }
    )
    assert code_ok == 0
    assert out_ok["ok"] is True
    assert out_ok["distractors_verified"] is True

    res_missing = run_sandbox_job(
        {
            "options_smiles": {
                "A": "CCO",
                "B": "CCCO",
            },
            "correct_answer_smiles": "CCCCO",
        }
    )
    assert res_missing["ok"] is False
    assert res_missing["error_type"] == "ValidationError"


def test_script_mode_execution_errors_timeout_and_env_isolation(run_runner_cli):
    script_ok = textwrap.dedent(
        """
        from rdkit import Chem

        mol = Chem.MolFromSmiles("CC[C@@H](C)O")
        Chem.AssignCIPLabels(mol)
        cip = mol.GetAtomWithIdx(2).GetProp("_CIPCode")
        RESULT = {
            "correct_answer": "A",
            "correct_answer_smiles": "CC[C@@H](C)O",
            "cip_labels": {"2": cip},
            "diagram_smiles": "CC[C@@H](C)O",
        }
        print("CIP=", cip)
        """
    )
    code, out = run_runner_cli(
        {
            "script": script_ok,
            "question_type": "single_choice",
        }
    )
    assert code == 0
    assert out["ok"] is True
    assert out["result"]["cip_labels"] == {"2": "R"}
    assert "viewBox=" in out["diagram_svg"]
    assert "CIP= R" in out["stdout"]

    # Malformed stdin / empty stdin
    c_empty, o_empty = run_runner_cli("   ")
    assert c_empty != 0
    assert o_empty["error_type"] == "InputError"

    c_bad, o_bad = run_runner_cli("{not-json")
    assert c_bad != 0
    assert o_bad["error_type"] == "InputError"

    # Script syntax error fails hard
    c_syn, o_syn = run_runner_cli({"script": "x = (1 + 2", "question_type": "single_choice"})
    assert c_syn != 0
    assert o_syn["error_type"] == "SyntaxError"

    # Script cannot spoof exit 0 via sys.exit(0)
    c_exit, o_exit = run_runner_cli({"script": "import sys\nsys.exit(0)", "question_type": "single_choice"})
    assert c_exit != 0
    assert o_exit["error_type"] == "ScriptExitError"

    # Infinite loop hits SIGALRM timeout
    res_to = run_sandbox_job({"script": "while True:\n    pass\n", "timeout_seconds": 0.25})
    assert res_to["ok"] is False
    assert res_to["status"] == "timeout"
    assert res_to["error_type"] == "ScriptTimeoutError"

    # Host secrets are stripped from child env
    c_env, o_env = run_runner_cli(
        {
            "script": (
                "import os\n"
                "assert os.environ.get('GEMINI_API_KEY') is None\n"
                "print('ENV_OK')\n"
            )
        },
        extra_env={"GEMINI_API_KEY": "sk-secret-must-not-leak"},
    )
    assert c_env == 0
    assert o_env["ok"] is True
    assert "ENV_OK" in o_env["stdout"]


def test_container_hardening_invariants_when_inside_docker():
    if not Path("/.dockerenv").exists():
        return
    import pwd

    assert os.geteuid() != 0, "Container must run as non-root 'sandbox' user"
    assert pwd.getpwuid(os.geteuid()).pw_name == "sandbox"
    assert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1"
    for forbidden_tool in ("curl", "wget", "git"):
        assert shutil.which(forbidden_tool) is None, f"{forbidden_tool} must not exist in image"
