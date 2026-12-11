"""Tests for Task 2.1: hardened SymPy Docker image and isolated child-process runner."""

from __future__ import annotations

import os
import pwd
import shutil
import textwrap
from pathlib import Path

from runner import run_sandbox_job


def test_single_choice_sympy_script_passes_via_cli(run_runner_cli):
    script = textwrap.dedent(
        """
        import sympy as sp

        g, h = sp.symbols("g h", positive=True)
        v = sp.sqrt(2 * g * h)

        RESULT = {
            "correct_answer": "A",
            "correct_answer_expr": v,
            "options": {
                "A": sp.sqrt(2 * g * h),
                "B": sp.sqrt(g * h),
                "C": 2 * sp.sqrt(g * h),
                "D": sp.sqrt(g * h) / 2,
            },
            "sanity_checks": [
                {"name": "speed_positive", "expr": v, "condition": "> 0"},
            ],
        }
        print("computed speed:", v)
        """
    )
    code, out = run_runner_cli(
        {
            "script": script,
            "question_type": "single_choice",
            "sub_branch": "physics",
            "declared_constants": {},
            "expected_sanity_checks": ["speed_positive"],
        }
    )

    assert code == 0
    assert out["ok"] is True
    assert out["status"] == "passed"
    assert out["distractors_verified"] is True
    assert out["constants_verified"] is True
    assert out["sanity_verified"] is True
    assert out["correct_keys"] == ["A"]
    assert "computed speed:" in out["stdout"]


def test_numerical_script_and_stdin_options_pass(run_runner_cli):
    script = textwrap.dedent(
        """
        import sympy as sp

        g = 10
        h = 20
        v = sp.sqrt(2 * g * h)
        RESULT = {
            "correct_answer": v,
            "constants_used": {"g": 10},
            "numerical_tolerance": {"min": 19.9, "max": 20.1},
        }
        """
    )
    code, out = run_runner_cli(
        {
            "script": script,
            "question_type": "numerical",
            "sub_branch": "physics",
            "declared_constants": {"g": 10},
        }
    )

    assert code == 0
    assert out["ok"] is True
    assert abs(out["correct_answer"]["numeric"] - 20.0) < 1e-9
    assert out["numerical_tolerance"] == {"min": 19.9, "max": 20.1}


def test_pure_repl_mode_without_question_type_succeeds():
    res = run_sandbox_job(
        {
            "script": "import sympy as sp\nx = sp.Symbol('x')\nprint(sp.integrate(x**2, (x, 0, 3)))",
        }
    )
    assert res["ok"] is True
    assert res["stdout"].strip() == "9"


def test_syntax_error_fails_hard_with_full_traceback(run_runner_cli):
    code, out = run_runner_cli(
        {
            "script": "import sympy as sp\nx = (1 + 2\n",
            "question_type": "numerical",
        }
    )
    assert code != 0
    assert out["ok"] is False
    assert out["status"] == "error"
    assert out["error_type"] == "SyntaxError"
    assert "SyntaxError" in out["traceback"]


def test_runtime_exception_fails_hard_with_full_traceback(run_runner_cli):
    code, out = run_runner_cli(
        {
            "script": "x = 1 / 0\n",
            "question_type": "numerical",
        }
    )
    assert code != 0
    assert out["ok"] is False
    assert out["error_type"] == "ZeroDivisionError"
    assert "ZeroDivisionError" in out["traceback"]


def test_broken_script_missing_answer_for_question_type_never_skips_silently(run_runner_cli):
    code, out = run_runner_cli(
        {
            "script": "x = 2 + 2\n",
            "question_type": "single_choice",
        }
    )
    assert code != 0
    assert out["ok"] is False
    assert out["error_type"] == "ValidationError"


def test_malformed_and_empty_stdin_fail_hard(run_runner_cli):
    code_empty, out_empty = run_runner_cli("   ")
    assert code_empty != 0
    assert out_empty["ok"] is False
    assert out_empty["error_type"] == "InputError"

    code_bad, out_bad = run_runner_cli("{not valid json")
    assert code_bad != 0
    assert out_bad["ok"] is False
    assert out_bad["error_type"] == "InputError"


def test_script_cannot_spoof_exit_zero_via_sys_exit(run_runner_cli):
    code, out = run_runner_cli(
        {
            "script": "import sys\nsys.exit(0)\n",
            "question_type": "numerical",
        }
    )
    assert code != 0
    assert out["ok"] is False
    assert out["error_type"] == "ScriptExitError"


def test_infinite_loop_hits_internal_signal_timeout():
    res = run_sandbox_job(
        {
            "script": "while True:\n    pass\n",
            "timeout_seconds": 0.25,
        }
    )
    assert res["ok"] is False
    assert res["status"] == "timeout"
    assert res["error_type"] == "ScriptTimeoutError"
    assert "ScriptTimeoutError" in res["traceback"]


def test_infinite_loop_catching_exception_still_terminated():
    res = run_sandbox_job(
        {
            "script": "while True:\n    try:\n        pass\n    except Exception:\n        pass\n",
            "timeout_seconds": 0.25,
        }
    )
    assert res["ok"] is False
    assert res["status"] == "timeout"
    assert res["error_type"] == "ScriptTimeoutError"


def test_child_process_strips_sensitive_host_env_vars(run_runner_cli):
    script = textwrap.dedent(
        """
        import os
        secret = os.environ.get("GEMINI_API_KEY")
        assert secret is None, f"Leaked secret into sandbox child: {secret}"
        print("ENV_KEYS=" + ",".join(sorted(os.environ.keys())))
        """
    )
    code, out = run_runner_cli(
        {"script": script},
        extra_env={"GEMINI_API_KEY": "sk-test-secret-do-not-leak"},
    )
    assert code == 0
    assert out["ok"] is True
    assert "GEMINI_API_KEY" not in out["stdout"]


def test_container_hardening_invariants_when_inside_docker():
    # These checks assert Dockerfile guarantees when executed inside jeelab-sympy-sandbox.
    if not Path("/.dockerenv").exists():
        return
    assert os.geteuid() != 0, "Container must run as non-root 'sandbox' user"
    assert pwd.getpwuid(os.geteuid()).pw_name == "sandbox"
    assert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1"
    for forbidden_tool in ("curl", "wget", "git"):
        assert shutil.which(forbidden_tool) is None, f"{forbidden_tool} must not exist in image"
