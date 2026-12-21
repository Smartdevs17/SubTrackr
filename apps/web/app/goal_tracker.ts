/**
 * Web goal-tracker entrypoint (issue #2448).
 *
 * This adapter never imports a store, cache or network client. It receives a
 * `GoalBoundary`, hands it to the one persistence-aware tracker and maps the
 * typed result into an immutable UI state. All validation, idempotency and
 * strategy dispatch stay behind that boundary.
 */
import {
  calculateGoalProgress,
  createGoalPersistenceTracker,
  type GoalBoundary,
  type GoalClock,
  type GoalRecord,
  type GoalResult,
  type GoalTelemetry,
} from '../../../scripts/goal_tracker';

export * from '../../../scripts/goal_tracker';

export type WebGoalTrackerStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface WebGoalTrackerError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface WebGoalTrackerState {
  readonly status: WebGoalTrackerStatus;
  readonly goal: GoalRecord | null;
  readonly goals: readonly GoalRecord[];
  readonly error: WebGoalTrackerError | null;
  readonly commandId: string | null;
  readonly replayed: boolean;
}

export type WebGoalTrackerAction =
  | { readonly type: 'pending'; readonly commandId: string }
  | { readonly type: 'goal'; readonly goal: GoalRecord; readonly commandId: string; readonly replayed: boolean }
  | { readonly type: 'list'; readonly goals: readonly GoalRecord[] }
  | { readonly type: 'failure'; readonly error: WebGoalTrackerError; readonly commandId: string }
  | { readonly type: 'reset' };

export interface WebGoalTrackerView {
  readonly id: string;
  readonly name: string;
  readonly status: GoalRecord['status'];
  readonly strategy: GoalRecord['strategy'];
  readonly currentAmountCents: number;
  readonly targetAmountCents: number;
  readonly percentComplete: number;
  readonly remainingAmountCents: number;
  readonly isComplete: boolean;
  readonly updatedAt: string;
}

export function createInitialWebGoalTrackerState(): WebGoalTrackerState {
  return {
    status: 'idle',
    goal: null,
    goals: [],
    error: null,
    commandId: null,
    replayed: false,
  };
}

export function reduceWebGoalTrackerState(
  state: WebGoalTrackerState,
  action: WebGoalTrackerAction
): WebGoalTrackerState {
  switch (action.type) {
    case 'pending':
      return { ...state, status: 'loading', error: null, commandId: action.commandId, replayed: false };
    case 'goal':
      return {
        ...state,
        status: 'ready',
        goal: action.goal,
        error: null,
        commandId: action.commandId,
        replayed: action.replayed,
      };
    case 'list':
      return { ...state, status: 'ready', goals: action.goals, error: null };
    case 'failure':
      return {
        ...state,
        status: 'error',
        error: action.error,
        commandId: action.commandId,
        replayed: false,
      };
    case 'reset':
      return createInitialWebGoalTrackerState();
    default:
      return state;
  }
}

export function goalTrackerView(goal: GoalRecord): WebGoalTrackerView {
  const progress = calculateGoalProgress(goal);
  return {
    id: goal.id,
    name: goal.name,
    status: goal.status,
    strategy: goal.strategy,
    currentAmountCents: goal.currentAmountCents,
    targetAmountCents: goal.targetAmountCents,
    percentComplete: progress.percentComplete,
    remainingAmountCents: progress.remainingAmountCents,
    isComplete: progress.isComplete,
    updatedAt: goal.updatedAt,
  };
}

export interface WebGoalTrackerOptions {
  readonly clock?: GoalClock;
  readonly telemetry?: GoalTelemetry;
}

export interface WebGoalTracker {
  getState(): WebGoalTrackerState;
  subscribe(listener: (state: WebGoalTrackerState) => void): () => void;
  create(command: {
    readonly commandId: string;
    readonly id: string;
    readonly userId: string;
    readonly name: string;
    readonly targetAmountCents: number;
    readonly currency?: string;
    readonly deadline?: string;
    readonly strategy?: GoalRecord['strategy'];
  }): Promise<GoalResult<GoalRecord>>;
  contribute(command: {
    readonly commandId: string;
    readonly goalId: string;
    readonly amountCents: number;
    readonly occurredAt?: string;
    readonly note?: string;
  }): Promise<GoalResult<GoalRecord>>;
  archive(command: { readonly commandId: string; readonly goalId: string }): Promise<GoalResult<GoalRecord>>;
  listByUser(userId: string): Promise<GoalResult<readonly GoalRecord[]>>;
  progress(goalId: string): Promise<GoalResult<import('../../../scripts/goal_tracker').SubscriptionGoalProgress>>;
}

/**
 * Build a UI-facing tracker from a boundary. The boundary is captured here and
 * is never exposed to the caller, so no component can bypass the seam.
 */
export function createWebGoalTracker(
  boundary: GoalBoundary,
  options: WebGoalTrackerOptions = {}
): WebGoalTracker {
  const tracker = createGoalPersistenceTracker({ boundary, ...options });
  let state = createInitialWebGoalTrackerState();
  const listeners = new Set<(next: WebGoalTrackerState) => void>();

  const update = (next: WebGoalTrackerState): void => {
    state = next;
    for (const listener of listeners) listener(next);
  };

  const run = async (
    commandId: string,
    action: () => Promise<GoalResult<GoalRecord>>
  ): Promise<GoalResult<GoalRecord>> => {
    update(reduceWebGoalTrackerState(state, { type: 'pending', commandId }));
    const result = await action();
    update(
      result.ok
        ? reduceWebGoalTrackerState(state, {
            type: 'goal',
            goal: result.value as GoalRecord,
            commandId,
            replayed: result.replayed,
          })
        : reduceWebGoalTrackerState(state, {
            type: 'failure',
            error: {
              code: result.error?.code ?? 'INTERNAL',
              message: result.error?.message ?? 'goal command failed',
              retryable: result.error?.retryable ?? false,
            },
            commandId,
          })
    );
    return result;
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    create: (command) => run(command.commandId, () => tracker.create(command)),
    contribute: (command) => run(command.commandId, () => tracker.contribute(command)),
    archive: (command) => run(command.commandId, () => tracker.archive(command)),
    async listByUser(userId) {
      const result = await tracker.listByUser(userId);
      if (result.ok) update(reduceWebGoalTrackerState(state, { type: 'list', goals: result.value ?? [] }));
      return result;
    },
    progress: (goalId) => tracker.progress(goalId),
  };
}
