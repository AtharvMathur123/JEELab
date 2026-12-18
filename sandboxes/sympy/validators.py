"""Programmatic SymPy expression, distractor, constant, tolerance, and domain validators.

Enforces Section 5 Rules 2 & 4:
- Evaluates structured SymPy objects/expressions via AST-checked parsing (never regex/mathjs).
- Asserts algebraic non-equivalence between distractors and correct answer, and pairwise.
- Verifies all physical constants used in numerical computation appear in declared_constants.
- Validates finite [min, max] numerical_tolerance bounds (min < max, answer in [min, max]).
- Enforces domain and physical sanity assertions without silent skips.
"""

from __future__ import annotations

import ast
import math
import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

import sympy as sp
from sympy.core.relational import Relational
from sympy.logic.boolalg import BooleanFunction


VALID_QUESTION_TYPES = frozenset(
    {"single_choice", "multi_correct", "numerical", "match_list", "paragraph"}
)

LATEX_REJECTION_TOKENS = ("\\", "$", "{", "}")

# Unambiguous multi-character physical constant identifiers.
UNAMBIGUOUS_PHYSICAL_CONSTANTS = frozenset(
    {
        "N_A",
        "k_B",
        "k_e",
        "hbar",
        "m_e",
        "m_p",
        "m_n",
        "epsilon_0",
        "eps_0",
        "mu_0",
        "R_inf",
        "atm",
        "stefan_boltzmann",
    }
)

_ATOMIC_QUANTUM_CHAPTER_RE = re.compile(
    r"\b(?:atomic(?:\s+structure|\s+physics)?|modern\s+physics|quantum(?:\s+mechanics)?|bohr|dual\s+nature|structure\s+of\s+atom|hydrogen\s+spectrum)\b",
    re.IGNORECASE,
)
_ATOMIC_QUANTUM_SCRIPT_RE = re.compile(
    r"\b(?:bohr(?:_radius)?|rydberg|quantum)\b",
    re.IGNORECASE,
)


def _is_atomic_or_quantum_context(
    *,
    chapter: str | None = None,
    script: str | None = None,
) -> bool:
    """Return True when chapter metadata or script text indicates Atomic/Quantum context."""
    if chapter and _ATOMIC_QUANTUM_CHAPTER_RE.search(chapter):
        return True
    if script and _ATOMIC_QUANTUM_SCRIPT_RE.search(script):
        return True
    return False


# Signature numerical ranges for context-sensitive physical constant symbols.
# Prevents false positives on math variables like R = 5 (radius) or h = 10 (height).
PHYSICAL_CONSTANT_SIGNATURES: dict[str, tuple[tuple[float, float], ...]] = {
    "a_0": ((5.2e-11, 5.4e-11),),
    "g": ((9.7, 9.85), (9.99, 10.01), (32.0, 32.3)),
    "G": ((6.6e-11, 6.7e-11),),
    "R": ((8.30, 8.32), (0.082, 0.0822), (1.98, 2.01)),
    "c": ((2.99e8, 3.01e8),),
    "h": ((6.62e-34, 6.64e-34),),
    "sigma": ((5.66e-8, 5.68e-8),),
    "F": ((96400.0, 96550.0),),
    "e": ((1.59e-19, 1.61e-19),),
}

SYMPY_CALLABLES: dict[str, Any] = {
    "sqrt": sp.sqrt,
    "cbrt": sp.cbrt,
    "root": sp.root,
    "sin": sp.sin,
    "cos": sp.cos,
    "tan": sp.tan,
    "cot": sp.cot,
    "sec": sp.sec,
    "csc": sp.csc,
    "asin": sp.asin,
    "acos": sp.acos,
    "atan": sp.atan,
    "atan2": sp.atan2,
    "acot": sp.acot,
    "asec": sp.asec,
    "acsc": sp.acsc,
    "sinh": sp.sinh,
    "cosh": sp.cosh,
    "tanh": sp.tanh,
    "coth": sp.coth,
    "sech": sp.sech,
    "csch": sp.csch,
    "asinh": sp.asinh,
    "acosh": sp.acosh,
    "atanh": sp.atanh,
    "exp": sp.exp,
    "log": sp.log,
    "ln": sp.log,
    "Abs": sp.Abs,
    "abs": sp.Abs,
    "sign": sp.sign,
    "floor": sp.floor,
    "ceiling": sp.ceiling,
    "Mod": sp.Mod,
    "Max": sp.Max,
    "Min": sp.Min,
    "factorial": sp.factorial,
    "binomial": sp.binomial,
    "gamma": sp.gamma,
    "Rational": sp.Rational,
    "Integer": sp.Integer,
    "Float": sp.Float,
    "Symbol": sp.Symbol,
    "Matrix": sp.Matrix,
    "Eq": sp.Eq,
    "Ne": sp.Ne,
    "Lt": sp.Lt,
    "Le": sp.Le,
    "Gt": sp.Gt,
    "Ge": sp.Ge,
    "Interval": sp.Interval,
    "FiniteSet": sp.FiniteSet,
    "Union": sp.Union,
    "Intersection": sp.Intersection,
    "Complement": sp.Complement,
    "Tuple": sp.Tuple,
    "re": sp.re,
    "im": sp.im,
    "conjugate": sp.conjugate,
    "arg": sp.arg,
    "Sum": sp.Sum,
    "Product": sp.Product,
    "Integral": sp.Integral,
    "Derivative": sp.Derivative,
    "Limit": sp.Limit,
    "Piecewise": sp.Piecewise,
    "simplify": sp.simplify,
    "expand": sp.expand,
    "factor": sp.factor,
    "And": sp.And,
    "Or": sp.Or,
    "Not": sp.Not,
    # Common srepr constructors
    "Add": sp.Add,
    "Mul": sp.Mul,
    "Pow": sp.Pow,
    "Half": lambda: sp.S.Half,
    "NegativeOne": lambda: sp.S.NegativeOne,
    "One": lambda: sp.S.One,
    "Zero": lambda: sp.S.Zero,
}

SYMPY_ATTR_CALLABLES: dict[tuple[str, str], Any] = {
    ("Interval", "open"): sp.Interval.open,
    ("Interval", "Lopen"): sp.Interval.Lopen,
    ("Interval", "Ropen"): sp.Interval.Ropen,
}

SYMPY_CONSTANTS: dict[str, Any] = {
    "pi": sp.pi,
    "E": sp.E,
    "I": sp.I,
    "oo": sp.oo,
    "inf": sp.oo,
    "EmptySet": sp.EmptySet,
    "Reals": sp.S.Reals,
    "True": sp.S.true,
    "False": sp.S.false,
}

ALLOWED_CALL_KWARGS = frozenset(
    {
        "evaluate",
        "positive",
        "negative",
        "nonnegative",
        "nonpositive",
        "real",
        "complex",
        "integer",
        "rational",
        "nonzero",
        "finite",
        "even",
        "odd",
        "left_open",
        "right_open",
    }
)

SYMBOL_ASSUMPTION_KEYS = frozenset(
    {
        "positive",
        "negative",
        "nonnegative",
        "nonpositive",
        "real",
        "complex",
        "integer",
        "rational",
        "nonzero",
        "finite",
        "even",
        "odd",
    }
)


class ValidationError(Exception):
    """Base error raised for any hard SymPy verification failure."""

    error_type = "ValidationError"


class ExpressionParseError(ValidationError):
    """Raised when an expression is unparseable, LaTeX-formatted, or invalid."""

    error_type = "ExpressionParseError"


class DistractorEquivalenceError(ValidationError):
    """Raised when options collide algebraically or fail answer matching."""

    error_type = "DistractorEquivalenceError"


class PhysicalConstantError(ValidationError):
    """Raised when physical constants are undeclared, invalid, or mismatched."""

    error_type = "PhysicalConstantError"


class ToleranceValidationError(ValidationError):
    """Raised when numerical_tolerance bounds or evaluated answers are invalid."""

    error_type = "ToleranceValidationError"


class SanityCheckError(ValidationError):
    """Raised when physical or mathematical domain sanity checks fail."""

    error_type = "SanityCheckError"


def _ensure_finite_number(value: Any, label: str, error_cls: type[ValidationError]) -> float:
    """Validate that value is a finite real int/float (excluding bool)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise error_cls(f"{label} must be a finite int or float, got {type(value).__name__}")
    num = float(value)
    if not math.isfinite(num):
        raise error_cls(f"{label} must be finite, got {value!r}")
    return num


def _build_symbol(name: str, assumptions: Mapping[str, Any] | None = None) -> sp.Symbol:
    """Construct a SymPy Symbol after validating identifier safety and assumptions."""
    if not name or name.startswith("_") or not name.isidentifier():
        raise ExpressionParseError(f"Invalid symbol identifier: {name!r}")
    kwargs: dict[str, bool] = {}
    if assumptions:
        for key, val in assumptions.items():
            if key not in SYMBOL_ASSUMPTION_KEYS:
                raise ExpressionParseError(f"Unsupported symbol assumption {key!r} for {name!r}")
            if not isinstance(val, bool):
                raise ExpressionParseError(f"Assumption {key!r} for {name!r} must be bool")
            kwargs[key] = val
    return sp.Symbol(name, **kwargs)


def _eval_ast_node(
    node: ast.AST,
    symbols_map: dict[str, sp.Basic],
    *,
    allow_str_literal: bool = False,
    allow_boolean: bool = False,
) -> Any:
    """Safely evaluate a whitelisted mathematical Python AST into SymPy objects."""
    if isinstance(node, ast.Expression):
        return _eval_ast_node(node.body, symbols_map, allow_boolean=allow_boolean)

    if isinstance(node, ast.Constant):
        val = node.value
        if isinstance(val, bool):
            return sp.S.true if val else sp.S.false
        if isinstance(val, int):
            return sp.Integer(val)
        if isinstance(val, float):
            if not math.isfinite(val):
                raise ExpressionParseError(f"Non-finite float literal in expression: {val!r}")
            return sp.Rational(str(val))
        if isinstance(val, str) and allow_str_literal:
            return val
        raise ExpressionParseError(f"Unsupported literal in SymPy expression: {val!r}")

    if isinstance(node, ast.Name):
        ident = node.id
        if ident.startswith("_"):
            raise ExpressionParseError(f"Disallowed private identifier: {ident!r}")
        if ident in symbols_map:
            return symbols_map[ident]
        if ident in SYMPY_CONSTANTS:
            return SYMPY_CONSTANTS[ident]
        if ident in SYMPY_CALLABLES:
            raise ExpressionParseError(f"Function {ident!r} must be called with parentheses")
        sym = _build_symbol(ident)
        symbols_map[ident] = sym
        return sym

    if isinstance(node, ast.UnaryOp):
        operand = _eval_ast_node(node.operand, symbols_map, allow_boolean=allow_boolean)
        if isinstance(node.op, ast.UAdd):
            return +operand
        if isinstance(node.op, ast.USub):
            return -operand
        if isinstance(node.op, ast.Not) and allow_boolean:
            return sp.Not(operand)
        raise ExpressionParseError(f"Unsupported unary operator: {type(node.op).__name__}")

    if isinstance(node, ast.BinOp):
        if isinstance(node.op, ast.BitXor):
            raise ExpressionParseError(
                "Bitwise '^' is disallowed in SymPy expressions; use '**' for exponentiation"
            )
        left = _eval_ast_node(node.left, symbols_map)
        right = _eval_ast_node(node.right, symbols_map)
        if isinstance(node.op, ast.Add):
            return left + right
        if isinstance(node.op, ast.Sub):
            return left - right
        if isinstance(node.op, ast.Mult):
            return left * right
        if isinstance(node.op, ast.Div):
            return left / right
        if isinstance(node.op, ast.Pow):
            return left**right
        if isinstance(node.op, ast.Mod):
            return sp.Mod(left, right)
        raise ExpressionParseError(f"Unsupported binary operator: {type(node.op).__name__}")

    if isinstance(node, (ast.Tuple, ast.List)):
        items = [_eval_ast_node(elt, symbols_map, allow_boolean=allow_boolean) for elt in node.elts]
        return items if isinstance(node, ast.List) else sp.Tuple(*items)

    if isinstance(node, ast.Compare) and allow_boolean:
        if not node.ops or len(node.ops) != len(node.comparators):
            raise ExpressionParseError("Malformed comparison expression")
        cur_left = _eval_ast_node(node.left, symbols_map, allow_boolean=False)
        clauses: list[sp.Basic] = []
        for op_node, comp_node in zip(node.ops, node.comparators):
            right_val = _eval_ast_node(comp_node, symbols_map, allow_boolean=False)
            if isinstance(op_node, ast.Lt):
                clause = sp.Lt(cur_left, right_val)
            elif isinstance(op_node, ast.LtE):
                clause = sp.Le(cur_left, right_val)
            elif isinstance(op_node, ast.Gt):
                clause = sp.Gt(cur_left, right_val)
            elif isinstance(op_node, ast.GtE):
                clause = sp.Ge(cur_left, right_val)
            elif isinstance(op_node, ast.Eq):
                clause = sp.Eq(cur_left, right_val)
            elif isinstance(op_node, ast.NotEq):
                clause = sp.Ne(cur_left, right_val)
            else:
                raise ExpressionParseError(
                    f"Unsupported comparison operator: {type(op_node).__name__}"
                )
            clauses.append(clause)
            cur_left = right_val
        return clauses[0] if len(clauses) == 1 else sp.And(*clauses)

    if isinstance(node, ast.BoolOp) and allow_boolean:
        vals = [_eval_ast_node(v, symbols_map, allow_boolean=True) for v in node.values]
        if isinstance(node.op, ast.And):
            return sp.And(*vals)
        if isinstance(node.op, ast.Or):
            return sp.Or(*vals)
        raise ExpressionParseError(f"Unsupported boolean operator: {type(node.op).__name__}")

    if isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name):
            func_name = node.func.id
            if func_name not in SYMPY_CALLABLES:
                raise ExpressionParseError(f"Unknown or disallowed SymPy callable: {func_name!r}")
            fn = SYMPY_CALLABLES[func_name]
        elif (
            isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and (node.func.value.id, node.func.attr) in SYMPY_ATTR_CALLABLES
        ):
            func_name = f"{node.func.value.id}.{node.func.attr}"
            fn = SYMPY_ATTR_CALLABLES[(node.func.value.id, node.func.attr)]
        else:
            raise ExpressionParseError("Only direct SymPy function calls are permitted")
        allow_str = func_name in {"Symbol", "Rational", "Float"}
        args = []
        for arg in node.args:
            if isinstance(arg, ast.Starred):
                raise ExpressionParseError("Starred arguments are disallowed")
            args.append(_eval_ast_node(arg, symbols_map, allow_str_literal=allow_str))
        kwargs: dict[str, Any] = {}
        for kw in node.keywords:
            if kw.arg is None or kw.arg not in ALLOWED_CALL_KWARGS:
                raise ExpressionParseError(f"Disallowed keyword argument: {kw.arg!r}")
            kw_val = _eval_ast_node(kw.value, symbols_map)
            if kw_val is sp.S.true:
                kwargs[kw.arg] = True
            elif kw_val is sp.S.false:
                kwargs[kw.arg] = False
            else:
                kwargs[kw.arg] = kw_val
        try:
            result = fn(*args, **kwargs)
        except Exception as exc:
            raise ExpressionParseError(f"Error evaluating SymPy call {func_name}: {exc}") from exc
        if func_name == "Symbol" and isinstance(result, sp.Symbol):
            symbols_map[result.name] = result
        return result

    raise ExpressionParseError(f"Disallowed AST construct in expression: {type(node).__name__}")


def _has_invalid_number(expr: Any) -> bool:
    if isinstance(expr, sp.MatrixBase):
        return any(
            isinstance(el, sp.Basic) and el.has(sp.nan, sp.zoo)
            for el in expr
        )
    return isinstance(expr, sp.Basic) and expr.has(sp.nan, sp.zoo)


def to_sympy_expr(
    value: Any,
    symbols_map: dict[str, sp.Basic] | None = None,
    *,
    allow_boolean: bool = False,
) -> sp.Basic | sp.MatrixBase:
    """Convert structured SymPy input (Basic, MatrixBase, int, float, dict, or AST string)."""
    sym_env = symbols_map if symbols_map is not None else {}

    if isinstance(value, bool):
        if allow_boolean:
            return sp.S.true if value else sp.S.false
        raise ExpressionParseError("Boolean value cannot be used as a mathematical expression")

    if isinstance(value, (sp.Basic, sp.MatrixBase)):
        if _has_invalid_number(value):
            raise ExpressionParseError(f"Invalid non-number SymPy value in expression: {value}")
        return value

    if isinstance(value, int):
        return sp.Integer(value)

    if isinstance(value, float):
        _ensure_finite_number(value, "expression float", ExpressionParseError)
        return sp.Rational(str(value))

    if isinstance(value, (list, tuple)):
        return sp.Tuple(
            *[to_sympy_expr(item, sym_env, allow_boolean=allow_boolean) for item in value]
        )

    if isinstance(value, Mapping):
        if "srepr" in value:
            srepr_str = value["srepr"]
            if not isinstance(srepr_str, str) or not srepr_str.strip():
                raise ExpressionParseError("Structured 'srepr' must be a non-empty string")
            return to_sympy_expr(srepr_str, sym_env, allow_boolean=allow_boolean)
        if "expr" in value:
            local_env = dict(sym_env)
            raw_symbols = value.get("symbols")
            if raw_symbols is not None:
                if not isinstance(raw_symbols, Mapping):
                    raise ExpressionParseError("'symbols' field must be a mapping")
                for sym_name, assumptions in raw_symbols.items():
                    if not isinstance(sym_name, str):
                        raise ExpressionParseError("Symbol names must be strings")
                    if assumptions is not None and not isinstance(assumptions, Mapping):
                        raise ExpressionParseError(
                            f"Assumptions for {sym_name!r} must be a mapping"
                        )
                    local_env[sym_name] = _build_symbol(sym_name, assumptions)
            parsed = to_sympy_expr(value["expr"], local_env, allow_boolean=allow_boolean)
            sym_env.update(local_env)
            return parsed
        raise ExpressionParseError(
            "Expression dictionary must contain 'expr' or 'srepr'"
        )

    if isinstance(value, str):
        text = value.strip()
        if not text:
            raise ExpressionParseError("Expression string cannot be empty")
        for bad_tok in LATEX_REJECTION_TOKENS:
            if bad_tok in text:
                raise ExpressionParseError(
                    f"LaTeX or non-SymPy token {bad_tok!r} found in expression {text!r}; "
                    "pass structured SymPy expressions only"
                )
        try:
            tree = ast.parse(text, mode="eval")
        except SyntaxError as exc:
            raise ExpressionParseError(
                f"Unparseable SymPy expression {text!r}: {exc.msg}"
            ) from exc
        evaluated = _eval_ast_node(tree, sym_env, allow_boolean=allow_boolean)
        if isinstance(evaluated, list):
            evaluated = sp.Tuple(*evaluated)
        if not isinstance(evaluated, (sp.Basic, sp.MatrixBase)):
            raise ExpressionParseError(
                f"Expression {text!r} did not evaluate to a SymPy object"
            )
        if _has_invalid_number(evaluated):
            raise ExpressionParseError(f"Expression {text!r} evaluated to nan/zoo")
        return evaluated

    raise ExpressionParseError(f"Unsupported expression type: {type(value).__name__}")


def expressions_equivalent(expr_a: sp.Basic, expr_b: sp.Basic) -> bool:
    """Return True iff two SymPy expressions are algebraically/structurally equivalent."""
    if isinstance(expr_a, sp.Set) or isinstance(expr_b, sp.Set):
        if not (isinstance(expr_a, sp.Set) and isinstance(expr_b, sp.Set)):
            return False
        return expr_a.symmetric_difference(expr_b) == sp.EmptySet

    if isinstance(expr_a, sp.MatrixBase) or isinstance(expr_b, sp.MatrixBase):
        if not (isinstance(expr_a, sp.MatrixBase) and isinstance(expr_b, sp.MatrixBase)):
            return False
        if expr_a.shape != expr_b.shape:
            return False
        diff_mat = sp.simplify(expr_a - expr_b)
        return bool(diff_mat.is_zero_matrix)

    if isinstance(expr_a, sp.Tuple) or isinstance(expr_b, sp.Tuple):
        if not (isinstance(expr_a, sp.Tuple) and isinstance(expr_b, sp.Tuple)):
            return False
        if len(expr_a) != len(expr_b):
            return False
        return all(expressions_equivalent(a, b) for a, b in zip(expr_a, expr_b))

    if isinstance(expr_a, Relational) or isinstance(expr_b, Relational):
        if type(expr_a) is not type(expr_b):
            return False
        if isinstance(expr_a, sp.Eq) and isinstance(expr_b, sp.Eq):
            if expressions_equivalent(expr_a.lhs, expr_b.lhs) and expressions_equivalent(
                expr_a.rhs, expr_b.rhs
            ):
                return True
            return expressions_equivalent(
                expr_a.lhs - expr_a.rhs, expr_b.lhs - expr_b.rhs
            )
        return expr_a == expr_b

    diff = sp.simplify(expr_a - expr_b)
    if diff == 0 or diff is sp.S.Zero or diff.is_zero is True:
        return True

    if isinstance(diff, sp.Expr):
        expanded_diff = sp.simplify(sp.expand(expr_a - expr_b))
        if expanded_diff == 0 or expanded_diff is sp.S.Zero or expanded_diff.is_zero is True:
            return True
        # For constant numeric expressions where simplify leaves radical/trig forms unreduced,
        # SymPy's equals(0) combines algebraic and high-precision interval checks.
        if not diff.free_symbols and not diff.has(sp.nan, sp.zoo, sp.oo, -sp.oo):
            try:
                if diff.equals(0) is True:
                    return True
            except Exception:
                pass

    return False


def _is_subquestion_option_container(val: Any) -> bool:
    """Return True if val represents a sub-question's option dict or sequence of option items."""
    if isinstance(val, Mapping):
        return "expr" not in val and "srepr" not in val
    if isinstance(val, Sequence) and not isinstance(val, (str, bytes)):
        return len(val) == 0 or all(
            isinstance(item, Mapping) and any(k in item for k in ("id", "key", "label"))
            for item in val
        )
    return False


def _is_subquestion_options_map(raw_options: Any) -> bool:
    """Return True when raw_options maps sub-question keys (e.g. 'q1', 'q2') to option sets."""
    if not isinstance(raw_options, Mapping) or not raw_options:
        return False
    if "expr" in raw_options or "srepr" in raw_options:
        return False
    return all(_is_subquestion_option_container(v) for v in raw_options.values())


def _normalize_subquestion_options(
    raw_options: Mapping[Any, Any],
    symbols_map: dict[str, sp.Basic],
) -> dict[str, dict[str, sp.Basic]]:
    """Normalize nested paragraph sub-question options into sub_key -> {opt_key -> expr}."""
    if not raw_options:
        raise DistractorEquivalenceError("Options mapping cannot be empty")
    nested: dict[str, dict[str, sp.Basic]] = {}
    for sub_key, sub_raw in raw_options.items():
        sub_key_str = str(sub_key)
        # Validate each sub-question strictly as a flat choice option collection (_depth=1).
        nested[sub_key_str] = _normalize_options(
            sub_raw,
            symbols_map,
            question_type="single_choice",
            _depth=1,
        )
    return nested


def _normalize_options(
    raw_options: Any,
    symbols_map: dict[str, sp.Basic],
    *,
    question_type: str | None = None,
    _depth: int = 0,
) -> dict[str, sp.Basic]:
    """Normalize options (dict, list of dicts, or paragraph sub-question map) into key -> SymPy expr."""
    if raw_options is None:
        raise DistractorEquivalenceError("Options cannot be None for choice questions")

    normalized: dict[str, sp.Basic] = {}
    if isinstance(raw_options, Mapping):
        if not raw_options:
            raise DistractorEquivalenceError("Options mapping cannot be empty")
        if (
            _depth == 0
            and _is_subquestion_options_map(raw_options)
            and (
                question_type == "paragraph"
                or (
                    question_type is None
                    and all(len(v) >= 2 for v in raw_options.values())
                )
            )
        ):
            nested = _normalize_subquestion_options(raw_options, symbols_map)
            for sub_key_str, sub_normalized in nested.items():
                for opt_key, opt_expr in sub_normalized.items():
                    flat_key = f"{sub_key_str}.{opt_key}"
                    if flat_key in normalized:
                        raise DistractorEquivalenceError(
                            f"Duplicate option identifier: {flat_key!r}"
                        )
                    normalized[flat_key] = opt_expr
            return normalized

        for key, val in raw_options.items():
            key_str = str(key)
            if isinstance(val, Mapping) and "expr" not in val and "srepr" not in val:
                raise DistractorEquivalenceError(
                    f"Option {key_str!r} must provide a structured SymPy expression"
                )
            normalized[key_str] = to_sympy_expr(val, symbols_map)
        return normalized

    if isinstance(raw_options, Sequence) and not isinstance(raw_options, (str, bytes)):
        if not raw_options:
            raise DistractorEquivalenceError("Options sequence cannot be empty")
        for idx, item in enumerate(raw_options):
            if isinstance(item, Mapping) and any(k in item for k in ("id", "key", "label")):
                opt_key = str(item.get("id") or item.get("key") or item.get("label"))
                if "expr" in item:
                    expr_input = (
                        {"expr": item["expr"], "symbols": item["symbols"]}
                        if "symbols" in item
                        else item["expr"]
                    )
                elif "srepr" in item:
                    expr_input = {"srepr": item["srepr"]}
                elif "value" in item:
                    expr_input = item["value"]
                else:
                    raise DistractorEquivalenceError(
                        f"Option {opt_key!r} is missing 'expr'/'srepr'/'value'"
                    )
            else:
                opt_key = str(idx)
                expr_input = item
            if opt_key in normalized:
                raise DistractorEquivalenceError(f"Duplicate option identifier: {opt_key!r}")
            normalized[opt_key] = to_sympy_expr(expr_input, symbols_map)
        return normalized

    raise DistractorEquivalenceError(
        f"Unsupported options structure: {type(raw_options).__name__}"
    )


def verify_pairwise_distinct_options(
    parsed_options: Mapping[str, sp.Basic],
) -> None:
    """Assert that every pair of distinct option keys is algebraically non-equivalent."""
    items = list(parsed_options.items())
    for i in range(len(items)):
        key_i, expr_i = items[i]
        for j in range(i + 1, len(items)):
            key_j, expr_j = items[j]
            if expressions_equivalent(expr_i, expr_j):
                raise DistractorEquivalenceError(
                    f"Algebraically equivalent options detected: "
                    f"option {key_i!r} ({expr_i}) == option {key_j!r} ({expr_j})"
                )


def verify_distractors(
    question_type: str,
    correct_answer: Any,
    options: Any,
    *,
    correct_answer_expr: Any = None,
    symbols_map: dict[str, sp.Basic] | None = None,
) -> dict[str, Any]:
    """Verify distractor distinctness and answer consistency for choice/match questions."""
    sym_env = symbols_map if symbols_map is not None else {}

    if question_type == "match_list" and isinstance(options, Mapping) and (
        "left" in options and "right" in options
    ):
        left_opts = _normalize_options(options["left"], sym_env)
        right_opts = _normalize_options(options["right"], sym_env)
        verify_pairwise_distinct_options(left_opts)
        verify_pairwise_distinct_options(right_opts)
        if not isinstance(correct_answer, Mapping) or not correct_answer:
            raise DistractorEquivalenceError(
                "match_list with left/right columns requires a non-empty mapping correct_answer"
            )
        for l_key, r_keys in correct_answer.items():
            if str(l_key) not in left_opts:
                raise DistractorEquivalenceError(f"Unknown match_list left key: {l_key!r}")
            targets = (
                list(r_keys)
                if isinstance(r_keys, Sequence) and not isinstance(r_keys, (str, bytes))
                else [r_keys]
            )
            if not targets:
                raise DistractorEquivalenceError(f"Empty match target for left key {l_key!r}")
            for r_key in targets:
                if str(r_key) not in right_opts:
                    raise DistractorEquivalenceError(
                        f"Unknown match_list right key {r_key!r} for {l_key!r}"
                    )
        return {
            "options": {"left": left_opts, "right": right_opts},
            "correct_keys": dict(correct_answer),
        }

    if question_type == "paragraph" and _is_subquestion_options_map(options):
        nested_options = _normalize_subquestion_options(options, sym_env)
        if not isinstance(correct_answer, Mapping) or not correct_answer:
            raise DistractorEquivalenceError(
                "paragraph with sub-question options requires a mapping correct_answer "
                "(e.g. {'q1': 'A', 'q2': 'B'})"
            )
        ans_map = {str(k): v for k, v in correct_answer.items()}
        ans_expr_map = (
            {str(k): v for k, v in correct_answer_expr.items()}
            if isinstance(correct_answer_expr, Mapping)
            else {}
        )

        sub_correct_keys: dict[str, Any] = {}
        sub_correct_exprs: dict[str, sp.Basic] = {}
        for sub_key, sub_opts in nested_options.items():
            if len(sub_opts) < 2:
                raise DistractorEquivalenceError(
                    f"Sub-question {sub_key!r} requires at least 2 options, got {len(sub_opts)}"
                )
            if sub_key not in ans_map:
                raise DistractorEquivalenceError(
                    f"Missing correct_answer entry for paragraph sub-question {sub_key!r}"
                )
            sub_ans = ans_map[sub_key]
            sub_ans_expr = ans_expr_map.get(sub_key)
            is_multi = not isinstance(sub_ans, (str, bytes)) and isinstance(
                sub_ans, (Sequence, set, frozenset)
            )
            sub_qtype = "multi_correct" if is_multi else "single_choice"
            try:
                sub_res = verify_distractors(
                    sub_qtype,
                    sub_ans,
                    sub_opts,
                    correct_answer_expr=sub_ans_expr,
                    symbols_map=sym_env,
                )
            except DistractorEquivalenceError as exc:
                raise DistractorEquivalenceError(
                    f"Sub-question {sub_key!r}: {exc}"
                ) from exc

            if is_multi:
                sub_correct_keys[sub_key] = sub_res["correct_keys"]
            else:
                sub_correct_keys[sub_key] = sub_res["correct_keys"][0]
                if sub_res.get("correct_expr") is not None:
                    sub_correct_exprs[sub_key] = sub_res["correct_expr"]

        for extra_key, extra_ans in ans_map.items():
            if extra_key in nested_options:
                continue
            extra_expr = to_sympy_expr(extra_ans, sym_env)
            if extra_key in ans_expr_map:
                derived_extra = to_sympy_expr(ans_expr_map[extra_key], sym_env)
                if not expressions_equivalent(extra_expr, derived_extra):
                    raise DistractorEquivalenceError(
                        f"Sub-question {extra_key!r} answer ({extra_expr}) does not match "
                        f"verified expression ({derived_extra})"
                    )
            sub_correct_exprs[extra_key] = extra_expr

        return {
            "options": nested_options,
            "correct_keys": sub_correct_keys,
            "sub_correct_exprs": sub_correct_exprs,
        }

    parsed_options = _normalize_options(options, sym_env, question_type=question_type)
    if len(parsed_options) < 2:
        raise DistractorEquivalenceError(
            f"Choice question requires at least 2 options, got {len(parsed_options)}"
        )

    verify_pairwise_distinct_options(parsed_options)

    if question_type == "multi_correct":
        if isinstance(correct_answer, (str, bytes)) or not isinstance(
            correct_answer, (Sequence, set, frozenset)
        ):
            raise DistractorEquivalenceError(
                "multi_correct requires a sequence/set of correct option keys or expressions"
            )
        raw_targets = list(correct_answer)
        if not raw_targets:
            raise DistractorEquivalenceError("multi_correct requires at least one correct option")

        correct_keys: list[str] = []
        for target in raw_targets:
            if isinstance(target, (str, int)) and str(target) in parsed_options:
                key = str(target)
                if key not in correct_keys:
                    correct_keys.append(key)
            else:
                target_expr = to_sympy_expr(target, sym_env)
                matched = [
                    k for k, opt_expr in parsed_options.items()
                    if expressions_equivalent(opt_expr, target_expr)
                ]
                if len(matched) != 1:
                    raise DistractorEquivalenceError(
                        f"multi_correct target {target!r} matched {len(matched)} options"
                    )
                if matched[0] not in correct_keys:
                    correct_keys.append(matched[0])

        if correct_answer_expr is not None:
            if not isinstance(correct_answer_expr, Sequence) or isinstance(
                correct_answer_expr, (str, bytes)
            ):
                raise DistractorEquivalenceError(
                    "correct_answer_expr for multi_correct must be a sequence"
                )
            expected_exprs = [to_sympy_expr(e, sym_env) for e in correct_answer_expr]
            selected_exprs = [parsed_options[k] for k in correct_keys]
            if len(expected_exprs) != len(selected_exprs):
                raise DistractorEquivalenceError(
                    "multi_correct option count mismatches correct_answer_expr count"
                )
            for exp_e in expected_exprs:
                if not any(expressions_equivalent(exp_e, sel_e) for sel_e in selected_exprs):
                    raise DistractorEquivalenceError(
                        f"Expected answer expression {exp_e} missing from marked correct options"
                    )

        return {"options": parsed_options, "correct_keys": correct_keys}

    # single_choice / match_list (flat) / paragraph (choice)
    ans_key: str | None = None
    ans_expr: sp.Basic

    if isinstance(correct_answer, (str, int)) and str(correct_answer) in parsed_options:
        ans_key = str(correct_answer)
        ans_expr = parsed_options[ans_key]
        if correct_answer_expr is not None:
            derived_expr = to_sympy_expr(correct_answer_expr, sym_env)
            if not expressions_equivalent(ans_expr, derived_expr):
                raise DistractorEquivalenceError(
                    f"Marked correct option {ans_key!r} ({ans_expr}) does not match "
                    f"verified expression ({derived_expr})"
                )
    else:
        ans_expr = to_sympy_expr(correct_answer, sym_env)
        if correct_answer_expr is not None:
            derived_expr = to_sympy_expr(correct_answer_expr, sym_env)
            if not expressions_equivalent(ans_expr, derived_expr):
                raise DistractorEquivalenceError(
                    f"correct_answer ({ans_expr}) does not match "
                    f"correct_answer_expr ({derived_expr})"
                )
        matches = [
            k for k, opt_expr in parsed_options.items()
            if expressions_equivalent(opt_expr, ans_expr)
        ]
        if len(matches) == 0:
            raise DistractorEquivalenceError(
                f"No option matches verified correct_answer ({ans_expr})"
            )
        if len(matches) > 1:
            raise DistractorEquivalenceError(
                f"Multiple options ({matches}) are algebraically equivalent to correct_answer"
            )
        ans_key = matches[0]

    for key, opt_expr in parsed_options.items():
        if key == ans_key:
            continue
        if expressions_equivalent(opt_expr, ans_expr):
            raise DistractorEquivalenceError(
                f"Distractor {key!r} ({opt_expr}) is algebraically equivalent to "
                f"correct answer {ans_key!r} ({ans_expr})"
            )

    return {
        "options": parsed_options,
        "correct_keys": [ans_key],
        "correct_expr": ans_expr,
    }


def _extract_constant_value(raw_val: Any, name: str) -> float:
    """Extract a finite float from declared/used constant representations."""
    if isinstance(raw_val, Mapping) and "value" in raw_val:
        raw_val = raw_val["value"]
    if isinstance(raw_val, sp.Basic):
        if raw_val.free_symbols:
            raise PhysicalConstantError(
                f"Constant {name!r} must have a numeric value, got symbolic {raw_val}"
            )
        try:
            cval = complex(raw_val.evalf(30))
        except Exception as exc:
            raise PhysicalConstantError(
                f"Constant {name!r} is not numerically evaluable: {raw_val}"
            ) from exc
        if abs(cval.imag) > 1e-12 or not math.isfinite(cval.real):
            raise PhysicalConstantError(f"Constant {name!r} must be a finite real number")
        return float(cval.real)
    return _ensure_finite_number(raw_val, f"constant {name!r}", PhysicalConstantError)


def _matches_physical_signature(name: str, value: float) -> bool:
    """Return True if (name, value) matches a known physical constant signature."""
    if name in UNAMBIGUOUS_PHYSICAL_CONSTANTS:
        return True
    ranges = PHYSICAL_CONSTANT_SIGNATURES.get(name)
    if not ranges:
        return False
    return any(low <= value <= high for low, high in ranges)


RECOGNIZED_PHYSICAL_CONSTANTS = UNAMBIGUOUS_PHYSICAL_CONSTANTS | frozenset(
    PHYSICAL_CONSTANT_SIGNATURES.keys()
)
_INDEXED_VARIABLE_RE = re.compile(r"^[A-Za-z]+_?\d+$")
_GREEK_PARAMETER_SYMBOLS = frozenset(
    {
        "alpha",
        "beta",
        "gamma",
        "delta",
        "epsilon",
        "zeta",
        "eta",
        "theta",
        "iota",
        "kappa",
        "lambda",
        "mu",
        "nu",
        "xi",
        "rho",
        "tau",
        "upsilon",
        "phi",
        "chi",
        "psi",
        "omega",
    }
)


def _is_symbolic_variable_in_context(
    name: str,
    symbols_map: Mapping[str, Any] | None = None,
    namespace: Mapping[str, Any] | None = None,
) -> bool:
    """Return True when `name` is a free symbolic variable (e.g. kinematic acceleration `a_0`)."""
    sym_val = symbols_map.get(name) if symbols_map else None
    if isinstance(sym_val, sp.Symbol):
        return True
    ns_val = namespace.get(name) if namespace else None
    if isinstance(ns_val, sp.Symbol):
        return True
    if isinstance(ns_val, sp.Basic) and bool(ns_val.free_symbols):
        return True
    return False


def is_recognized_physical_constant(
    name: str,
    value: float | None = None,
    *,
    chapter: str | None = None,
    script: str | None = None,
) -> bool:
    """Return True only when `name` refers to a recognized universal physical constant."""
    if name in UNAMBIGUOUS_PHYSICAL_CONSTANTS:
        return True
    if name == "a_0":
        if value is not None:
            return _matches_physical_signature("a_0", value)
        return _is_atomic_or_quantum_context(chapter=chapter, script=script)
    if _INDEXED_VARIABLE_RE.fullmatch(name) or name in _GREEK_PARAMETER_SYMBOLS:
        return False
    if name not in PHYSICAL_CONSTANT_SIGNATURES:
        return False
    if value is None:
        return True
    return _matches_physical_signature(name, value)


def filter_recognized_constants_used(
    constants_used: Any,
    declared_constants: Mapping[str, Any] | None = None,
    *,
    chapter: str | None = None,
    script: str | None = None,
    symbols_map: Mapping[str, Any] | None = None,
    namespace: Mapping[str, Any] | None = None,
) -> Any:
    """Strip ordinary local/Greek variables while preserving declared & universal constants."""
    if constants_used is None:
        return None
    declared_keys = (
        {str(k) for k in declared_constants.keys()}
        if isinstance(declared_constants, Mapping)
        else set()
    )
    atomic_ctx = _is_atomic_or_quantum_context(chapter=chapter, script=script)
    if isinstance(constants_used, Mapping):
        filtered: dict[str, Any] = {}
        for k, v in constants_used.items():
            key = str(k)
            if key == "a_0" and key not in declared_keys:
                if v is None:
                    if atomic_ctx and not _is_symbolic_variable_in_context(
                        key, symbols_map, namespace
                    ):
                        filtered[key] = v
                    continue
                try:
                    num_val = _extract_constant_value(v, key)
                except PhysicalConstantError:
                    continue
                if atomic_ctx or _matches_physical_signature(key, num_val):
                    filtered[key] = v
                continue
            if key in declared_keys or is_recognized_physical_constant(
                key, chapter=chapter, script=script
            ):
                if v is not None and key not in declared_keys and key in PHYSICAL_CONSTANT_SIGNATURES:
                    try:
                        num_val = _extract_constant_value(v, key)
                    except PhysicalConstantError:
                        continue
                    if not _matches_physical_signature(key, num_val):
                        continue
                filtered[key] = v
        return filtered
    if isinstance(constants_used, Iterable) and not isinstance(constants_used, (str, bytes)):
        out_items: list[str] = []
        for item in constants_used:
            key = str(item)
            if key == "a_0" and key not in declared_keys:
                if _is_symbolic_variable_in_context(key, symbols_map, namespace) and not atomic_ctx:
                    continue
                if atomic_ctx:
                    out_items.append(key)
                continue
            if key in declared_keys or is_recognized_physical_constant(
                key, chapter=chapter, script=script
            ):
                out_items.append(key)
        return out_items
    return constants_used


def inspect_script_physical_constants(
    script: str,
    script_globals: Mapping[str, Any],
    *,
    question_type: str | None = None,
    sub_branch: str | None = None,
    chapter: str | None = None,
    declared_constants: Mapping[str, Any] | None = None,
) -> dict[str, float | None]:
    """Inspect AST and globals for physical constants used in numerical computation."""
    detected: dict[str, float | None] = {}
    try:
        tree = ast.parse(script)
    except SyntaxError:
        return detected

    assigned_names: set[str] = set()
    assigned_values: dict[str, Any] = {}

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    assigned_names.add(target.id)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            assigned_names.add(node.target.id)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr == "subs":
                if len(node.args) == 2 and isinstance(node.args[0], ast.Name):
                    try:
                        val = ast.literal_eval(node.args[1])
                        assigned_values[node.args[0].id] = val
                    except (ValueError, SyntaxError):
                        pass
                elif len(node.args) == 1 and isinstance(node.args[0], ast.Dict):
                    for k_node, v_node in zip(node.args[0].keys, node.args[0].values):
                        if isinstance(k_node, ast.Name):
                            try:
                                val = ast.literal_eval(v_node)
                                assigned_values[k_node.id] = val
                            except (ValueError, SyntaxError):
                                pass

    candidates: dict[str, Any] = dict(assigned_values)
    for name in assigned_names:
        if name in script_globals:
            candidates[name] = script_globals[name]

    is_physics_ctx = sub_branch in {"physics", "physical_chem"}
    is_atomic_ctx = _is_atomic_or_quantum_context(chapter=chapter, script=script)
    declared_keys = (
        {str(k) for k in declared_constants.keys()}
        if isinstance(declared_constants, Mapping)
        else set()
    )
    for name, val in candidates.items():
        if isinstance(val, sp.Symbol):
            continue
        if isinstance(val, bool) or not isinstance(val, (int, float, sp.Basic)):
            continue
        if isinstance(val, sp.Basic) and val.free_symbols:
            continue
        try:
            num_val = _extract_constant_value(val, name)
        except PhysicalConstantError:
            continue

        if name in UNAMBIGUOUS_PHYSICAL_CONSTANTS:
            detected[name] = num_val
        elif name == "a_0":
            if (
                name in declared_keys
                or is_atomic_ctx
                or _matches_physical_signature("a_0", num_val)
            ):
                detected[name] = num_val
        elif name == "pi" and name in declared_keys:
            detected[name] = num_val
        elif _matches_physical_signature(name, num_val):
            detected[name] = num_val
        elif is_physics_ctx and name == "g":
            detected[name] = num_val

    return detected


def verify_physical_constants(
    declared_constants: Mapping[str, Any] | None,
    *,
    constants_used: Any = None,
    inferred_constants: Mapping[str, float | None] | None = None,
    chapter: str | None = None,
    script: str | None = None,
    symbols_map: Mapping[str, Any] | None = None,
    namespace: Mapping[str, Any] | None = None,
) -> dict[str, float]:
    """Verify all physical constants used in numerical computation are declared & consistent."""
    if declared_constants is None:
        declared_map: dict[str, float] = {}
    elif isinstance(declared_constants, Mapping):
        declared_map = {
            str(k): _extract_constant_value(v, str(k))
            for k, v in declared_constants.items()
        }
    else:
        raise PhysicalConstantError(
            f"declared_constants must be a mapping, got {type(declared_constants).__name__}"
        )

    atomic_ctx = _is_atomic_or_quantum_context(chapter=chapter, script=script)
    used_map: dict[str, float | None] = {}
    if constants_used is not None:
        if isinstance(constants_used, Mapping):
            for k, v in constants_used.items():
                key = str(k)
                if key == "a_0" and key not in declared_map:
                    if v is None:
                        if not (
                            _is_symbolic_variable_in_context(key, symbols_map, namespace)
                            and not atomic_ctx
                        ):
                            used_map[key] = None
                        continue
                    try:
                        num_val = _extract_constant_value(v, key)
                    except PhysicalConstantError:
                        # Free symbolic a_0 (e.g. elevator acceleration) is not Bohr radius.
                        continue
                    if atomic_ctx or _matches_physical_signature(key, num_val):
                        used_map[key] = num_val
                    continue
                if key not in declared_map and not is_recognized_physical_constant(
                    key, chapter=chapter, script=script
                ):
                    continue
                if v is None:
                    used_map[key] = None
                    continue
                try:
                    num_val = _extract_constant_value(v, key)
                except PhysicalConstantError:
                    if key in declared_map or key in UNAMBIGUOUS_PHYSICAL_CONSTANTS:
                        raise
                    continue
                if key not in declared_map and not is_recognized_physical_constant(
                    key, num_val, chapter=chapter, script=script
                ):
                    continue
                used_map[key] = num_val
        elif isinstance(constants_used, Iterable) and not isinstance(constants_used, (str, bytes)):
            for item in constants_used:
                key = str(item)
                if key == "a_0" and key not in declared_map:
                    if (
                        _is_symbolic_variable_in_context(key, symbols_map, namespace)
                        and not atomic_ctx
                    ):
                        continue
                    # Explicitly listed in constants_used (and not a free symbol in script): Bohr radius.
                    used_map[key] = None
                    continue
                if key not in declared_map and not is_recognized_physical_constant(
                    key, chapter=chapter, script=script
                ):
                    continue
                used_map[key] = None
        else:
            raise PhysicalConstantError(
                "constants_used must be a mapping or sequence of constant names"
            )

    if inferred_constants:
        for k, v in inferred_constants.items():
            if k not in used_map:
                used_map[k] = v
            elif used_map[k] is None and v is not None:
                used_map[k] = v

    for const_name, used_val in used_map.items():
        if const_name not in declared_map:
            raise PhysicalConstantError(
                f"Physical constant {const_name!r} used in computation is missing from "
                "declared_constants"
            )
        if used_val is not None and not math.isclose(
            declared_map[const_name], used_val, rel_tol=1e-9, abs_tol=1e-12
        ):
            raise PhysicalConstantError(
                f"Physical constant {const_name!r} mismatch: "
                f"declared={declared_map[const_name]}, used={used_val}"
            )

    return declared_map


def evaluate_numeric_answer(ans_expr: sp.Basic | sp.MatrixBase) -> float:
    """Evaluate a constant SymPy expression to a finite real float."""
    if isinstance(ans_expr, sp.MatrixBase):
        raise ToleranceValidationError("Numerical answer must be a scalar, not a Matrix")
    if ans_expr.free_symbols:
        raise ToleranceValidationError(
            f"Numerical answer cannot contain unresolved symbols: {sorted(map(str, ans_expr.free_symbols))}"
        )
    if ans_expr.has(sp.nan, sp.zoo, sp.oo, -sp.oo):
        raise ToleranceValidationError(f"Numerical answer is non-finite: {ans_expr}")
    try:
        evaluated = complex(ans_expr.evalf(50))
    except Exception as exc:
        raise ToleranceValidationError(
            f"Could not numerically evaluate answer {ans_expr}: {exc}"
        ) from exc
    if abs(evaluated.imag) > 1e-12:
        raise ToleranceValidationError(
            f"Numerical answer must be real, got imaginary component {evaluated.imag}"
        )
    val = float(evaluated.real)
    if not math.isfinite(val):
        raise ToleranceValidationError(f"Numerical answer evaluated to non-finite float: {val}")
    return val


def verify_numerical_tolerance(
    question_type: str | None,
    numerical_tolerance: Any,
    correct_answer_expr: sp.Basic | None,
    *,
    script_tolerance: Any = None,
) -> dict[str, float] | None:
    """Validate [min, max] numerical_tolerance bounds and verify evaluated answer lies inside."""
    if script_tolerance is not None and numerical_tolerance is not None:
        if not isinstance(script_tolerance, Mapping) or not isinstance(
            numerical_tolerance, Mapping
        ):
            raise ToleranceValidationError("numerical_tolerance must be a {min, max} mapping")
        s_min = _ensure_finite_number(
            script_tolerance.get("min"), "script numerical_tolerance.min", ToleranceValidationError
        )
        s_max = _ensure_finite_number(
            script_tolerance.get("max"), "script numerical_tolerance.max", ToleranceValidationError
        )
        i_min = _ensure_finite_number(
            numerical_tolerance.get("min"), "stdin numerical_tolerance.min", ToleranceValidationError
        )
        i_max = _ensure_finite_number(
            numerical_tolerance.get("max"), "stdin numerical_tolerance.max", ToleranceValidationError
        )
        if not (
            math.isclose(s_min, i_min, rel_tol=1e-9, abs_tol=1e-12)
            and math.isclose(s_max, i_max, rel_tol=1e-9, abs_tol=1e-12)
        ):
            raise ToleranceValidationError(
                f"Conflicting numerical_tolerance: stdin={numerical_tolerance}, script={script_tolerance}"
            )

    active_tol = numerical_tolerance if numerical_tolerance is not None else script_tolerance

    if active_tol is None:
        if question_type == "numerical":
            raise ToleranceValidationError(
                "numerical_tolerance {'min': ..., 'max': ...} is required for numerical questions"
            )
        return None

    if not isinstance(active_tol, Mapping):
        raise ToleranceValidationError(
            f"numerical_tolerance must be a dict with 'min' and 'max', got {type(active_tol).__name__}"
        )
    if "min" not in active_tol or "max" not in active_tol:
        raise ToleranceValidationError("numerical_tolerance must specify both 'min' and 'max'")

    tol_min = _ensure_finite_number(
        active_tol["min"], "numerical_tolerance.min", ToleranceValidationError
    )
    tol_max = _ensure_finite_number(
        active_tol["max"], "numerical_tolerance.max", ToleranceValidationError
    )

    if not (tol_min < tol_max):
        raise ToleranceValidationError(
            f"numerical_tolerance requires min < max, got min={tol_min}, max={tol_max}"
        )

    if correct_answer_expr is not None:
        numeric_val = evaluate_numeric_answer(correct_answer_expr)
        if not (tol_min <= numeric_val <= tol_max):
            raise ToleranceValidationError(
                f"Evaluated answer {numeric_val} falls outside numerical_tolerance "
                f"[{tol_min}, {tol_max}]"
            )

    return {"min": tol_min, "max": tol_max}


def _evaluate_relational_or_numeric(
    expr: sp.Basic,
    op: str,
    target: float | sp.Basic,
    check_name: str,
) -> None:
    """Verify an ordering or equality condition against symbolic or numeric SymPy values."""
    target_sym = (
        target if isinstance(target, sp.Basic) else sp.Rational(str(target))
    )
    if expr.has(sp.nan, sp.zoo) or expr in (sp.oo, -sp.oo):
        raise SanityCheckError(f"Sanity check {check_name!r} failed: non-finite expression {expr}")

    # Fast exact numeric path when free of symbols
    if not expr.free_symbols and not target_sym.free_symbols:
        try:
            c_expr = complex(expr.evalf(50))
            c_target = complex(target_sym.evalf(50))
        except Exception as exc:
            raise SanityCheckError(
                f"Sanity check {check_name!r} could not be evaluated: {exc}"
            ) from exc
        if abs(c_expr.imag) > 1e-12 or abs(c_target.imag) > 1e-12:
            raise SanityCheckError(
                f"Sanity check {check_name!r} failed: non-real value ({expr})"
            )
        # First test exact symbolic difference to distinguish exact equality cleanly
        diff = sp.simplify(expr - target_sym)
        is_exact_zero = diff == 0 or diff is sp.S.Zero or (diff.equals(0) is True)
        val = float(c_expr.real)
        tgt = float(c_target.real)
        if not math.isfinite(val) or not math.isfinite(tgt):
            raise SanityCheckError(f"Sanity check {check_name!r} failed: non-finite value")

        passed = False
        if op == ">":
            passed = (not is_exact_zero) and val > tgt
        elif op == ">=":
            passed = is_exact_zero or val > tgt
        elif op == "<":
            passed = (not is_exact_zero) and val < tgt
        elif op == "<=":
            passed = is_exact_zero or val < tgt
        elif op == "==":
            passed = is_exact_zero
        elif op == "!=":
            passed = not is_exact_zero
        else:
            raise SanityCheckError(f"Unsupported sanity check operator: {op!r}")

        if not passed:
            raise SanityCheckError(
                f"Sanity check {check_name!r} failed: {expr} ({val}) {op} {target_sym} ({tgt})"
            )
        return

    # Symbolic path using SymPy assumptions/relationals
    rel_map = {
        ">": sp.Gt(expr, target_sym),
        ">=": sp.Ge(expr, target_sym),
        "<": sp.Lt(expr, target_sym),
        "<=": sp.Le(expr, target_sym),
        "==": sp.Eq(expr, target_sym),
        "!=": sp.Ne(expr, target_sym),
    }
    if op not in rel_map:
        raise SanityCheckError(f"Unsupported sanity check operator: {op!r}")
    rel = sp.simplify(rel_map[op])
    if rel is sp.S.true or rel is True:
        return
    if rel is sp.S.false or rel is False:
        raise SanityCheckError(
            f"Sanity check {check_name!r} failed: {expr} {op} {target_sym} is false"
        )
    raise SanityCheckError(
        f"Sanity check {check_name!r} is indeterminate for {expr} {op} {target_sym}; "
        "provide symbol assumptions or concrete values"
    )


CONDITION_ALIASES: dict[str, tuple[str, float]] = {
    "> 0": (">", 0.0),
    ">0": (">", 0.0),
    "positive": (">", 0.0),
    ">= 0": (">=", 0.0),
    ">=0": (">=", 0.0),
    "nonnegative": (">=", 0.0),
    "< 0": ("<", 0.0),
    "<0": ("<", 0.0),
    "negative": ("<", 0.0),
    "<= 0": ("<=", 0.0),
    "<=0": ("<=", 0.0),
    "nonpositive": ("<=", 0.0),
    "== 0": ("==", 0.0),
    "==0": ("==", 0.0),
    "!= 0": ("!=", 0.0),
    "!=0": ("!=", 0.0),
    "nonzero": ("!=", 0.0),
}


def _evaluate_boolean_or_relational_check(
    expr: sp.Basic,
    check_env: Mapping[str, sp.Basic],
    check_name: str,
) -> None:
    """Evaluate a SymPy Relational / Boolean assertion under `check_env`."""
    if expr is sp.S.true or expr is True:
        return
    if expr is sp.S.false or expr is False:
        raise SanityCheckError(
            f"Sanity check {check_name!r} failed: relational/boolean {expr} evaluated to False"
        )

    subs_pairs = {}
    for sym in getattr(expr, "free_symbols", ()):
        if sym.name in check_env and check_env[sym.name] != sym:
            subs_pairs[sym] = check_env[sym.name]

    try:
        resolved = expr.subs(subs_pairs) if subs_pairs else expr
    except Exception as exc:
        raise SanityCheckError(
            f"Sanity check {check_name!r} could not substitute symbols in {expr}: {exc}"
        ) from exc

    if resolved is sp.S.true or resolved is True:
        return
    if resolved is sp.S.false or resolved is False:
        raise SanityCheckError(
            f"Sanity check {check_name!r} failed: {expr} evaluated to False"
        )

    if isinstance(resolved, Relational):
        _evaluate_relational_or_numeric(resolved.lhs, resolved.rel_op, resolved.rhs, check_name)
        return

    if isinstance(resolved, sp.And):
        for clause in resolved.args:
            _evaluate_boolean_or_relational_check(clause, check_env, check_name)
        return

    if isinstance(resolved, sp.Or):
        errors: list[SanityCheckError] = []
        for clause in resolved.args:
            try:
                _evaluate_boolean_or_relational_check(clause, check_env, check_name)
                return
            except SanityCheckError as exc:
                errors.append(exc)
        raise SanityCheckError(
            f"Sanity check {check_name!r} failed: none of disjunction {resolved} held ({errors[0] if errors else 'empty'})"
        )

    try:
        simplified = sp.simplify(resolved)
    except Exception as exc:
        raise SanityCheckError(
            f"Sanity check {check_name!r} could not evaluate boolean {resolved}: {exc}"
        ) from exc

    if simplified is sp.S.true or simplified is True:
        return
    if simplified is sp.S.false or simplified is False:
        raise SanityCheckError(
            f"Sanity check {check_name!r} failed: {expr} evaluated to False"
        )
    if isinstance(simplified, Relational):
        _evaluate_relational_or_numeric(simplified.lhs, simplified.rel_op, simplified.rhs, check_name)
        return

    if hasattr(resolved, "free_symbols") and not resolved.free_symbols and hasattr(resolved, "evalf"):
        try:
            evaluated = resolved.evalf()
        except Exception as exc:
            raise SanityCheckError(
                f"Sanity check {check_name!r} could not evaluate {resolved}: {exc}"
            ) from exc
        if evaluated is sp.S.true or evaluated is True:
            return
        if evaluated is sp.S.false or evaluated is False:
            raise SanityCheckError(
                f"Sanity check {check_name!r} failed: {expr} evaluated to False"
            )

    raise SanityCheckError(
        f"Sanity check {check_name!r} is indeterminate for {expr}; "
        "provide symbol assumptions or concrete values"
    )


def _evaluate_single_sanity_check(
    spec: Mapping[str, Any],
    symbols_map: dict[str, sp.Basic],
    namespace: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate and execute one structured sanity check item."""
    name = str(spec.get("name") or "unnamed_sanity_check")

    if "passed" in spec and len(spec) <= 3 and "expr" not in spec and "variable" not in spec:
        passed_val = spec["passed"]
        if not isinstance(passed_val, bool):
            raise SanityCheckError(f"Sanity check {name!r} 'passed' must be bool")
        if not passed_val:
            raise SanityCheckError(f"Sanity check {name!r} failed (passed=False)")
        return {"name": name, "passed": True}

    check_env = dict(symbols_map)
    if namespace:
        for k, v in namespace.items():
            if (
                isinstance(k, str)
                and not k.startswith("_")
                and k not in SYMPY_CALLABLES
                and k not in SYMPY_CONSTANTS
                and not isinstance(v, bool)
                and isinstance(v, (sp.Basic, sp.MatrixBase, int, float))
            ):
                if isinstance(v, float):
                    if math.isfinite(v):
                        parsed_ns_val = sp.Rational(str(v))
                        if k not in check_env or isinstance(check_env[k], sp.Symbol):
                            check_env[k] = parsed_ns_val
                elif isinstance(v, int):
                    parsed_ns_val = sp.Integer(v)
                    if k not in check_env or isinstance(check_env[k], sp.Symbol):
                        check_env[k] = parsed_ns_val
                else:
                    if (
                        k not in check_env
                        or (isinstance(check_env[k], sp.Symbol) and not getattr(v, "free_symbols", True))
                    ):
                        check_env[k] = v

    if "expr" in spec:
        expr = to_sympy_expr(spec["expr"], check_env, allow_boolean=True)
    elif "variable" in spec:
        var_name = str(spec["variable"])
        if namespace and var_name in namespace:
            expr = to_sympy_expr(namespace[var_name], check_env, allow_boolean=True)
        elif var_name in check_env:
            expr = check_env[var_name]
        else:
            raise SanityCheckError(
                f"Sanity check {name!r} references missing variable {var_name!r}"
            )
    else:
        raise SanityCheckError(
            f"Sanity check {name!r} must include 'expr', 'variable', or 'passed'"
        )

    if _has_invalid_number(expr) or expr in (sp.oo, -sp.oo):
        raise SanityCheckError(f"Sanity check {name!r} has non-finite expression: {expr}")

    condition = spec.get("condition")
    has_bounds = "min" in spec or "max" in spec
    has_op = "op" in spec

    if isinstance(expr, (Relational, BooleanFunction)) or expr in (sp.S.true, sp.S.false):
        if condition is not None or has_op or has_bounds:
            raise SanityCheckError(
                f"Sanity check {name!r} cannot combine boolean/relational expression {expr} with numeric condition/op/bounds"
            )
        _evaluate_boolean_or_relational_check(expr, check_env, name)
        return {"name": name, "passed": True, "expr": str(expr)}

    if condition is not None:
        cond_key = str(condition).strip()
        if cond_key in ("probability", "unit_interval"):
            _evaluate_relational_or_numeric(expr, ">=", 0.0, name)
            _evaluate_relational_or_numeric(expr, "<=", 1.0, name)
        elif cond_key == "real":
            if expr.free_symbols:
                if expr.is_real is not True:
                    raise SanityCheckError(
                        f"Sanity check {name!r}: {expr} is not proven real"
                    )
            else:
                cval = complex(expr.evalf(50))
                if abs(cval.imag) > 1e-12:
                    raise SanityCheckError(
                        f"Sanity check {name!r}: {expr} has imaginary part {cval.imag}"
                    )
        elif cond_key == "finite":
            if expr.is_finite is False or expr.has(sp.oo, -sp.oo, sp.zoo, sp.nan):
                raise SanityCheckError(f"Sanity check {name!r}: {expr} is not finite")
        elif cond_key in CONDITION_ALIASES:
            op, target = CONDITION_ALIASES[cond_key]
            _evaluate_relational_or_numeric(expr, op, target, name)
        else:
            raise SanityCheckError(
                f"Unsupported condition {cond_key!r} in sanity check {name!r}"
            )

    if has_op:
        op = str(spec["op"]).strip()
        if "target" not in spec:
            raise SanityCheckError(f"Sanity check {name!r} with 'op' requires 'target'")
        target_expr = to_sympy_expr(spec["target"], check_env)
        _evaluate_relational_or_numeric(expr, op, target_expr, name)

    if has_bounds:
        if "min" in spec and spec["min"] is not None:
            min_op = ">=" if spec.get("inclusive_min", True) else ">"
            _evaluate_relational_or_numeric(
                expr, min_op, to_sympy_expr(spec["min"], check_env), name
            )
        if "max" in spec and spec["max"] is not None:
            max_op = "<=" if spec.get("inclusive_max", True) else "<"
            _evaluate_relational_or_numeric(
                expr, max_op, to_sympy_expr(spec["max"], check_env), name
            )

    if condition is None and not has_op and not has_bounds:
        if "passed" in spec:
            if not isinstance(spec["passed"], bool) or not spec["passed"]:
                raise SanityCheckError(f"Sanity check {name!r} failed")
        else:
            raise SanityCheckError(
                f"Sanity check {name!r} has no condition, op, bounds, or passed flag"
            )

    return {"name": name, "passed": True, "expr": str(expr)}


def verify_domain_sanity(
    *,
    correct_answer_expr: sp.Basic | None = None,
    options_exprs: Mapping[str, sp.Basic] | None = None,
    sanity_checks: Sequence[Any] | None = None,
    expected_sanity_checks: Sequence[Any] | None = None,
    symbols_map: dict[str, sp.Basic] | None = None,
    namespace: Mapping[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Verify universal mathematical finiteness and all declared/expected domain sanity assertions."""
    sym_env = symbols_map if symbols_map is not None else {}

    if correct_answer_expr is not None:
        if _has_invalid_number(correct_answer_expr) or correct_answer_expr in (sp.oo, -sp.oo):
            raise SanityCheckError(
                f"Correct answer violates finite domain check: {correct_answer_expr}"
            )

    if options_exprs:
        for opt_key, opt_expr in options_exprs.items():
            if _has_invalid_number(opt_expr) or opt_expr in (sp.oo, -sp.oo):
                raise SanityCheckError(
                    f"Option {opt_key!r} violates finite domain check: {opt_expr}"
                )

    results: list[dict[str, Any]] = []
    executed_names: set[str] = set()

    if sanity_checks is not None:
        if isinstance(sanity_checks, (str, bytes)) or not isinstance(sanity_checks, Sequence):
            raise SanityCheckError("sanity_checks must be a sequence")
        for item in sanity_checks:
            if not isinstance(item, Mapping):
                raise SanityCheckError(
                    f"Each sanity check must be a mapping, got {type(item).__name__}"
                )
            res = _evaluate_single_sanity_check(item, sym_env, namespace)
            results.append(res)
            executed_names.add(res["name"])

    if expected_sanity_checks is not None:
        if isinstance(expected_sanity_checks, (str, bytes)) or not isinstance(
            expected_sanity_checks, Sequence
        ):
            raise SanityCheckError("expected_sanity_checks must be a sequence")
        for expected in expected_sanity_checks:
            if isinstance(expected, str):
                if expected not in executed_names:
                    raise SanityCheckError(
                        f"Expected sanity check {expected!r} was not executed by script"
                    )
            elif isinstance(expected, Mapping):
                res = _evaluate_single_sanity_check(expected, sym_env, namespace)
                results.append(res)
                executed_names.add(res["name"])
            else:
                raise SanityCheckError(
                    f"Unsupported expected_sanity_checks item: {type(expected).__name__}"
                )

    return results


def validate_sympy_verification(
    *,
    question_type: str | None,
    correct_answer: Any = None,
    correct_answer_expr: Any = None,
    options: Any = None,
    declared_constants: Mapping[str, Any] | None = None,
    constants_used: Any = None,
    inferred_constants: Mapping[str, float | None] | None = None,
    numerical_tolerance: Any = None,
    script_tolerance: Any = None,
    sanity_checks: Sequence[Any] | None = None,
    expected_sanity_checks: Sequence[Any] | None = None,
    symbols_map: dict[str, sp.Basic] | None = None,
    namespace: Mapping[str, Any] | None = None,
    chapter: str | None = None,
    script: str | None = None,
) -> dict[str, Any]:
    """Run full SymPy mathematical, distractor, constant, tolerance, and sanity validation."""
    if question_type is not None and question_type not in VALID_QUESTION_TYPES:
        raise ValidationError(
            f"Invalid question_type {question_type!r}; expected one of {sorted(VALID_QUESTION_TYPES)}"
        )

    sym_env = dict(symbols_map) if symbols_map else {}

    verified_constants = verify_physical_constants(
        declared_constants,
        constants_used=constants_used,
        inferred_constants=inferred_constants,
        chapter=chapter,
        script=script,
        symbols_map=sym_env,
        namespace=namespace,
    )

    distractor_info: dict[str, Any] | None = None
    parsed_ans_expr: sp.Basic | None = None
    parsed_options_flat: dict[str, sp.Basic] = {}
    sub_correct_exprs: dict[str, sp.Basic] | None = None

    if question_type in {"single_choice", "multi_correct", "match_list"} or (
        question_type == "paragraph" and options is not None
    ):
        if correct_answer is None:
            raise ValidationError(
                f"correct_answer is required for question_type={question_type!r}"
            )
        distractor_info = verify_distractors(
            question_type,
            correct_answer,
            options,
            correct_answer_expr=correct_answer_expr,
            symbols_map=sym_env,
        )
        opts_obj = distractor_info["options"]
        if isinstance(opts_obj, Mapping) and "left" in opts_obj and "right" in opts_obj:
            parsed_options_flat = {
                **{f"left.{k}": v for k, v in opts_obj["left"].items()},
                **{f"right.{k}": v for k, v in opts_obj["right"].items()},
            }
        elif question_type == "paragraph" and isinstance(opts_obj, Mapping) and any(
            isinstance(v, Mapping) for v in opts_obj.values()
        ):
            parsed_options_flat = {
                f"{sub_key}.{opt_key}": opt_val
                for sub_key, sub_map in opts_obj.items()
                if isinstance(sub_map, Mapping)
                for opt_key, opt_val in sub_map.items()
            }
        else:
            parsed_options_flat = dict(opts_obj)
        parsed_ans_expr = distractor_info.get("correct_expr")
        sub_correct_exprs = distractor_info.get("sub_correct_exprs")
    else:
        if correct_answer_expr is not None:
            parsed_ans_expr = to_sympy_expr(correct_answer_expr, sym_env)
        elif correct_answer is not None:
            parsed_ans_expr = to_sympy_expr(correct_answer, sym_env)
        elif question_type == "numerical":
            raise ValidationError("correct_answer is required for numerical questions")

        if options is not None:
            parsed_options_flat = _normalize_options(
                options,
                sym_env,
                question_type=question_type,
            )
            verify_pairwise_distinct_options(parsed_options_flat)

    if (
        question_type == "numerical"
        and "pi" in verified_constants
        and not math.isclose(verified_constants["pi"], math.pi, rel_tol=1e-6, abs_tol=1e-6)
        and parsed_ans_expr is not None
        and isinstance(parsed_ans_expr, sp.Basic)
        and parsed_ans_expr.has(sp.pi)
    ):
        raise PhysicalConstantError(
            "Numerical answer leaves symbolic 'pi' unevaluated even though a numeric approximation "
            f"({verified_constants['pi']}) was declared in declared_constants"
        )

    verified_tolerance = verify_numerical_tolerance(
        question_type,
        numerical_tolerance,
        parsed_ans_expr,
        script_tolerance=script_tolerance,
    )

    sanity_results = verify_domain_sanity(
        correct_answer_expr=parsed_ans_expr,
        options_exprs=parsed_options_flat,
        sanity_checks=sanity_checks,
        expected_sanity_checks=expected_sanity_checks,
        symbols_map=sym_env,
        namespace=namespace,
    )

    for sub_key, sub_expr in (sub_correct_exprs or {}).items():
        if _has_invalid_number(sub_expr) or sub_expr in (sp.oo, -sp.oo):
            raise SanityCheckError(
                f"Sub-question {sub_key!r} answer has non-finite expression: {sub_expr}"
            )

    numeric_value: float | None = None
    if parsed_ans_expr is not None and not parsed_ans_expr.free_symbols:
        try:
            numeric_value = evaluate_numeric_answer(parsed_ans_expr)
        except ToleranceValidationError:
            numeric_value = None

    return {
        "distractors_verified": distractor_info is not None or question_type == "numerical",
        "constants_verified": True,
        "tolerance_verified": verified_tolerance is not None or question_type != "numerical",
        "sanity_verified": True,
        "declared_constants": verified_constants,
        "numerical_tolerance": verified_tolerance,
        "correct_answer_expr": parsed_ans_expr,
        "correct_keys": distractor_info["correct_keys"] if distractor_info else None,
        "options_exprs": parsed_options_flat if parsed_options_flat else None,
        "numeric_value": numeric_value,
        "sanity_checks": sanity_results,
    }
