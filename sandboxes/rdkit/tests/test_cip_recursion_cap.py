"""Tests for Task 2.4 & Rule 3: strict CIP maxRecursiveIterations=100 recursion cap."""

from __future__ import annotations

import textwrap
import time

import pytest
from rdkit import Chem

from runner import (
    MAX_CIP_RECURSIVE_ITERATIONS,
    CipRecursionCapError,
    assign_cip_stereocenters,
    validate_and_sanitize_smiles,
    validate_cip_iteration_cap,
)

# High-symmetry polycyclic cubane-cage chiral molecule that triggers LibCIP recursion overflow.
CUBANE_CAGE_CHIRAL_SMILES = (
    "C12C3C4C1C5C2C3C45[C@H](C12C3C4C1C5C2C3C45F)C12C3C4C1C5C2C3C45Cl"
)

# Deeply branched molecule whose two chiral-arm differences lie several generations away.
DEEP_BRANCHED_CHIRAL_SMILES = (
    "C[C@H](CC(C)CC(C)CC(C)CC(C)CC(C)F)CC(C)CC(C)CC(C)CC(C)CC(C)Cl"
)


def test_default_cip_cap_is_strictly_100():
    assert MAX_CIP_RECURSIVE_ITERATIONS == 100
    assert validate_cip_iteration_cap(None) == 100
    assert validate_cip_iteration_cap(100) == 100
    assert validate_cip_iteration_cap(1) == 1


@pytest.mark.parametrize("bad_cap", [0, -1, -100, 101, 1000, True, False, "100", 50.5])
def test_rejects_out_of_range_or_uncapped_iterations(bad_cap, run_runner_cli):
    with pytest.raises(CipRecursionCapError):
        validate_cip_iteration_cap(bad_cap)

    if isinstance(bad_cap, (int, bool, str, float)):
        code, out = run_runner_cli(
            {
                "smiles": "CC[C@@H](C)O",
                "max_recursive_iterations": bad_cap,
            }
        )
        assert code != 0
        assert out["ok"] is False
        assert out["error_type"] == "CipRecursionCapError"


def test_assigns_multiple_r_s_and_e_z_centers_within_cap(run_runner_cli):
    # (2R,3R)-tartaric acid
    code, out = run_runner_cli({"smiles": "O[C@H]([C@@H](O)C(=O)O)C(=O)O"})
    assert code == 0
    assert out["ok"] is True
    assert out["cip_max_recursive_iterations"] == 100
    assert list(out["molecule"]["cip_labels"].values()) == ["R", "R"]

    # meso-(2R,3S)-tartaric acid
    mol_meso = validate_and_sanitize_smiles("O[C@H]([C@H](O)C(=O)O)C(=O)O")
    res_meso = assign_cip_stereocenters(mol_meso, max_recursive_iterations=100)
    assert sorted(res_meso["cip_labels"].values()) == ["R", "S"]

    # (E)- and (Z)-2-butene double-bond CIP descriptors
    mol_e = validate_and_sanitize_smiles("C/C=C/C")
    assert assign_cip_stereocenters(mol_e, max_recursive_iterations=100)["bond_cip_labels"] == {"1": "E"}

    mol_z = validate_and_sanitize_smiles("C/C=C\\C")
    assert assign_cip_stereocenters(mol_z, max_recursive_iterations=100)["bond_cip_labels"] == {"1": "Z"}


def test_deep_branched_molecule_hits_cap_1_but_passes_at_cap_100():
    mol = validate_and_sanitize_smiles(DEEP_BRANCHED_CHIRAL_SMILES)
    with pytest.raises(CipRecursionCapError):
        assign_cip_stereocenters(mol, max_recursive_iterations=1)

    mol2 = validate_and_sanitize_smiles(DEEP_BRANCHED_CHIRAL_SMILES)
    res = assign_cip_stereocenters(mol2, max_recursive_iterations=100)
    assert res["cip_cap_exceeded"] is False
    assert res["cip_labels"] == {"1": "R"}


def test_high_symmetry_cage_terminates_quickly_under_cap_100(run_runner_cli):
    started = time.monotonic()
    mol = validate_and_sanitize_smiles(CUBANE_CAGE_CHIRAL_SMILES)
    with pytest.raises(CipRecursionCapError):
        assign_cip_stereocenters(mol, max_recursive_iterations=100, strict=True)
    elapsed = time.monotonic() - started
    assert elapsed < 1.0, f"Expected fast termination under cap=100, took {elapsed:.3f}s"

    # Non-strict mode returns cleanly without hanging and records cip_cap_exceeded=True.
    mol_ns = validate_and_sanitize_smiles(CUBANE_CAGE_CHIRAL_SMILES)
    non_strict_res = assign_cip_stereocenters(mol_ns, max_recursive_iterations=100, strict=False)
    assert non_strict_res["cip_cap_exceeded"] is True
    assert non_strict_res["max_recursive_iterations"] == 100

    # CLI declarative invocation also fails fast cleanly.
    code, out = run_runner_cli({"smiles": CUBANE_CAGE_CHIRAL_SMILES})
    assert code != 0
    assert out["ok"] is False
    assert out["error_type"] == "CipRecursionCapError"


def test_script_mode_enforces_cip_cap_even_when_omitted_or_overridden(run_runner_cli):
    # Script omits maxRecursiveIterations -> wrapper injects 100, catching cubane cage!
    script_omitted = textwrap.dedent(
        f"""
        from rdkit import Chem
        mol = Chem.MolFromSmiles({CUBANE_CAGE_CHIRAL_SMILES!r})
        Chem.AssignCIPLabels(mol)
        RESULT = {{"correct_answer": "A"}}
        """
    )
    code1, out1 = run_runner_cli({"script": script_omitted, "question_type": "single_choice"})
    assert code1 != 0
    assert out1["ok"] is False
    assert out1["error_type"] == "CipRecursionCapError"

    # Script tries to disable cap with maxRecursiveIterations=0 -> blocked immediately!
    script_zero = textwrap.dedent(
        """
        from rdkit import Chem
        mol = Chem.MolFromSmiles("CC[C@@H](C)O")
        Chem.AssignCIPLabels(mol, maxRecursiveIterations=0)
        RESULT = {"correct_answer": "A"}
        """
    )
    code2, out2 = run_runner_cli({"script": script_zero, "question_type": "single_choice"})
    assert code2 != 0
    assert out2["ok"] is False
    assert out2["error_type"] == "CipRecursionCapError"

    # Script tries to exceed cap via rdCIPLabeler directly -> blocked immediately!
    script_high = textwrap.dedent(
        """
        from rdkit import Chem
        from rdkit.Chem import rdCIPLabeler
        mol = Chem.MolFromSmiles("CC[C@@H](C)O")
        rdCIPLabeler.AssignCIPLabels(mol, maxRecursiveIterations=500)
        RESULT = {"correct_answer": "A"}
        """
    )
    code3, out3 = run_runner_cli({"script": script_high, "question_type": "single_choice"})
    assert code3 != 0
    assert out3["ok"] is False
    assert out3["error_type"] == "CipRecursionCapError"

    # Ensure raw RDKit module function wasn't left mutated in parent process
    m = Chem.MolFromSmiles("CC[C@@H](C)O")
    Chem.AssignCIPLabels(m, maxRecursiveIterations=100)
    assert m.GetAtomWithIdx(2).GetProp("_CIPCode") == "R"
