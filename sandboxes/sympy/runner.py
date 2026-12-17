"""Isolated child-process SymPy script runner for jeelab-sympy-sandbox.

Reads a JSON job from stdin, executes the LLM-generated SymPy script inside a
clean child Python process with a restricted environment and internal SIGALRM
timeout, runs programmatic validators/SVG emitters, captures full tracebacks,
and fails hard on any syntax, runtime, timeout, or validation error (Rule 2).
"""

from __future__ import annotations

import contextlib
import io
import json
import math
import os
import signal
import subprocess
import sys
import time
import traceback
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

SANDBOX_DIR = str(Path(__file__).resolve().parent)
if SANDBOX_DIR not in sys.path:
    sys.path.insert(0, SANDBOX_DIR)

import sympy as sp  # noqa: E402

from diagram_svg import SvgDiagramError, emit_svg, validate_svg_security  # noqa: E402
from validators import (  # noqa: E402
    VALID_QUESTION_TYPES,
    ValidationError,
    expressions_equivalent,
    filter_recognized_constants_used,
    inspect_script_physical_constants,
    to_sympy_expr,
    validate_sympy_verification,
)

DEFAULT_INTERNAL_TIMEOUT_SECONDS = 8.5
MAX_INTERNAL_TIMEOUT_SECONDS = 9.5
MIN_INTERNAL_TIMEOUT_SECONDS = 0.05
MAX_CAPTURED_OUTPUT_CHARS = 32_768


class ScriptTimeoutError(BaseException):
    """Raised via SIGALRM when a SymPy script exceeds its internal timeout."""


class ScriptExecutionError(Exception):
    """Raised when the user/LLM SymPy script terminates unexpectedly."""


def _truncate_output(text: str) -> str:
    if len(text) <= MAX_CAPTURED_OUTPUT_CHARS:
        return text
    return text[:MAX_CAPTURED_OUTPUT_CHARS] + "\n...[truncated]"


def _serialize_sympy_expr(expr: sp.Basic) -> dict[str, str]:
    return {"expr": str(expr), "srepr": sp.srepr(expr)}


def _build_restricted_env() -> dict[str, str]:
    """Construct a minimal child environment stripping all host secrets/API keys."""
    safe_path = os.environ.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    env: dict[str, str] = {
        "PATH": safe_path,
        "HOME": "/tmp",
        "TMPDIR": "/tmp",
        "MPLCONFIGDIR": "/tmp",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONPATH": SANDBOX_DIR,
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }
    return env


def _resolve_timeout(raw_timeout: Any) -> float:
    if raw_timeout is None:
        env_default = os.environ.get("SYMPY_INTERNAL_TIMEOUT_SECONDS")
        val = float(env_default) if env_default else DEFAULT_INTERNAL_TIMEOUT_SECONDS
    elif isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)):
        raise ValidationError(f"timeout_seconds must be a number, got {type(raw_timeout).__name__}")
    else:
        val = float(raw_timeout)
    if not math.isfinite(val) or val <= 0:
        raise ValidationError(f"timeout_seconds must be positive and finite, got {raw_timeout!r}")
    return max(MIN_INTERNAL_TIMEOUT_SECONDS, min(val, MAX_INTERNAL_TIMEOUT_SECONDS))


def _validate_input_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        raise ValidationError("Stdin JSON payload must be a JSON object")

    script = payload.get("script")
    if not isinstance(script, str) or not script.strip():
        raise ValidationError("'script' must be a non-empty Python/SymPy source string")

    question_type = payload.get("question_type")
    if question_type is not None:
        if not isinstance(question_type, str) or question_type not in VALID_QUESTION_TYPES:
            raise ValidationError(
                f"Invalid question_type {question_type!r}; expected one of {sorted(VALID_QUESTION_TYPES)}"
            )

    declared_constants = payload.get("declared_constants")
    if declared_constants is not None and not isinstance(declared_constants, Mapping):
        raise ValidationError("'declared_constants' must be an object/mapping when provided")

    sub_branch = payload.get("sub_branch")
    if sub_branch is not None and not isinstance(sub_branch, str):
        raise ValidationError("'sub_branch' must be a string when provided")

    chapter = payload.get("chapter")
    if chapter is not None and not isinstance(chapter, str):
        raise ValidationError("'chapter' must be a string when provided")

    timeout_seconds = _resolve_timeout(payload.get("timeout_seconds"))

    return {
        "script": script,
        "question_type": question_type,
        "sub_branch": sub_branch,
        "chapter": chapter,
        "declared_constants": dict(declared_constants) if declared_constants is not None else {},
        "numerical_tolerance": payload.get("numerical_tolerance"),
        "options": payload.get("options"),
        "expected_sanity_checks": payload.get("expected_sanity_checks"),
        "correct_answer": payload.get("correct_answer"),
        "diagram_primitives": payload.get("diagram_primitives"),
        "timeout_seconds": timeout_seconds,
    }


def _collect_symbols_from_namespace(script_globals: Mapping[str, Any]) -> dict[str, sp.Basic]:
    symbols_map: dict[str, sp.Basic] = {}
    for name, val in script_globals.items():
        if name.startswith("_"):
            continue
        if isinstance(val, sp.Symbol):
            symbols_map[val.name] = val
        elif isinstance(val, (sp.Basic, sp.MatrixBase)):
            for sym in val.free_symbols:
                symbols_map.setdefault(sym.name, sym)
    return symbols_map


def _extract_script_artifacts(script_globals: Mapping[str, Any]) -> dict[str, Any]:
    result_obj = script_globals.get("RESULT")
    if result_obj is not None and not isinstance(result_obj, Mapping):
        raise ValidationError(
            f"Script 'RESULT' must be a dict/mapping when defined, got {type(result_obj).__name__}"
        )

    src = result_obj if isinstance(result_obj, Mapping) else {}

    def _pick(*keys: str) -> Any:
        for k in keys:
            if k in src and src[k] is not None:
                return src[k]
        for k in keys:
            if k in script_globals and script_globals[k] is not None:
                return script_globals[k]
        return None

    return {
        "has_result": result_obj is not None,
        "correct_answer": _pick("correct_answer", "answer", "ans"),
        "correct_answer_expr": _pick("correct_answer_expr"),
        "options": _pick("options"),
        "constants_used": _pick("constants_used"),
        "numerical_tolerance": _pick("numerical_tolerance"),
        "sanity_checks": _pick("sanity_checks"),
        "diagram_primitives": _pick("diagram_primitives"),
        "diagram_svg": _pick("diagram_svg"),
    }


def _verify_matching_options_if_both(
    stdin_options: Any,
    script_options: Any,
    symbols_map: dict[str, sp.Basic],
    *,
    question_type: str | None = None,
) -> Any:
    """If both stdin and script supply options, ensure they are equivalent and return normalized."""
    if script_options is None:
        return stdin_options
    if stdin_options is None:
        return script_options

    from validators import _normalize_options  # local helper shared inside sandbox

    norm_stdin = _normalize_options(stdin_options, symbols_map, question_type=question_type)
    norm_script = _normalize_options(script_options, symbols_map, question_type=question_type)
    if set(norm_stdin.keys()) != set(norm_script.keys()):
        raise ValidationError(
            f"Option keys mismatch between stdin {sorted(norm_stdin)} and script {sorted(norm_script)}"
        )
    for key in norm_stdin:
        if not expressions_equivalent(norm_stdin[key], norm_script[key]):
            raise ValidationError(
                f"Option {key!r} mismatch between stdin ({norm_stdin[key]}) and script ({norm_script[key]})"
            )
    return script_options


def _execute_in_child(payload: dict[str, Any]) -> dict[str, Any]:
    """Execute the validated payload directly inside the isolated child process."""
    started = time.monotonic()
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    timeout_seconds = float(payload["timeout_seconds"])

    def _handle_alarm(signum: int, frame: Any) -> None:
        raise ScriptTimeoutError(
            f"SymPy script exceeded internal timeout of {timeout_seconds:.2f}s"
        )

    old_handler = signal.signal(signal.SIGALRM, _handle_alarm)
    try:
        signal.setitimer(signal.ITIMER_REAL, timeout_seconds)
        script_globals: dict[str, Any] = {
            "__name__": "__main__",
            "__builtins__": __builtins__,
            "DECLARED_CONSTANTS": dict(payload.get("declared_constants") or {}),
        }

        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            code = compile(payload["script"], "<llm_sympy_script>", "exec")
            exec(code, script_globals, script_globals)

        signal.setitimer(signal.ITIMER_REAL, 0.0)

        artifacts = _extract_script_artifacts(script_globals)
        symbols_map = _collect_symbols_from_namespace(script_globals)
        question_type = payload.get("question_type")

        effective_answer = (
            artifacts["correct_answer"]
            if artifacts["correct_answer"] is not None
            else payload.get("correct_answer")
        )
        effective_options = _verify_matching_options_if_both(
            payload.get("options"),
            artifacts["options"],
            symbols_map,
            question_type=question_type,
        )

        # Require explicit answer when question_type is declared so broken scripts never pass silently.
        if question_type is not None and effective_answer is None and artifacts["correct_answer_expr"] is None:
            raise ValidationError(
                f"Script finished without producing 'correct_answer' or 'RESULT' for "
                f"question_type={question_type!r}"
            )

        should_validate = any(
            [
                question_type is not None,
                artifacts["has_result"],
                effective_answer is not None,
                artifacts["correct_answer_expr"] is not None,
                effective_options is not None,
                payload.get("numerical_tolerance") is not None,
                artifacts["numerical_tolerance"] is not None,
                payload.get("expected_sanity_checks") is not None,
                artifacts["sanity_checks"] is not None,
                artifacts["constants_used"] is not None,
            ]
        )

        inferred_constants = inspect_script_physical_constants(
            payload["script"],
            script_globals,
            question_type=question_type,
            sub_branch=payload.get("sub_branch"),
            chapter=payload.get("chapter"),
            declared_constants=payload.get("declared_constants"),
        )

        constants_used_filtered = filter_recognized_constants_used(
            artifacts["constants_used"],
            declared_constants=payload.get("declared_constants"),
            chapter=payload.get("chapter"),
            script=payload["script"],
            symbols_map=symbols_map,
            namespace=script_globals,
        )

        validation_out: dict[str, Any] | None = None
        if should_validate:
            validation_out = validate_sympy_verification(
                question_type=question_type,
                correct_answer=effective_answer,
                correct_answer_expr=artifacts["correct_answer_expr"],
                options=effective_options,
                declared_constants=payload.get("declared_constants"),
                constants_used=constants_used_filtered,
                inferred_constants=inferred_constants,
                numerical_tolerance=payload.get("numerical_tolerance"),
                script_tolerance=artifacts["numerical_tolerance"],
                sanity_checks=artifacts["sanity_checks"],
                expected_sanity_checks=payload.get("expected_sanity_checks"),
                symbols_map=symbols_map,
                namespace=script_globals,
                chapter=payload.get("chapter"),
                script=payload["script"],
            )

        rendered_svg: str | None = None
        diagram_primitives = (
            artifacts["diagram_primitives"]
            if artifacts["diagram_primitives"] is not None
            else payload.get("diagram_primitives")
        )
        if diagram_primitives is not None:
            rendered_svg = emit_svg(diagram_primitives)
        elif artifacts["diagram_svg"] is not None:
            if not isinstance(artifacts["diagram_svg"], str):
                raise SvgDiagramError("diagram_svg output must be an SVG string")
            validate_svg_security(artifacts["diagram_svg"])
            rendered_svg = artifacts["diagram_svg"]

        duration_ms = int((time.monotonic() - started) * 1000)
        response: dict[str, Any] = {
            "ok": True,
            "status": "passed",
            "question_type": question_type,
            "stdout": _truncate_output(stdout_buf.getvalue()),
            "stderr": _truncate_output(stderr_buf.getvalue()),
            "duration_ms": duration_ms,
            "diagram_svg": rendered_svg,
        }

        if validation_out is not None:
            ans_expr = validation_out["correct_answer_expr"]
            serialized_options = (
                {
                    k: _serialize_sympy_expr(v)
                    for k, v in validation_out["options_exprs"].items()
                }
                if validation_out["options_exprs"] is not None
                else None
            )
            response.update(
                {
                    "distractors_verified": validation_out["distractors_verified"],
                    "constants_verified": validation_out["constants_verified"],
                    "tolerance_verified": validation_out["tolerance_verified"],
                    "sanity_verified": validation_out["sanity_verified"],
                    "declared_constants": validation_out["declared_constants"],
                    "numerical_tolerance": validation_out["numerical_tolerance"],
                    "correct_keys": validation_out["correct_keys"],
                    "correct_answer": (
                        {
                            **_serialize_sympy_expr(ans_expr),
                            "numeric": validation_out["numeric_value"],
                        }
                        if ans_expr is not None
                        else None
                    ),
                    "options": serialized_options,
                    "sanity_checks": validation_out["sanity_checks"],
                }
            )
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
        elif isinstance(exc, ValidationError):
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
    """Validate input JSON and execute the SymPy script in a clean isolated child process."""
    started = time.monotonic()
    try:
        normalized = _validate_input_payload(raw_payload)
    except ValidationError as exc:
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
            "error": f"SymPy child process forcefully killed after exceeding {timeout_seconds:.2f}s timeout",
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
            "error": f"Child SymPy process exited with code {proc.returncode} and no JSON output",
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
