import {
  MatchListOptionsSchema,
  NumericalToleranceSchema,
  ParagraphOptionsSchema,
  QuestionDraftSchema,
  StructuralValidationResultSchema,
  ValidationGateLogSchema,
  type QuestionDraft,
  type StructuralValidationResult,
  type ValidationGateLog,
} from '@jeelab/shared';
import {
  DiagramSynthesisError,
  assertCleanStandaloneSvg,
} from '../stage3/diagram-synthesizer.js';
import type { ValidationGateLogWriter } from '../stage3/vlm-consistency-gate.js';
import { haveRepeatedAnswerLetter } from '../llm/provider.js';

export class StructuralValidationError extends Error {
  readonly retryable = false as const;
  readonly result: StructuralValidationResult;

  constructor(message: string, result: StructuralValidationResult) {
    super(message);
    this.name = 'StructuralValidationError';
    this.result = result;
  }
}

export interface LatexBalanceCheckResult {
  readonly balanced: boolean;
  readonly errors: readonly string[];
}

export interface StructuralValidationInput {
  questionId?: string;
  draft: unknown;
  gateLogWriter?: ValidationGateLogWriter;
}

export interface StructuralValidationOutput extends StructuralValidationResult {
  readonly gateLog: ValidationGateLog | null;
}

type LatexDelimiterFrame =
  | { kind: 'brace'; pos: number }
  | { kind: 'inline_dollar'; pos: number }
  | { kind: 'display_dollar'; pos: number }
  | { kind: 'paren_math'; pos: number }
  | { kind: 'bracket_math'; pos: number }
  | { kind: 'env'; name: string; pos: number }
  | { kind: 'left_right'; pos: number };

function readCommandName(text: string, startIdx: number): { name: string; nextIdx: number } {
  let end = startIdx;
  while (end < text.length && /[A-Za-z]/.test(text[end]!)) {
    end += 1;
  }
  return { name: text.slice(startIdx, end), nextIdx: end };
}

function readBracedArgument(
  text: string,
  startIdx: number,
): { value: string; nextIdx: number } | null {
  let idx = startIdx;
  while (idx < text.length && /\s/.test(text[idx]!)) {
    idx += 1;
  }
  if (text[idx] !== '{') {
    return null;
  }
  const closeIdx = text.indexOf('}', idx + 1);
  if (closeIdx === -1) {
    return null;
  }
  return {
    value: text.slice(idx + 1, closeIdx).trim(),
    nextIdx: closeIdx + 1,
  };
}

function consumeLeftRightDelimiter(text: string, startIdx: number): number {
  let idx = startIdx;
  while (idx < text.length && /\s/.test(text[idx]!)) {
    idx += 1;
  }
  if (idx >= text.length) {
    return idx;
  }
  if (text[idx] === '\\') {
    if (idx + 1 < text.length && /[A-Za-z]/.test(text[idx + 1]!)) {
      return readCommandName(text, idx + 1).nextIdx;
    }
    return Math.min(text.length, idx + 2);
  }
  return idx + 1;
}

function hasClosingDoubleDollarAhead(text: string, startIdx: number): boolean {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] === '$') {
      return true;
    }
    i += 1;
  }
  return false;
}

function stripStrayInlineDollarsInDisplayBlocks(text: string): string {
  let out = '';
  let inInlineDollar = false;
  let inDisplayDollar = false;
  let nestedInlineInDisplay = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      const next = text[i + 1];
      out += next !== undefined ? `\\${next}` : '\\';
      i += next !== undefined ? 2 : 1;
      continue;
    }

    if (ch === '$') {
      if (inInlineDollar) {
        out += '$';
        inInlineDollar = false;
        i += 1;
        continue;
      }
      const isDouble = text[i + 1] === '$';
      if (inDisplayDollar) {
        if (isDouble) {
          if (text[i + 2] === '$' && nestedInlineInDisplay) {
            // Stray closing '$' from nested '$...$' abuts the closing '$$'
            out += '$$';
            inDisplayDollar = false;
            nestedInlineInDisplay = false;
            i += 3;
          } else {
            out += '$$';
            inDisplayDollar = false;
            nestedInlineInDisplay = false;
            i += 2;
          }
        } else {
          // Strip stray single '$' inside a closed '$$ ... $$' block
          nestedInlineInDisplay = !nestedInlineInDisplay;
          i += 1;
        }
        continue;
      }
      if (isDouble) {
        if (hasClosingDoubleDollarAhead(text, i + 2)) {
          inDisplayDollar = true;
          nestedInlineInDisplay = false;
        }
        out += '$$';
        i += 2;
      } else {
        inInlineDollar = true;
        out += '$';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

type LeftRightFrame = {
  kind: 'left_right';
  pos: number;
  braceDepth: number;
  expectedPlainClose: string | null;
  plainOpenChar: string | null;
  plainDepth: number;
  matchingPlainClose: { start: number; end: number } | null;
};

type NormalizerFrame =
  | Exclude<LatexDelimiterFrame, { kind: 'left_right' }>
  | LeftRightFrame;

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly seq: number;
  readonly replacement: string;
}

function resolvePlainLeftPair(rawDelim: string): {
  plainOpenChar: string | null;
  expectedPlainClose: string | null;
} {
  switch (rawDelim) {
    case '(':
      return { plainOpenChar: '(', expectedPlainClose: ')' };
    case '[':
      return { plainOpenChar: '[', expectedPlainClose: ']' };
    case '\\{':
      return { plainOpenChar: '\\{', expectedPlainClose: '\\}' };
    case '\\langle':
      return { plainOpenChar: '\\langle', expectedPlainClose: '\\rangle' };
    default:
      return { plainOpenChar: null, expectedPlainClose: null };
  }
}

function findEnclosingFrameIndex(
  stack: readonly NormalizerFrame[],
  predicate: (frame: NormalizerFrame) => boolean,
): number {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!;
    if (predicate(frame)) {
      return idx;
    }
    if (frame.kind !== 'left_right') {
      return -1;
    }
  }
  return -1;
}

function applyTextEdits(text: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) {
    return text;
  }
  const sorted = [...edits].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.end !== b.end) return a.end - b.end;
    return a.seq - b.seq;
  });

  let out = '';
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) {
      continue;
    }
    out += text.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  out += text.slice(cursor);
  return out;
}

function balanceTrivialLeftWithoutRight(text: string): string {
  const stack: NormalizerFrame[] = [];
  const edits: TextEdit[] = [];
  let braceDepth = 0;
  let seq = 0;

  const closePendingLeftFramesDownTo = (targetIdx: number, closeInsertPos: number): void => {
    while (stack.length - 1 > targetIdx) {
      const popped = stack.pop()!;
      if (popped.kind === 'left_right') {
        if (popped.matchingPlainClose !== null && popped.expectedPlainClose !== null) {
          edits.push({
            start: popped.matchingPlainClose.start,
            end: popped.matchingPlainClose.end,
            seq: seq++,
            replacement: `\\right${popped.expectedPlainClose}`,
          });
        } else {
          edits.push({
            start: closeInsertPos,
            end: closeInsertPos,
            seq: seq++,
            replacement: '\\right.',
          });
        }
      }
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        break;
      }

      if (!/[A-Za-z]/.test(next)) {
        if (next === '(') {
          stack.push({ kind: 'paren_math', pos: i });
        } else if (next === ')') {
          const idx = findEnclosingFrameIndex(stack, (f) => f.kind === 'paren_math');
          if (idx !== -1) {
            closePendingLeftFramesDownTo(idx, i);
            stack.pop();
          }
        } else if (next === '[') {
          stack.push({ kind: 'bracket_math', pos: i });
        } else if (next === ']') {
          const idx = findEnclosingFrameIndex(stack, (f) => f.kind === 'bracket_math');
          if (idx !== -1) {
            closePendingLeftFramesDownTo(idx, i);
            stack.pop();
          }
        } else if (next === '{' || next === '}') {
          const top = stack[stack.length - 1];
          if (top?.kind === 'left_right' && top.braceDepth === braceDepth) {
            if (next === '{' && top.plainOpenChar === '\\{') {
              top.plainDepth += 1;
            } else if (next === '}' && top.expectedPlainClose === '\\}') {
              if (top.plainDepth > 0) {
                top.plainDepth -= 1;
              } else if (top.matchingPlainClose === null) {
                top.matchingPlainClose = { start: i, end: i + 2 };
              }
            }
          }
        }
        i += 2;
        continue;
      }

      const { name, nextIdx } = readCommandName(text, i + 1);
      if (name === 'begin' || name === 'end') {
        const arg = readBracedArgument(text, nextIdx);
        if (arg && arg.value.length > 0) {
          if (name === 'begin') {
            stack.push({ kind: 'env', name: arg.value, pos: i });
          } else {
            const idx = findEnclosingFrameIndex(
              stack,
              (f) => f.kind === 'env' && f.name === arg.value,
            );
            if (idx !== -1) {
              closePendingLeftFramesDownTo(idx, i);
              stack.pop();
            }
          }
          i = arg.nextIdx;
          continue;
        }
        i = nextIdx;
        continue;
      }

      if (name === 'left') {
        const delimEnd = consumeLeftRightDelimiter(text, nextIdx);
        const rawDelim = text.slice(nextIdx, delimEnd).trim();
        const { plainOpenChar, expectedPlainClose } = resolvePlainLeftPair(rawDelim);
        stack.push({
          kind: 'left_right',
          pos: i,
          braceDepth,
          expectedPlainClose,
          plainOpenChar,
          plainDepth: 0,
          matchingPlainClose: null,
        });
        i = delimEnd;
        continue;
      }

      if (name === 'right') {
        const delimEnd = consumeLeftRightDelimiter(text, nextIdx);
        if (stack[stack.length - 1]?.kind === 'left_right') {
          stack.pop();
        }
        i = delimEnd;
        continue;
      }

      if (name === 'langle' || name === 'rangle') {
        const top = stack[stack.length - 1];
        if (top?.kind === 'left_right' && top.braceDepth === braceDepth) {
          if (name === 'langle' && top.plainOpenChar === '\\langle') {
            top.plainDepth += 1;
          } else if (name === 'rangle' && top.expectedPlainClose === '\\rangle') {
            if (top.plainDepth > 0) {
              top.plainDepth -= 1;
            } else if (top.matchingPlainClose === null) {
              top.matchingPlainClose = { start: i, end: nextIdx };
            }
          }
        }
      }

      i = nextIdx;
      continue;
    }

    if (ch === '$') {
      const inlineIdx = findEnclosingFrameIndex(stack, (f) => f.kind === 'inline_dollar');
      if (inlineIdx !== -1) {
        closePendingLeftFramesDownTo(inlineIdx, i);
        stack.pop();
        i += 1;
        continue;
      }

      const isDouble = text[i + 1] === '$';
      const displayIdx = findEnclosingFrameIndex(stack, (f) => f.kind === 'display_dollar');
      if (displayIdx !== -1) {
        if (isDouble) {
          closePendingLeftFramesDownTo(displayIdx, i);
          stack.pop();
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      stack.push({ kind: isDouble ? 'display_dollar' : 'inline_dollar', pos: i });
      i += isDouble ? 2 : 1;
      continue;
    }

    if (ch === '{') {
      stack.push({ kind: 'brace', pos: i });
      braceDepth += 1;
      i += 1;
      continue;
    }

    if (ch === '}') {
      const idx = findEnclosingFrameIndex(stack, (f) => f.kind === 'brace');
      if (idx !== -1) {
        closePendingLeftFramesDownTo(idx, i);
        stack.pop();
        braceDepth = Math.max(0, braceDepth - 1);
      }
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'left_right' && top.braceDepth === braceDepth) {
        if (ch === top.plainOpenChar) {
          top.plainDepth += 1;
        } else if (ch === top.expectedPlainClose) {
          if (top.plainDepth > 0) {
            top.plainDepth -= 1;
          } else if (top.matchingPlainClose === null) {
            top.matchingPlainClose = { start: i, end: i + 1 };
          }
        }
      }
    }

    i += 1;
  }

  // Close any trailing unclosed \left at top level (e.g. standalone solution_steps[i].latex)
  while (stack.length > 0 && stack[stack.length - 1]!.kind === 'left_right') {
    closePendingLeftFramesDownTo(stack.length - 2, text.length);
  }

  return applyTextEdits(text, edits);
}

function readBalancedBracedSegment(
  text: string,
  startIdx: number,
): { inner: string; nextIdx: number } | null {
  let idx = startIdx;
  while (idx < text.length && /\s/.test(text[idx]!)) {
    idx += 1;
  }
  if (text[idx] !== '{') {
    return null;
  }
  let depth = 1;
  let cursor = idx + 1;
  while (cursor < text.length && depth > 0) {
    const ch = text[cursor]!;
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          inner: text.slice(idx + 1, cursor),
          nextIdx: cursor + 1,
        };
      }
    }
    cursor += 1;
  }
  return null;
}

function hasClosingInlineDollarAhead(text: string, startIdx: number): boolean {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (text[i + 1] === '$') {
        return false;
      }
      return true;
    }
    i += 1;
  }
  return false;
}

/**
 * Converts bare text-mode LaTeX formatting commands (`\textit{...}` -> `*...*`,
 * `\textbf{...}` -> `**...**`) strictly OUTSIDE math delimiters (`$...$`, `$$...$$`,
 * `\(...\)`, `\[...\]`) while leaving math-mode formatting intact.
 */
export function sanitizeBareTextModeLatex(text: string): string {
  if (!text.includes('\\textit') && !text.includes('\\textbf')) {
    return text;
  }

  let out = '';
  let i = 0;
  let mathMode: null | 'inline_dollar' | 'display_dollar' | 'paren_math' | 'bracket_math' = null;

  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        out += ch;
        i += 1;
        continue;
      }

      if (!/[A-Za-z]/.test(next)) {
        if (mathMode === null) {
          if (next === '(') {
            mathMode = 'paren_math';
          } else if (next === '[') {
            mathMode = 'bracket_math';
          }
        } else if (
          (mathMode === 'paren_math' && next === ')') ||
          (mathMode === 'bracket_math' && next === ']')
        ) {
          mathMode = null;
        }
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }

      const { name, nextIdx } = readCommandName(text, i + 1);
      if (mathMode === null && (name === 'textit' || name === 'textbf')) {
        const arg = readBalancedBracedSegment(text, nextIdx);
        if (arg) {
          const sanitizedInner = sanitizeBareTextModeLatex(arg.inner);
          const leading = /^\s*/.exec(sanitizedInner)?.[0] ?? '';
          const trailing = /\s*$/.exec(sanitizedInner)?.[0] ?? '';
          const core = sanitizedInner.slice(
            leading.length,
            sanitizedInner.length - trailing.length,
          );
          const marker = name === 'textbf' ? '**' : '*';
          out += core.length > 0 ? `${leading}${marker}${core}${marker}${trailing}` : sanitizedInner;
          i = arg.nextIdx;
          continue;
        }
      }

      out += text.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }

    if (ch === '$') {
      const isDouble = text[i + 1] === '$';
      if (mathMode === null) {
        if (isDouble && hasClosingDoubleDollarAhead(text, i + 2)) {
          mathMode = 'display_dollar';
          out += '$$';
          i += 2;
          continue;
        }
        if (!isDouble && hasClosingInlineDollarAhead(text, i + 1)) {
          mathMode = 'inline_dollar';
          out += '$';
          i += 1;
          continue;
        }
      } else if (mathMode === 'display_dollar' && isDouble) {
        mathMode = null;
        out += '$$';
        i += 2;
        continue;
      } else if (mathMode === 'inline_dollar' && !isDouble) {
        mathMode = null;
        out += '$';
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Lightweight deterministic LaTeX delimiter normalizer run before structural
 * validation and on newly wrapped/repaired drafts:
 * - Strips stray single `$` inside closed `$$ ... $$` display-math blocks.
 * - Balances trivial `\left` without `\right` issues by upgrading a matching
 *   plain closing delimiter (`)`, `]`, `\}`, `\rangle`) to `\right...` or
 *   inserting `\right.` before the enclosing block closer / end of field.
 * - Converts bare text-mode `\textit{...}` / `\textbf{...}` outside math mode.
 */
export function normalizeLatexDelimiters(text: string): string {
  const withoutStrayDisplayDollars = stripStrayInlineDollarsInDisplayBlocks(text);
  const balanced = balanceTrivialLeftWithoutRight(withoutStrayDisplayDollars);
  return sanitizeBareTextModeLatex(balanced);
}

/**
 * Applies `normalizeLatexDelimiters` to all LaTeX-bearing prose fields in a
 * `QuestionDraft` without mutating the input object.
 */
export function normalizeDraftLatex(draft: QuestionDraft): QuestionDraft {
  const normalizeOptions = (options: QuestionDraft['options']): QuestionDraft['options'] => {
    if (options === null) {
      return null;
    }
    if (Array.isArray(options)) {
      return options.map((opt) => ({
        ...opt,
        text: normalizeLatexDelimiters(opt.text),
      }));
    }
    if ('list_i' in options && 'list_ii' in options) {
      return {
        ...options,
        list_i: options.list_i.map((item) => ({
          ...item,
          text: normalizeLatexDelimiters(item.text),
        })),
        list_ii: options.list_ii.map((item) => ({
          ...item,
          text: normalizeLatexDelimiters(item.text),
        })),
        ...(options.choices
          ? {
              choices: options.choices.map((choice) => ({
                ...choice,
                text: normalizeLatexDelimiters(choice.text),
              })),
            }
          : {}),
      };
    }
    if ('stem' in options && 'sub_questions' in options) {
      return {
        ...options,
        stem: normalizeLatexDelimiters(options.stem),
        sub_questions: options.sub_questions.map((sub) => ({
          ...sub,
          prompt: normalizeLatexDelimiters(sub.prompt),
          ...(sub.options
            ? {
                options: sub.options.map((opt) => ({
                  ...opt,
                  text: normalizeLatexDelimiters(opt.text),
                })),
              }
            : {}),
        })),
      };
    }
    return options;
  };

  return {
    ...draft,
    statement: normalizeLatexDelimiters(draft.statement),
    solution: normalizeLatexDelimiters(draft.solution),
    solution_steps: draft.solution_steps.map((step) => ({
      ...step,
      title: normalizeLatexDelimiters(step.title),
      explanation: normalizeLatexDelimiters(step.explanation),
      ...(step.latex !== undefined ? { latex: normalizeLatexDelimiters(step.latex) } : {}),
    })),
    options: normalizeOptions(draft.options),
  };
}

/**
 * Stack/delimiter-based balanced LaTeX parser (Section 5 Rule 2: never evaluates
 * mathematics via regex). Validates `{ ... }`, `$ ... $`, `$$ ... $$`,
 * `\( ... \)`, `\[ ... \]`, `\begin{env} ... \end{env}`, and `\left ... \right`.
 */
export function checkBalancedLatex(text: string, fieldLabel = 'text'): LatexBalanceCheckResult {
  const stack: LatexDelimiterFrame[] = [];
  const errors: string[] = [];

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        errors.push(`${fieldLabel}: trailing unescaped backslash at position ${i}`);
        break;
      }

      // Line break `\\` or escaped delimiter (`\$`, `\{`, `\}`, `\%`, etc.)
      if (!/[A-Za-z]/.test(next)) {
        if (next === '(') {
          stack.push({ kind: 'paren_math', pos: i });
        } else if (next === ')') {
          const top = stack.pop();
          if (!top || top.kind !== 'paren_math') {
            errors.push(`${fieldLabel}: unmatched \\) at position ${i}`);
          }
        } else if (next === '[') {
          stack.push({ kind: 'bracket_math', pos: i });
        } else if (next === ']') {
          const top = stack.pop();
          if (!top || top.kind !== 'bracket_math') {
            errors.push(`${fieldLabel}: unmatched \\] at position ${i}`);
          }
        }
        i += 2;
        continue;
      }

      const { name, nextIdx } = readCommandName(text, i + 1);
      if (name === 'begin' || name === 'end') {
        const arg = readBracedArgument(text, nextIdx);
        if (!arg || arg.value.length === 0) {
          errors.push(`${fieldLabel}: malformed \\${name}{...} environment at position ${i}`);
          i = nextIdx;
          continue;
        }
        if (name === 'begin') {
          stack.push({ kind: 'env', name: arg.value, pos: i });
        } else {
          const top = stack.pop();
          if (!top || top.kind !== 'env' || top.name !== arg.value) {
            const foundDesc =
              top?.kind === 'env' ? `\\begin{${top.name}}` : (top?.kind ?? 'empty stack');
            errors.push(
              `${fieldLabel}: mismatched \\end{${arg.value}} at position ${i} (top was ${foundDesc})`,
            );
          }
        }
        i = arg.nextIdx;
        continue;
      }

      if (name === 'left') {
        stack.push({ kind: 'left_right', pos: i });
        i = consumeLeftRightDelimiter(text, nextIdx);
        continue;
      }

      if (name === 'right') {
        const top = stack.pop();
        if (!top || top.kind !== 'left_right') {
          errors.push(`${fieldLabel}: unmatched \\right at position ${i}`);
        }
        i = consumeLeftRightDelimiter(text, nextIdx);
        continue;
      }

      i = nextIdx;
      continue;
    }

    if (ch === '$') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'inline_dollar') {
        stack.pop();
        i += 1;
        continue;
      }
      const isDouble = text[i + 1] === '$';
      if (top && top.kind === 'display_dollar') {
        if (isDouble) {
          stack.pop();
          i += 2;
        } else {
          errors.push(
            `${fieldLabel}: single '$' encountered while '$$' display math is open at position ${i}`,
          );
          i += 1;
        }
        continue;
      }
      stack.push({ kind: isDouble ? 'display_dollar' : 'inline_dollar', pos: i });
      i += isDouble ? 2 : 1;
      continue;
    }

    if (ch === '{') {
      stack.push({ kind: 'brace', pos: i });
      i += 1;
      continue;
    }

    if (ch === '}') {
      const top = stack.pop();
      if (!top || top.kind !== 'brace') {
        errors.push(`${fieldLabel}: unmatched '}' at position ${i}`);
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const unclosed = stack[idx]!;
    const label =
      unclosed.kind === 'brace'
        ? "'{' brace"
        : unclosed.kind === 'inline_dollar'
          ? "'$' inline math"
          : unclosed.kind === 'display_dollar'
            ? "'$$' display math"
            : unclosed.kind === 'paren_math'
              ? "'\\(' inline math"
              : unclosed.kind === 'bracket_math'
                ? "'\\[' display math"
                : unclosed.kind === 'env'
                  ? `\\begin{${unclosed.name}}`
                  : '\\left delimiter';
    errors.push(`${fieldLabel}: unclosed ${label} opened at position ${unclosed.pos}`);
  }

  return {
    balanced: errors.length === 0,
    errors,
  };
}

function collectDraftLatexFields(draft: Record<string, unknown>): Array<{ label: string; text: string }> {
  const fields: Array<{ label: string; text: string }> = [];

  if (typeof draft.statement === 'string') {
    fields.push({ label: 'statement', text: draft.statement });
  }
  if (typeof draft.solution === 'string') {
    fields.push({ label: 'solution', text: draft.solution });
  }

  if (Array.isArray(draft.solution_steps)) {
    draft.solution_steps.forEach((step, idx) => {
      if (step && typeof step === 'object') {
        const s = step as Record<string, unknown>;
        if (typeof s.title === 'string') {
          fields.push({ label: `solution_steps[${idx}].title`, text: s.title });
        }
        if (typeof s.explanation === 'string') {
          fields.push({ label: `solution_steps[${idx}].explanation`, text: s.explanation });
        }
        if (typeof s.latex === 'string') {
          fields.push({ label: `solution_steps[${idx}].latex`, text: s.latex });
        }
      }
    });
  }

  if (Array.isArray(draft.options)) {
    draft.options.forEach((opt, idx) => {
      if (opt && typeof opt === 'object' && typeof (opt as Record<string, unknown>).text === 'string') {
        fields.push({
          label: `options[${idx}].text`,
          text: (opt as Record<string, unknown>).text as string,
        });
      }
    });
  } else if (draft.options && typeof draft.options === 'object') {
    const opts = draft.options as Record<string, unknown>;
    if (typeof opts.stem === 'string') {
      fields.push({ label: 'options.stem', text: opts.stem });
    }
    if (Array.isArray(opts.list_i)) {
      opts.list_i.forEach((item, idx) => {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
          fields.push({
            label: `options.list_i[${idx}].text`,
            text: (item as Record<string, unknown>).text as string,
          });
        }
      });
    }
    if (Array.isArray(opts.list_ii)) {
      opts.list_ii.forEach((item, idx) => {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
          fields.push({
            label: `options.list_ii[${idx}].text`,
            text: (item as Record<string, unknown>).text as string,
          });
        }
      });
    }
    if (Array.isArray(opts.choices)) {
      opts.choices.forEach((item, idx) => {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
          fields.push({
            label: `options.choices[${idx}].text`,
            text: (item as Record<string, unknown>).text as string,
          });
        }
      });
    }
    if (Array.isArray(opts.sub_questions)) {
      opts.sub_questions.forEach((sub, idx) => {
        if (sub && typeof sub === 'object') {
          const sq = sub as Record<string, unknown>;
          if (typeof sq.prompt === 'string') {
            fields.push({ label: `options.sub_questions[${idx}].prompt`, text: sq.prompt });
          }
          if (Array.isArray(sq.options)) {
            sq.options.forEach((o, oIdx) => {
              if (o && typeof o === 'object' && typeof (o as Record<string, unknown>).text === 'string') {
                fields.push({
                  label: `options.sub_questions[${idx}].options[${oIdx}].text`,
                  text: (o as Record<string, unknown>).text as string,
                });
              }
            });
          }
        }
      });
    }
  }

  return fields;
}

interface ConstantSignatureRule {
  readonly key: string;
  readonly statementPattern: RegExp;
  readonly valuePattern: RegExp;
  readonly aliases: readonly string[];
}

const STATEMENT_CONSTANT_ASSIGNMENTS: readonly ConstantSignatureRule[] = [
  {
    key: 'g',
    statementPattern: /\bg\s*=\s*(9\.8\d*|10(?:\.0+)?)\b/,
    valuePattern: /\bg\s*=\s*([0-9]+(?:\.[0-9]+)?)/g,
    aliases: ['g'],
  },
  {
    key: 'R',
    statementPattern: /\bR\s*=\s*(8\.314\d*|0\.082\d*|2(?:\.0+)?)\b/,
    valuePattern: /\bR\s*=\s*(8\.314\d*|0\.082\d*|2(?:\.0+)?)/g,
    aliases: ['R'],
  },
  {
    key: 'pi',
    statementPattern: /(?:\\pi|\bpi|π)\s*=\s*(3\.14\d*|22\s*\/\s*7)/,
    valuePattern: /(?:\\pi|\bpi|π)\s*=\s*(3\.14\d*)/g,
    aliases: ['pi', '\\pi', 'π'],
  },
  {
    key: 'G',
    statementPattern: /\bG\s*=\s*6\.67/,
    valuePattern: /\bG\s*=\s*(6\.67[0-9]*)/g,
    aliases: ['G'],
  },
  {
    key: 'N_A',
    statementPattern: /\bN_A\s*=\s*6\.02/,
    valuePattern: /\bN_A\s*=\s*(6\.02[0-9]*)/g,
    aliases: ['N_A'],
  },
  {
    key: 'k_B',
    statementPattern: /\bk_B\s*=\s*1\.38/,
    valuePattern: /\bk_B\s*=\s*(1\.38[0-9]*)/g,
    aliases: ['k_B'],
  },
  {
    key: 'epsilon_0',
    statementPattern: /(?:\\?(?:epsilon|varepsilon)_0|eps_0)\s*=\s*8\.85/,
    valuePattern: /(?:\\?(?:epsilon|varepsilon)_0|eps_0)\s*=\s*(8\.85[0-9]*)/g,
    aliases: ['epsilon_0', '\\epsilon_0', '\\varepsilon_0', 'eps_0'],
  },
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function statementMentionsConstant(text: string, name: string): boolean {
  const candidates =
    name === 'pi'
      ? ['pi', '\\pi', 'π']
      : name === 'epsilon_0'
        ? ['epsilon_0', '\\epsilon_0', '\\varepsilon_0', 'eps_0']
        : [name];

  return candidates.some((token) => {
    if (token === 'π') {
      return /π/.test(text);
    }
    const pattern = token.startsWith('\\')
      ? new RegExp(`${escapeRegex(token)}(?![A-Za-z])`)
      : new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(token)}(?![A-Za-z0-9_])`);
    return pattern.test(text);
  });
}

function checkDeclaredConstants(rawDraft: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const declared = rawDraft.declared_constants;
  if (declared !== undefined && (typeof declared !== 'object' || declared === null || Array.isArray(declared))) {
    errors.push('declared_constants must be a mapping of constant names to finite numbers');
    return errors;
  }

  const declaredMap = (declared as Record<string, unknown> | undefined) ?? {};
  const statementParts: string[] = [];
  if (typeof rawDraft.statement === 'string') {
    statementParts.push(rawDraft.statement);
  }
  if (
    rawDraft.options &&
    typeof rawDraft.options === 'object' &&
    typeof (rawDraft.options as Record<string, unknown>).stem === 'string'
  ) {
    statementParts.push((rawDraft.options as Record<string, unknown>).stem as string);
  }
  const problemText = statementParts.join('\n');

  for (const [key, val] of Object.entries(declaredMap)) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      errors.push(`declared_constants["${key}"] must be a finite number`);
      continue;
    }
    const isExactMathPi = key === 'pi' && Math.abs(val - Math.PI) <= 1e-6;
    if (!statementMentionsConstant(problemText, key)) {
      if (!isExactMathPi || !/(?:\\pi|π)/i.test(problemText)) {
        errors.push(
          `declared_constants["${key}"] = ${val} is not explicitly declared in the problem statement`,
        );
      }
    }

    const rule = STATEMENT_CONSTANT_ASSIGNMENTS.find((r) => r.key === key);
    if (rule) {
      for (const match of problemText.matchAll(rule.valuePattern)) {
        const statedVal = Number(match[1]);
        if (
          Number.isFinite(statedVal) &&
          Math.abs(statedVal - val) > Math.max(1e-6, Math.abs(val) * 1e-3)
        ) {
          errors.push(
            `Problem statement assigns ${key}=${statedVal}, contradicting declared_constants.${key}=${val}`,
          );
        }
      }
    }
  }

  // Catch numerical constants stated in the problem text that were omitted from declared_constants
  for (const rule of STATEMENT_CONSTANT_ASSIGNMENTS) {
    if (rule.statementPattern.test(problemText) && !(rule.key in declaredMap)) {
      errors.push(
        `Problem statement uses explicit physical constant "${rule.key}" which is missing from declared_constants`,
      );
    }
  }

  const verificationOutput = rawDraft.verification_output;
  if (
    verificationOutput &&
    typeof verificationOutput === 'object' &&
    (verificationOutput as Record<string, unknown>).constants_verified === false
  ) {
    errors.push('verification_output.constants_verified is false');
  }

  return errors;
}

function areAllOptionsCorrect(
  options: readonly { key: string }[],
  correctAnswer: unknown,
): boolean {
  return (
    Array.isArray(correctAnswer) &&
    options.every((option) => correctAnswer.includes(option.key))
  );
}

function checkOptionsAndTolerance(draft: QuestionDraft): string[] {
  const errors: string[] = [];
  const requiresDistractorVerification =
    draft.question_type === 'single_choice' ||
    draft.question_type === 'multi_correct' ||
    draft.question_type === 'match_list';

  if (requiresDistractorVerification && draft.distractors_verified !== true) {
    errors.push(
      `distractors_verified must be true for question_type="${draft.question_type}"`,
    );
  }

  switch (draft.question_type) {
    case 'single_choice':
    case 'multi_correct': {
      if (!Array.isArray(draft.options) || draft.options.length < 2) {
        errors.push(`${draft.question_type} requires at least 2 options`);
      } else if (
        draft.question_type === 'multi_correct' &&
        areAllOptionsCorrect(draft.options, draft.correct_answer)
      ) {
        errors.push(
          'multi_correct has every option marked correct; at least one option must be a false distractor',
        );
      }
      break;
    }
    case 'numerical': {
      const tolCheck = NumericalToleranceSchema.safeParse(draft.numerical_tolerance);
      if (!tolCheck.success) {
        errors.push('numerical questions require finite numerical_tolerance { min, max } with min < max');
      } else if (typeof draft.correct_answer === 'number') {
        if (
          draft.correct_answer < tolCheck.data.min ||
          draft.correct_answer > tolCheck.data.max
        ) {
          errors.push(
            `numerical correct_answer ${draft.correct_answer} falls outside tolerance [${tolCheck.data.min}, ${tolCheck.data.max}]`,
          );
        }
      }
      break;
    }
    case 'match_list': {
      const parsed = MatchListOptionsSchema.safeParse(draft.options);
      if (!parsed.success) {
        errors.push('match_list options incomplete');
      } else if (!parsed.data.choices) {
        const rightKeys = new Set(parsed.data.list_ii.map((item) => item.key));
        const mapping = draft.correct_answer as Record<string, string | string[]>;
        for (const leftItem of parsed.data.list_i) {
          const target = mapping[leftItem.key];
          const targets = Array.isArray(target) ? target : target ? [target] : [];
          if (targets.length === 0 || targets.some((t) => !rightKeys.has(t))) {
            errors.push(
              `match_list mapping for List I key "${leftItem.key}" is missing or points outside List II`,
            );
          }
        }
      }
      break;
    }
    case 'paragraph': {
      const parsed = ParagraphOptionsSchema.safeParse(draft.options);
      if (!parsed.success) {
        errors.push('paragraph options incomplete');
      } else {
        const answers = draft.correct_answer as Record<string, unknown>;
        for (const sub of parsed.data.sub_questions) {
          const ans = answers[sub.id];
          if (sub.question_type === 'numerical') {
            if (!sub.numerical_tolerance) {
              errors.push(`paragraph sub_question "${sub.id}" requires numerical_tolerance`);
            } else if (
              typeof ans !== 'number' ||
              ans < sub.numerical_tolerance.min ||
              ans > sub.numerical_tolerance.max
            ) {
              errors.push(
                `paragraph numerical sub_question "${sub.id}" answer falls outside tolerance`,
              );
            }
          } else {
            if (!sub.options || sub.options.length < 2) {
              errors.push(`paragraph sub_question "${sub.id}" requires at least 2 options`);
            } else {
              const optKeys = new Set(sub.options.map((o) => o.key));
              if (sub.question_type === 'single_choice') {
                if (typeof ans !== 'string' || !optKeys.has(ans)) {
                  errors.push(
                    `paragraph sub_question "${sub.id}" answer missing from its options`,
                  );
                }
              } else if (
                !Array.isArray(ans) ||
                ans.length === 0 ||
                ans.some((k) => typeof k !== 'string' || !optKeys.has(k))
              ) {
                errors.push(
                  `paragraph multi_correct sub_question "${sub.id}" answers missing from options`,
                );
              } else if (areAllOptionsCorrect(sub.options, ans)) {
                errors.push(
                  `paragraph multi_correct sub_question "${sub.id}" has every option marked correct; at least one option must be a false distractor`,
                );
              }
            }
          }
        }
        const singleChoiceKeys = parsed.data.sub_questions
          .filter((sub) => sub.question_type === 'single_choice')
          .map((sub) => answers[sub.id])
          .filter((ans): ans is string => typeof ans === 'string');
        if (haveRepeatedAnswerLetter(singleChoiceKeys)) {
          errors.push(
            `paragraph single_choice answers are all "${singleChoiceKeys[0]}"; reorder the options of at least one sub-question so the answers use different letters, updating its correct_answer, solution references, and (for sympy/rdkit) updatedVerificationSpec`,
          );
        }
      }
      break;
    }
  }

  return errors;
}

function checkDiagramClean(rawDraft: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const diagramSource =
    typeof rawDraft.diagram_source === 'string' ? rawDraft.diagram_source.trim() : '';
  const diagramUrl =
    typeof rawDraft.diagram_url === 'string' ? rawDraft.diagram_url.trim() : '';

  if (diagramSource.length > 0) {
    try {
      assertCleanStandaloneSvg(diagramSource);
    } catch (err) {
      errors.push(
        err instanceof DiagramSynthesisError
          ? err.message
          : 'diagram_source failed clean standalone SVG validation',
      );
    }
  }

  if (diagramUrl.length > 0) {
    const isSafeUrl =
      /^https:\/\//i.test(diagramUrl) || /^\/[a-z0-9/_.-]+\.svg$/i.test(diagramUrl);
    if (!isSafeUrl) {
      errors.push(
        `diagram_url "${diagramUrl}" must be an https:// URL or relative .svg asset path`,
      );
    }
  }

  return errors;
}

/**
 * Stage 4 Structural Validator:
 * - Stack/delimiter balanced LaTeX parser (never regex math evaluation)
 * - Full Zod schema verification across all 5 JEE Advanced formats
 * - Explicit physical constant declaration & consistency check
 * - Options & finite [min, max] `numerical_tolerance` completeness
 * - Clean standalone SVG security & viewBox validation
 */
export async function validateQuestionStructure(
  input: StructuralValidationInput,
): Promise<StructuralValidationOutput> {
  const rawObj =
    input.draft && typeof input.draft === 'object'
      ? (input.draft as Record<string, unknown>)
      : {};

  const errors: string[] = [];

  // 1. Stack/delimiter LaTeX balance check across all text fields (after delimiter hygiene)
  const latexFields = collectDraftLatexFields(rawObj);
  let latexBalanced = true;
  for (const field of latexFields) {
    const normalizedText = normalizeLatexDelimiters(field.text);
    const check = checkBalancedLatex(normalizedText, field.label);
    if (!check.balanced) {
      latexBalanced = false;
      errors.push(...check.errors);
    }
  }

  // 2. Zod schema validation
  const schemaParsed = QuestionDraftSchema.safeParse(input.draft);
  const schemaValid = schemaParsed.success;
  if (!schemaParsed.success) {
    for (const issue of schemaParsed.error.issues) {
      const pathStr = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      errors.push(`schema: ${pathStr}${issue.message}`);
    }
  }

  // 3. Explicit declared physical constants check
  const constantErrors = checkDeclaredConstants(rawObj);
  const constantsExplicit = constantErrors.length === 0;
  errors.push(...constantErrors);

  // 4. Options and numerical_tolerance completeness
  let optionsAndToleranceComplete = false;
  if (schemaParsed.success) {
    const completenessErrors = checkOptionsAndTolerance(schemaParsed.data);
    optionsAndToleranceComplete = completenessErrors.length === 0;
    errors.push(...completenessErrors);
  } else {
    errors.push('options_and_tolerance_complete: skipped due to invalid question schema');
  }

  // 5. Clean SVG / diagram URL check
  const diagramErrors = checkDiagramClean(rawObj);
  const diagramClean = diagramErrors.length === 0;
  errors.push(...diagramErrors);

  const passed =
    latexBalanced &&
    schemaValid &&
    constantsExplicit &&
    optionsAndToleranceComplete &&
    diagramClean;

  const result = StructuralValidationResultSchema.parse({
    passed,
    latex_balanced: latexBalanced,
    schema_valid: schemaValid,
    constants_explicit: constantsExplicit,
    options_and_tolerance_complete: optionsAndToleranceComplete,
    diagram_clean: diagramClean,
    errors,
  });

  let gateLog: ValidationGateLog | null = null;
  if (input.questionId) {
    gateLog = ValidationGateLogSchema.parse({
      question_id: input.questionId,
      gate_name: 'structural',
      passed: result.passed,
      solver_a_assumptions: null,
      solver_b_assumptions: null,
      details: {
        latex_balanced: result.latex_balanced,
        schema_valid: result.schema_valid,
        constants_explicit: result.constants_explicit,
        options_and_tolerance_complete: result.options_and_tolerance_complete,
        diagram_clean: result.diagram_clean,
        errors: result.errors,
      },
    });

    if (input.gateLogWriter) {
      await input.gateLogWriter.writeGateLog(gateLog);
    }
  }

  return {
    ...result,
    gateLog,
  };
}

export function assertStructuralValidationPassed(
  result: StructuralValidationResult,
): void {
  if (!result.passed) {
    throw new StructuralValidationError(
      `Structural validation failed: ${result.errors.join('; ')}`,
      result,
    );
  }
}
