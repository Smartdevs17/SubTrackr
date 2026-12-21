/**
 * Canonical monthly-digest vocabulary and pure transition rules.
 *
 * Both the worker handler and any Python/TS callers use this module as the
 * single source of truth. The reducer never performs I/O: guards and state
 * transitions are decided here, while the worker owns persistence and
 * delivery.
 */

export const MONTHLY_DIGEST_SCHEMA_VERSION = 1 as const;

export type MonthlyDigestSchemaVersion = typeof MONTHLY_DIGEST_SCHEMA_VERSION;

export type DigestPeriod = `${number}-${number}`;

export type DigestState =
  | 'idle'
  | 'collecting'
  | 'ready'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'skipped';

export type DigestEvent =
  | 'COLLECTION_STARTED'
  | 'COLLECTION_COMPLETED'
  | 'SEND_STARTED'
  | 'SEND_SUCCEEDED'
  | 'SEND_FAILED'
  | 'RETRY_SCHEDULED'
  | 'SKIPPED';

export type DigestGuardReason =
  | 'no_subscriptions'
  | 'invalid_period'
  | 'duplicate_period'
  | 'stale_event'
  | 'empty_digest'
  | 'send_window_closed'
  | 'illegal_transition';

export interface DigestUser {
  readonly userId: string;
  readonly email: string;
  readonly timezone: string;
  readonly locale: string;
}

export interface DigestEntry {
  readonly subscriptionId: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly renewedAt: string;
}

export interface DigestContent {
  readonly period: DigestPeriod;
  readonly entries: readonly DigestEntry[];
  readonly totalMinor: number;
  readonly currency: string;
}

export interface DigestStateRecord {
  readonly userId: string;
  readonly period: DigestPeriod;
  readonly state: DigestState;
  readonly attempt: number;
  readonly updatedAt: string;
  readonly reason?: DigestGuardReason | string;
  readonly schemaVersion: MonthlyDigestSchemaVersion;
}

export interface DigestEventInput {
  readonly userId: string;
  readonly period: DigestPeriod;
  readonly event: DigestEvent;
  readonly occurredAt: string;
  readonly content?: DigestContent;
  readonly now?: string;
  readonly maxAttempts?: number;
}

export interface DigestDecision {
  readonly allowed: boolean;
  readonly record: DigestStateRecord;
  readonly from: DigestState;
  readonly to: DigestState;
  readonly reason?: DigestGuardReason | string;
  /** True when the event replays an already-processed state. */
  readonly replay: boolean;
}

export interface DigestObservability {
  log?(entry: DigestLogEntry): void;
  metric?(entry: DigestMetric): void;
  trace?(entry: DigestTrace): void;
}

export interface DigestLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'monthly_digest.event.received'
    | 'monthly_digest.transition.applied'
    | 'monthly_digest.guard.rejected';
  readonly userId: string;
  readonly details?: Record<string, unknown>;
}

export interface DigestMetric {
  readonly name:
    | 'monthly_digest.events'
    | 'monthly_digest.transitions'
    | 'monthly_digest.guards';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface DigestTrace {
  readonly operation: 'monthly_digest.reduce' | 'monthly_digest.commit';
  readonly userId: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

export const DIGEST_TRANSITIONS: readonly {
  from: DigestState;
  event: DigestEvent;
  to: DigestState;
}[] = [
  { from: 'idle', event: 'COLLECTION_STARTED', to: 'collecting' },
  { from: 'collecting', event: 'COLLECTION_COMPLETED', to: 'ready' },
  { from: 'collecting', event: 'SKIPPED', to: 'skipped' },
  { from: 'ready', event: 'SEND_STARTED', to: 'sending' },
  { from: 'sending', event: 'SEND_SUCCEEDED', to: 'sent' },
  { from: 'sending', event: 'SEND_FAILED', to: 'failed' },
  { from: 'failed', event: 'RETRY_SCHEDULED', to: 'ready' },
] as const;

export class DigestError extends Error {
  readonly code: 'INVALID_INPUT' | 'INVALID_RECORD' | 'UNSUPPORTED_SCHEMA';

  constructor(message: string, code: DigestError['code']) {
    super(message);
    this.name = 'DigestError';
    this.code = code;
  }
}

export function isValidPeriod(period: string): period is DigestPeriod {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

export function emptyDigestRecord(
  input: Pick<DigestEventInput, 'userId' | 'period'>,
  at: string,
): DigestStateRecord {
  return {
    userId: input.userId,
    period: input.period,
    state: 'idle',
    attempt: 0,
    updatedAt: at,
    schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
  };
}

function reject(
  current: DigestStateRecord,
  reason: DigestGuardReason,
  replay = false,
): DigestDecision {
  return {
    allowed: false,
    record: current,
    from: current.state,
    to: current.state,
    reason,
    replay,
  };
}

export function validateDigestRecord(record: DigestStateRecord): void {
  if (record.schemaVersion !== MONTHLY_DIGEST_SCHEMA_VERSION) {
    throw new DigestError(
      `unsupported monthly digest schema: ${String(record.schemaVersion)}`,
      'UNSUPPORTED_SCHEMA',
    );
  }
  if (!record.userId || !isValidPeriod(record.period)) {
    throw new DigestError('userId and a valid period are required', 'INVALID_RECORD');
  }
  if (Number.isNaN(Date.parse(record.updatedAt))) {
    throw new DigestError('updatedAt must be an ISO timestamp', 'INVALID_RECORD');
  }
}

/**
 * Pure reducer. Applies guards in a fixed order so illegal transitions,
 * duplicates, stale events and send-window violations are all pinned here.
 */
export function reduceDigest(
  current: DigestStateRecord | undefined,
  input: DigestEventInput,
): DigestDecision {
  if (!input?.userId || !isValidPeriod(input.period)) {
    throw new DigestError('userId and a valid YYYY-MM period are required', 'INVALID_INPUT');
  }
  if (Number.isNaN(Date.parse(input.occurredAt))) {
    throw new DigestError('occurredAt must be an ISO timestamp', 'INVALID_INPUT');
  }
  if ((input as { schemaVersion?: unknown }).schemaVersion !== undefined &&
      (input as { schemaVersion: unknown }).schemaVersion !== MONTHLY_DIGEST_SCHEMA_VERSION) {
    throw new DigestError('unsupported digest schema version', 'UNSUPPORTED_SCHEMA');
  }
  const base = current ?? emptyDigestRecord(input, input.occurredAt);
  if (current) {
    validateDigestRecord(current);
    if (current.userId !== input.userId || current.period !== input.period) {
      throw new DigestError(
        'digest record does not match user/period',
        'INVALID_RECORD',
      );
    }
    if (Date.parse(input.occurredAt) < Date.parse(current.updatedAt)) {
      return reject(current, 'stale_event');
    }
  }

  if (input.event === 'COLLECTION_STARTED') {
    const now = input.now ?? input.occurredAt;
    const [year, month] = input.period.split('-').map(Number);
    const windowCloses = new Date(Date.UTC(year, month, 1)).toISOString();
    if (Date.parse(now) > Date.parse(windowCloses)) {
      return reject(base, 'send_window_closed');
    }
  }

  const transition = DIGEST_TRANSITIONS.find(
    (candidate) => candidate.from === base.state && candidate.event === input.event,
  );
  if (!transition) {
    const replay = current !== undefined && current.state === 'sent' &&
      input.event === 'SEND_SUCCEEDED';
    return reject(base, replay ? 'duplicate_period' : 'illegal_transition', replay);
  }

  if (input.event === 'COLLECTION_COMPLETED') {
    if (!input.content || input.content.entries.length === 0) {
      return reject(base, 'empty_digest');
    }
    const total = input.content.entries.reduce(
      (sum, entry) => sum + entry.amountMinor,
      0,
    );
    if (total <= 0) {
      return reject(base, 'empty_digest');
    }
  }

  const attempt =
    transition.to === 'ready' && input.event === 'RETRY_SCHEDULED'
      ? base.attempt + 1
      : base.attempt;
  const maxAttempts = input.maxAttempts ?? 3;
  if (input.event === 'RETRY_SCHEDULED' && attempt > maxAttempts) {
    return reject(base, 'illegal_transition');
  }

  const record: DigestStateRecord = {
    userId: input.userId,
    period: input.period,
    state: transition.to,
    attempt,
    updatedAt: input.occurredAt,
    schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
  };
  validateDigestRecord(record);
  return {
    allowed: true,
    record,
    from: transition.from,
    to: transition.to,
  };
}

export function buildDigestContent(
  period: DigestPeriod,
  entries: readonly DigestEntry[],
): DigestContent {
  const currency = entries[0]?.currency ?? '';
  return {
    period,
    entries,
    totalMinor: entries.reduce((sum, entry) => sum + entry.amountMinor, 0),
    currency,
  };
}
