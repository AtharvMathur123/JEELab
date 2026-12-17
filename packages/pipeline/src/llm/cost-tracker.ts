import {
  QuestionCostBudgetSchema,
  type QuestionCostBudget,
} from '@jeelab/shared';

export type LlmRole =
  | 'generator'
  | 'solver_a'
  | 'solver_b'
  | 'vlm'
  | 'judge'
  | 'fact_checker'
  | 'embedder'
  | 'repair';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  trafficType?: string;
}

export interface ModelPricingRates {
  /** USD per 1,000,000 input tokens */
  readonly inputPerMillionUsd: number;
  /** USD per 1,000,000 output tokens */
  readonly outputPerMillionUsd: number;
}

/**
 * Conservative USD pricing table for Google Gemini models used in JEELab v2.
 * Used to enforce Section 5 Rule 5 per-question and per-batch cost caps.
 */
export const GEMINI_MODEL_PRICING_USD_PER_1M: Record<string, ModelPricingRates> = {
  'gemini-3.1-pro-preview': {
    inputPerMillionUsd: 2.0,
    outputPerMillionUsd: 12.0,
  },
  'gemini-3.8-flash': {
    // Introductory global rate through 2026-12-31 ($1.50/$7.50 standard starting 2027-01-01)
    inputPerMillionUsd: 0.75,
    outputPerMillionUsd: 3.75,
  },
  'gemini-3.5-flash-lite': {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
  },
  'gemini-3.1-flash-lite': {
    inputPerMillionUsd: 0.25,
    outputPerMillionUsd: 1.5,
  },
  'gemini-2.5-pro': {
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
  },
  'gemini-2.5-flash': {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
  },
  'gemini-2.0-flash': {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
  },
  'gemini-embedding-001': {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.0,
  },
};

const DEFAULT_FALLBACK_PRICING: ModelPricingRates = {
  inputPerMillionUsd: 1.25,
  outputPerMillionUsd: 10.0,
};

export function resolveModelPricing(model: string): ModelPricingRates {
  const normalized = model
    .trim()
    .replace(/^(?:models\/|publishers\/[^/]+\/models\/)/i, '')
    .toLowerCase();
  if (normalized in GEMINI_MODEL_PRICING_USD_PER_1M) {
    return GEMINI_MODEL_PRICING_USD_PER_1M[normalized]!;
  }
  for (const [key, rates] of Object.entries(GEMINI_MODEL_PRICING_USD_PER_1M)) {
    if (normalized.startsWith(key)) {
      return rates;
    }
  }
  return DEFAULT_FALLBACK_PRICING;
}

function roundUsd(amount: number): number {
  return Number(amount.toFixed(6));
}

export function calculateTokenCostUsd(model: string, usage: TokenUsage): number {
  const pricing = resolveModelPricing(model);
  const flexMultiplier = usage.trafficType === 'ON_DEMAND_FLEX' ? 0.5 : 1.0;
  const totalInput = Math.max(0, usage.inputTokens);
  const cachedInput = Math.min(Math.max(0, usage.cachedInputTokens ?? 0), totalInput);
  const uncachedInput = totalInput - cachedInput;
  const inputCostUsd =
    ((uncachedInput * flexMultiplier + cachedInput * 0.1) / 1_000_000) *
    pricing.inputPerMillionUsd;
  const outputCostUsd =
    ((Math.max(0, usage.outputTokens) * flexMultiplier) / 1_000_000) *
    pricing.outputPerMillionUsd;
  return roundUsd(inputCostUsd + outputCostUsd);
}

export interface CostLedgerEntry {
  readonly timestamp: string;
  readonly model: string;
  readonly role: LlmRole;
  readonly stage: string;
  readonly usage: TokenUsage;
  readonly costUsd: number;
}

export type BudgetBreachReason = 'token_cap' | 'usd_cap';

export class QuestionBudgetExceededError extends Error {
  readonly retryable = false as const;
  readonly questionId: string;
  readonly reason: BudgetBreachReason;
  readonly snapshot: QuestionCostBudget;

  constructor(params: {
    questionId: string;
    reason: BudgetBreachReason;
    snapshot: QuestionCostBudget;
    message?: string;
  }) {
    const defaultMsg =
      params.reason === 'token_cap'
        ? `Question ${params.questionId} exceeded token budget (${params.snapshot.totalTokensUsed}/${params.snapshot.maxTokens})`
        : `Question ${params.questionId} exceeded USD budget ($${params.snapshot.estimatedCostUsd.toFixed(6)}/$${params.snapshot.maxCostUsd.toFixed(6)})`;
    super(params.message ?? defaultMsg);
    this.name = 'QuestionBudgetExceededError';
    this.questionId = params.questionId;
    this.reason = params.reason;
    this.snapshot = params.snapshot;
  }
}

export class QuestionDeadlineExceededError extends Error {
  readonly retryable = false as const;
  readonly deadlineMs: number;
  readonly questionId?: string;
  readonly stage?: string;

  constructor(params: {
    deadlineMs: number;
    questionId?: string;
    stage?: string;
    message?: string;
  }) {
    super(
      params.message ??
        `Question${params.questionId ? ` ${params.questionId}` : ''} exceeded 10-minute wall-clock deadline (${params.deadlineMs})${params.stage ? ` at stage=${params.stage}` : ''}`,
    );
    this.name = 'QuestionDeadlineExceededError';
    this.deadlineMs = params.deadlineMs;
    this.questionId = params.questionId;
    this.stage = params.stage;
  }
}

export interface QuestionCostTrackerOptions {
  questionId: string;
  maxTokens?: number;
  maxCostUsd?: number;
  deadlineMs?: number;
  initialInputTokens?: number;
  initialOutputTokens?: number;
  initialTokensUsed?: number;
  initialCostUsd?: number;
}

export const DEFAULT_PER_QUESTION_MAX_TOKENS = 120_000;
export const DEFAULT_PER_QUESTION_MAX_COST_USD = 0.5;
export const DEFAULT_PER_QUESTION_MAX_DURATION_MS: number | undefined = undefined;

/**
 * Enforces Section 5 Rule 5 per-question token, USD, and wall-clock duration caps
 * across Stage 2–4 calls and all repair-loop iterations.
 */
export class QuestionCostTracker {
  readonly questionId: string;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly deadlineMs?: number;

  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalTokensUsed = 0;
  private estimatedCostUsd = 0;
  private deadlineBypassed = false;
  private readonly ledger: CostLedgerEntry[] = [];

  constructor(options: QuestionCostTrackerOptions) {
    this.questionId = options.questionId;
    this.maxTokens = options.maxTokens ?? DEFAULT_PER_QUESTION_MAX_TOKENS;
    this.maxCostUsd = options.maxCostUsd ?? DEFAULT_PER_QUESTION_MAX_COST_USD;
    this.deadlineMs = options.deadlineMs;
    this.totalInputTokens = Math.max(0, Math.trunc(options.initialInputTokens ?? 0));
    this.totalOutputTokens = Math.max(0, Math.trunc(options.initialOutputTokens ?? 0));
    this.totalTokensUsed = Math.max(
      0,
      Math.trunc(
        options.initialTokensUsed ?? this.totalInputTokens + this.totalOutputTokens,
      ),
    );
    this.estimatedCostUsd = roundUsd(Math.max(0, options.initialCostUsd ?? 0));

    QuestionCostBudgetSchema.parse(this.getSnapshot());
  }

  static fromSnapshot(
    snapshot: QuestionCostBudget,
    deadlineMs?: number,
  ): QuestionCostTracker {
    const parsed = QuestionCostBudgetSchema.parse(snapshot);
    return new QuestionCostTracker({
      questionId: parsed.questionId,
      maxTokens: parsed.maxTokens,
      maxCostUsd: parsed.maxCostUsd,
      deadlineMs,
      initialInputTokens: parsed.totalInputTokens,
      initialOutputTokens: parsed.totalOutputTokens,
      initialTokensUsed: parsed.totalTokensUsed,
      initialCostUsd: parsed.estimatedCostUsd,
    });
  }

  getSnapshot(): QuestionCostBudget {
    return {
      questionId: this.questionId,
      maxTokens: this.maxTokens,
      maxCostUsd: this.maxCostUsd,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalTokensUsed: this.totalTokensUsed,
      estimatedCostUsd: roundUsd(this.estimatedCostUsd),
    };
  }

  getEntries(): readonly CostLedgerEntry[] {
    return [...this.ledger];
  }

  getRemainingTokens(): number {
    return Math.max(0, this.maxTokens - this.totalTokensUsed);
  }

  getRemainingCostUsd(): number {
    return roundUsd(Math.max(0, this.maxCostUsd - this.estimatedCostUsd));
  }

  canAfford(estimatedAdditionalTokens = 0, estimatedAdditionalCostUsd = 0): {
    allowed: boolean;
    reason?: BudgetBreachReason;
  } {
    if (
      this.totalTokensUsed >= this.maxTokens ||
      this.totalTokensUsed + Math.max(0, estimatedAdditionalTokens) > this.maxTokens
    ) {
      return { allowed: false, reason: 'token_cap' };
    }
    if (
      this.estimatedCostUsd >= this.maxCostUsd ||
      this.estimatedCostUsd + Math.max(0, estimatedAdditionalCostUsd) > this.maxCostUsd
    ) {
      return { allowed: false, reason: 'usd_cap' };
    }
    return { allowed: true };
  }

  enableDeadlineBypass(): void {
    this.deadlineBypassed = true;
  }

  isDeadlineBypassed(): boolean {
    return this.deadlineBypassed;
  }

  assertCanProceed(
    estimatedAdditionalTokens = 0,
    estimatedAdditionalCostUsd = 0,
    options?: { ignoreDeadline?: boolean },
  ): void {
    if (
      !options?.ignoreDeadline &&
      !this.deadlineBypassed &&
      this.deadlineMs !== undefined &&
      Date.now() >= this.deadlineMs
    ) {
      throw new QuestionDeadlineExceededError({
        deadlineMs: this.deadlineMs,
        questionId: this.questionId,
      });
    }
    const check = this.canAfford(estimatedAdditionalTokens, estimatedAdditionalCostUsd);
    if (!check.allowed && check.reason) {
      throw new QuestionBudgetExceededError({
        questionId: this.questionId,
        reason: check.reason,
        snapshot: this.getSnapshot(),
      });
    }
  }

  recordUsage(input: {
    model: string;
    role: LlmRole;
    stage: string;
    usage: TokenUsage;
    costUsd?: number;
  }): CostLedgerEntry {
    const normalizedUsage: TokenUsage = {
      inputTokens: Math.max(0, Math.trunc(input.usage.inputTokens)),
      outputTokens: Math.max(0, Math.trunc(input.usage.outputTokens)),
      totalTokens: Math.max(
        0,
        Math.trunc(
          input.usage.totalTokens ||
            input.usage.inputTokens + input.usage.outputTokens,
        ),
      ),
      cachedInputTokens:
        input.usage.cachedInputTokens !== undefined
          ? Math.max(0, Math.trunc(input.usage.cachedInputTokens))
          : undefined,
      ...(input.usage.trafficType ? { trafficType: input.usage.trafficType } : {}),
    };

    const callCostUsd =
      input.costUsd !== undefined
        ? roundUsd(input.costUsd)
        : calculateTokenCostUsd(input.model, normalizedUsage);

    this.totalInputTokens += normalizedUsage.inputTokens;
    this.totalOutputTokens += normalizedUsage.outputTokens;
    this.totalTokensUsed += normalizedUsage.totalTokens;
    this.estimatedCostUsd = roundUsd(this.estimatedCostUsd + callCostUsd);

    const entry: CostLedgerEntry = {
      timestamp: new Date().toISOString(),
      model: input.model,
      role: input.role,
      stage: input.stage,
      usage: normalizedUsage,
      costUsd: callCostUsd,
    };
    this.ledger.push(entry);

    if (this.totalTokensUsed > this.maxTokens) {
      throw new QuestionBudgetExceededError({
        questionId: this.questionId,
        reason: 'token_cap',
        snapshot: this.getSnapshot(),
      });
    }
    if (this.estimatedCostUsd > this.maxCostUsd) {
      throw new QuestionBudgetExceededError({
        questionId: this.questionId,
        reason: 'usd_cap',
        snapshot: this.getSnapshot(),
      });
    }

    return entry;
  }
}
