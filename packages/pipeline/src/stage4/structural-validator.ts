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
    statementPattern: /(?:\\pi|\bpi)\s*=\s*(3\.14\d*|22\s*\/\s*7)/,
    valuePattern: /(?:\\pi|\bpi)\s*=\s*(3\.14\d*)/g,
    aliases: ['pi', '\\pi'],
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
      ? ['pi', '\\pi']
      : name === 'epsilon_0'
        ? ['epsilon_0', '\\epsilon_0', '\\varepsilon_0', 'eps_0']
        : [name];

  return candidates.some((token) => {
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
    if (!statementMentionsConstant(problemText, key)) {
      errors.push(
        `declared_constants["${key}"] = ${val} is not explicitly declared in the problem statement`,
      );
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
              }
            }
          }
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

  // 1. Stack/delimiter LaTeX balance check across all text fields
  const latexFields = collectDraftLatexFields(rawObj);
  let latexBalanced = true;
  for (const field of latexFields) {
    const check = checkBalancedLatex(field.text, field.label);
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
