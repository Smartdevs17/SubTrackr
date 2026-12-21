/**
 * Goal tracker domain model (issue #2440).
 *
 * The service owns goal lifecycle, timestamps, persistence-in-memory and
 * observability. Every contribution decision is delegated to the single
 * strategy catalogue in `packages/subscriptions/goal_tracker.ts`, so no
 * contribution or progress rule is duplicated here.
 */
import {
  GoalStrategyError,
  calculateGoalProgress,
  dispatchGoalContribution,
  normalizeGoalDefinition,
  type GoalContributionRequest,
  type GoalDefinitionInput,
  type GoalStrategyDecision,
  type NormalizedGoalDefinition,
  type GoalStrategyKind,
  type SubscriptionGoal,
  type SubscriptionGoalProgress,
  type SubscriptionGoalStatus,
} from '../../../packages/subscriptions/goal_tracker';

export type GoalStatus = SubscriptionGoalStatus;

export interface Goal extends SubscriptionGoal {
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateGoalInput extends GoalDefinitionInput {}

export interface GoalContributionInput extends GoalContributionRequest {
  readonly goalId: string;
}

export type GoalProgress = SubscriptionGoalProgress;

export interface GoalLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GoalMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface GoalTrace {
  readonly event: 'goal_tracker.strategy.dispatched' | 'goal_tracker.contribution.rejected';
  readonly goalId: string;
  readonly strategy: GoalStrategyKind;
  readonly at: string;
  readonly reason?: string;
}

export interface GoalObservability {
  logger?: GoalLogger;
  metrics?: GoalMetrics;
  trace?: (entry: GoalTrace) => void;
}

export type GoalTrackerErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'UNSUPPORTED_STRATEGY';

export class GoalTrackerError extends Error {
  readonly code: GoalTrackerErrorCode;
  constructor(code: GoalTrackerErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'GoalTrackerError';
  }
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GoalTrackerError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function mapStrategyError(error: GoalStrategyError): GoalTrackerError {
  switch (error.code) {
    case 'UNSUPPORTED_STRATEGY':
      return new GoalTrackerError('UNSUPPORTED_STRATEGY', error.message);
    case 'INVALID_STATE':
    case 'DEADLINE_PASSED':
      return new GoalTrackerError('INVALID_STATE', error.message);
    default:
      return new GoalTrackerError('INVALID_INPUT', error.message);
  }
}

export class GoalTracker {
  private readonly goals = new Map<string, Goal>();
  private readonly now: () => Date;
  private readonly logger?: GoalLogger;
  private readonly metrics?: GoalMetrics;
  private readonly trace?: (entry: GoalTrace) => void;

  constructor(options: {
    now?: () => Date;
    logger?: GoalLogger;
    metrics?: GoalMetrics;
    trace?: (entry: GoalTrace) => void;
  } = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.trace = options.trace;
  }

  createGoal(input: CreateGoalInput): Goal {
    let definition: NormalizedGoalDefinition;
    try {
      definition = normalizeGoalDefinition(input);
    } catch (error) {
      if (error instanceof GoalStrategyError) throw mapStrategyError(error);
      throw error;
    }
    if (this.goals.has(definition.id)) {
      throw new GoalTrackerError('INVALID_STATE', `goal ${definition.id} already exists`);
    }
    const now = this.now().toISOString();
    const goal: Goal = {
      ...definition,
      currentAmountCents: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.goals.set(goal.id, goal);
    this.metrics?.increment('goal_tracker.created_total', 1, {
      currency: goal.currency,
      strategy: goal.strategy ?? 'standard',
    });
    this.logger?.info('goal_tracker.created', {
      goalId: goal.id,
      userId: goal.userId,
      strategy: goal.strategy ?? 'standard',
    });
    return { ...goal };
  }

  contribute(input: GoalContributionInput): Goal {
    const goalId = assertNonEmpty(input.goalId, 'goalId');
    const goal = this.goals.get(goalId);
    if (!goal) throw new GoalTrackerError('NOT_FOUND', `goal ${goalId} not found`);

    const now = this.now().toISOString();
    const context = { now: input.occurredAt ?? now };
    let decision: GoalStrategyDecision;
    try {
      decision = dispatchGoalContribution(goal, input, context);
    } catch (error) {
      if (error instanceof GoalStrategyError) {
        const mapped = mapStrategyError(error);
        this.trace?.({
          event: 'goal_tracker.contribution.rejected',
          goalId,
          strategy: goal.strategy ?? 'standard',
          at: now,
          reason: error.code,
        });
        this.logger?.warn('goal_tracker.contribution.rejected', {
          goalId,
          strategy: goal.strategy ?? 'standard',
          code: mapped.code,
        });
        throw mapped;
      }
      throw error;
    }

    const wasCompleted = goal.status === 'completed';
    goal.currentAmountCents = decision.currentAmountCents;
    goal.status = decision.status;
    goal.updatedAt = now;

    const strategy = decision.strategy;
    this.metrics?.increment('goal_tracker.dispatch_total', 1, {
      strategy,
      reason: decision.reason,
    });
    this.trace?.({
      event: 'goal_tracker.strategy.dispatched',
      goalId,
      strategy,
      at: now,
      reason: decision.reason,
    });
    this.metrics?.increment('goal_tracker.contribution_total', 1, {
      currency: goal.currency,
      strategy,
    });
    this.logger?.info('goal_tracker.contribution', {
      goalId,
      amountCents: decision.creditedAmountCents,
      currentAmountCents: goal.currentAmountCents,
      strategy,
    });

    if (goal.status === 'completed' && !wasCompleted) {
      this.metrics?.increment('goal_tracker.completed_total', 1, { currency: goal.currency });
      this.logger?.info('goal_tracker.completed', { goalId, userId: goal.userId, strategy });
    }
    return { ...goal };
  }

  get(goalId: string): Goal | null {
    const goal = this.goals.get(goalId);
    return goal ? { ...goal } : null;
  }

  listByUser(userId: string): Goal[] {
    assertNonEmpty(userId, 'userId');
    return [...this.goals.values()]
      .filter((goal) => goal.userId === userId)
      .map((goal) => ({ ...goal }));
  }

  progress(goalId: string): GoalProgress {
    const goal = this.goals.get(goalId);
    if (!goal) throw new GoalTrackerError('NOT_FOUND', `goal ${goalId} not found`);
    return calculateGoalProgress(goal);
  }
}

export function createGoalTracker(
  options?: ConstructorParameters<typeof GoalTracker>[0]
): GoalTracker {
  return new GoalTracker(options);
}

// One public surface for the strategy catalogue; callers never import a
// second copy of the dispatch rules.
export * from '../../../packages/subscriptions/goal_tracker';
