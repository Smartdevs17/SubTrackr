/**
 * Goal tracker domain model.
 *
 * Tracks savings/budget goals with contribution events and progress metrics.
 */
export type GoalStatus = 'active' | 'completed' | 'archived';

export interface Goal {
  id: string;
  userId: string;
  name: string;
  targetAmountCents: number;
  currentAmountCents: number;
  currency: string;
  deadline?: string;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateGoalInput {
  id: string;
  userId: string;
  name: string;
  targetAmountCents: number;
  currency?: string;
  deadline?: string;
}

export interface GoalContributionInput {
  goalId: string;
  amountCents: number;
  occurredAt?: string;
  note?: string;
}

export interface GoalProgress {
  goalId: string;
  targetAmountCents: number;
  currentAmountCents: number;
  remainingAmountCents: number;
  percentComplete: number;
  isComplete: boolean;
}

export interface GoalLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GoalMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export class GoalTrackerError extends Error {
  readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'INVALID_STATE';
  constructor(code: GoalTrackerError['code'], message: string) {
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

function assertPositiveCents(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new GoalTrackerError('INVALID_INPUT', `${field} must be a positive integer (cents)`);
  }
  return value;
}

function normalizeCurrency(value: unknown): string {
  const currency = (typeof value === 'string' ? value : 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new GoalTrackerError('INVALID_INPUT', 'currency must be a 3-letter code');
  }
  return currency;
}

function normalizeDate(value: unknown, field: string): string {
  const raw = assertNonEmpty(value, field);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new GoalTrackerError('INVALID_INPUT', `${field} must be an ISO-8601 date`);
  return new Date(ms).toISOString();
}

export class GoalTracker {
  private readonly goals = new Map<string, Goal>();
  private readonly now: () => Date;
  private readonly logger?: GoalLogger;
  private readonly metrics?: GoalMetrics;

  constructor(options: { now?: () => Date; logger?: GoalLogger; metrics?: GoalMetrics } = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  createGoal(input: CreateGoalInput): Goal {
    const id = assertNonEmpty(input.id, 'id');
    if (this.goals.has(id)) throw new GoalTrackerError('INVALID_STATE', `goal ${id} already exists`);
    const now = this.now().toISOString();
    const goal: Goal = {
      id,
      userId: assertNonEmpty(input.userId, 'userId'),
      name: assertNonEmpty(input.name, 'name'),
      targetAmountCents: assertPositiveCents(input.targetAmountCents, 'targetAmountCents'),
      currentAmountCents: 0,
      currency: normalizeCurrency(input.currency),
      deadline: input.deadline ? normalizeDate(input.deadline, 'deadline') : undefined,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.goals.set(goal.id, goal);
    this.metrics?.increment('goal_tracker.created_total', 1, { currency: goal.currency });
    this.logger?.info('goal_tracker.created', { goalId: goal.id, userId: goal.userId });
    return { ...goal };
  }

  contribute(input: GoalContributionInput): Goal {
    const goal = this.goals.get(assertNonEmpty(input.goalId, 'goalId'));
    if (!goal) throw new GoalTrackerError('NOT_FOUND', `goal ${input.goalId} not found`);
    if (goal.status !== 'active') throw new GoalTrackerError('INVALID_STATE', 'goal is not active');
    const amount = assertPositiveCents(input.amountCents, 'amountCents');
    if (input.occurredAt) normalizeDate(input.occurredAt, 'occurredAt');
    goal.currentAmountCents += amount;
    goal.updatedAt = this.now().toISOString();
    if (goal.currentAmountCents >= goal.targetAmountCents) {
      goal.status = 'completed';
      this.metrics?.increment('goal_tracker.completed_total', 1, { currency: goal.currency });
      this.logger?.info('goal_tracker.completed', { goalId: goal.id, userId: goal.userId });
    }
    this.metrics?.increment('goal_tracker.contribution_total', 1, { currency: goal.currency });
    this.logger?.info('goal_tracker.contribution', {
      goalId: goal.id,
      amountCents: amount,
      currentAmountCents: goal.currentAmountCents,
    });
    return { ...goal };
  }

  get(goalId: string): Goal | null {
    const goal = this.goals.get(goalId);
    return goal ? { ...goal } : null;
  }

  listByUser(userId: string): Goal[] {
    assertNonEmpty(userId, 'userId');
    return [...this.goals.values()].filter((g) => g.userId === userId).map((g) => ({ ...g }));
  }

  progress(goalId: string): GoalProgress {
    const goal = this.goals.get(goalId);
    if (!goal) throw new GoalTrackerError('NOT_FOUND', `goal ${goalId} not found`);
    const remainingAmountCents = Math.max(0, goal.targetAmountCents - goal.currentAmountCents);
    const percentComplete = Math.min(100, Math.round((goal.currentAmountCents / goal.targetAmountCents) * 10000) / 100);
    return {
      goalId: goal.id,
      targetAmountCents: goal.targetAmountCents,
      currentAmountCents: goal.currentAmountCents,
      remainingAmountCents,
      percentComplete,
      isComplete: goal.status === 'completed' || goal.currentAmountCents >= goal.targetAmountCents,
    };
  }
}

export function createGoalTracker(options?: ConstructorParameters<typeof GoalTracker>[0]): GoalTracker {
  return new GoalTracker(options);
}
