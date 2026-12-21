/**
 * Trial window lifecycle handler (issue #2439).
 *
 * One explicit transition table governs every trial state change. Guards are
 * pure and ordered: shape → existence → allowed transition → time window.
 * The worker handler and the mobile feature share this exact implementation,
 * so a transition accepted in one surface is accepted in the other.
 *
 * No I/O is performed here; callers inject a store, clock and telemetry sinks.
 */

export const DAY_MS = 86_400_000;
export const MIN_TRIAL_DAYS = 1;
export const MAX_TRIAL_DAYS = 90;

export type TrialStatus = 'trialing' | 'active' | 'converted' | 'expired' | 'cancelled';

export type TrialAction = 'START' | 'CONVERT' | 'EXPIRE' | 'CANCEL';

export type TrialDenialCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'DUPLICATE_START'
  | 'INVALID_TRANSITION'
  | 'WINDOW_NOT_STARTED'
  | 'WINDOW_ENDED'
  | 'WINDOW_RUNNING';

export interface TrialWindowRecord {
  id: string;
  subscriptionId: string;
  userId: string;
  planId: string;
  status: TrialStatus;
  durationDays: number;
  startedAt: number;
  endsAt: number;
  convertedAt?: number;
  cancelledAt?: number;
}

export interface TrialWindowCommand {
  type: TrialAction;
  subscriptionId: string;
  /** Epoch milliseconds. Required for every command to avoid ambient clocks. */
  at: number;
  userId?: string;
  planId?: string;
  durationDays?: number;
}

export interface TrialWindowStore {
  getBySubscription(subscriptionId: string): TrialWindowRecord | undefined;
  save(record: TrialWindowRecord): void;
}

export interface TrialWindowLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface TrialWindowMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface TrialWindowEvent {
  type: 'transition' | 'rejected';
  subscriptionId: string;
  action: TrialAction;
  from: TrialStatus | 'none';
  to?: TrialStatus;
  code?: TrialDenialCode;
  at: number;
}

export interface TransitionContext {
  /** Used for generated ids. Injected so tests are deterministic. */
  id?: () => string;
  logger?: TrialWindowLogger;
  metrics?: TrialWindowMetrics;
  onEvent?: (event: TrialWindowEvent) => void;
}

export type TrialWindowResult =
  | { ok: true; record: TrialWindowRecord; from: TrialStatus | 'none' }
  | { ok: false; code: TrialDenialCode; message: string; from: TrialStatus | 'none' };

/** The single, reviewable transition table. Terminal states have no exits. */
export const TRIAL_WINDOW_TRANSITIONS: Readonly<
  Record<TrialStatus, Partial<Record<TrialAction, TrialStatus>>>
> = Object.freeze({
  trialing: Object.freeze({ CONVERT: 'active', EXPIRE: 'expired', CANCEL: 'cancelled' }),
  active: Object.freeze({}),
  converted: Object.freeze({}),
  expired: Object.freeze({}),
  cancelled: Object.freeze({}),
});

export const TRIAL_DENIAL_MESSAGES: Readonly<Record<TrialDenialCode, string>> = Object.freeze({
  INVALID_INPUT: 'The trial request is invalid.',
  NOT_FOUND: 'No trial exists for this subscription.',
  DUPLICATE_START: 'This subscription already has a trial.',
  INVALID_TRANSITION: 'That trial state change is not allowed.',
  WINDOW_NOT_STARTED: 'The trial has not started yet.',
  WINDOW_ENDED: 'The trial window has already ended.',
  WINDOW_RUNNING: 'The trial window is still running.',
});

const ACTION_BY_TYPE: Readonly<Record<TrialAction, boolean>> = Object.freeze({
  START: true,
  CONVERT: true,
  EXPIRE: true,
  CANCEL: true,
});

function deny(code: TrialDenialCode, from: TrialStatus | 'none'): TrialWindowResult {
  return { ok: false, code, message: TRIAL_DENIAL_MESSAGES[code], from };
}

function nonEmpty(value: unknown, field: string): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function validAt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Evaluate a command against an existing record. Pure: the caller decides
 * whether to persist the returned record.
 */
export function evaluateTrialWindowTransition(
  record: TrialWindowRecord | undefined,
  command: TrialWindowCommand,
  context: TransitionContext = {}
): TrialWindowResult {
  const from: TrialStatus | 'none' = record?.status ?? 'none';

  if (!record || typeof record !== 'object') {
    return deny('NOT_FOUND', from);
  }
  const subscriptionId = nonEmpty(command?.subscriptionId, 'subscriptionId');
  if (!subscriptionId || subscriptionId !== record.subscriptionId) {
    return deny('INVALID_INPUT', from);
  }
  if (!command || !validAt(command.at) || !ACTION_BY_TYPE[command.type]) {
    return deny('INVALID_INPUT', from);
  }

  if (command.type === 'START') {
    return deny('DUPLICATE_START', from);
  }

  const next = TRIAL_WINDOW_TRANSITIONS[record.status]?.[command.type];
  if (!next) {
    return deny('INVALID_TRANSITION', from);
  }

  if (command.type === 'CONVERT' || command.type === 'EXPIRE') {
    if (command.at < record.startedAt) {
      return deny('WINDOW_NOT_STARTED', from);
    }
    if (command.at >= record.endsAt) {
      return deny('WINDOW_ENDED', from);
    }
  }
  if (command.type === 'EXPIRE' && command.at < record.endsAt) {
    return deny('WINDOW_RUNNING', from);
  }

  const updated: TrialWindowRecord = { ...record, status: next };
  if (command.type === 'CONVERT') updated.convertedAt = command.at;
  if (command.type === 'CANCEL') updated.cancelledAt = command.at;
  return { ok: true, record: updated, from };
}

/** Start a new trial. Kept separate so the START guard is explicit. */
export function createTrialWindow(
  command: TrialWindowCommand,
  context: TransitionContext = {}
): TrialWindowResult {
  const from: TrialStatus | 'none' = 'none';
  const subscriptionId = nonEmpty(command?.subscriptionId, 'subscriptionId');
  const userId = nonEmpty(command?.userId, 'userId');
  const planId = nonEmpty(command?.planId, 'planId');
  if (!subscriptionId || !userId || !planId || !validAt(command?.at)) {
    return deny('INVALID_INPUT', from);
  }
  const durationDays = command.durationDays ?? 14;
  if (
    typeof durationDays !== 'number' ||
    !Number.isInteger(durationDays) ||
    durationDays < MIN_TRIAL_DAYS ||
    durationDays > MAX_TRIAL_DAYS
  ) {
    return deny('INVALID_INPUT', from);
  }
  const startedAt = command.at;
  const record: TrialWindowRecord = {
    id: context.id?.() ?? `trial_${subscriptionId}_${startedAt}`,
    subscriptionId,
    userId,
    planId,
    status: 'trialing',
    durationDays,
    startedAt,
    endsAt: startedAt + durationDays * DAY_MS,
  };
  return { ok: true, record, from };
}

export interface TrialWindowController {
  get(subscriptionId: string): TrialWindowRecord | undefined;
  dispatch(command: TrialWindowCommand): TrialWindowResult;
  transitions(): Readonly<Record<TrialStatus, Partial<Record<TrialAction, TrialStatus>>>>;
}

export class InMemoryTrialWindowStore implements TrialWindowStore {
  private readonly records = new Map<string, TrialWindowRecord>();

  getBySubscription(subscriptionId: string): TrialWindowRecord | undefined {
    return this.records.get(subscriptionId);
  }

  save(record: TrialWindowRecord): void {
    this.records.set(record.subscriptionId, record);
  }

  get size(): number {
    return this.records.size;
  }
}

/**
 * Build the worker handler. Every accepted or rejected transition is logged,
 * counted and emitted once through the injected sinks.
 */
export function createTrialWindowHandler(
  store: TrialWindowStore = new InMemoryTrialWindowStore(),
  context: TransitionContext = {}
): TrialWindowController {
  const emit = (
    type: TrialWindowEvent['type'],
    command: TrialWindowCommand,
    from: TrialStatus | 'none',
    result: TrialWindowResult
  ): void => {
    const event: TrialWindowEvent = {
      type,
      subscriptionId: command.subscriptionId,
      action: command.type,
      from,
      at: command.at,
      ...(result.ok ? { to: result.record.status } : { code: result.code }),
    };
    context.metrics?.increment(
      result.ok ? 'trial_window.transition_total' : 'trial_window.rejected_total',
      1,
      result.ok ? { to: result.record.status } : { code: result.code }
    );
    if (result.ok) {
      context.logger?.info('trial_window.transition', { ...event });
    } else {
      context.logger?.warn('trial_window.rejected', { ...event });
    }
    context.onEvent?.(event);
  };

  return {
    get(subscriptionId: string): TrialWindowRecord | undefined {
      return store.getBySubscription(subscriptionId);
    },
    dispatch(command: TrialWindowCommand): TrialWindowResult {
      const existing = store.getBySubscription(command?.subscriptionId);
      const result =
        command?.type === 'START' && !existing
          ? createTrialWindow(command, context)
          : evaluateTrialWindowTransition(existing, command, context);
      emit(result.ok ? 'transition' : 'rejected', command, result.from, result);
      if (result.ok) store.save(result.record);
      return result;
    },
    transitions(): Readonly<Record<TrialStatus, Partial<Record<TrialAction, TrialStatus>>>> {
      return TRIAL_WINDOW_TRANSITIONS;
    },
  };
}
