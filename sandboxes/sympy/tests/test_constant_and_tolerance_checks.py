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


def test_numerical_pi_only_enforced_when_approximation_declared():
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
    # Exact mathematical sp.pi does not require "pi" in declared_constants.
    res_exact = run_sandbox_job(
        {"script": script, "question_type": "numerical", "declared_constants": {}}
    )
    assert res_exact["ok"] is True

    # Explicitly declaring a numeric approximation (3.14) enforces consistency.
    res_unevaluated_approx = run_sandbox_job(
        {"script": script, "question_type": "numerical", "declared_constants": {"pi": 3.14}}
    )
    assert res_unevaluated_approx["ok"] is False
    assert res_unevaluated_approx["error_type"] == "PhysicalConstantError"

    res_ok = run_sandbox_job(
        {"script": script, "question_type": "numerical", "declared_constants": {"pi": 3.14159265}}
    )
    assert res_ok["ok"] is True


def test_symbolic_electrostatics_sp_pi_passes_without_pi_in_declared_constants():
    from validators import validate_sympy_verification

    q, r, eps0 = sp.symbols("q r epsilon_0", positive=True)
    field_a = q / (4 * sp.pi * eps0 * r**2)
    field_b = q / (2 * sp.pi * eps0 * r**2)
    field_c = q / (4 * sp.pi * eps0 * r)
    field_d = q / (8 * sp.pi * eps0 * r**2)

    out = validate_sympy_verification(
        question_type="single_choice",
        correct_answer="A",
        options={"A": field_a, "B": field_b, "C": field_c, "D": field_d},
        declared_constants={},
        constants_used={"pi": sp.pi},
        symbols_map={"q": q, "r": r, "epsilon_0": eps0},
        chapter="Electrostatics",
        script="E = q / (4 * sp.pi * epsilon_0 * r**2)",
    )
    assert out["constants_verified"] is True
    assert "pi" not in out["declared_constants"]

    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({"pi": 3.14}, constants_used={"pi": 22.0 / 7.0})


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


def test_local_indexed_variables_and_greek_symbols_do_not_trigger_constant_error():
    # Regression test for Stage 4 Thermal Physics false positives: local variables
    # ('T3', 'T1', 'P2') and parameter symbols ('epsilon', 'alpha', 'gamma', 'theta')
    # reported in constants_used must NOT fail with PhysicalConstantError.
    verified = verify_physical_constants(
        {"R": 8.314},
        constants_used={
            "R": 8.314,
            "T1": 300,
            "T3": 450,
            "P2": 2.0e5,
            "epsilon": 0.75,
            "alpha": 0.2,
            "gamma": 1.4,
            "theta": 0.52,
        },
    )
    assert verified == {"R": 8.314}

    verified_list = verify_physical_constants(
        {},
        constants_used=["T3", "epsilon", "alpha", "gamma", "theta", "P2"],
    )
    assert verified_list == {}

    # True universal physical constants still fail if omitted from declared_constants.
    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({}, constants_used={"k_B": 1.380649e-23, "T3": 450})

    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({}, constants_used={"sigma": 5.670374419e-8, "epsilon": 0.8})

    # Full runner execution (Stage 4 Thermal Physics solver style):
    thermal_script = textwrap.dedent(
        """
        import sympy as sp
        T1 = 300
        T3 = 450
        P2 = 2.0e5
        epsilon = 0.75
        gamma = sp.Rational(7, 5)
        alpha = sp.Rational(1, 5)
        ans = epsilon * (T3 - T1) / T1
        RESULT = {
            "correct_answer": float(ans),
            "constants_used": {
                "T1": T1,
                "T3": T3,
                "P2": P2,
                "epsilon": epsilon,
                "alpha": float(alpha),
                "gamma": float(gamma),
                "theta": 0.5,
            },
        }
        """
    )
    res_thermal = run_sandbox_job(
        {
            "script": thermal_script,
            "declared_constants": {},
            "sub_branch": "physics",
        }
    )
    assert res_thermal["ok"] is True, res_thermal
    assert abs(res_thermal["correct_answer"]["numeric"] - 0.375) < 1e-9


def test_symbolic_and_kinematic_a0_does_not_collide_with_bohr_radius():
    # Mechanics/Fluids elevator acceleration using symbolic `a_0` (including when
    # mistakenly echoed in constants_used) must NOT raise PhysicalConstantError.
    elevator_symbolic_script = textwrap.dedent(
        """
        import sympy as sp

        a_0, g, rho, h = sp.symbols("a_0 g rho h", positive=True)
        pressure = rho * (g + a_0) * h
        RESULT = {
            "correct_answer": "A",
            "options": {
                "A": rho * (g + a_0) * h,
                "B": rho * (g - a_0) * h,
                "C": rho * g * h,
                "D": rho * a_0 * h,
            },
            "constants_used": {"a_0": a_0, "g": g},
        }
        """
    )
    res_sym = run_sandbox_job(
        {
            "script": elevator_symbolic_script,
            "question_type": "single_choice",
            "sub_branch": "physics",
            "chapter": "Fluid Mechanics",
            "declared_constants": {},
        }
    )
    assert res_sym["ok"] is True, res_sym

    # Also test list-form constants_used=["a_0"] when `a_0` is a free Symbol in Mechanics
    elevator_list_script = textwrap.dedent(
        """
        import sympy as sp

        a_0, m = sp.symbols("a_0 m", positive=True)
        RESULT = {
            "correct_answer": "A",
            "options": {
                "A": m * a_0,
                "B": 2 * m * a_0,
                "C": m * a_0 / 2,
                "D": 3 * m * a_0,
            },
            "constants_used": ["a_0"],
        }
        """
    )
    res_list = run_sandbox_job(
        {
            "script": elevator_list_script,
            "question_type": "single_choice",
            "sub_branch": "physics",
            "chapter": "Laws of Motion",
            "declared_constants": {},
        }
    )
    assert res_list["ok"] is True, res_list

    # Numerical kinematic acceleration a_0 = 2 in Mechanics is NOT Bohr radius.
    kinematic_numeric_script = textwrap.dedent(
        """
        import sympy as sp

        a_0 = 2
        t = 5
        dist = sp.Rational(1, 2) * a_0 * t**2
        RESULT = {
            "correct_answer": dist,
            "numerical_tolerance": {"min": 24.9, "max": 25.1},
        }
        """
    )
    res_num = run_sandbox_job(
        {
            "script": kinematic_numeric_script,
            "question_type": "numerical",
            "sub_branch": "physics",
            "chapter": "Kinematics",
            "declared_constants": {},
        }
    )
    assert res_num["ok"] is True, res_num

    # CODATA Bohr radius (~5.29e-11) or Atomic Physics usage without declaration MUST still fail.
    bohr_script = textwrap.dedent(
        """
        import sympy as sp

        a_0 = 5.29177e-11
        r2 = 4 * a_0
        RESULT = {
            "correct_answer": r2,
            "numerical_tolerance": {"min": 2.1e-10, "max": 2.15e-10},
        }
        """
    )
    res_bohr_missing = run_sandbox_job(
        {
            "script": bohr_script,
            "question_type": "numerical",
            "sub_branch": "physics",
            "chapter": "Atomic Structure",
            "declared_constants": {},
        }
    )
    assert res_bohr_missing["ok"] is False
    assert res_bohr_missing["error_type"] == "PhysicalConstantError"

    res_bohr_declared = run_sandbox_job(
        {
            "script": bohr_script,
            "question_type": "numerical",
            "sub_branch": "physics",
            "chapter": "Atomic Structure",
            "declared_constants": {"a_0": 5.29177e-11},
        }
    )
    assert res_bohr_declared["ok"] is True, res_bohr_declared

    # Explicit constants_used without free symbolic context still requires declared_constants.
    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({}, constants_used={"a_0": 5.29177e-11})
    with pytest.raises(PhysicalConstantError):
        verify_physical_constants({}, constants_used=["a_0"])


def test_relational_and_boolean_domain_sanity_checks():
    P_c = sp.Symbol("P_c", positive=True)
    checks_pass = verify_domain_sanity(
        correct_answer_expr=sp.Integer(10),
        sanity_checks=[
            {"name": "pc_sym_rel", "expr": sp.Gt(P_c, 0)},
            {"name": "pc_str_rel", "expr": "P_c > 0"},
            {"name": "pc_py_bool", "expr": True},
            {"name": "pc_chained", "expr": "0 < p < 1"},
        ],
        symbols_map={"P_c": P_c, "p": sp.Rational(1, 4)},
        namespace={"p": sp.Rational(1, 4)},
    )
    assert len(checks_pass) == 4
    assert all(item["passed"] is True for item in checks_pass)

    # False relational string raises SanityCheckError (never ExpressionParseError).
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "pc_false_str", "expr": "P_c > 0"}],
            namespace={"P_c": -2.5},
        )

    # False Python bool (e.g. P_c > 0 when P_c = -1) raises SanityCheckError (never ExpressionParseError).
    with pytest.raises(SanityCheckError):
        verify_domain_sanity(
            sanity_checks=[{"name": "pc_false_bool", "expr": False}],
        )

    # Full runner integration with P_c > 0 in both string and evaluated Python bool forms.
    passing_script = textwrap.dedent(
        """
        import sympy as sp

        P_c = sp.Rational(8, 3)
        RESULT = {
            "correct_answer": P_c,
            "numerical_tolerance": {"min": 2.6, "max": 2.7},
            "sanity_checks": [
                {"name": "pc_str", "expr": "P_c > 0"},
                {"name": "pc_py", "expr": P_c > 0},
            ],
        }
        """
    )
    res_ok = run_sandbox_job({"script": passing_script, "question_type": "numerical"})
    assert res_ok["ok"] is True, res_ok

    failing_script = textwrap.dedent(
        """
        import sympy as sp

        P_c = -1
        RESULT = {
            "correct_answer": sp.Integer(P_c),
            "numerical_tolerance": {"min": -1.1, "max": -0.9},
            "sanity_checks": [
                {"name": "pc_str_neg", "expr": "P_c > 0"},
            ],
        }
        """
    )
    res_fail = run_sandbox_job({"script": failing_script, "question_type": "numerical"})
    assert res_fail["ok"] is False
    assert res_fail["error_type"] == "SanityCheckError"
