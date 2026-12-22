/**
 * workers/src/jobs/Google_Calendar_push/index.ts
 *
 * Issue #2460 — Google Calendar push as a typed migration runner.
 *
 * Pushing subscription renewals to a user's Google Calendar is modelled as an
 * ordered list of versioned steps (see `migrations.ts`) applied to a per-user
 * `CalendarPushState`. The runner:
 *
 *  - validates the step registry up-front (duplicate id/version, gaps and
 *    out-of-order versions are typed errors),
 *  - plans pending steps for a state, and applies them in order (`run`) or
 *    reverts them via `down` (`rollback`),
 *  - is idempotent: running at the target version is a no-op,
 *  - records a ledger entry per applied step (id, version, checksum,
 *    appliedAt, durationMs, attempts) and refuses to run when the ledger has
 *    drifted from the registry,
 *  - stops on the first failure and returns the last good state — each attempt
 *    works on a private deep copy, so partial state never leaks,
 *  - enforces a per-step timeout and retries only errors classified as
 *    transient, with bounded exponential backoff.
 *
 * Input errors (malformed state, bad target, bad options) throw a typed
 * `GoogleCalendarPushError`; runtime failures resolve to `{ ok: false }`.
 * The Google client, clock, sleep, metrics, logger and tracer are injected;
 * observability defaults to no-ops. No network or ambient I/O happens here.
 */

import { createHash } from 'crypto';
import { EVENT_TYPE_LABELS } from '../../../../backend/calendar/domain/types';
import { arr, bool, defineJob, num, obj, str, validateInput, validateSchema } from '../../manifest';
import { GOOGLE_CALENDAR_PUSH_MIGRATIONS, statusOf } from './migrations';
import {
  GoogleCalendarPushError,
  GoogleCalendarPushErrorCode,
  GoogleCalendarPushMetric,
  noopGoogleCalendarPushLogger,
  noopGoogleCalendarPushMetrics,
  noopGoogleCalendarPushTracer,
  type CalendarPushState,
  type DriftIssue,
  type DriftReport,
  type ErrorClassification,
  type GoogleCalendarClient,
  type GoogleCalendarPushLogger,
  type GoogleCalendarPushMetrics,
  type GoogleCalendarPushSpan,
  type GoogleCalendarPushTracer,
  type LedgerEntry,
  type MetricTags,
  type MigrationContext,
  type MigrationRegistry,
  type MigrationStep,
  type PlannedStep,
  type PushPlan,
  type PushRunResult,
  type RetryPolicy,
  type RollbackOptions,
  type RunOptions,
  type StepOutcome,
} from './types';

export * from './types';
export * from './migrations';
export { createInMemoryGoogleCalendarClient } from './memoryClient';
export type { InMemoryCalendarCall, InMemoryGoogleCalendarClient } from './memoryClient';

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Checksum of a step's identity, stored in the ledger to detect drift. */
export function stepChecksum(step: Pick<MigrationStep, 'id' | 'description'>): string {
  return createHash('sha256').update(`${step.id}\n${step.description}`).digest('hex').slice(0, 16);
}

function invalidStep(message: string, details: Record<string, unknown>): GoogleCalendarPushError {
  return new GoogleCalendarPushError(GoogleCalendarPushErrorCode.INVALID_STEP, message, details);
}

function assertStepShape(step: MigrationStep, index: number): void {
  if (step === null || typeof step !== 'object') {
    throw invalidStep('step must be an object', { index });
  }
  if (typeof step.id !== 'string' || !STEP_ID_PATTERN.test(step.id)) {
    throw invalidStep('step.id must be a non-empty slug', { index, id: step.id });
  }
  if (!Number.isInteger(step.version) || step.version < 1) {
    throw invalidStep('step.version must be a positive integer', { index, id: step.id });
  }
  if (typeof step.description !== 'string' || step.description.trim() === '') {
    throw invalidStep('step.description must be a non-empty string', { index, id: step.id });
  }
  if (typeof step.up !== 'function') {
    throw invalidStep('step.up must be a function', { index, id: step.id });
  }
  if (step.down !== undefined && typeof step.down !== 'function') {
    throw invalidStep('step.down must be a function when present', { index, id: step.id });
  }
  if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 1)) {
    throw invalidStep('step.timeoutMs must be a positive integer', { index, id: step.id });
  }
}

/**
 * Validate and freeze an ordered list of steps. Versions must be unique,
 * declared in ascending order and contiguous from 1.
 */
export function createMigrationRegistry(steps: readonly MigrationStep[]): MigrationRegistry {
  if (!Array.isArray(steps)) {
    throw invalidStep('steps must be an array', {});
  }
  const ids = new Set<string>();
  const versions = new Set<number>();
  steps.forEach((step, index) => {
    assertStepShape(step, index);
    if (ids.has(step.id)) {
      throw new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.DUPLICATE_STEP,
        `Duplicate step id: ${step.id}`,
        { index, id: step.id }
      );
    }
    if (versions.has(step.version)) {
      throw new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.DUPLICATE_VERSION,
        `Duplicate step version: ${step.version}`,
        { index, id: step.id, version: step.version }
      );
    }
    ids.add(step.id);
    versions.add(step.version);
  });
  steps.forEach((step, index) => {
    if (index > 0 && step.version < steps[index - 1].version) {
      throw new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.OUT_OF_ORDER,
        `Step ${step.id} (v${step.version}) is declared after v${steps[index - 1].version}`,
        { index, id: step.id, version: step.version, previous: steps[index - 1].version }
      );
    }
  });
  steps.forEach((step, index) => {
    if (step.version !== index + 1) {
      throw new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.VERSION_GAP,
        `Step ${step.id} has version ${step.version}; expected ${index + 1}`,
        { index, id: step.id, version: step.version, expected: index + 1 }
      );
    }
  });

  const frozen = Object.freeze(steps.slice());
  return Object.freeze({
    steps: frozen,
    latestVersion: frozen.length,
    get(version: number): MigrationStep | undefined {
      return Number.isInteger(version) && version >= 1 ? frozen[version - 1] : undefined;
    },
    checksumOf: stepChecksum,
  });
}

/** Registry of the built-in v1..v3 push steps. */
export function createDefaultMigrationRegistry(): MigrationRegistry {
  return createMigrationRegistry(GOOGLE_CALENDAR_PUSH_MIGRATIONS);
}

// ---------------------------------------------------------------------------
// State parsing + ledger verification
// ---------------------------------------------------------------------------

const RENEWAL_SCHEMA = obj({
  subscriptionId: str(),
  name: str(),
  renewalDate: str().describe('YYYY-MM-DD'),
  amountMinor: num().optional(),
  currency: str().optional(),
  eventType: str().optional(),
});

const LEDGER_ENTRY_SCHEMA = obj({
  id: str(),
  version: num(),
  checksum: str(),
  appliedAt: str(),
  durationMs: num(),
  attempts: num(),
});

/** Runtime schema of a persisted push state (`pushed` is checked separately). */
export const CALENDAR_PUSH_STATE_SCHEMA = obj({
  userId: str(),
  version: num().optional(),
  calendarId: str().optional(),
  timeZone: str().optional(),
  reminderMinutesBefore: arr(num()).optional(),
  renewals: arr(RENEWAL_SCHEMA),
  ledger: arr(LEDGER_ENTRY_SCHEMA).optional(),
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REMINDER_MINUTES = 40320; // Google Calendar limit: 4 weeks.

function invalidState(message: string, details: Record<string, unknown> = {}): GoogleCalendarPushError {
  return new GoogleCalendarPushError(GoogleCalendarPushErrorCode.INVALID_STATE, message, details);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function cloneState(state: CalendarPushState): CalendarPushState {
  return JSON.parse(JSON.stringify(state)) as CalendarPushState;
}

/**
 * Validate an untrusted (e.g. JSON-loaded) state and return a normalized deep
 * copy. Missing `version`, `pushed` and `ledger` default to a fresh state.
 */
export function parsePushState(value: unknown): CalendarPushState {
  const checked = validateSchema(CALENDAR_PUSH_STATE_SCHEMA, value, '$state');
  if (!checked.ok) {
    const first = checked.issues[0];
    throw invalidState(`Invalid push state at ${first.path}: ${first.message}`, { issues: checked.issues });
  }
  const raw = value as Record<string, unknown>;
  const state = cloneState({
    ...(raw as unknown as CalendarPushState),
    version: typeof raw.version === 'number' ? raw.version : 0,
    pushed: (raw.pushed ?? {}) as CalendarPushState['pushed'],
    ledger: (raw.ledger ?? []) as LedgerEntry[],
  });

  if (state.userId.trim() === '') throw invalidState('userId must be non-empty');
  if (!Number.isInteger(state.version) || state.version < 0) {
    throw invalidState('version must be a non-negative integer', { version: state.version });
  }
  state.renewals.forEach((item, index) => {
    if (item.subscriptionId.trim() === '') {
      throw invalidState('renewal.subscriptionId must be non-empty', { index });
    }
    if (!isValidIsoDate(item.renewalDate)) {
      throw invalidState('renewal.renewalDate must be YYYY-MM-DD', { index, renewalDate: item.renewalDate });
    }
    if (item.eventType !== undefined && !(item.eventType in EVENT_TYPE_LABELS)) {
      throw invalidState('renewal.eventType is not a known calendar event type', { index, eventType: item.eventType });
    }
  });
  if (state.reminderMinutesBefore) {
    for (const minutes of state.reminderMinutesBefore) {
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_REMINDER_MINUTES) {
        throw invalidState(`reminderMinutesBefore entries must be integers 0-${MAX_REMINDER_MINUTES}`, { minutes });
      }
    }
  }
  if (!isPlainObject(state.pushed)) throw invalidState('pushed must be an object');
  for (const key of Object.keys(state.pushed)) {
    const record = state.pushed[key] as unknown;
    if (
      !isPlainObject(record) ||
      typeof record.eventId !== 'string' ||
      typeof record.subscriptionId !== 'string' ||
      typeof record.renewalDate !== 'string' ||
      typeof record.remindersAttached !== 'boolean'
    ) {
      throw invalidState('pushed entries must be { eventId, subscriptionId, renewalDate, remindersAttached }', { key });
    }
  }
  return state;
}

/** Compare a state's ledger against the registry. */
export function verifyLedger(registry: MigrationRegistry, state: CalendarPushState): DriftReport {
  const issues: DriftIssue[] = [];
  const seen = new Set<number>();
  for (const entry of state.ledger) {
    if (seen.has(entry.version) || entry.version > state.version) {
      issues.push({ kind: 'unexpected_entry', version: entry.version, ledgerId: entry.id });
      continue;
    }
    seen.add(entry.version);
    const step = registry.get(entry.version);
    if (!step) {
      issues.push({ kind: 'missing_step', version: entry.version, ledgerId: entry.id });
    } else if (step.id !== entry.id) {
      issues.push({ kind: 'id_mismatch', version: entry.version, ledgerId: entry.id, registryId: step.id });
    } else if (registry.checksumOf(step) !== entry.checksum) {
      issues.push({ kind: 'checksum_mismatch', version: entry.version, ledgerId: entry.id, registryId: step.id });
    }
  }
  for (let version = 1; version <= state.version; version += 1) {
    if (!seen.has(version)) {
      issues.push({ kind: 'missing_entry', version, registryId: registry.get(version)?.id });
    }
  }
  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError']);
const TRANSIENT_NODE_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE']);

function reasonOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const candidate = error as { reason?: unknown; errors?: unknown };
  if (typeof candidate.reason === 'string') return candidate.reason;
  if (Array.isArray(candidate.errors) && isPlainObject(candidate.errors[0])) {
    const reason = (candidate.errors[0] as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : undefined;
  }
  return undefined;
}

/**
 * Default classifier: Google 408/429/5xx, rate-limit 403s and network resets
 * are transient; everything else — including step timeouts, which may still
 * be running remotely — is permanent.
 */
export function classifyGoogleCalendarError(error: unknown): ErrorClassification {
  if (error instanceof GoogleCalendarPushError) return error.retryable ? 'transient' : 'permanent';
  const status = statusOf(error);
  if (status !== undefined) {
    if (TRANSIENT_STATUSES.has(status)) return 'transient';
    const reason = reasonOf(error);
    if (status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason)) return 'transient';
    return 'permanent';
  }
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && TRANSIENT_NODE_CODES.has(code) ? 'transient' : 'permanent';
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export const DEFAULT_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
});

export interface GoogleCalendarPushRunnerOptions {
  client: GoogleCalendarClient;
  /** Defaults to the built-in v1..v3 steps. */
  registry?: MigrationRegistry;
  now?: () => Date;
  /** Default per-step timeout; a step's own `timeoutMs` wins. */
  stepTimeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  classifyError?: (error: unknown) => ErrorClassification;
  /** Backoff sleep; inject an instant resolver in tests. */
  sleep?: (ms: number) => Promise<void>;
  metrics?: Partial<GoogleCalendarPushMetrics>;
  logger?: Partial<GoogleCalendarPushLogger>;
  tracer?: GoogleCalendarPushTracer;
}

export interface GoogleCalendarPushRunner {
  readonly registry: MigrationRegistry;
  plan(state: unknown, targetVersion?: number): PushPlan;
  run(state: unknown, options?: RunOptions): Promise<PushRunResult>;
  rollback(state: unknown, options: RollbackOptions): Promise<PushRunResult>;
  verify(state: unknown): DriftReport;
}

type StepAttemptResult =
  | { ok: true; state: CalendarPushState; attempts: number; durationMs: number }
  | { ok: false; error: GoogleCalendarPushError; attempts: number; durationMs: number };

function invalidOptions(message: string, details: Record<string, unknown> = {}): GoogleCalendarPushError {
  return new GoogleCalendarPushError(GoogleCalendarPushErrorCode.INVALID_OPTIONS, message, details);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function toStepError(
  error: unknown,
  step: MigrationStep,
  direction: 'up' | 'down',
  attempts: number,
  classification: ErrorClassification
): GoogleCalendarPushError {
  const context = { stepId: step.id, version: step.version, direction, attempts, classification };
  if (error instanceof GoogleCalendarPushError) {
    return new GoogleCalendarPushError(error.code, error.message, { ...error.details, ...context }, {
      retryable: error.retryable,
      cause: error.cause,
    });
  }
  return new GoogleCalendarPushError(
    GoogleCalendarPushErrorCode.STEP_FAILED,
    `Step ${step.id} (v${step.version}, ${direction}) failed after ${attempts} attempt(s): ${messageOf(error)}`,
    { ...context, status: statusOf(error) },
    { retryable: classification === 'transient', cause: error }
  );
}

/** Wrap partial hooks so class instances keep `this` and gaps fall back to no-ops. */
function bindMetrics(hooks: Partial<GoogleCalendarPushMetrics> | undefined): GoogleCalendarPushMetrics {
  if (!hooks) return noopGoogleCalendarPushMetrics;
  return {
    increment: (name, value, tags) => hooks.increment?.(name, value, tags),
    observe: (name, value, tags) => hooks.observe?.(name, value, tags),
  };
}

function bindLogger(hooks: Partial<GoogleCalendarPushLogger> | undefined): GoogleCalendarPushLogger {
  if (!hooks) return noopGoogleCalendarPushLogger;
  return {
    info: (message, details) => hooks.info?.(message, details),
    warn: (message, details) => hooks.warn?.(message, details),
    error: (message, details) => hooks.error?.(message, details),
  };
}

/** Create a runner bound to one client, registry and set of hooks. */
export function createGoogleCalendarPushRunner(options: GoogleCalendarPushRunnerOptions): GoogleCalendarPushRunner {
  if (!options || typeof options.client !== 'object' || options.client === null) {
    throw invalidOptions('options.client is required');
  }
  const registry = options.registry ?? createDefaultMigrationRegistry();
  const client = options.client;
  const now = options.now ?? (() => new Date());
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const retry: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  const classify = options.classifyError ?? classifyGoogleCalendarError;
  const sleep = options.sleep ?? defaultSleep;
  const metrics = bindMetrics(options.metrics);
  const logger = bindLogger(options.logger);
  const tracer = options.tracer ?? noopGoogleCalendarPushTracer;

  if (!Number.isInteger(stepTimeoutMs) || stepTimeoutMs < 1) {
    throw invalidOptions('stepTimeoutMs must be a positive integer', { stepTimeoutMs });
  }
  if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1 || retry.maxAttempts > 10) {
    throw invalidOptions('retry.maxAttempts must be an integer 1-10', { maxAttempts: retry.maxAttempts });
  }
  if (!(retry.baseDelayMs >= 0) || !(retry.maxDelayMs >= retry.baseDelayMs)) {
    throw invalidOptions('retry delays must satisfy 0 <= baseDelayMs <= maxDelayMs', { ...retry });
  }

  const elapsedSince = (start: number): number => Math.max(0, now().getTime() - start);

  function resolveTarget(targetVersion: number | undefined): number {
    const target = targetVersion ?? registry.latestVersion;
    if (!Number.isInteger(target) || target < 0 || target > registry.latestVersion) {
      throw new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.INVALID_TARGET,
        `targetVersion must be an integer 0-${registry.latestVersion}`,
        { targetVersion, latestVersion: registry.latestVersion }
      );
    }
    return target;
  }

  function pendingSteps(direction: 'up' | 'down', from: number, to: number): MigrationStep[] {
    if (direction === 'up') return registry.steps.filter((s) => s.version > from && s.version <= to);
    return registry.steps.filter((s) => s.version > to && s.version <= from).reverse();
  }

  function toPlanned(step: MigrationStep): PlannedStep {
    return { id: step.id, version: step.version, description: step.description, reversible: typeof step.down === 'function' };
  }

  function commit(
    lastGood: CalendarPushState,
    returned: CalendarPushState,
    step: MigrationStep,
    direction: 'up' | 'down',
    attempts: number,
    durationMs: number
  ): CalendarPushState {
    if (direction === 'down') {
      return {
        ...returned,
        userId: lastGood.userId,
        version: step.version - 1,
        ledger: lastGood.ledger.filter((entry) => entry.version !== step.version),
      };
    }
    const entry: LedgerEntry = {
      id: step.id,
      version: step.version,
      checksum: registry.checksumOf(step),
      appliedAt: now().toISOString(),
      durationMs,
      attempts,
    };
    return { ...returned, userId: lastGood.userId, version: step.version, ledger: [...lastGood.ledger, entry] };
  }

  async function executeStep(
    step: MigrationStep,
    direction: 'up' | 'down',
    lastGood: CalendarPushState,
    parent: GoogleCalendarPushSpan
  ): Promise<StepAttemptResult> {
    const tags: MetricTags = { step: step.id, direction };
    const timeoutMs = step.timeoutMs ?? stepTimeoutMs;
    const span = tracer.startSpan('google_calendar_push.step', {
      userId: lastGood.userId,
      step: step.id,
      version: step.version,
      direction,
    });
    const startedAt = now().getTime();
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const ctx: MigrationContext = { client, now, logger, attempt };
      try {
        const working = cloneState(lastGood);
        const invoke = (): Promise<CalendarPushState> => {
          if (direction === 'up') return step.up(working, ctx);
          if (!step.down) {
            throw new GoogleCalendarPushError(
              GoogleCalendarPushErrorCode.ROLLBACK_UNSUPPORTED,
              `Step ${step.id} has no down()`
            );
          }
          return step.down(working, ctx);
        };
        const returned = await withTimeout(Promise.resolve().then(invoke), timeoutMs, () =>
          new GoogleCalendarPushError(
            GoogleCalendarPushErrorCode.STEP_TIMEOUT,
            `Step ${step.id} (v${step.version}, ${direction}) timed out after ${timeoutMs}ms`,
            { timeoutMs }
          )
        );
        if (!isPlainObject(returned) || !Array.isArray(returned.renewals) || !isPlainObject(returned.pushed)) {
          throw new GoogleCalendarPushError(
            GoogleCalendarPushErrorCode.STEP_FAILED,
            `Step ${step.id} returned an invalid state`
          );
        }
        const durationMs = elapsedSince(startedAt);
        const next = commit(lastGood, cloneState(returned), step, direction, attempt, durationMs);
        span.setAttribute('attempts', attempt);
        span.end({ ok: true });
        metrics.increment(GoogleCalendarPushMetric.STEPS_APPLIED, 1, tags);
        logger.info('google_calendar_push.step.applied', {
          userId: lastGood.userId,
          step: step.id,
          version: step.version,
          direction,
          attempts: attempt,
          durationMs,
        });
        return { ok: true, state: next, attempts: attempt, durationMs };
      } catch (error) {
        const classification = classify(error);
        if (classification === 'transient' && attempt < retry.maxAttempts) {
          const delayMs = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1));
          metrics.increment(GoogleCalendarPushMetric.STEPS_RETRIED, 1, tags);
          logger.warn('google_calendar_push.step.retry', {
            userId: lastGood.userId,
            step: step.id,
            attempt,
            delayMs,
            message: messageOf(error),
          });
          await sleep(delayMs);
          continue;
        }
        const failure = toStepError(error, step, direction, attempt, classification);
        const durationMs = elapsedSince(startedAt);
        span.setAttribute('attempts', attempt);
        span.end({ ok: false, code: failure.code });
        parent.setAttribute('failedStep', step.id);
        metrics.increment(GoogleCalendarPushMetric.STEPS_FAILED, 1, { ...tags, code: failure.code });
        logger.error('google_calendar_push.step.failed', {
          userId: lastGood.userId,
          step: step.id,
          version: step.version,
          direction,
          attempts: attempt,
          code: failure.code,
          message: failure.message,
        });
        return { ok: false, error: failure, attempts: attempt, durationMs };
      }
    }
  }

  async function execute(
    direction: 'up' | 'down',
    state: CalendarPushState,
    target: number,
    dryRun: boolean
  ): Promise<PushRunResult> {
    const startedAt = now().getTime();
    const span = tracer.startSpan('google_calendar_push.run', {
      userId: state.userId,
      direction,
      fromVersion: state.version,
      targetVersion: target,
      dryRun,
    });
    const steps: StepOutcome[] = [];

    const finish = (
      ok: boolean,
      finalState: CalendarPushState,
      extra: { error?: GoogleCalendarPushError; drift?: DriftReport } = {}
    ): PushRunResult => {
      const durationMs = elapsedSince(startedAt);
      metrics.observe(GoogleCalendarPushMetric.RUN_DURATION_MS, durationMs, {
        direction,
        outcome: ok ? 'ok' : 'failed',
        dryRun: String(dryRun),
      });
      span.setAttribute('toVersion', finalState.version);
      span.end(ok ? { ok: true } : { ok: false, code: extra.error?.code });
      const summary = {
        userId: state.userId,
        direction,
        dryRun,
        fromVersion: state.version,
        toVersion: finalState.version,
        steps: steps.length,
        durationMs,
        code: extra.error?.code,
      };
      if (ok) logger.info('google_calendar_push.run.completed', summary);
      else logger.error('google_calendar_push.run.failed', summary);
      return {
        ok,
        dryRun,
        direction,
        fromVersion: state.version,
        toVersion: finalState.version,
        state: finalState,
        steps,
        ...extra,
      };
    };

    const drift = verifyLedger(registry, state);
    if (!drift.ok) {
      metrics.increment(GoogleCalendarPushMetric.DRIFT_DETECTED, 1, { direction });
      logger.error('google_calendar_push.drift_detected', { userId: state.userId, issues: drift.issues });
      const error = new GoogleCalendarPushError(
        GoogleCalendarPushErrorCode.LEDGER_DRIFT,
        `Ledger for ${state.userId} has drifted from the migration registry (${drift.issues.length} issue(s))`,
        { userId: state.userId, issues: drift.issues }
      );
      return finish(false, state, { error, drift });
    }

    const pending = pendingSteps(direction, state.version, target);
    if (direction === 'down') {
      const irreversible = pending.filter((step) => typeof step.down !== 'function');
      if (irreversible.length > 0) {
        const error = new GoogleCalendarPushError(
          GoogleCalendarPushErrorCode.ROLLBACK_UNSUPPORTED,
          `Cannot roll back to v${target}: ${irreversible.map((s) => s.id).join(', ')} has no down()`,
          { targetVersion: target, steps: irreversible.map((s) => s.id) }
        );
        return finish(false, state, { error });
      }
    }

    if (dryRun) {
      for (const step of pending) {
        steps.push({ id: step.id, version: step.version, status: 'planned', attempts: 0, durationMs: 0 });
      }
      return finish(true, state);
    }

    let current = state;
    for (const step of pending) {
      const outcome = await executeStep(step, direction, current, span);
      if (!outcome.ok) {
        steps.push({ id: step.id, version: step.version, status: 'failed', attempts: outcome.attempts, durationMs: outcome.durationMs });
        return finish(false, current, { error: outcome.error });
      }
      current = outcome.state;
      steps.push({
        id: step.id,
        version: step.version,
        status: direction === 'up' ? 'applied' : 'reverted',
        attempts: outcome.attempts,
        durationMs: outcome.durationMs,
      });
    }
    return finish(true, current);
  }

  return Object.freeze({
    registry,

    plan(stateInput: unknown, targetVersion?: number): PushPlan {
      const state = parsePushState(stateInput);
      const target = resolveTarget(targetVersion);
      const direction = target >= state.version ? 'up' : 'down';
      return {
        userId: state.userId,
        direction,
        fromVersion: state.version,
        toVersion: target,
        latestVersion: registry.latestVersion,
        pending: pendingSteps(direction, state.version, target).map(toPlanned),
        drift: verifyLedger(registry, state),
      };
    },

    async run(stateInput: unknown, runOptions: RunOptions = {}): Promise<PushRunResult> {
      const state = parsePushState(stateInput);
      const target = resolveTarget(runOptions.targetVersion);
      if (target < state.version) {
        throw new GoogleCalendarPushError(
          GoogleCalendarPushErrorCode.INVALID_TARGET,
          `targetVersion ${target} is below the current version ${state.version}; use rollback()`,
          { targetVersion: target, version: state.version }
        );
      }
      return execute('up', state, target, runOptions.dryRun === true);
    },

    async rollback(stateInput: unknown, rollbackOptions: RollbackOptions): Promise<PushRunResult> {
      const state = parsePushState(stateInput);
      const target = resolveTarget(rollbackOptions?.targetVersion);
      if (target > state.version) {
        throw new GoogleCalendarPushError(
          GoogleCalendarPushErrorCode.INVALID_TARGET,
          `targetVersion ${target} is above the current version ${state.version}; use run()`,
          { targetVersion: target, version: state.version }
        );
      }
      return execute('down', state, target, rollbackOptions.dryRun === true);
    },

    verify(stateInput: unknown): DriftReport {
      return verifyLedger(registry, parsePushState(stateInput));
    },
  });
}

// ---------------------------------------------------------------------------
// Job manifest + entrypoint
// ---------------------------------------------------------------------------

/** Declarative manifest, consistent with `workers/src/manifest.ts`. */
export const GOOGLE_CALENDAR_PUSH_MANIFEST = defineJob({
  name: 'google-calendar-push',
  description: 'Apply pending Google Calendar push migrations (renewal events) to one user state.',
  input: obj({
    state: CALENDAR_PUSH_STATE_SCHEMA,
    targetVersion: num().optional(),
    dryRun: bool().optional(),
  }),
  output: obj({
    ok: bool(),
    fromVersion: num(),
    toVersion: num(),
  }),
  handler: 'workers/src/jobs/Google_Calendar_push/index.ts#runGoogleCalendarPushJob',
  // Retries happen per step inside the runner; the queue must not replay runs.
  retries: 0,
  timeoutMs: 300_000,
  tags: Object.freeze(['calendar', 'google', 'migration']),
});

export interface GoogleCalendarPushJobPayload {
  state: unknown;
  targetVersion?: number;
  dryRun?: boolean;
}

/**
 * Queue entrypoint: validate the payload against the manifest (throws
 * `ManifestError`), then run pending steps for the user.
 */
export async function runGoogleCalendarPushJob(
  payload: unknown,
  deps: GoogleCalendarPushRunnerOptions
): Promise<PushRunResult> {
  validateInput(GOOGLE_CALENDAR_PUSH_MANIFEST, payload);
  const input = payload as GoogleCalendarPushJobPayload;
  return createGoogleCalendarPushRunner(deps).run(input.state, {
    targetVersion: input.targetVersion,
    dryRun: input.dryRun,
  });
}
