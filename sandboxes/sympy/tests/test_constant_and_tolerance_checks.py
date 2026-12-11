"""Tests for Task 2.2: physical constants, numerical_tolerance, and domain sanity checks."""

from __future__ import annotations

import textwrap

import pytest
import sympy as sp

from runner import run_sandbox_job
from validators import (
    PhysicalConstantError,
    SanityCheckError,
    ToleranceValidationError,
    verify_domain_sanity,
    verify_numerical_tolerance,
    verify_physical_constants,
)


def test_missing_or_mismatched_physical_constants_fail_hard():
    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({}, constants_used={"g": 9.8})

    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({"g": 10.0}, constants_used={"g": 9.8})

    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({"g": float("nan")}, constants_used={"g": 9.8})

    ok_map = verify_physical_constants({"g": 9.8, "R": 8.314}, constants_used=["g", "R"])
    assert ok_map == {"g": 9.8, "R": 8.314}


def test_runner_detects_undeclared_physical_constant_assignments_and_subs():
    script_assign = textwrap.dedent(
        """
        import sympy as sp
        g = 9.8
        h = 10
        RESULT = {
            "correct_answer": sp.sqrt(2 * g * h),
            "numerical_tolerance": {"min": 13.9, "max": 14.1},
        }
        """
    )
    res1 = run_sandbox_job(
        {
            "script": script_assign,
            "question_type": "numerical",
            "sub_branch": "physics",
            "declared_constants": {},
        }
    )
    assert res1["ok"] is False
    assert res1["error_type"] == "PhysicalConstantError"

    script_subs = textwrap.dedent(
        """
        import sympy as sp
        R, T = sp.symbols("R T", positive=True)
        PV = (R * T).subs({R: 8.314, T: 300})
        RESULT = {
            "correct_answer": PV,
            "numerical_tolerance": {"min": 2494.0, "max": 2494.5},
        }
        """
    )
    res2 = run_sandbox_job(
        {
            "script": script_subs,
            "question_type": "numerical",
            "sub_branch": "physical_chem",
            "declared_constants": {},
        }
    )
    assert res2["ok"] is False
    assert res2["error_type"] == "PhysicalConstantError"


def test_math_variables_and_symbolic_g_do_not_false_positive():
    # Purely symbolic g should not require declared numeric constant.
    sym_script = textwrap.dedent(
        """
        import sympy as sp
        g, h = sp.symbols("g h", positive=True)
        RESULT = {
            "correct_answer": "A",
            "options": {
                "A": sp.sqrt(2 * g * h),
                "B": sp.sqrt(g * h),
                "C": 2 * g * h,
                "D": g * h,
            },
        }
        """
    )
    res_sym = run_sandbox_job(
        {"script": sym_script, "question_type": "single_choice", "declared_constants": {}}
    )
    assert res_sym["ok"] is True

    # Math problem using R = 5 (radius) and h = 10 (height) should not be flagged as R=8.314.
    math_script = textwrap.dedent(
        """
        import sympy as sp
        R = 5
        h = 10
        vol = R**2 * h
        RESULT = {
            "correct_answer": sp.Integer(vol),
            "numerical_tolerance": {"min": 249.5, "max": 250.5},
        }
        """
    )
    res_math = run_sandbox_job(
        {
            "script": math_script,
            "question_type": "numerical",
            "sub_branch": "math",
            "declared_constants": {},
        }
    )
    assert res_math["ok"] is True


def test_numerical_pi_requires_declared_constant():
    script = textwrap.dedent(
        """
        import sympy as sp
        r = 2
        RESULT = {
            "correct_answer": sp.Integer(r**2) * sp.pi,
            "numerical_tolerance": {"min": 12.5, "max": 12.6},
        }
        """
    )
    res_missing = run_sandbox_job(
        {"script": script, "question_type": "numerical", "declared_constants": {}}
    )
    assert res_missing["ok"] is False
    assert res_missing["error_type"] == "PhysicalConstantError"

    res_ok = run_sandbox_job(
        {"script": script, "question_type": "numerical", "declared_constants": {"pi": 3.14159265}}
    )
    assert res_ok["ok"] is True


def test_numerical_tolerance_validation_rules():
    # Missing tolerance on numerical question
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", None, sp.Integer(5))

    # min >= max rejected
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", {"min": 5.0, "max": 5.0}, sp.Integer(5))
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", {"min": 6.0, "max": 4.0}, sp.Integer(5))

    # Answer outside [min, max] rejected
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", {"min": 4.9, "max": 5.1}, sp.Float("5.2"))

    # Symbolic or complex answer rejected for numerical
    x = sp.Symbol("x")
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", {"min": 0.0, "max": 10.0}, x + 1)
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance("numerical", {"min": 0.0, "max": 10.0}, sp.Integer(2) + sp.I)

    # Conflicting tolerances rejected
    with pytest.raises(ToleranceValidationError):
        verify_numerical_tolerance(
            "numerical",
            {"min": 4.9, "max": 5.1},
            sp.Integer(5),
            script_tolerance={"min": 4.8, "max": 5.2},
        )

    tol = verify_numerical_tolerance("numerical", {"min": 4.95, "max": 5.05}, sp.Integer(5))
    assert tol == {"min": 4.95, "max": 5.05}


def test_domain_sanity_checks_enforced():
    m = sp.Symbol("m", positive=True)
    p = sp.Rational(1, 3)

    checks = verify_domain_sanity(
        correct_answer_expr=p,
        sanity_checks=[
            {"name": "mass_positive", "expr": m, "condition": "> 0"},
            {"name": "prob_range", "expr": p, "condition": "probability"},
        ],
        expected_sanity_checks=["mass_positive", "prob_range"],
    )
    assert len(checks) == 2

    # Out-of-bounds probability fails
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "prob_bad", "expr": sp.Rational(5, 4), "condition": "probability"}]
        )

    # Negative mass fails
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "mass_neg", "expr": -2, "condition": "> 0"}]
        )

    # Indeterminate unconstrained symbol fails (never silently skips)
    u = sp.Symbol("u")
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "unconstrained", "expr": u, "condition": "> 0"}]
        )

    # Missing expected sanity check fails
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "only_one", "expr": 1, "condition": "> 0"}],
            expected_sanity_checks=["missing_check"],
        )


def test_runner_enforces_expected_sanity_checks_against_script_namespace():
    script = textwrap.dedent(
        """
        import sympy as sp
        m = sp.Symbol("m", positive=True)
        p = sp.Rational(2, 5)
        RESULT = {
            "correct_answer": p,
            "numerical_tolerance": {"min": 0.39, "max": 0.41},
            "sanity_checks": [
                {"name": "mass_positive", "expr": m, "condition": "> 0"},
            ],
        }
        """
    )
    res_ok = run_sandbox_job(
        {
            "script": script,
            "question_type": "numerical",
            "expected_sanity_checks": [
                "mass_positive",
                {"name": "prob_bounds", "variable": "p", "min": 0, "max": 1},
            ],
        }
    )
    assert res_ok["ok"] is True

    res_fail = run_sandbox_job(
        {
            "script": script,
            "question_type": "numerical",
            "expected_sanity_checks": [
                {"name": "prob_impossible", "expr": "p", "min": 0.8, "max": 1.0},
            ],
        }
    )
    assert res_fail["ok"] is False
    assert res_fail["error_type"] == "SanityCheckError"
