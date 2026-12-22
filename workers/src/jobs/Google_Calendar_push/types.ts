/**
 * workers/src/jobs/Google_Calendar_push/types.ts
 *
 * Issue #2460 — shared contracts for the Google Calendar push migration
 * runner: per-user push state, the applied-step ledger, the injected Google
 * Calendar client, observability hooks and the typed error surface.
 *
 * This file has no runtime dependencies beyond the backend calendar domain
 * types and performs no I/O.
 */

import type { CalendarEventType } from '../../../../backend/calendar/domain/types';

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

/** Stable, machine-readable failure codes emitted by this job. */
export const GoogleCalendarPushErrorCode = {
  INVALID_STEP: 'GCAL_PUSH_INVALID_STEP',
  DUPLICATE_STEP: 'GCAL_PUSH_DUPLICATE_STEP',
  DUPLICATE_VERSION: 'GCAL_PUSH_DUPLICATE_VERSION',
  VERSION_GAP: 'GCAL_PUSH_VERSION_GAP',
  OUT_OF_ORDER: 'GCAL_PUSH_OUT_OF_ORDER',
  INVALID_STATE: 'GCAL_PUSH_INVALID_STATE',
  INVALID_TARGET: 'GCAL_PUSH_INVALID_TARGET',
  INVALID_OPTIONS: 'GCAL_PUSH_INVALID_OPTIONS',
  LEDGER_DRIFT: 'GCAL_PUSH_LEDGER_DRIFT',
  ROLLBACK_UNSUPPORTED: 'GCAL_PUSH_ROLLBACK_UNSUPPORTED',
  PRECONDITION_FAILED: 'GCAL_PUSH_PRECONDITION_FAILED',
  STEP_FAILED: 'GCAL_PUSH_STEP_FAILED',
  STEP_TIMEOUT: 'GCAL_PUSH_STEP_TIMEOUT',
} as const;

export type GoogleCalendarPushErrorCode =
  (typeof GoogleCalendarPushErrorCode)[keyof typeof GoogleCalendarPushErrorCode];

/** Error surface for registry, state, ledger and step failures. */
export class GoogleCalendarPushError extends Error {
  readonly code: GoogleCalendarPushErrorCode;
  readonly details: Readonly<Record<string, unknown>>;
  /** True when the runner may retry the failing operation. */
  readonly retryable: boolean;
  /** Underlying error, when this one wraps a client/step failure. */
  readonly cause: unknown;

  constructor(
    code: GoogleCalendarPushErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    options: { retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message);
    this.name = 'GoogleCalendarPushError';
    this.code = code;
    this.details = details;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
    Object.setPrototypeOf(this, GoogleCalendarPushError.prototype);
  }
}

export function isGoogleCalendarPushError(value: unknown): value is GoogleCalendarPushError {
  return value instanceof GoogleCalendarPushError;
}

// ---------------------------------------------------------------------------
// Push state + ledger
// ---------------------------------------------------------------------------

/** One upcoming renewal to mirror into the user's Google Calendar. */
export interface RenewalItem {
  subscriptionId: string;
  name: string;
  /** All-day renewal date, `YYYY-MM-DD`. */
  renewalDate: string;
  amountMinor?: number;
  currency?: string;
  /** Defaults to `renewal`; labels come from the backend calendar domain. */
  eventType?: CalendarEventType;
}

/** Bookkeeping for one event that has been pushed to Google. */
export interface PushedEventRecord {
  eventId: string;
  subscriptionId: string;
  renewalDate: string;
  remindersAttached: boolean;
}

/** One applied step, persisted with the state. */
export interface LedgerEntry {
  id: string;
  version: number;
  /** Checksum of the step's id + description at apply time (drift detection). */
  checksum: string;
  appliedAt: string;
  durationMs: number;
  attempts: number;
}

/** Per-user calendar push state, versioned by the migration runner. */
export interface CalendarPushState {
  userId: string;
  /** Version of the last applied step; 0 means nothing applied yet. */
  version: number;
  /** Dedicated Google calendar id, set by the v1 step. */
  calendarId?: string;
  /** IANA time zone used when creating the dedicated calendar. */
  timeZone?: string;
  /** Reminder offsets in minutes (mirrors CalendarSyncPreferences.reminderMinutesBefore). */
  reminderMinutesBefore?: number[];
  renewals: RenewalItem[];
  /** Pushed events keyed by their stable idempotency key (== Google event id). */
  pushed: Record<string, PushedEventRecord>;
  ledger: LedgerEntry[];
}

// ---------------------------------------------------------------------------
// Injected Google Calendar client (no real network in this module)
// ---------------------------------------------------------------------------

export interface GoogleCalendarReminders {
  useDefault: boolean;
  overrides?: { method: 'popup' | 'email'; minutes: number }[];
}

export interface GoogleCalendarEventInput {
  /** Client-supplied id (base32hex). Used as the idempotency key on insert. */
  id?: string;
  summary: string;
  description?: string;
  start: { date: string };
  end: { date: string };
  reminders?: GoogleCalendarReminders;
  extendedProperties?: { private?: Record<string, string> };
}

export interface GoogleCalendarEvent extends GoogleCalendarEventInput {
  id: string;
}

/**
 * Minimal slice of the Google Calendar v3 API the push needs. Implementations
 * should throw errors carrying an HTTP `status` (or a Node `code`) so the
 * runner can classify transient vs permanent failures.
 */
export interface GoogleCalendarClient {
  insertCalendar(input: { summary: string; timeZone?: string }): Promise<{ id: string }>;
  deleteCalendar(calendarId: string): Promise<void>;
  listEvents(calendarId: string): Promise<GoogleCalendarEvent[]>;
  insertEvent(calendarId: string, event: GoogleCalendarEventInput): Promise<GoogleCalendarEvent>;
  updateEvent(
    calendarId: string,
    eventId: string,
    event: GoogleCalendarEventInput
  ): Promise<GoogleCalendarEvent>;
  deleteEvent(calendarId: string, eventId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Observability (injected, default no-op)
// ---------------------------------------------------------------------------

export const GoogleCalendarPushMetric = {
  STEPS_APPLIED: 'google_calendar_push.steps_applied',
  STEPS_FAILED: 'google_calendar_push.steps_failed',
  STEPS_RETRIED: 'google_calendar_push.steps_retried',
  RUN_DURATION_MS: 'google_calendar_push.run_duration_ms',
  DRIFT_DETECTED: 'google_calendar_push.drift_detected',
} as const;

export type GoogleCalendarPushMetric =
  (typeof GoogleCalendarPushMetric)[keyof typeof GoogleCalendarPushMetric];

export type MetricTags = Readonly<Record<string, string>>;

export interface GoogleCalendarPushMetrics {
  increment(name: GoogleCalendarPushMetric, value?: number, tags?: MetricTags): void;
  observe(name: GoogleCalendarPushMetric, value: number, tags?: MetricTags): void;
}

export interface GoogleCalendarPushLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
  error(message: string, details?: Readonly<Record<string, unknown>>): void;
}

export interface GoogleCalendarPushSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  end(status?: { ok: boolean; code?: string }): void;
}

export interface GoogleCalendarPushTracer {
  startSpan(name: string, attributes?: Readonly<Record<string, string | number | boolean>>): GoogleCalendarPushSpan;
}

export const noopGoogleCalendarPushMetrics: Readonly<GoogleCalendarPushMetrics> = Object.freeze({
  increment(): void {},
  observe(): void {},
});

export const noopGoogleCalendarPushLogger: Readonly<GoogleCalendarPushLogger> = Object.freeze({
  info(): void {},
  warn(): void {},
  error(): void {},
});

const noopSpan: GoogleCalendarPushSpan = Object.freeze({
  setAttribute(): void {},
  end(): void {},
});

export const noopGoogleCalendarPushTracer: Readonly<GoogleCalendarPushTracer> = Object.freeze({
  startSpan(): GoogleCalendarPushSpan {
    return noopSpan;
  },
});

// ---------------------------------------------------------------------------
// Migration steps
// ---------------------------------------------------------------------------

/** Context handed to every step invocation. */
export interface MigrationContext {
  readonly client: GoogleCalendarClient;
  readonly now: () => Date;
  readonly logger: GoogleCalendarPushLogger;
  /** 1-based attempt number for this step within the current run. */
  readonly attempt: number;
}

/**
 * One versioned migration step. `up`/`down` receive a private deep copy of the
 * last good state and must return the next state; the runner owns `version`
 * and `ledger`, so steps never touch them.
 */
export interface MigrationStep {
  readonly id: string;
  readonly version: number;
  readonly description: string;
  /** Per-step override of the runner's default timeout. */
  readonly timeoutMs?: number;
  up(state: CalendarPushState, ctx: MigrationContext): Promise<CalendarPushState>;
  down?(state: CalendarPushState, ctx: MigrationContext): Promise<CalendarPushState>;
}

/** Validated, frozen, version-ordered set of steps. */
export interface MigrationRegistry {
  readonly steps: readonly MigrationStep[];
  readonly latestVersion: number;
  get(version: number): MigrationStep | undefined;
  checksumOf(step: MigrationStep): string;
}

// ---------------------------------------------------------------------------
// Runner results
// ---------------------------------------------------------------------------

export type ErrorClassification = 'transient' | 'permanent';

export interface PlannedStep {
  id: string;
  version: number;
  description: string;
  reversible: boolean;
}

export type DriftIssueKind =
  | 'missing_step'
  | 'id_mismatch'
  | 'checksum_mismatch'
  | 'missing_entry'
  | 'unexpected_entry';

export interface DriftIssue {
  kind: DriftIssueKind;
  version: number;
  ledgerId?: string;
  registryId?: string;
}

export interface DriftReport {
  ok: boolean;
  issues: DriftIssue[];
}

export interface PushPlan {
  userId: string;
  direction: 'up' | 'down';
  fromVersion: number;
  toVersion: number;
  latestVersion: number;
  pending: PlannedStep[];
  drift: DriftReport;
}

export type StepOutcomeStatus = 'applied' | 'reverted' | 'planned' | 'failed';

export interface StepOutcome {
  id: string;
  version: number;
  status: StepOutcomeStatus;
  attempts: number;
  durationMs: number;
}

export interface PushRunResult {
  ok: boolean;
  dryRun: boolean;
  direction: 'up' | 'down';
  fromVersion: number;
  /** Version of `state` (the last good state). */
  toVersion: number;
  /** Last good state. On failure this is the state before the failing step. */
  state: CalendarPushState;
  steps: StepOutcome[];
  error?: GoogleCalendarPushError;
  drift?: DriftReport;
}

export interface RunOptions {
  dryRun?: boolean;
  /** Defaults to the registry's latest version. */
  targetVersion?: number;
}

export interface RollbackOptions {
  dryRun?: boolean;
  targetVersion: number;
}

export interface RetryPolicy {
  /** Total attempts per step, including the first (>= 1). Default 3. */
  maxAttempts: number;
  /** Exponential backoff base in ms. Default 200. */
  baseDelayMs: number;
  /** Backoff cap in ms. Default 5000. */
  maxDelayMs: number;
}
