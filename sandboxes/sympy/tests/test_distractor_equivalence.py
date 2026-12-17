"""Tests for Task 2.2: programmatic distractor equivalence and Rule 2 expression parsing."""

from __future__ import annotations

import textwrap

import pytest
import sympy as sp

from runner import run_sandbox_job
from validators import (
    DistractorEquivalenceError,
    ExpressionParseError,
    _normalize_options,
    expressions_equivalent,
    to_sympy_expr,
    verify_distractors,
)


def test_rejects_one_over_sqrt_two_vs_sqrt_two_over_two():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": "1/sqrt(2)",
                "B": "sqrt(2)/2",
                "C": "1/2",
                "D": "1",
            },
        )


def test_rejects_pairwise_equivalent_distractors_not_equal_to_answer():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": "1",
                "B": "1/sqrt(2)",
                "C": "sqrt(2)/2",
                "D": "2",
            },
        )


def test_rejects_algebraic_and_trig_identity_duplicates():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": "(x + 1)**2",
                "B": "x**2 + 2*x + 1",
                "C": "x**2 + 1",
                "D": "x**2 + x + 1",
            },
        )

    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": "sin(x)**2 + cos(x)**2",
                "B": "1",
                "C": "2",
                "D": "0",
            },
        )


def test_rejects_decimal_and_rational_equivalence():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": 0.5,
                "B": "1/2",
                "C": "1/3",
                "D": "1/4",
            },
        )


def test_rejects_matrix_and_set_duplicates():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": sp.Matrix([[1, 2], [3, 4]]),
                "B": "Matrix([[2/2, 2], [3, 2+2]])",
                "C": "Matrix([[1, 0], [0, 1]])",
                "D": "Matrix([[0, 0], [0, 0]])",
            },
        )

    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "A",
            {
                "A": "Interval(0, 1)",
                "B": "Union(Interval(0, 1/2), Interval(1/2, 1))",
                "C": "Interval.open(0, 1)",
                "D": "FiniteSet(0, 1)",
            },
        )


def test_rejects_marked_correct_option_mismatching_derived_expr():
    with pytest.raises(DistractorEquivalenceError):
        verify_distractors(
            "single_choice",
            "B",
            {"A": "2*pi*sqrt(l/g)", "B": "pi*sqrt(l/g)", "C": "sqrt(l/g)", "D": "4*pi*sqrt(l/g)"},
            correct_answer_expr="2*pi*sqrt(l/g)",
        )


def test_accepts_distinct_single_choice_multi_correct_and_match_list():
    res_sc = verify_distractors(
        "single_choice",
        "1/sqrt(2)",
        {
            "A": "sqrt(2)/2",
            "B": "1/2",
            "C": "sqrt(3)/2",
            "D": "1",
        },
    )
    assert res_sc["correct_keys"] == ["A"]

    res_mc = verify_distractors(
        "multi_correct",
        ["A", "C"],
        {
            "A": "x**2 - 1",
            "B": "x**2 + 1",
            "C": "(x - 1)*(x + 2)",
            "D": "x",
        },
        correct_answer_expr=["(x - 1)*(x + 1)", "x**2 + x - 2"],
    )
    assert res_mc["correct_keys"] == ["A", "C"]

    res_ml = verify_distractors(
        "match_list",
        {"P": "2", "Q": "1"},
        {
            "left": {"P": "sin(pi/6)", "Q": "cos(0)"},
            "right": {"1": "1", "2": "1/2", "3": "0"},
        },
    )
    assert res_ml["correct_keys"] == {"P": "2", "Q": "1"}


def test_rejects_latex_and_unsafe_expressions_hard():
    for bad in [
        r"\frac{1}{\sqrt{2}}",
        "$x^2 + 1$",
        "x^2 + 1",
        "__import__('os').system('ls')",
        "1 / (0 * nan)",
    ]:
        with pytest.raises(ExpressionParseError):
            to_sympy_expr(bad)


def test_expressions_equivalent_respects_symbol_assumptions():
    pos_x = sp.Symbol("x", positive=True)
    assert expressions_equivalent(sp.sqrt(pos_x**2), pos_x)

    unconstrained_x = sp.Symbol("x")
    assert not expressions_equivalent(sp.sqrt(unconstrained_x**2), unconstrained_x)

    assert not expressions_equivalent(
        to_sympy_expr("Interval(0, 1)"),
        to_sympy_expr("Interval.open(0, 1)"),
    )


def test_runner_fails_hard_on_duplicate_distractors():
    script = textwrap.dedent(
        """
        import sympy as sp

        RESULT = {
            "correct_answer": "A",
            "options": {
                "A": 1 / sp.sqrt(2),
                "B": sp.sqrt(2) / 2,
                "C": sp.Rational(1, 2),
                "D": sp.Integer(1),
            },
        }
        """
    )
    res = run_sandbox_job({"script": script, "question_type": "single_choice"})
    assert res["ok"] is False
    assert res["error_type"] == "DistractorEquivalenceError"


def test_normalize_options_handles_paragraph_subquestion_maps():
    x = sp.Symbol("x")
    sym_env: dict[str, sp.Basic] = {"x": x}
    raw_paragraph_opts = {
        "q1": {"A": "x + 1", "B": "2*x", "C": "3*x", "D": "4*x"},
        "q2": {"A": "x + 1", "B": "x - 1", "C": "5*x", "D": "6*x"},
    }

    norm_typed = _normalize_options(raw_paragraph_opts, sym_env, question_type="paragraph")
    assert set(norm_typed.keys()) == {
        "q1.A",
        "q1.B",
        "q1.C",
        "q1.D",
        "q2.A",
        "q2.B",
        "q2.C",
        "q2.D",
    }
    assert expressions_equivalent(norm_typed["q1.A"], x + 1)
    assert expressions_equivalent(norm_typed["q2.B"], x - 1)

    norm_untyped = _normalize_options(raw_paragraph_opts, sym_env)
    assert norm_untyped == norm_typed

    with pytest.raises(DistractorEquivalenceError, match="Option 'q1'"):
        _normalize_options(raw_paragraph_opts, sym_env, question_type="single_choice")

    with pytest.raises(DistractorEquivalenceError, match="empty"):
        _normalize_options(
            {"q1": {}, "q2": {"A": "1", "B": "2"}},
            sym_env,
            question_type="paragraph",
        )


def test_verify_distractors_validates_paragraph_subquestions_independently():
    # Equal expressions across distinct sub-questions (q1.A == q2.A) are valid.
    res = verify_distractors(
        "paragraph",
        {"q1": "A", "q2": "B", "q3": ["A", "C"]},
        {
            "q1": {"A": "1", "B": "2", "C": "3", "D": "4"},
            "q2": {"A": "1", "B": "5", "C": "6", "D": "7"},
            "q3": [
                {"key": "A", "expr": "10"},
                {"key": "B", "expr": "20"},
                {"key": "C", "expr": "30"},
                {"key": "D", "expr": "40"},
            ],
        },
    )
    assert res["correct_keys"] == {"q1": "A", "q2": "B", "q3": ["A", "C"]}

    # Duplicate expressions *within* a single sub-question still fail.
    with pytest.raises(DistractorEquivalenceError, match="Sub-question 'q2'"):
        verify_distractors(
            "paragraph",
            {"q1": "A", "q2": "A"},
            {
                "q1": {"A": "1", "B": "2", "C": "3", "D": "4"},
                "q2": {"A": "1/sqrt(2)", "B": "sqrt(2)/2", "C": "1", "D": "2"},
            },
        )

    with pytest.raises(DistractorEquivalenceError, match="Missing correct_answer"):
        verify_distractors(
            "paragraph",
            {"q1": "A"},
            {
                "q1": {"A": "1", "B": "2"},
                "q2": {"A": "3", "B": "4"},
            },
        )


def test_runner_accepts_paragraph_subquestion_options():
    script = textwrap.dedent(
        """
        import sympy as sp

        RESULT = {
            "correct_answer": {"q1": "B", "q2": "A"},
            "options": {
                "q1": {
                    "A": sp.Integer(2),
                    "B": sp.Integer(4),
                    "C": sp.Integer(6),
                    "D": sp.Integer(8),
                },
                "q2": {
                    "A": sp.Integer(4),
                    "B": sp.Integer(9),
                    "C": sp.Integer(12),
                    "D": sp.Integer(16),
                },
            },
        }
        """
    )
    stdin_options = {
        "q1": {"A": "2", "B": "4", "C": "6", "D": "8"},
        "q2": {"A": "4", "B": "9", "C": "12", "D": "16"},
    }
    res = run_sandbox_job(
        {
            "script": script,
            "question_type": "paragraph",
            "options": stdin_options,
            "correct_answer": {"q1": "B", "q2": "A"},
        }
    )
    assert res["ok"] is True
    assert res["distractors_verified"] is True
    assert res["correct_keys"] == {"q1": "B", "q2": "A"}
    assert res["correct_answer"] is None
    assert set(res["options"].keys()) == {
        "q1.A",
        "q1.B",
        "q1.C",
        "q1.D",
        "q2.A",
        "q2.B",
        "q2.C",
        "q2.D",
    }

    mismatched_stdin = {
        "q1": {"A": "2", "B": "99", "C": "6", "D": "8"},
        "q2": {"A": "4", "B": "9", "C": "12", "D": "16"},
    }
    bad_res = run_sandbox_job(
        {
            "script": script,
            "question_type": "paragraph",
            "options": mismatched_stdin,
            "correct_answer": {"q1": "B", "q2": "A"},
        }
    )
    assert bad_res["ok"] is False
    assert bad_res["error_type"] == "ValidationError"

