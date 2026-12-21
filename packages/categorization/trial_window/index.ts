/**
 * Trial-window categorisation applied to a subscription lifecycle.
 *
 * This module owns the vocabulary (states, transitions, reasons) and the
 * trait-based adapter contract. Platform-specific sources (Stripe, the mobile
 * client, the backend trial service) implement `TrialWindowSource`, and the
 * canonical `TrialWindowStateMachine` is the only place that decides which
 * transitions are legal.
 */

export const TRIAL_WINDOW_SCHEMA_VERSION = 1 as const;

export type TrialWindowSchemaVersion = typeof TRIAL_WINDOW_SCHEMA_VERSION;

export type TrialWindowState =
  | 'none'
  | 'eligible'
  | 'active'
  | 'grace'
  | 'converted'
  | 'expired'
  | 'cancelled';

export type TrialWindowEvent =
  | 'ELIGIBILITY_FOUND'
  | 'ACTIVATED'
  | 'RENEWAL_FAILED'
  | 'RECOVERED'
  | 'CONVERTED'
  | 'EXPIRED'
  | 'CANCELLED';

export type TrialWindowReason =
  | 'no_trial_configured'
  | 'outside_eligibility'
  | 'activated'
  | 'payment_failed'
  | 'payment_recovered'
  | 'converted_to_paid'
  | 'trial_expired'
  | 'user_cancelled';

export interface TrialWindowRecord {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly state: TrialWindowState;
  /** ISO timestamp of the active trial end, when in `active`/`grace`. */
  readonly endsAt?: string;
  /** ISO timestamp of the most recent state change. */
  readonly updatedAt: string;
  readonly reason: TrialWindowReason;
  readonly schemaVersion: TrialWindowSchemaVersion;
}

export interface TrialWindowInput {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly event: TrialWindowEvent;
  readonly occurredAt: string;
  /** Optional trial end supplied by the source (ISO timestamp). */
  readonly endsAt?: string;
  readonly source?: string;
}

export interface TrialWindowTransition {
  readonly from: TrialWindowState;
  readonly event: TrialWindowEvent;
  readonly to: TrialWindowState;
  readonly reason: TrialWindowReason;
}

export const TRIAL_WINDOW_TRANSITIONS: readonly TrialWindowTransition[] = [
  { from: 'none', event: 'ELIGIBILITY_FOUND', to: 'eligible', reason: 'activated' },
  { from: 'eligible', event: 'ACTIVATED', to: 'active', reason: 'activated' },
  { from: 'active', event: 'RENEWAL_FAILED', to: 'grace', reason: 'payment_failed' },
  { from: 'grace', event: 'RECOVERED', to: 'active', reason: 'payment_recovered' },
  { from: 'active', event: 'CONVERTED', to: 'converted', reason: 'converted_to_paid' },
  { from: 'grace', event: 'CONVERTED', to: 'converted', reason: 'converted_to_paid' },
  { from: 'active', event: 'EXPIRED', to: 'expired', reason: 'trial_expired' },
  { from: 'grace', event: 'EXPIRED', to: 'expired', reason: 'trial_expired' },
  { from: 'eligible', event: 'CANCELLED', to: 'cancelled', reason: 'user_cancelled' },
  { from: 'active', event: 'CANCELLED', to: 'cancelled', reason: 'user_cancelled' },
  { from: 'grace', event: 'CANCELLED', to: 'cancelled', reason: 'user_cancelled' },
] as const;

export interface TrialWindowObservability {
  log?(entry: TrialWindowLogEntry): void;
  metric?(entry: TrialWindowMetric): void;
  trace?(entry: TrialWindowTrace): void;
}

export interface TrialWindowLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'trial_window.event.received'
    | 'trial_window.transition.applied'
    | 'trial_window.transition.rejected'
    | 'trial_window.source.failed';
  readonly subscriptionId: string;
  readonly details?: Record<string, unknown>;
}

export interface TrialWindowMetric {
  readonly name:
    | 'trial_window.events'
    | 'trial_window.transitions'
    | 'trial_window.rejections';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface TrialWindowTrace {
  readonly operation: 'trial_window.derive' | 'trial_window.commit';
  readonly subscriptionId: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

/**
 * Trait implemented by every trial-window source. `load` returns the current
 * canonical record (or `undefined` when the source has none) and `commit`
 * persists an accepted transition. No source may implement transition logic.
 */
export interface TrialWindowSource {
  readonly name: string;
  load(subscriptionId: string): Promise<TrialWindowRecord | undefined>;
  commit(record: TrialWindowRecord): Promise<TrialWindowRecord>;
}

export class TrialWindowError extends Error {
  readonly code:
    | 'INVALID_INPUT'
    | 'INVALID_RECORD'
    | 'ILLEGAL_TRANSITION'
    | 'SOURCE_FAILED'
    | 'UNSUPPORTED_SCHEMA';
  readonly retryable: boolean;

  constructor(
    message: string,
    code:
      | 'INVALID_INPUT'
      | 'INVALID_RECORD'
      | 'ILLEGAL_TRANSITION'
      | 'SOURCE_FAILED'
      | 'UNSUPPORTED_SCHEMA',
    retryable: boolean = false,
  ) {
    super(message);
    this.name = 'TrialWindowError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function findTransition(
  from: TrialWindowState,
  event: TrialWindowEvent,
): TrialWindowTransition | undefined {
  return TRIAL_WINDOW_TRANSITIONS.find(
    (transition) => transition.from === from && transition.event === event,
  );
}

export function emptyTrialWindowRecord(
  input: Pick<TrialWindowInput, 'subscriptionId' | 'userId'>,
  occurredAt: string,
): TrialWindowRecord {
  return {
    subscriptionId: input.subscriptionId,
    userId: input.userId,
    state: 'none',
    updatedAt: occurredAt,
    reason: 'no_trial_configured',
    schemaVersion: TRIAL_WINDOW_SCHEMA_VERSION,
  };
}

export function validateTrialWindowRecord(record: TrialWindowRecord): void {
  if (!record || typeof record !== 'object') {
    throw new TrialWindowError('record is required', 'INVALID_RECORD');
  }
  if (record.schemaVersion !== TRIAL_WINDOW_SCHEMA_VERSION) {
    throw new TrialWindowError(
      `unsupported trial window schema: ${String(record.schemaVersion)}`,
      'UNSUPPORTED_SCHEMA',
    );
  }
  if (!record.subscriptionId || !record.userId) {
    throw new TrialWindowError(
      'subscriptionId and userId are required',
      'INVALID_RECORD',
    );
  }
  if (Number.isNaN(Date.parse(record.updatedAt))) {
    throw new TrialWindowError('updatedAt must be an ISO timestamp', 'INVALID_RECORD');
  }
  if (
    (record.state === 'active' || record.state === 'grace') &&
    (!record.endsAt || Number.isNaN(Date.parse(record.endsAt)))
  ) {
    throw new TrialWindowError(
      'active/grace records require a valid endsAt',
      'INVALID_RECORD',
    );
  }
}

export interface TrialWindowDecision {
  readonly record: TrialWindowRecord;
  readonly transition: TrialWindowTransition | undefined;
  readonly applied: boolean;
}

/** Pure reducer: derives the next canonical state, never performs I/O. */
export function deriveTrialWindow(
  current: TrialWindowRecord | undefined,
  input: TrialWindowInput,
): TrialWindowDecision {
  if (!input?.subscriptionId || !input?.userId) {
    throw new TrialWindowError(
      'subscriptionId and userId are required',
      'INVALID_INPUT',
    );
  }
  if (Number.isNaN(Date.parse(input.occurredAt))) {
    throw new TrialWindowError('occurredAt must be an ISO timestamp', 'INVALID_INPUT');
  }
  if ((input as { schemaVersion?: unknown }).schemaVersion !== undefined &&
      (input as { schemaVersion: unknown }).schemaVersion !== TRIAL_WINDOW_SCHEMA_VERSION) {
    throw new TrialWindowError(
      'unsupported trial window schema version',
      'UNSUPPORTED_SCHEMA',
    );
  }
  const base = current ?? emptyTrialWindowRecord(input, input.occurredAt);
  if (current) {
    validateTrialWindowRecord(current);
    if (current.subscriptionId !== input.subscriptionId || current.userId !== input.userId) {
      throw new TrialWindowError(
        'record does not belong to the supplied subscription/user',
        'INVALID_RECORD',
      );
    }
  }
  const transition = findTransition(base.state, input.event);
  if (!transition) {
    return { record: base, transition: undefined, applied: false };
  }
  const keepsEnd = transition.to === 'active' || transition.to === 'grace';
  const endsAt = keepsEnd ? input.endsAt ?? base.endsAt : undefined;
  if (keepsEnd && (!endsAt || Number.isNaN(Date.parse(endsAt)))) {
    throw new TrialWindowError(
      'ACTIVATED/RECOVERED requires a valid endsAt',
      'INVALID_INPUT',
    );
  }
  const record: TrialWindowRecord = {
    subscriptionId: input.subscriptionId,
    userId: input.userId,
    state: transition.to,
    reason: transition.reason,
    updatedAt: input.occurredAt,
    endsAt,
    schemaVersion: TRIAL_WINDOW_SCHEMA_VERSION,
  };
  validateTrialWindowRecord(record);
  return { record, transition, applied: true };
}
