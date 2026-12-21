/**
 * Renewal calendar view (issue #2459).
 *
 * Normalises subscription renewals into a deterministic, UTC-based calendar
 * view and keeps every storage interaction behind the `RenewalCalendarViewStore`
 * persistence boundary.
 *
 * Design rules:
 *  - The view is a pure projection of the subscriptions passed to
 *    `buildRenewalCalendarView`; the web layer only consumes this shape.
 *  - Persisted records are untrusted on read: `normalizeStoredRenewalCalendarView`
 *    validates identity and entries and re-derives every aggregate (day totals,
 *    currency totals, counts and `daysUntilRenewal`), so a stale or tampered
 *    snapshot can never leak inconsistent numbers into the UI.
 *  - Persistence failures never corrupt the view: `saveRenewalCalendarView`
 *    reports `persisted: false` and `loadRenewalCalendarView` reports
 *    `unavailable`, both with observability hooks wired.
 *  - Every time read goes through the injected `now` option (defaulting to the
 *    ambient clock in one place only).
 */

export const RENEWAL_CALENDAR_SCHEMA_VERSION = 1 as const;
export const DEFAULT_RENEWAL_WINDOW_DAYS = 31;
export const MAX_RENEWAL_WINDOW_DAYS = 366;

const DAY_MS = 86_400_000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;

export const RENEWAL_CYCLES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export type RenewalCycle = (typeof RENEWAL_CYCLES)[number];

export const RENEWAL_STATUSES = ['active', 'trialing', 'paused', 'cancelled', 'expired'] as const;
export type RenewalStatus = (typeof RENEWAL_STATUSES)[number];

const BILLABLE_STATUSES: readonly RenewalStatus[] = ['active', 'trialing'];

export interface RenewalCalendarSubscription {
  readonly id: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  /** ISO-8601 timestamp of the next renewal. */
  readonly nextRenewalAt: string;
  readonly status?: RenewalStatus;
  readonly cycle?: RenewalCycle;
}

export interface RenewalCalendarEntry {
  readonly subscriptionId: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  /** Normalised ISO-8601 renewal timestamp. */
  readonly renewalAt: string;
  /** UTC calendar day (`YYYY-MM-DD`) the renewal falls on. */
  readonly renewalDate: string;
  /** Whole days from the window start; negative for overdue renewals. */
  readonly daysUntilRenewal: number;
  readonly cycle?: RenewalCycle;
}

export interface RenewalCalendarTotal {
  readonly currency: string;
  readonly amountMinor: number;
  readonly count: number;
}

export interface RenewalCalendarDay {
  readonly date: string;
  readonly entries: readonly RenewalCalendarEntry[];
  readonly totals: readonly RenewalCalendarTotal[];
}

export interface RenewalCalendarView {
  readonly schemaVersion: typeof RENEWAL_CALENDAR_SCHEMA_VERSION;
  readonly viewId: string;
  readonly ownerId: string;
  readonly generatedAt: string;
  /** First UTC day covered by the window (inclusive). */
  readonly windowStart: string;
  /** First UTC day after the window (exclusive). */
  readonly windowEndExclusive: string;
  readonly overdue: readonly RenewalCalendarEntry[];
  readonly days: readonly RenewalCalendarDay[];
  /** Currency totals for the entries inside the window (overdue excluded). */
  readonly totals: readonly RenewalCalendarTotal[];
  /** Number of entries scheduled inside the window. */
  readonly entryCount: number;
}

export type RenewalCalendarSkipReason =
  | 'invalid_row'
  | 'missing_id'
  | 'duplicate_id'
  | 'invalid_name'
  | 'invalid_amount'
  | 'invalid_currency'
  | 'invalid_cycle'
  | 'invalid_status'
  | 'inactive_status'
  | 'invalid_renewal_date';

export interface RenewalCalendarObservability {
  log?(entry: RenewalCalendarLogEntry): void;
  metric?(entry: RenewalCalendarMetric): void;
  trace?(entry: RenewalCalendarTrace): void;
}

export interface RenewalCalendarLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'renewal_calendar.view.built'
    | 'renewal_calendar.subscription.skipped'
    | 'renewal_calendar.view.loaded'
    | 'renewal_calendar.view.load_failed'
    | 'renewal_calendar.view.saved'
    | 'renewal_calendar.view.save_failed';
  readonly viewId?: string;
  readonly ownerId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface RenewalCalendarMetric {
  readonly name:
    | 'renewal_calendar.subscriptions_skipped'
    | 'renewal_calendar.entries'
    | 'renewal_calendar.view.load'
    | 'renewal_calendar.view.save'
    | 'renewal_calendar.view.duration_ms';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface RenewalCalendarTrace {
  readonly operation:
    'renewal_calendar.view.build' | 'renewal_calendar.view.load' | 'renewal_calendar.view.save';
  readonly viewId?: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

export type RenewalCalendarErrorCode =
  | 'INVALID_OWNER'
  | 'INVALID_INPUT'
  | 'INVALID_NOW'
  | 'INVALID_WINDOW'
  | 'UNSUPPORTED_SCHEMA'
  | 'INVALID_STORED_VIEW';

export class RenewalCalendarError extends Error {
  readonly code: RenewalCalendarErrorCode;

  constructor(code: RenewalCalendarErrorCode, message: string) {
    super(message);
    this.name = 'RenewalCalendarError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value)) return null;
  const match = DATE_KEY.exec(value.slice(0, 10));
  if (!match) return null;
  if (!isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseDateKeyMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = DATE_KEY.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isRealCalendarDate(year, month, day)) return null;
  return Date.UTC(year, month - 1, day);
}

function utcMidnight(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function dateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const currency = value.trim().toUpperCase();
  return CURRENCY_CODE.test(currency) ? currency : null;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
  }
  return value;
}

export function renewalCalendarViewId(
  ownerId: string,
  windowStart: string,
  windowEndExclusive: string
): string {
  return `renewal-calendar:${encodeURIComponent(ownerId)}:${windowStart}:${windowEndExclusive}`;
}

function resolveNowMs(now: Date | string | number | undefined): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (Number.isFinite(ms)) return ms;
  } else if (typeof now === 'number') {
    if (Number.isFinite(now)) return now;
  } else {
    const ms = parseIsoTimestamp(now);
    if (ms !== null) return ms;
  }
  throw new RenewalCalendarError(
    'INVALID_NOW',
    'now must be a valid Date, timestamp or ISO string'
  );
}

function resolveWindowDays(windowDays: number | undefined): number {
  const days = windowDays ?? DEFAULT_RENEWAL_WINDOW_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_RENEWAL_WINDOW_DAYS) {
    throw new RenewalCalendarError(
      'INVALID_WINDOW',
      `windowDays must be an integer between 1 and ${MAX_RENEWAL_WINDOW_DAYS}`
    );
  }
  return days;
}

/** Resolve the UTC window for a clock instant; shared by build and persistence lookups. */
export function renewalCalendarWindow(
  now: Date | string | number | undefined,
  windowDays: number | undefined
): {
  readonly nowMs: number;
  readonly windowStart: string;
  readonly windowEndExclusive: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
} {
  const nowMs = resolveNowMs(now);
  const days = resolveWindowDays(windowDays);
  const windowStartMs = utcMidnight(nowMs);
  const windowEndMs = windowStartMs + days * DAY_MS;
  return {
    nowMs,
    windowStart: dateKey(windowStartMs),
    windowEndExclusive: dateKey(windowEndMs),
    windowStartMs,
    windowEndMs,
  };
}

function totalsFor(entries: readonly RenewalCalendarEntry[]): RenewalCalendarTotal[] {
  const byCurrency = new Map<string, { amountMinor: number; count: number }>();
  for (const entry of entries) {
    const bucket = byCurrency.get(entry.currency) ?? { amountMinor: 0, count: 0 };
    bucket.amountMinor += entry.amountMinor;
    bucket.count += 1;
    byCurrency.set(entry.currency, bucket);
  }
  return [...byCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, bucket]) => ({ currency, ...bucket }));
}

function compareEntries(left: RenewalCalendarEntry, right: RenewalCalendarEntry): number {
  const byTime = Date.parse(left.renewalAt) - Date.parse(right.renewalAt);
  return byTime !== 0 ? byTime : left.subscriptionId.localeCompare(right.subscriptionId);
}

interface WindowBounds {
  readonly windowStart: string;
  readonly windowEndExclusive: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
}

/**
 * Assemble the canonical view from already-normalised entries. Entries before
 * the window become overdue, entries inside the window are grouped by UTC day
 * and entries after the window are rejected as inconsistent.
 */
function assembleView(
  ownerId: string,
  bounds: WindowBounds,
  entries: readonly RenewalCalendarEntry[],
  generatedMs: number
): RenewalCalendarView {
  const overdue: RenewalCalendarEntry[] = [];
  const byDate = new Map<string, RenewalCalendarEntry[]>();

  for (const entry of entries) {
    const renewalMs = Date.parse(entry.renewalAt);
    if (renewalMs < bounds.windowStartMs) {
      overdue.push(entry);
    } else if (renewalMs < bounds.windowEndMs) {
      const bucket = byDate.get(entry.renewalDate) ?? [];
      bucket.push(entry);
      byDate.set(entry.renewalDate, bucket);
    } else {
      throw new RenewalCalendarError(
        'INVALID_STORED_VIEW',
        `Entry ${entry.subscriptionId} falls outside the declared window`
      );
    }
  }

  overdue.sort(compareEntries);
  const days: RenewalCalendarDay[] = [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, dayEntries]) => {
      const sorted = [...dayEntries].sort(compareEntries);
      return { date, entries: sorted, totals: totalsFor(sorted) };
    });
  const windowEntries = days.flatMap((day) => day.entries);

  return {
    schemaVersion: RENEWAL_CALENDAR_SCHEMA_VERSION,
    viewId: renewalCalendarViewId(ownerId, bounds.windowStart, bounds.windowEndExclusive),
    ownerId,
    generatedAt: new Date(generatedMs).toISOString(),
    windowStart: bounds.windowStart,
    windowEndExclusive: bounds.windowEndExclusive,
    overdue,
    days,
    totals: totalsFor(windowEntries),
    entryCount: windowEntries.length,
  };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export interface RenewalCalendarBuildOptions {
  /** Clock injection; defaults to the ambient clock. */
  readonly now?: Date | string | number;
  readonly windowDays?: number;
  readonly observability?: RenewalCalendarObservability;
}

/**
 * Normalise raw subscription rows into a renewal calendar view.
 *
 * Malformed or inactive rows are skipped (never thrown) and reported through
 * `renewal_calendar.subscription.skipped` plus the
 * `renewal_calendar.subscriptions_skipped` counter so import drift stays
 * visible without breaking the calendar.
 */
export function buildRenewalCalendarView(
  ownerId: string,
  subscriptions: readonly unknown[],
  options: RenewalCalendarBuildOptions = {}
): RenewalCalendarView {
  const observability = options.observability;
  const startedAt = Date.now();

  if (!isNonEmptyString(ownerId)) {
    throw new RenewalCalendarError('INVALID_OWNER', 'ownerId is required');
  }
  const window = renewalCalendarWindow(options.now, options.windowDays);
  if (!Array.isArray(subscriptions)) {
    throw new RenewalCalendarError('INVALID_INPUT', 'subscriptions must be an array');
  }

  const { nowMs, windowStartMs, windowEndMs } = window;
  const bounds: WindowBounds = {
    windowStart: window.windowStart,
    windowEndExclusive: window.windowEndExclusive,
    windowStartMs,
    windowEndMs,
  };

  const entries: RenewalCalendarEntry[] = [];
  const seenIds = new Set<string>();
  const skipped: Record<string, number> = {};

  const skip = (
    index: number,
    reason: RenewalCalendarSkipReason,
    subscriptionId?: string
  ): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
    observability?.log?.({
      level: 'warn',
      event: 'renewal_calendar.subscription.skipped',
      ownerId,
      details: { index, reason, ...(subscriptionId ? { subscriptionId } : {}) },
    });
    observability?.metric?.({
      name: 'renewal_calendar.subscriptions_skipped',
      value: 1,
      tags: { reason, owner: ownerId },
    });
  };

  for (let index = 0; index < subscriptions.length; index += 1) {
    const row = subscriptions[index];
    if (!isRecord(row)) {
      skip(index, 'invalid_row');
      continue;
    }
    if (!isNonEmptyString(row.id)) {
      skip(index, 'missing_id');
      continue;
    }
    const id = row.id.trim();
    if (seenIds.has(id)) {
      skip(index, 'duplicate_id', id);
      continue;
    }
    seenIds.add(id);

    if (!isNonEmptyString(row.name)) {
      skip(index, 'invalid_name', id);
      continue;
    }
    const status = row.status === undefined ? 'active' : row.status;
    if (typeof status !== 'string' || !RENEWAL_STATUSES.includes(status as RenewalStatus)) {
      skip(index, 'invalid_status', id);
      continue;
    }
    if (!BILLABLE_STATUSES.includes(status as RenewalStatus)) {
      skip(index, 'inactive_status', id);
      continue;
    }
    if (
      typeof row.amountMinor !== 'number' ||
      !Number.isSafeInteger(row.amountMinor) ||
      row.amountMinor < 0
    ) {
      skip(index, 'invalid_amount', id);
      continue;
    }
    const currency = normalizeCurrency(row.currency);
    if (!currency) {
      skip(index, 'invalid_currency', id);
      continue;
    }
    if (
      row.cycle !== undefined &&
      (typeof row.cycle !== 'string' || !RENEWAL_CYCLES.includes(row.cycle as RenewalCycle))
    ) {
      skip(index, 'invalid_cycle', id);
      continue;
    }
    const renewalMs = parseIsoTimestamp(row.nextRenewalAt);
    if (renewalMs === null) {
      skip(index, 'invalid_renewal_date', id);
      continue;
    }

    entries.push({
      subscriptionId: id,
      name: row.name.trim(),
      amountMinor: row.amountMinor,
      currency,
      renewalAt: new Date(renewalMs).toISOString(),
      renewalDate: dateKey(renewalMs),
      daysUntilRenewal: Math.round((utcMidnight(renewalMs) - windowStartMs) / DAY_MS),
      ...(row.cycle ? { cycle: row.cycle as RenewalCycle } : {}),
    });
  }

  // Entries past the window end are simply not part of this view.
  const inScope = entries.filter((entry) => Date.parse(entry.renewalAt) < windowEndMs);
  const view = deepFreeze(assembleView(ownerId, bounds, inScope, nowMs));

  const durationMs = Date.now() - startedAt;
  const skippedCount = Object.values(skipped).reduce((sum, count) => sum + count, 0);
  observability?.log?.({
    level: 'info',
    event: 'renewal_calendar.view.built',
    viewId: view.viewId,
    ownerId,
    details: { entryCount: view.entryCount, overdueCount: view.overdue.length, skippedCount },
  });
  observability?.metric?.({
    name: 'renewal_calendar.entries',
    value: view.entryCount,
    tags: { owner: ownerId },
  });
  observability?.metric?.({
    name: 'renewal_calendar.view.duration_ms',
    value: durationMs,
    tags: { operation: 'build' },
  });
  observability?.trace?.({
    operation: 'renewal_calendar.view.build',
    viewId: view.viewId,
    durationMs,
    status: 'ok',
  });
  return view;
}

// ---------------------------------------------------------------------------
// Persistence boundary
// ---------------------------------------------------------------------------

/**
 * Storage port. `load` returns the raw persisted record (untrusted) or `null`
 * when nothing is stored; the boundary below owns validation and normalisation.
 */
export interface RenewalCalendarViewStore {
  load(viewId: string): Promise<unknown | null>;
  save(view: RenewalCalendarView): Promise<void>;
}

/** In-memory store that round-trips through JSON so reads exercise validation. */
export class MemoryRenewalCalendarViewStore implements RenewalCalendarViewStore {
  private readonly records = new Map<string, string>();

  async load(viewId: string): Promise<unknown | null> {
    const raw = this.records.get(viewId);
    return raw === undefined ? null : (JSON.parse(raw) as unknown);
  }

  async save(view: RenewalCalendarView): Promise<void> {
    this.records.set(view.viewId, JSON.stringify(view));
  }
}

function invalidStoredView(message: string): never {
  throw new RenewalCalendarError('INVALID_STORED_VIEW', message);
}

function normalizeStoredEntry(
  raw: unknown,
  label: string,
  windowStartMs: number
): RenewalCalendarEntry {
  if (!isRecord(raw)) invalidStoredView(`${label} must be an object`);
  if (!isNonEmptyString(raw.subscriptionId)) {
    invalidStoredView(`${label}.subscriptionId is required`);
  }
  if (!isNonEmptyString(raw.name)) invalidStoredView(`${label}.name is required`);
  if (
    typeof raw.amountMinor !== 'number' ||
    !Number.isSafeInteger(raw.amountMinor) ||
    raw.amountMinor < 0
  ) {
    invalidStoredView(`${label}.amountMinor must be a non-negative integer`);
  }
  const currency = normalizeCurrency(raw.currency);
  if (!currency) invalidStoredView(`${label}.currency is invalid`);
  if (
    raw.cycle !== undefined &&
    (typeof raw.cycle !== 'string' || !RENEWAL_CYCLES.includes(raw.cycle as RenewalCycle))
  ) {
    invalidStoredView(`${label}.cycle is invalid`);
  }
  const renewalMs = parseIsoTimestamp(raw.renewalAt);
  if (renewalMs === null) invalidStoredView(`${label}.renewalAt must be an ISO timestamp`);
  if (parseDateKeyMs(raw.renewalDate) === null) {
    invalidStoredView(`${label}.renewalDate must be a UTC date`);
  }
  return {
    subscriptionId: raw.subscriptionId.trim(),
    name: raw.name.trim(),
    amountMinor: raw.amountMinor,
    currency,
    renewalAt: new Date(renewalMs).toISOString(),
    renewalDate: dateKey(renewalMs),
    daysUntilRenewal: Math.round((utcMidnight(renewalMs) - windowStartMs) / DAY_MS),
    ...(raw.cycle ? { cycle: raw.cycle as RenewalCycle } : {}),
  };
}

/**
 * Validate an untrusted persisted record and rebuild the canonical view.
 * Aggregates stored on disk (`days`, `totals`, `entryCount`, `daysUntilRenewal`)
 * are ignored and re-derived from the validated entries.
 */
export function normalizeStoredRenewalCalendarView(raw: unknown): RenewalCalendarView {
  if (!isRecord(raw)) invalidStoredView('Stored renewal calendar view must be an object');
  if (typeof raw.schemaVersion !== 'number') {
    invalidStoredView('schemaVersion is required');
  }
  if (raw.schemaVersion !== RENEWAL_CALENDAR_SCHEMA_VERSION) {
    throw new RenewalCalendarError(
      'UNSUPPORTED_SCHEMA',
      `Unsupported renewal calendar schema version: ${raw.schemaVersion}`
    );
  }
  if (!isNonEmptyString(raw.ownerId)) invalidStoredView('ownerId is required');
  if (!isNonEmptyString(raw.viewId)) invalidStoredView('viewId is required');
  const generatedMs = parseIsoTimestamp(raw.generatedAt);
  if (generatedMs === null) invalidStoredView('generatedAt must be an ISO timestamp');
  const windowStartMs = parseDateKeyMs(raw.windowStart);
  const windowEndMs = parseDateKeyMs(raw.windowEndExclusive);
  if (windowStartMs === null || windowEndMs === null) {
    invalidStoredView('window bounds must be UTC dates');
  }
  const windowDays = (windowEndMs - windowStartMs) / DAY_MS;
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > MAX_RENEWAL_WINDOW_DAYS) {
    invalidStoredView('window bounds are invalid');
  }
  if (!Array.isArray(raw.overdue)) invalidStoredView('overdue must be an array');
  if (!Array.isArray(raw.days)) invalidStoredView('days must be an array');

  const ownerId = raw.ownerId.trim();
  const expectedViewId = renewalCalendarViewId(
    ownerId,
    dateKey(windowStartMs),
    dateKey(windowEndMs)
  );
  if (raw.viewId !== expectedViewId) invalidStoredView('viewId does not match its window');

  const rawEntries: Array<{ raw: unknown; label: string }> = [
    ...raw.overdue.map((entry, index) => ({ raw: entry, label: `overdue[${index}]` })),
    ...raw.days.flatMap((day, dayIndex) => {
      if (!isRecord(day) || !Array.isArray(day.entries)) {
        return invalidStoredView(`days[${dayIndex}] must carry an entries array`);
      }
      return day.entries.map((entry, entryIndex) => ({
        raw: entry,
        label: `days[${dayIndex}].entries[${entryIndex}]`,
      }));
    }),
  ];

  const entries: RenewalCalendarEntry[] = [];
  const seenIds = new Set<string>();
  for (const { raw: rawEntry, label } of rawEntries) {
    const entry = normalizeStoredEntry(rawEntry, label, windowStartMs);
    if (seenIds.has(entry.subscriptionId)) {
      invalidStoredView(`Duplicate subscription ${entry.subscriptionId} in stored view`);
    }
    seenIds.add(entry.subscriptionId);
    entries.push(entry);
  }

  return deepFreeze(
    assembleView(
      ownerId,
      {
        windowStart: dateKey(windowStartMs),
        windowEndExclusive: dateKey(windowEndMs),
        windowStartMs,
        windowEndMs,
      },
      entries,
      generatedMs
    )
  );
}

export type RenewalCalendarLoadResult =
  | { readonly status: 'found'; readonly view: RenewalCalendarView }
  | { readonly status: 'missing' }
  | {
      readonly status: 'unavailable';
      readonly reason: 'store_failed' | 'invalid_record' | 'unsupported_schema';
      readonly message: string;
    };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Load a persisted view, validating and re-normalising the stored record. */
export async function loadRenewalCalendarView(
  store: RenewalCalendarViewStore,
  viewId: string,
  observability?: RenewalCalendarObservability
): Promise<RenewalCalendarLoadResult> {
  if (!isNonEmptyString(viewId)) {
    throw new RenewalCalendarError('INVALID_INPUT', 'viewId is required');
  }
  const startedAt = Date.now();
  const finish = (
    result: RenewalCalendarLoadResult,
    status: 'ok' | 'error'
  ): RenewalCalendarLoadResult => {
    const durationMs = Date.now() - startedAt;
    observability?.metric?.({
      name: 'renewal_calendar.view.load',
      value: 1,
      tags: { status: result.status },
    });
    observability?.trace?.({
      operation: 'renewal_calendar.view.load',
      viewId,
      durationMs,
      status,
    });
    return result;
  };

  let raw: unknown;
  try {
    raw = await store.load(viewId);
  } catch (error) {
    const message = errorMessage(error);
    observability?.log?.({
      level: 'warn',
      event: 'renewal_calendar.view.load_failed',
      viewId,
      details: { reason: 'store_failed', message },
    });
    return finish({ status: 'unavailable', reason: 'store_failed', message }, 'error');
  }
  if (raw === null || raw === undefined) {
    return finish({ status: 'missing' }, 'ok');
  }

  try {
    const view = normalizeStoredRenewalCalendarView(raw);
    if (view.viewId !== viewId) {
      invalidStoredView('Stored view does not match the requested viewId');
    }
    observability?.log?.({
      level: 'info',
      event: 'renewal_calendar.view.loaded',
      viewId,
      ownerId: view.ownerId,
      details: { entryCount: view.entryCount },
    });
    return finish({ status: 'found', view }, 'ok');
  } catch (error) {
    const reason =
      error instanceof RenewalCalendarError && error.code === 'UNSUPPORTED_SCHEMA'
        ? 'unsupported_schema'
        : 'invalid_record';
    const message = errorMessage(error);
    observability?.log?.({
      level: 'warn',
      event: 'renewal_calendar.view.load_failed',
      viewId,
      details: { reason, message },
    });
    return finish({ status: 'unavailable', reason, message }, 'error');
  }
}

/** Persist a normalised view; failures are reported, never thrown. */
export async function saveRenewalCalendarView(
  store: RenewalCalendarViewStore,
  view: RenewalCalendarView,
  observability?: RenewalCalendarObservability
): Promise<{ readonly persisted: boolean; readonly error?: string }> {
  const startedAt = Date.now();
  try {
    // Never persist an unvalidated snapshot: re-normalise through the boundary first.
    const canonical = normalizeStoredRenewalCalendarView(view);
    await store.save(canonical);
    const durationMs = Date.now() - startedAt;
    observability?.log?.({
      level: 'info',
      event: 'renewal_calendar.view.saved',
      viewId: view.viewId,
      ownerId: view.ownerId,
      details: { entryCount: view.entryCount },
    });
    observability?.metric?.({
      name: 'renewal_calendar.view.save',
      value: 1,
      tags: { status: 'ok' },
    });
    observability?.trace?.({
      operation: 'renewal_calendar.view.save',
      viewId: view.viewId,
      durationMs,
      status: 'ok',
    });
    return { persisted: true };
  } catch (error) {
    const message = errorMessage(error);
    const durationMs = Date.now() - startedAt;
    observability?.log?.({
      level: 'error',
      event: 'renewal_calendar.view.save_failed',
      viewId: view.viewId,
      ownerId: view.ownerId,
      details: { message },
    });
    observability?.metric?.({
      name: 'renewal_calendar.view.save',
      value: 1,
      tags: { status: 'error' },
    });
    observability?.trace?.({
      operation: 'renewal_calendar.view.save',
      viewId: view.viewId,
      durationMs,
      status: 'error',
    });
    return { persisted: false, error: message };
  }
}

// ---------------------------------------------------------------------------
// Web view state
// ---------------------------------------------------------------------------

export type RenewalCalendarStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface RenewalCalendarViewState {
  readonly status: RenewalCalendarStatus;
  readonly view: RenewalCalendarView | null;
  readonly selectedCurrency: string | null;
  readonly selectedDate: string | null;
  readonly error: string | null;
}

export type RenewalCalendarAction =
  | { readonly type: 'load' }
  | { readonly type: 'success'; readonly view: RenewalCalendarView }
  | { readonly type: 'failure'; readonly error: string }
  | { readonly type: 'select-currency'; readonly currency: string | null }
  | { readonly type: 'select-date'; readonly date: string | null }
  | { readonly type: 'clear' };

export function createInitialRenewalCalendarState(): RenewalCalendarViewState {
  return { status: 'idle', view: null, selectedCurrency: null, selectedDate: null, error: null };
}

export function reduceRenewalCalendarState(
  state: RenewalCalendarViewState,
  action: RenewalCalendarAction
): RenewalCalendarViewState {
  switch (action.type) {
    case 'load':
      return { ...state, status: 'loading', error: null };
    case 'success':
      return {
        status: 'ready',
        view: action.view,
        selectedCurrency: null,
        selectedDate: null,
        error: null,
      };
    case 'failure':
      return { ...state, status: 'error', error: action.error };
    case 'select-currency':
      return action.currency === null || CURRENCY_CODE.test(action.currency)
        ? { ...state, selectedCurrency: action.currency }
        : state;
    case 'select-date':
      return action.date === null || parseDateKeyMs(action.date) !== null
        ? { ...state, selectedDate: action.date }
        : state;
    case 'clear':
      return createInitialRenewalCalendarState();
    default:
      return state;
  }
}

function matchesCurrencyFilter(currency: string, selectedCurrency: string | null): boolean {
  return selectedCurrency === null || currency === selectedCurrency;
}

/** Days visible to the UI after applying the date and currency filters. */
export function visibleRenewalDays(state: RenewalCalendarViewState): RenewalCalendarDay[] {
  if (!state.view) return [];
  const days = state.selectedDate
    ? state.view.days.filter((day) => day.date === state.selectedDate)
    : state.view.days;
  if (state.selectedCurrency === null) return [...days];
  return days
    .map((day) => {
      const entries = day.entries.filter((entry) =>
        matchesCurrencyFilter(entry.currency, state.selectedCurrency)
      );
      return { date: day.date, entries, totals: totalsFor(entries) };
    })
    .filter((day) => day.entries.length > 0);
}

/** Overdue entries visible to the UI after applying the currency filter. */
export function visibleOverdueEntries(state: RenewalCalendarViewState): RenewalCalendarEntry[] {
  if (!state.view) return [];
  return state.view.overdue.filter((entry) =>
    matchesCurrencyFilter(entry.currency, state.selectedCurrency)
  );
}

/** Window totals filtered to the selected currency, or all totals when unfiltered. */
export function visibleRenewalTotals(state: RenewalCalendarViewState): RenewalCalendarTotal[] {
  if (!state.view) return [];
  if (state.selectedCurrency === null) return [...state.view.totals];
  return state.view.totals.filter((total) => total.currency === state.selectedCurrency);
}

/** Format an amount held in minor units, e.g. `formatRenewalAmount(1299, 'usd')` → `USD 12.99`. */
export function formatRenewalAmount(amountMinor: number, currency: string): string {
  const sign = amountMinor < 0 ? '-' : '';
  const whole = Math.floor(Math.abs(amountMinor) / 100);
  const cents = String(Math.abs(amountMinor) % 100).padStart(2, '0');
  return `${sign}${currency.toUpperCase()} ${whole}.${cents}`;
}
