/**
 * Subscription-side goal tracker strategy catalogue (issue #2440).
 *
 * This module is the single source of truth for goal shapes, validation and
 * contribution behaviour. The ML-service tracker, web adapters and CLI jobs all
 * dispatch through `dispatchGoalContribution` instead of reimplementing the
 * progress math or the contribution rules.
 *
 * Strategies are pure: they never read the clock, talk to a store or emit
 * telemetry. The caller supplies the timestamp in `GoalStrategyContext`.
 */

export const GOAL_TRACKER_SCHEMA_VERSION = 1 as const;
export type GoalTrackerSchemaVersion = typeof GOAL_TRACKER_SCHEMA_VERSION;

export type SubscriptionGoalStatus = 'active' | 'completed' | 'archived';

export const GOAL_STRATEGY_KINDS = ['standard', 'deadline', 'capped'] as const;
export type GoalStrategyKind = (typeof GOAL_STRATEGY_KINDS)[number];

export interface SubscriptionGoal {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly targetAmountCents: number;
  readonly currentAmountCents: number;
  readonly currency: string;
  readonly deadline?: string;
  readonly status: SubscriptionGoalStatus;
  /** Contribution strategy; defaults to `standard`. */
  readonly strategy?: GoalStrategyKind;
}

export interface SubscriptionGoalProgress {
  readonly goalId: string;
  readonly percentComplete: number;
  readonly remainingAmountCents: number;
  readonly isComplete: boolean;
}

export interface GoalDefinitionInput {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly targetAmountCents: number;
  readonly currency?: string;
  readonly deadline?: string;
  readonly strategy?: GoalStrategyKind;
}

export interface NormalizedGoalDefinition {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly targetAmountCents: number;
  readonly currency: string;
  readonly deadline?: string;
  readonly strategy: GoalStrategyKind;
}

export interface GoalContributionRequest {
  readonly amountCents: number;
  readonly occurredAt?: string;
  readonly note?: string;
}

/** The caller's clock snapshot; no strategy is allowed to read a clock itself. */
export interface GoalStrategyContext {
  readonly now: string;
}

export type GoalStrategyDecisionReason =
  'contribution_applied' | 'goal_completed' | 'amount_capped' | 'deadline_reached';

export interface GoalStrategyDecision {
  readonly strategy: GoalStrategyKind;
  readonly creditedAmountCents: number;
  readonly currentAmountCents: number;
  readonly remainingAmountCents: number;
  readonly status: SubscriptionGoalStatus;
  readonly reason: GoalStrategyDecisionReason;
}

export type GoalStrategyErrorCode =
  'INVALID_GOAL' | 'INVALID_INPUT' | 'INVALID_STATE' | 'UNSUPPORTED_STRATEGY' | 'DEADLINE_PASSED';

export class GoalStrategyError extends Error {
  readonly code: GoalStrategyErrorCode;
  readonly field?: string;

  constructor(code: GoalStrategyErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'GoalStrategyError';
    this.code = code;
    this.field = field;
  }
}

export interface GoalContributionStrategy {
  readonly name: GoalStrategyKind;
  readonly description: string;
  decide(
    goal: SubscriptionGoal,
    request: GoalContributionRequest,
    context: GoalStrategyContext
  ): GoalStrategyDecision;
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GoalStrategyError('INVALID_INPUT', `${field} must be a non-empty string`, field);
  }
  return value.trim();
}

function assertPositiveCents(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new GoalStrategyError('INVALID_INPUT', `${field} must be a positive integer`, field);
  }
  return value;
}

function normalizeCurrency(value: unknown): string {
  const currency = (typeof value === 'string' && value.trim() !== '' ? value : 'USD')
    .trim()
    .toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new GoalStrategyError('INVALID_INPUT', 'currency must be a 3-letter code', 'currency');
  }
  return currency;
}

function normalizeDate(value: unknown, field: string): string {
  const raw = assertNonEmpty(value, field);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new GoalStrategyError('INVALID_INPUT', `${field} must be an ISO-8601 date`, field);
  }
  return new Date(ms).toISOString();
}

function assertStrategy(value: unknown): GoalStrategyKind {
  const strategy = (value ?? 'standard') as GoalStrategyKind;
  if (!GOAL_STRATEGY_KINDS.includes(strategy)) {
    throw new GoalStrategyError(
      'UNSUPPORTED_STRATEGY',
      `unsupported goal strategy: ${String(value)}`,
      'strategy'
    );
  }
  return strategy;
}

/** Normalise a create/update definition once, before it reaches any consumer. */
export function normalizeGoalDefinition(input: GoalDefinitionInput): NormalizedGoalDefinition {
  if (!input || typeof input !== 'object') {
    throw new GoalStrategyError('INVALID_GOAL', 'goal is required');
  }
  const strategy = assertStrategy(input.strategy);
  return {
    id: assertNonEmpty(input.id, 'id'),
    userId: assertNonEmpty(input.userId, 'userId'),
    name: assertNonEmpty(input.name, 'name'),
    targetAmountCents: assertPositiveCents(input.targetAmountCents, 'targetAmountCents'),
    currency: normalizeCurrency(input.currency),
    ...(input.deadline === undefined
      ? {}
      : { deadline: normalizeDate(input.deadline, 'deadline') }),
    strategy,
  };
}

function assertGoalShape(
  goal: SubscriptionGoal | null | undefined
): asserts goal is SubscriptionGoal {
  if (!goal || typeof goal !== 'object') {
    throw new GoalStrategyError('INVALID_GOAL', 'goal is required');
  }
  if (!Number.isInteger(goal.targetAmountCents) || goal.targetAmountCents <= 0) {
    throw new GoalStrategyError(
      'INVALID_GOAL',
      'targetAmountCents must be a positive integer',
      'targetAmountCents'
    );
  }
  if (!Number.isInteger(goal.currentAmountCents) || goal.currentAmountCents < 0) {
    throw new GoalStrategyError(
      'INVALID_GOAL',
      'currentAmountCents must be a non-negative integer',
      'currentAmountCents'
    );
  }
  assertStrategy(goal.strategy);
}

/** Validate a goal before a strategy sees it, keeping error codes stable. */
export function assertUsableGoal(
  goal: SubscriptionGoal | null | undefined
): asserts goal is SubscriptionGoal {
  assertGoalShape(goal);
  if (goal.status !== 'active') {
    throw new GoalStrategyError('INVALID_STATE', 'goal is not active', 'status');
  }
}

/** The one progress calculation shared by every surface. */
export function calculateGoalProgress(goal: SubscriptionGoal): SubscriptionGoalProgress {
  assertGoalShape(goal);
  const remainingAmountCents = Math.max(0, goal.targetAmountCents - goal.currentAmountCents);
  const percentComplete = Math.min(
    100,
    Math.round((goal.currentAmountCents / goal.targetAmountCents) * 10000) / 100
  );
  return {
    goalId: goal.id,
    percentComplete,
    remainingAmountCents,
    isComplete: goal.status === 'completed' || remainingAmountCents === 0,
  };
}

function decision(
  goal: SubscriptionGoal,
  strategy: GoalStrategyKind,
  amountCents: number,
  reason: GoalStrategyDecisionReason
): GoalStrategyDecision {
  const currentAmountCents = goal.currentAmountCents + amountCents;
  return {
    strategy,
    creditedAmountCents: amountCents,
    currentAmountCents,
    remainingAmountCents: Math.max(0, goal.targetAmountCents - currentAmountCents),
    status: currentAmountCents >= goal.targetAmountCents ? 'completed' : 'active',
    reason,
  };
}

function assertContribution(request: GoalContributionRequest, field = 'amountCents'): number {
  if (!request || typeof request !== 'object') {
    throw new GoalStrategyError('INVALID_INPUT', 'contribution is required');
  }
  return assertPositiveCents(request.amountCents, field);
}

/** Adds the full contribution; overfunding marks the goal completed. */
const standardStrategy: GoalContributionStrategy = {
  name: 'standard',
  description: 'Credits the full contribution and completes the goal at its target.',
  decide(goal, request) {
    return decision(goal, 'standard', assertContribution(request), 'contribution_applied');
  },
};

/** Only accepts contributions on or before the goal deadline. */
const deadlineStrategy: GoalContributionStrategy = {
  name: 'deadline',
  description: 'Rejects contributions after the goal deadline, otherwise credits in full.',
  decide(goal, request, context) {
    if (!goal.deadline) {
      throw new GoalStrategyError(
        'INVALID_GOAL',
        'deadline is required for the deadline strategy',
        'deadline'
      );
    }
    const occurredAtMs = Date.parse(request.occurredAt ?? context.now);
    if (Number.isNaN(occurredAtMs)) {
      throw new GoalStrategyError(
        'INVALID_INPUT',
        'occurredAt must be an ISO-8601 date',
        'occurredAt'
      );
    }
    const deadlineMs = Date.parse(goal.deadline);
    if (occurredAtMs > deadlineMs) {
      throw new GoalStrategyError('DEADLINE_PASSED', 'goal deadline has passed', 'occurredAt');
    }
    const result = decision(goal, 'deadline', assertContribution(request), 'deadline_reached');
    return result.status === 'completed' ? { ...result, reason: 'goal_completed' } : result;
  },
};

/** Credits at most the remaining amount, so a goal never overfunds. */
const cappedStrategy: GoalContributionStrategy = {
  name: 'capped',
  description: 'Credits only the remaining amount and completes the goal without overfunding.',
  decide(goal, request) {
    const amountCents = assertContribution(request);
    const currentlyRemaining = Math.max(0, goal.targetAmountCents - goal.currentAmountCents);
    const creditedAmountCents = Math.min(amountCents, currentlyRemaining);
    const result =
      creditedAmountCents === amountCents
        ? decision(goal, 'capped', amountCents, 'contribution_applied')
        : decision(goal, 'capped', creditedAmountCents, 'amount_capped');
    return result.status === 'completed' ? { ...result, reason: 'goal_completed' } : result;
  },
};

/** The single dispatch table; add new behaviour here, never in a caller. */
export const GOAL_CONTRIBUTION_STRATEGIES: Readonly<
  Record<GoalStrategyKind, GoalContributionStrategy>
> = Object.freeze({
  standard: standardStrategy,
  deadline: deadlineStrategy,
  capped: cappedStrategy,
});

export function resolveGoalStrategy(goal: SubscriptionGoal): GoalContributionStrategy {
  assertUsableGoal(goal);
  return GOAL_CONTRIBUTION_STRATEGIES[goal.strategy ?? 'standard'];
}

/** Pure dispatch point used by every goal-tracker surface. */
export function dispatchGoalContribution(
  goal: SubscriptionGoal,
  request: GoalContributionRequest,
  context: GoalStrategyContext
): GoalStrategyDecision {
  const strategy = resolveGoalStrategy(goal);
  return strategy.decide(goal, request, context);
}

/**
 * Backwards-compatible helper for subscription callers. Pass a strategy and
 * `occurredAt` to opt into the new dispatch behaviour.
 */
export function applyGoalContribution(
  goal: SubscriptionGoal,
  amountCents: number,
  options: {
    readonly strategy?: GoalStrategyKind;
    readonly occurredAt?: string;
    readonly now?: string;
  } = {}
): SubscriptionGoal {
  const withStrategy: SubscriptionGoal = options.strategy
    ? { ...goal, strategy: options.strategy }
    : goal;
  const now = options.now ?? new Date().toISOString();
  const result = dispatchGoalContribution(
    withStrategy,
    { amountCents, ...(options.occurredAt ? { occurredAt: options.occurredAt } : {}) },
    { now }
  );
  return {
    ...withStrategy,
    currentAmountCents: result.currentAmountCents,
    status: result.status,
  };
}
