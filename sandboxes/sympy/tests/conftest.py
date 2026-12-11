"""Shared pytest configuration and CLI invocation helpers for SymPy sandbox tests."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SANDBOX_ROOT = Path(__file__).resolve().parent.parent
if str(SANDBOX_ROOT) not in sys.path:
    sys.path.insert(0, str(SANDBOX_ROOT))

RUNNER_PATH = SANDBOX_ROOT / "runner.py"


@pytest.fixture
def run_runner_cli():
    """Invoke runner.py in a real subprocess communicating strictly via stdin/stdout."""

    def _invoke(
        payload: dict[str, Any] | str,
        *,
        extra_env: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        import os

        env = dict(os.environ)
        if extra_env:
            env.update(extra_env)
        stdin_text = payload if isinstance(payload, str) else json.dumps(payload)
        proc = subprocess.run(
            [sys.executable, "-B", str(RUNNER_PATH)],
            input=stdin_text,
            text=True,
            capture_output=True,
            env=env,
            timeout=15,
        )
        parsed = json.loads(proc.stdout)
        return proc.returncode, parsed

    return _invoke
