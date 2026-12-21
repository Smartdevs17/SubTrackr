/**
 * Goal tracker with one persistence boundary (issue #2448).
 *
 * All reads and writes go through `GoalBoundary`. The service owns command
 * validation, idempotency, the clock snapshot and observability; neither the
 * CLI nor the web adapter talks to storage directly. Contribution decisions
 * are delegated to the shared strategy catalogue in
 * `packages/subscriptions/goal_tracker.ts`.
 */
import {
  GOAL_TRACKER_SCHEMA_VERSION,
  GoalStrategyError,
  calculateGoalProgress,
  dispatchGoalContribution,
  normalizeGoalDefinition,
  type GoalContributionRequest,
  type GoalDefinitionInput,
  type GoalStrategyDecision,
  type SubscriptionGoal,
  type SubscriptionGoalProgress,
} from '../../packages/subscriptions/goal_tracker';

export const GOAL_PERSISTENCE_SCHEMA_VERSION = 1 as const;

export type GoalPersistenceSchemaVersion = typeof GOAL_PERSISTENCE_SCHEMA_VERSION;

export interface GoalRecord extends SubscriptionGoal {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly schemaVersion: GoalPersistenceSchemaVersion;
}

export interface GoalCommandReceipt {
  readonly commandId: string;
  readonly goalId: string;
  readonly type: GoalCommandType;
  readonly result: GoalRecord;
  readonly completedAt: string;
  readonly schemaVersion: GoalPersistenceSchemaVersion;
}

export type GoalCommandType = 'create' | 'contribute' | 'archive';

/** The single storage seam: every goal and receipt access lands here. */
export interface GoalBoundary {
  readGoal(goalId: string): Promise<GoalRecord | null>;
  readGoalsByUser(userId: string): Promise<readonly GoalRecord[]>;
  writeGoal(goal: GoalRecord, expectedUpdatedAt?: string): Promise<void>;
  readReceipt(commandId: string): Promise<GoalCommandReceipt | undefined>;
  writeReceipt(receipt: GoalCommandReceipt): Promise<void>;
}

export class GoalBoundaryError extends Error {
  readonly code: 'CONFLICT' | 'IO';
  constructor(code: GoalBoundaryError['code'], message: string) {
    super(message);
    this.name = 'GoalBoundaryError';
    this.code = code;
  }
}

export type GoalPersistenceErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNSUPPORTED_STRATEGY'
  | 'STORE_LOAD_FAILED'
  | 'STORE_SAVE_FAILED'
  | 'INTERNAL';

export class GoalPersistenceError extends Error {
  readonly code: GoalPersistenceErrorCode;
  readonly retryable: boolean;

  constructor(code: GoalPersistenceErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'GoalPersistenceError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface GoalResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly error?: GoalPersistenceError;
  readonly at: string;
  readonly replayed: boolean;
  readonly commandId?: string;
}

export interface GoalClock {
  now(): Date;
  toISOString(): string;
}

/**
 * Build the one clock used by commands, receipts and telemetry. Callers that
 * already own a clock can pass its `now()` function instead.
 */
export function createGoalClock(
  source: () => Date | string | number = () => new Date()
): GoalClock {
  const now = (): Date => {
    const value = source();
    const date =
      value instanceof Date
        ? new Date(value.getTime())
        : new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) {
      throw new GoalPersistenceError('INVALID_INPUT', 'goal clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({ now, toISOString: () => now().toISOString() });
}

export interface GoalCreateCommand extends GoalDefinitionInput {
  readonly commandId: string;
}

export interface GoalContributeCommand extends GoalContributionRequest {
  readonly commandId: string;
  readonly goalId: string;
}

export interface GoalArchiveCommand {
  readonly commandId: string;
  readonly goalId: string;
  readonly reason?: string;
}

export type GoalMutationCommand = GoalCreateCommand | GoalContributeCommand | GoalArchiveCommand;

export interface GoalLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'goal_tracker.command.received'
    | 'goal_tracker.command.completed'
    | 'goal_tracker.command.rejected'
    | 'goal_tracker.boundary.failed';
  readonly commandId?: string;
  readonly goalId?: string;
  readonly details?: Record<string, unknown>;
}

export interface GoalMetricEntry {
  readonly name:
    'goal_tracker.commands' | 'goal_tracker.replays' | 'goal_tracker.boundary.failures';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface GoalTraceEntry {
  readonly event: 'goal_tracker.command.completed' | 'goal_tracker.command.rejected';
  readonly commandId: string;
  readonly goalId?: string;
  readonly at: string;
  readonly replayed: boolean;
}

export interface GoalTelemetry {
  log?(entry: GoalLogEntry): void;
  metric?(entry: GoalMetricEntry): void;
  trace?(entry: GoalTraceEntry): void;
}

export interface GoalTrackerServiceOptions {
  readonly boundary: GoalBoundary;
  readonly clock?: GoalClock;
  readonly telemetry?: GoalTelemetry;
}

function ok<T>(value: T, at: string, replayed: boolean, commandId?: string): GoalResult<T> {
  return { ok: true, value, at, replayed, ...(commandId ? { commandId } : {}) };
}

function failure<T>(error: GoalPersistenceError, at: string, commandId?: string): GoalResult<T> {
  return { ok: false, error, at, replayed: false, ...(commandId ? { commandId } : {}) };
}

function fail(
  code: GoalPersistenceErrorCode,
  message: string,
  retryable = false
): GoalPersistenceError {
  return new GoalPersistenceError(code, message, retryable);
}

function mapError(
  error: unknown,
  operation: string,
  phase: 'read' | 'write' = 'write'
): GoalPersistenceError {
  if (error instanceof GoalPersistenceError) return error;
  if (error instanceof GoalStrategyError) {
    switch (error.code) {
      case 'UNSUPPORTED_STRATEGY':
        return fail('UNSUPPORTED_STRATEGY', error.message);
      case 'INVALID_STATE':
      case 'DEADLINE_PASSED':
        return fail('INVALID_INPUT', error.message);
      default:
        return fail('INVALID_INPUT', error.message);
    }
  }
  if (error instanceof GoalBoundaryError) {
    if (error.code === 'CONFLICT') return fail('CONFLICT', `${operation} failed: ${error.message}`);
    const code = phase === 'read' ? 'STORE_LOAD_FAILED' : 'STORE_SAVE_FAILED';
    return fail(code, `${operation} failed: ${error.message}`, true);
  }
  const code = phase === 'read' ? 'STORE_LOAD_FAILED' : 'INTERNAL';
  return fail(code, `${operation} failed: ${String(error)}`, true);
}

function commandType(command: GoalMutationCommand): GoalCommandType {
  if ('targetAmountCents' in command) return 'create';
  if ('amountCents' in command) return 'contribute';
  return 'archive';
}

function copyGoal(goal: GoalRecord): GoalRecord {
  return { ...goal };
}

function copyReceipt(receipt: GoalCommandReceipt): GoalCommandReceipt {
  return { ...receipt, result: copyGoal(receipt.result) };
}

/**
 * Reference boundary for tests, the CLI smoke check and local development.
 * Production callers inject their own adapter implementing `GoalBoundary`.
 */
export function createInMemoryGoalBoundary(): GoalBoundary & {
  failNextWriteWith(error: Error): void;
  snapshot(): { goals: readonly GoalRecord[]; receipts: readonly GoalCommandReceipt[] };
} {
  const goals = new Map<string, GoalRecord>();
  const receipts = new Map<string, GoalCommandReceipt>();
  let nextWriteError: Error | undefined;

  const takeWriteError = (): void => {
    if (!nextWriteError) return;
    const error = nextWriteError;
    nextWriteError = undefined;
    throw error;
  };

  return {
    async readGoal(goalId) {
      const goal = goals.get(goalId);
      return goal ? copyGoal(goal) : null;
    },
    async readGoalsByUser(userId) {
      return [...goals.values()].filter((goal) => goal.userId === userId).map(copyGoal);
    },
    async writeGoal(goal, expectedUpdatedAt) {
      takeWriteError();
      if (goal.schemaVersion !== GOAL_PERSISTENCE_SCHEMA_VERSION) {
        throw new GoalBoundaryError('IO', 'unsupported goal schema version');
      }
      const existing = goals.get(goal.id);
      if (expectedUpdatedAt !== undefined && existing?.updatedAt !== expectedUpdatedAt) {
        throw new GoalBoundaryError('CONFLICT', `goal ${goal.id} changed concurrently`);
      }
      goals.set(goal.id, copyGoal(goal));
    },
    async readReceipt(commandId) {
      const receipt = receipts.get(commandId);
      return receipt ? copyReceipt(receipt) : undefined;
    },
    async writeReceipt(receipt) {
      takeWriteError();
      const existing = receipts.get(receipt.commandId);
      if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) {
        throw new GoalBoundaryError('CONFLICT', `command ${receipt.commandId} already used`);
      }
      receipts.set(receipt.commandId, copyReceipt(receipt));
    },
    failNextWriteWith(error: Error) {
      nextWriteError = error;
    },
    snapshot() {
      return {
        goals: [...goals.values()].map(copyGoal),
        receipts: [...receipts.values()].map(copyReceipt),
      };
    },
  };
}

/** The only goal-tracker service: the CLI and web adapter are thin views. */
export class GoalPersistenceTracker {
  private readonly boundary: GoalBoundary;
  private readonly clock: GoalClock;
  private readonly telemetry?: GoalTelemetry;

  constructor(options: GoalTrackerServiceOptions) {
    this.boundary = options.boundary;
    this.clock = options.clock ?? createGoalClock();
    this.telemetry = options.telemetry;
  }

  async create(command: GoalCreateCommand): Promise<GoalResult<GoalRecord>> {
    return this.transact(command, async (at) => {
      const definition = normalizeGoalDefinition(command);
      const existing = await this.boundary.readGoal(definition.id);
      if (existing) throw fail('CONFLICT', `goal ${definition.id} already exists`);
      const record: GoalRecord = {
        ...definition,
        currentAmountCents: 0,
        status: 'active',
        createdAt: at,
        updatedAt: at,
        schemaVersion: GOAL_PERSISTENCE_SCHEMA_VERSION,
      };
      await this.boundary.writeGoal(record);
      return record;
    });
  }

  async contribute(command: GoalContributeCommand): Promise<GoalResult<GoalRecord>> {
    return this.transact(command, async (at) => {
      const goal = await this.requireGoal(command.goalId);
      const request: GoalContributionRequest = {
        amountCents: command.amountCents,
        ...(command.occurredAt ? { occurredAt: command.occurredAt } : {}),
        ...(command.note ? { note: command.note } : {}),
      };
      const decision: GoalStrategyDecision = dispatchGoalContribution(goal, request, {
        now: command.occurredAt ?? at,
      });
      const record: GoalRecord = {
        ...goal,
        currentAmountCents: decision.currentAmountCents,
        status: decision.status,
        updatedAt: at,
      };
      await this.boundary.writeGoal(record, goal.updatedAt);
      return record;
    });
  }

  async archive(command: GoalArchiveCommand): Promise<GoalResult<GoalRecord>> {
    return this.transact(command, async (at) => {
      const goal = await this.requireGoal(command.goalId);
      const record: GoalRecord = { ...goal, status: 'archived', updatedAt: at };
      await this.boundary.writeGoal(record, goal.updatedAt);
      return record;
    });
  }

  async get(goalId: string): Promise<GoalResult<GoalRecord | null>> {
    const at = this.clock.toISOString();
    try {
      const goal = await this.boundary.readGoal(goalId);
      return ok(goal ? copyGoal(goal) : null, at, false);
    } catch (error) {
      const mapped = mapError(error, 'read goal', 'read');
      this.telemetry?.log?.({
        level: 'error',
        event: 'goal_tracker.boundary.failed',
        goalId,
        details: { code: mapped.code },
      });
      this.telemetry?.metric?.({
        name: 'goal_tracker.boundary.failures',
        value: 1,
        tags: { operation: 'read' },
      });
      return failure(mapped, at);
    }
  }

  async listByUser(userId: string): Promise<GoalResult<readonly GoalRecord[]>> {
    const at = this.clock.toISOString();
    try {
      const goals = await this.boundary.readGoalsByUser(userId);
      return ok(goals.map(copyGoal), at, false);
    } catch (error) {
      const mapped = mapError(error, 'list goals', 'read');
      this.telemetry?.log?.({
        level: 'error',
        event: 'goal_tracker.boundary.failed',
        details: { code: mapped.code, userId },
      });
      this.telemetry?.metric?.({
        name: 'goal_tracker.boundary.failures',
        value: 1,
        tags: { operation: 'list' },
      });
      return failure(mapped, at);
    }
  }

  async progress(goalId: string): Promise<GoalResult<SubscriptionGoalProgress>> {
    const result = await this.get(goalId);
    if (!result.ok || !result.value) {
      if (!result.ok) return failure(result.error as GoalPersistenceError, result.at);
      return failure(fail('NOT_FOUND', `goal ${goalId} not found`), result.at);
    }
    return ok(calculateGoalProgress(result.value), result.at, false);
  }

  private async requireGoal(goalId: string): Promise<GoalRecord> {
    const goal = await this.boundary.readGoal(goalId);
    if (!goal) throw fail('NOT_FOUND', `goal ${goalId} not found`);
    return goal;
  }

  private async transact(
    command: GoalMutationCommand,
    operation: (at: string) => Promise<GoalRecord>
  ): Promise<GoalResult<GoalRecord>> {
    const at = this.clock.toISOString();
    const commandId = command.commandId;
    const type = commandType(command);
    this.telemetry?.log?.({
      level: 'info',
      event: 'goal_tracker.command.received',
      commandId,
      ...('goalId' in command ? { goalId: command.goalId } : {}),
      details: { type },
    });

    try {
      const receipt = await this.boundary.readReceipt(commandId);
      if (receipt) {
        this.telemetry?.metric?.({
          name: 'goal_tracker.replays',
          value: 1,
          tags: { type: receipt.type },
        });
        this.telemetry?.trace?.({
          event: 'goal_tracker.command.completed',
          commandId,
          goalId: receipt.goalId,
          at,
          replayed: true,
        });
        return ok(copyGoal(receipt.result), at, true, commandId);
      }

      const value = await operation(at);
      await this.boundary.writeReceipt({
        commandId,
        goalId: value.id,
        type,
        result: value,
        completedAt: at,
        schemaVersion: GOAL_PERSISTENCE_SCHEMA_VERSION,
      });
      this.telemetry?.metric?.({
        name: 'goal_tracker.commands',
        value: 1,
        tags: { type, status: 'completed' },
      });
      this.telemetry?.trace?.({
        event: 'goal_tracker.command.completed',
        commandId,
        goalId: value.id,
        at,
        replayed: false,
      });
      return ok(value, at, false, commandId);
    } catch (error) {
      const mapped = mapError(error, type);
      this.telemetry?.log?.({
        level: 'error',
        event: mapped.retryable ? 'goal_tracker.boundary.failed' : 'goal_tracker.command.rejected',
        commandId,
        ...('goalId' in command ? { goalId: command.goalId } : {}),
        details: { code: mapped.code, type },
      });
      this.telemetry?.metric?.({
        name: mapped.retryable ? 'goal_tracker.boundary.failures' : 'goal_tracker.commands',
        value: 1,
        tags: { type, status: 'rejected' },
      });
      this.telemetry?.trace?.({
        event: 'goal_tracker.command.rejected',
        commandId,
        ...('goalId' in command ? { goalId: command.goalId } : {}),
        at,
        replayed: false,
      });
      return failure(mapped, at, commandId);
    }
  }
}

export function createGoalPersistenceTracker(
  options: GoalTrackerServiceOptions
): GoalPersistenceTracker {
  return new GoalPersistenceTracker(options);
}

// Re-export the shared contract so consumers have one import surface.
export { GOAL_TRACKER_SCHEMA_VERSION, calculateGoalProgress };
export type { SubscriptionGoalProgress };
