/**
 * Monthly digest with operator override (issue #2413).
 *
 * Categorisation plans a monthly digest for every subscriber and normally
 * drives it on a fixed schedule. Support incidents (a failed charge the user
 * wants explained, a dispute, a digest that must not go out) need a safe,
 * auditable way to change that plan without touching the subscriber's data
 * by hand. This module is the single source of truth for that surface.
 *
 * Design rules:
 *  - Pure: the clock and every side effect are injected; `planMonthlyDigest`,
 *    `applyOperatorOverride` and `decideMonthlyDigestDispatch` never perform
 *    I/O so unit tests and replay tooling share the exact same decisions.
 *  - Immutable: overrides return a new digest and never mutate their input,
 *    so the audit trail is append-only.
 *  - Hard guardrails: an operator override may bypass the schedule and the
 *    normal "not due yet" gate, but it can never bypass an empty digest or a
 *    terminal (`sent` / `cancelled`) state.
 *  - Typed failures: every rejection is a `MonthlyDigestError` with a stable
 *    code; observability hooks default to no-ops.
 */

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export const MONTHLY_DIGEST_SCHEMA_VERSION = 1 as const;

export type MonthlyDigestStatus = 'scheduled' | 'sent' | 'skipped' | 'cancelled' | 'failed';

export type OperatorOverrideAction = 'send_now' | 'skip' | 'reschedule' | 'cancel';

export const OPERATOR_OVERRIDE_ACTIONS: readonly OperatorOverrideAction[] = [
  'send_now',
  'skip',
  'reschedule',
  'cancel',
];

/** One subscription renewal that appears in the digest body. */
export interface MonthlyDigestEntry {
  readonly subscriptionId: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly renewedAt: string;
}

/** An operator action recorded on the digest as an immutable audit entry. */
export interface OperatorOverride {
  readonly operatorId: string;
  readonly action: OperatorOverrideAction;
  readonly reason: string;
  readonly appliedAt: string;
  /** Required for `reschedule`; the ISO timestamp to move the send to. */
  readonly rescheduleTo?: string;
}

export interface MonthlyDigest {
  readonly userId: string;
  /** `YYYY-MM` period the digest covers. */
  readonly period: string;
  readonly status: MonthlyDigestStatus;
  readonly entries: readonly MonthlyDigestEntry[];
  readonly totalMinor: number;
  readonly currency: string;
  /** ISO timestamp after which the digest is eligible for dispatch. */
  readonly scheduledFor: string;
  /** Append-only trail of operator overrides, oldest first. */
  readonly overrides: readonly OperatorOverride[];
  readonly updatedAt: string;
  readonly schemaVersion: typeof MONTHLY_DIGEST_SCHEMA_VERSION;
}

export type MonthlyDigestErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_PERIOD'
  | 'INVALID_ENTRY'
  | 'INVALID_OVERRIDE'
  | 'INVALID_ACTION'
  | 'INVALID_RESCHEDULE'
  | 'EMPTY_DIGEST'
  | 'ALREADY_FINAL';

export class MonthlyDigestError extends Error {
  readonly code: MonthlyDigestErrorCode;
  readonly field?: string;

  constructor(code: MonthlyDigestErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'MonthlyDigestError';
    this.code = code;
    this.field = field;
  }
}

export interface PlanMonthlyDigestInput {
  readonly userId: string;
  readonly period: string;
  readonly entries: readonly MonthlyDigestEntry[];
  readonly scheduledFor: string;
}

export interface ApplyOverrideInput {
  readonly operatorId: string;
  readonly action: OperatorOverrideAction;
  readonly reason: string;
  readonly appliedAt: string;
  readonly rescheduleTo?: string;
}

export interface MonthlyDigestDecision {
  readonly decision: 'send' | 'wait' | 'skip';
  readonly reason:
    | 'due'
    | 'not_due'
    | 'operator_override'
    | 'empty_digest'
    | 'skipped'
    | 'cancelled'
    | 'failed'
    | 'already_sent'
    | 'opted_out';
}

export interface MonthlyDigestObservability {
  log?(entry: MonthlyDigestLogEntry): void;
  metric?(entry: MonthlyDigestMetric): void;
}

export interface MonthlyDigestLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'monthly_digest.planned'
    | 'monthly_digest.override.applied'
    | 'monthly_digest.override.rejected'
    | 'monthly_digest.dispatch.decided';
  readonly userId: string;
  readonly details?: Record<string, unknown>;
}

export interface MonthlyDigestMetric {
  readonly name:
    | 'monthly_digest.planned'
    | 'monthly_digest.overrides'
    | 'monthly_digest.override_rejections'
    | 'monthly_digest.dispatches';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Validation and pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  code: MonthlyDigestErrorCode
): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (normalized.length === 0) {
    throw new MonthlyDigestError(code, `${field} must be a non-empty string`, field);
  }
  return normalized;
}

function requireIsoTimestamp(value: unknown, field: string): string {
  const timestamp = requireNonEmptyString(value, field, 'INVALID_INPUT');
  if (Number.isNaN(Date.parse(timestamp))) {
    throw new MonthlyDigestError(
      'INVALID_INPUT',
      `${field} must be a valid ISO-8601 timestamp`,
      field
    );
  }
  return timestamp;
}

/** Validate a `YYYY-MM` period (calendar month only, 01..12). */
export function isValidPeriod(period: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

function validatePeriod(period: unknown): string {
  const normalized = requireNonEmptyString(period, 'period', 'INVALID_PERIOD');
  if (!isValidPeriod(normalized)) {
    throw new MonthlyDigestError(
      'INVALID_PERIOD',
      'period must be a valid YYYY-MM month',
      'period'
    );
  }
  return normalized;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

function validateEntry(entry: unknown): MonthlyDigestEntry {
  if (!isRecord(entry)) {
    throw new MonthlyDigestError('INVALID_ENTRY', 'each entry must be an object', 'entries');
  }
  const subscriptionId = requireNonEmptyString(
    entry.subscriptionId,
    'subscriptionId',
    'INVALID_ENTRY'
  );
  const name = requireNonEmptyString(entry.name, 'name', 'INVALID_ENTRY');
  const amountMinor = entry.amountMinor;
  if (typeof amountMinor !== 'number' || !Number.isFinite(amountMinor) || amountMinor < 0) {
    throw new MonthlyDigestError(
      'INVALID_ENTRY',
      'amountMinor must be a non-negative number',
      'amountMinor'
    );
  }
  const currency = requireNonEmptyString(entry.currency, 'currency', 'INVALID_ENTRY').toUpperCase();
  if (!CURRENCY_RE.test(currency)) {
    throw new MonthlyDigestError('INVALID_ENTRY', 'currency must be a 3-letter code', 'currency');
  }
  const renewedAt = requireIsoTimestamp(entry.renewedAt, 'renewedAt');
  return { subscriptionId, name, amountMinor, currency, renewedAt };
}

function validateEntries(entries: unknown): MonthlyDigestEntry[] {
  if (!Array.isArray(entries)) {
    throw new MonthlyDigestError('INVALID_ENTRY', 'entries must be an array', 'entries');
  }
  return entries.map(validateEntry);
}

function validateOverrideInput(input: unknown): ApplyOverrideInput {
  if (!isRecord(input)) {
    throw new MonthlyDigestError('INVALID_OVERRIDE', 'an operator override input is required');
  }
  const operatorId = requireNonEmptyString(input.operatorId, 'operatorId', 'INVALID_OVERRIDE');
  const action = input.action;
  if (
    typeof action !== 'string' ||
    !(OPERATOR_OVERRIDE_ACTIONS as readonly string[]).includes(action)
  ) {
    throw new MonthlyDigestError(
      'INVALID_ACTION',
      `action must be one of ${OPERATOR_OVERRIDE_ACTIONS.join(', ')}`,
      'action'
    );
  }
  const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_OVERRIDE');
  const appliedAt = requireIsoTimestamp(input.appliedAt, 'appliedAt');
  const rescheduleTo =
    input.rescheduleTo === undefined
      ? undefined
      : requireIsoTimestamp(input.rescheduleTo, 'rescheduleTo');
  if (action === 'reschedule' && !rescheduleTo) {
    throw new MonthlyDigestError(
      'INVALID_RESCHEDULE',
      'rescheduleTo is required for reschedule',
      'rescheduleTo'
    );
  }
  if (rescheduleTo && Date.parse(rescheduleTo) <= Date.parse(appliedAt)) {
    throw new MonthlyDigestError(
      'INVALID_RESCHEDULE',
      'rescheduleTo must be after appliedAt',
      'rescheduleTo'
    );
  }
  return {
    operatorId,
    action: action as OperatorOverrideAction,
    reason,
    appliedAt,
    ...(rescheduleTo === undefined ? {} : { rescheduleTo }),
  };
}

// ---------------------------------------------------------------------------
// Planning and dispatch
// ---------------------------------------------------------------------------

/**
 * Plan a monthly digest from already-categorised renewal entries.
 *
 * An empty or zero-value digest is still materialised but marked `skipped`,
 * mirroring the canonical reducer's `empty_digest` guard: "nothing happened"
 * is never emailed.
 */
export function planMonthlyDigest(input: PlanMonthlyDigestInput): MonthlyDigest {
  if (!isRecord(input)) {
    throw new MonthlyDigestError('INVALID_INPUT', 'a plan input object is required');
  }
  const userId = requireNonEmptyString(input.userId, 'userId', 'INVALID_INPUT');
  const period = validatePeriod(input.period);
  const scheduledFor = requireIsoTimestamp(input.scheduledFor, 'scheduledFor');
  const entries = validateEntries(input.entries);
  const totalMinor = entries.reduce((sum, entry) => sum + entry.amountMinor, 0);
  const currency = entries[0]?.currency ?? '';
  const status: MonthlyDigestStatus =
    entries.length === 0 || totalMinor <= 0 ? 'skipped' : 'scheduled';
  return Object.freeze({
    userId,
    period,
    status,
    entries: Object.freeze(entries),
    totalMinor,
    currency,
    scheduledFor,
    overrides: Object.freeze([]),
    updatedAt: scheduledFor,
    schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
  });
}

function isTerminal(status: MonthlyDigestStatus): boolean {
  return status === 'sent' || status === 'cancelled';
}

/**
 * Apply an operator override, returning a new digest with the action appended
 * to the audit trail. The input digest is never mutated.
 *
 * Overrides may bypass the schedule (`send_now`) or change it (`reschedule`,
 * `cancel`, `skip`), but they can never:
 *  - act on a terminal (`sent` / `cancelled`) digest,
 *  - send an empty or zero-value digest,
 *  - run without an operator identity and a recorded reason.
 */
export function applyOperatorOverride(
  digest: MonthlyDigest,
  override: ApplyOverrideInput
): MonthlyDigest {
  if (!digest || typeof digest !== 'object') {
    throw new MonthlyDigestError('INVALID_INPUT', 'a monthly digest is required');
  }
  if (isTerminal(digest.status)) {
    throw new MonthlyDigestError(
      'ALREADY_FINAL',
      `cannot override a digest that is already ${digest.status}`,
      'status'
    );
  }
  const valid = validateOverrideInput(override);
  const empty = digest.entries.length === 0 || digest.totalMinor <= 0;
  if ((valid.action === 'send_now' || valid.action === 'reschedule') && empty) {
    throw new MonthlyDigestError('EMPTY_DIGEST', 'cannot send an empty digest', 'entries');
  }

  let status = digest.status;
  let scheduledFor = digest.scheduledFor;
  switch (valid.action) {
    case 'send_now':
      status = 'scheduled';
      scheduledFor = valid.appliedAt;
      break;
    case 'skip':
      status = 'skipped';
      break;
    case 'reschedule':
      status = 'scheduled';
      scheduledFor = valid.rescheduleTo as string;
      break;
    case 'cancel':
      status = 'cancelled';
      break;
  }

  const applied: OperatorOverride = Object.freeze({
    operatorId: valid.operatorId,
    action: valid.action,
    reason: valid.reason,
    appliedAt: valid.appliedAt,
    ...(valid.rescheduleTo === undefined ? {} : { rescheduleTo: valid.rescheduleTo }),
  });

  return Object.freeze({
    ...digest,
    status,
    scheduledFor,
    overrides: Object.freeze([...digest.overrides, applied]),
    updatedAt: valid.appliedAt,
  });
}

/**
 * Decide whether a digest should be sent now, waits for its schedule, or is
 * skipped. The `optedOut` check is a hard guard an override can never bypass,
 * so a subscriber who turned digests off stays silent.
 */
export function decideMonthlyDigestDispatch(
  digest: MonthlyDigest,
  at: string,
  options: { optedOut?: boolean } = {}
): MonthlyDigestDecision {
  if (!digest || typeof digest !== 'object') {
    throw new MonthlyDigestError('INVALID_INPUT', 'a monthly digest is required');
  }
  const now = Date.parse(requireIsoTimestamp(at, 'at'));
  if (digest.status === 'sent') return { decision: 'skip', reason: 'already_sent' };
  if (digest.status === 'cancelled') return { decision: 'skip', reason: 'cancelled' };
  if (options.optedOut) return { decision: 'skip', reason: 'opted_out' };
  if (digest.entries.length === 0 || digest.totalMinor <= 0) {
    return { decision: 'skip', reason: 'empty_digest' };
  }
  if (digest.status === 'skipped') return { decision: 'skip', reason: 'skipped' };
  if (digest.status === 'failed') return { decision: 'skip', reason: 'failed' };
  const lastOverride = digest.overrides[digest.overrides.length - 1];
  if (lastOverride?.action === 'send_now') {
    return { decision: 'send', reason: 'operator_override' };
  }
  if (Date.parse(digest.scheduledFor) <= now) return { decision: 'send', reason: 'due' };
  return { decision: 'wait', reason: 'not_due' };
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

/** Mask a user id so logs and metrics never leak a raw identifier. */
export function maskUserId(userId: string): string {
  if (typeof userId !== 'string' || userId.length === 0) return 'unknown';
  if (userId.length <= 4) return `${userId[0]}***`;
  return `${userId.slice(0, 4)}***${userId.slice(-2)}`;
}

export function buildMonthlyDigestEvent(
  event: MonthlyDigestLogEntry['event'],
  digest: MonthlyDigest,
  details?: Record<string, unknown>
): MonthlyDigestLogEntry {
  return {
    level: event === 'monthly_digest.override.rejected' ? 'warn' : 'info',
    event,
    userId: maskUserId(digest.userId),
    details: { period: digest.period, ...(details ?? {}) },
  };
}
