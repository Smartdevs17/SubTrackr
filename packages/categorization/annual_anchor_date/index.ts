/**
 * Annual anchor date (issue #2449).
 *
 * One clock abstraction owns every "now" read on this surface. The resolver,
 * the mobile screen adapter and telemetry all receive the same clock snapshot,
 * so a test clock makes an entire annual-anchor operation deterministic.
 * Dates are resolved in UTC; no hidden local-time or second-clock reads.
 */

export const ANNUAL_ANCHOR_SCHEMA_VERSION = 1 as const;
export type AnnualAnchorSchemaVersion = typeof ANNUAL_ANCHOR_SCHEMA_VERSION;

export interface AnnualAnchorClock {
  now(): Date;
  toISOString(): string;
  year(): number;
}

/** Build the one clock used by every annual-anchor caller. */
export function createAnnualAnchorClock(
  source: () => Date | string | number = () => new Date()
): AnnualAnchorClock {
  const now = (): Date => {
    const value = source();
    const date =
      value instanceof Date
        ? new Date(value.getTime())
        : new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) {
      throw new AnnualAnchorError('INVALID_CLOCK', 'annual anchor clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({
    now,
    toISOString: () => now().toISOString(),
    year: () => now().getUTCFullYear(),
  });
}

export type AnnualAnchorErrorCode =
  | 'INVALID_CLOCK'
  | 'INVALID_INPUT'
  | 'INVALID_MONTH'
  | 'INVALID_DAY'
  | 'INVALID_AS_OF'
  | 'INVALID_WINDOW';

export class AnnualAnchorError extends Error {
  readonly code: AnnualAnchorErrorCode;
  readonly field?: string;

  constructor(code: AnnualAnchorErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'AnnualAnchorError';
    this.code = code;
    this.field = field;
  }
}

export interface AnnualAnchorInput {
  readonly subscriptionId: string;
  /** Anchor month, 1-12. */
  readonly anchorMonth: number;
  /** Anchor day within the month, 1-31. */
  readonly anchorDay: number;
  /** Optional clock snapshot for replay; defaults to `clock.toISOString()`. */
  readonly asOf?: string;
  /** Inclusive number of days considered "due" (default 7). */
  readonly dueWindowDays?: number;
}

export interface AnnualAnchor {
  readonly subscriptionId: string;
  readonly anchorYear: number;
  readonly anchorDate: string;
  readonly asOf: string;
  readonly daysUntil: number;
  readonly due: boolean;
  readonly schemaVersion: AnnualAnchorSchemaVersion;
}

export interface AnnualAnchorLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: 'annual_anchor.resolved' | 'annual_anchor.rejected' | 'annual_anchor.due';
  readonly subscriptionId: string;
  readonly details?: Record<string, unknown>;
}

export interface AnnualAnchorMetric {
  readonly name: 'annual_anchor.resolutions' | 'annual_anchor.rejections' | 'annual_anchor.due';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface AnnualAnchorTrace {
  readonly event: 'annual_anchor.resolved' | 'annual_anchor.rejected';
  readonly subscriptionId: string;
  readonly at: string;
  readonly anchorDate?: string;
  readonly reason?: string;
}

export interface AnnualAnchorObservability {
  log?(entry: AnnualAnchorLogEntry): void;
  metric?(entry: AnnualAnchorMetric): void;
  trace?(entry: AnnualAnchorTrace): void;
}

const MS_PER_DAY = 86_400_000;

function dayNumber(date: Date): number {
  return Math.floor(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / MS_PER_DAY
  );
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dateForYear(year: number, month: number, day: number): string | null {
  if (day > daysInMonth(year, month)) return null;
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

function validateInput(input: AnnualAnchorInput): { month: number; day: number; window: number } {
  if (!input || typeof input !== 'object') {
    throw new AnnualAnchorError('INVALID_INPUT', 'annual anchor input is required');
  }
  if (typeof input.subscriptionId !== 'string' || input.subscriptionId.trim() === '') {
    throw new AnnualAnchorError(
      'INVALID_INPUT',
      'subscriptionId must be a non-empty string',
      'subscriptionId'
    );
  }
  if (!Number.isInteger(input.anchorMonth) || input.anchorMonth < 1 || input.anchorMonth > 12) {
    throw new AnnualAnchorError(
      'INVALID_MONTH',
      'anchorMonth must be an integer from 1 to 12',
      'anchorMonth'
    );
  }
  if (!Number.isInteger(input.anchorDay) || input.anchorDay < 1 || input.anchorDay > 31) {
    throw new AnnualAnchorError(
      'INVALID_DAY',
      'anchorDay must be an integer from 1 to 31',
      'anchorDay'
    );
  }
  const window = input.dueWindowDays ?? 7;
  if (!Number.isInteger(window) || window < 0 || window > 365) {
    throw new AnnualAnchorError('INVALID_WINDOW', 'dueWindowDays must be 0-365', 'dueWindowDays');
  }
  return { month: input.anchorMonth, day: input.anchorDay, window };
}

/**
 * Find the next anchor on or after the observation day. Leap-day anchors skip
 * non-leap years instead of silently moving to February 28.
 */
export function nextAnnualAnchorDate(
  month: number,
  day: number,
  onOrAfterDay: number,
  fromYear: number
): { year: number; date: string } {
  if (!Number.isInteger(fromYear)) {
    throw new AnnualAnchorError('INVALID_AS_OF', 'fromYear must be an integer', 'fromYear');
  }
  for (let year = fromYear; year <= fromYear + 8; year += 1) {
    const date = dateForYear(year, month, day);
    if (date && dayNumber(new Date(`${date}T00:00:00.000Z`)) >= onOrAfterDay) {
      return { year, date };
    }
  }
  throw new AnnualAnchorError(
    'INVALID_DAY',
    'no annual anchor date found within eight years',
    'anchorDay'
  );
}

function emitRejection(
  observability: AnnualAnchorObservability,
  subscriptionId: string,
  at: string,
  error: unknown
): AnnualAnchorError {
  const anchorError =
    error instanceof AnnualAnchorError
      ? error
      : new AnnualAnchorError(
          'INVALID_INPUT',
          error instanceof Error ? error.message : String(error)
        );
  observability.log?.({
    level: 'error',
    event: 'annual_anchor.rejected',
    subscriptionId,
    details: { code: anchorError.code },
  });
  observability.metric?.({
    name: 'annual_anchor.rejections',
    value: 1,
    tags: { code: anchorError.code },
  });
  observability.trace?.({
    event: 'annual_anchor.rejected',
    subscriptionId,
    at,
    reason: anchorError.code,
  });
  return anchorError;
}

/** Resolve the upcoming annual anchor from at most one clock snapshot. */
export function resolveAnnualAnchor(
  input: AnnualAnchorInput,
  clock: AnnualAnchorClock = createAnnualAnchorClock(),
  observability: AnnualAnchorObservability = {}
): AnnualAnchor {
  const subscriptionId = input?.subscriptionId ?? 'unknown';
  let parsed: ReturnType<typeof validateInput>;
  try {
    parsed = validateInput(input);
  } catch (error) {
    throw emitRejection(observability, subscriptionId, input?.asOf ?? 'unknown', error);
  }

  // An explicit `asOf` avoids reading the clock at all (replay mode).
  let now: Date | undefined;
  if (input.asOf === undefined) {
    try {
      now = clock.now();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw emitRejection(
        observability,
        subscriptionId,
        'unknown',
        new AnnualAnchorError('INVALID_CLOCK', message)
      );
    }
  }
  const at = input.asOf ?? (now as Date).toISOString();

  try {
    const asOfMs = now ? now.getTime() : Date.parse(input.asOf as string);
    if (Number.isNaN(asOfMs)) {
      throw new AnnualAnchorError('INVALID_AS_OF', 'asOf must be an ISO-8601 date', 'asOf');
    }
    const asOfDate = new Date(asOfMs);
    const anchor = nextAnnualAnchorDate(
      parsed.month,
      parsed.day,
      dayNumber(asOfDate),
      asOfDate.getUTCFullYear()
    );
    const daysUntil = dayNumber(new Date(`${anchor.date}T00:00:00.000Z`)) - dayNumber(asOfDate);
    const due = daysUntil <= parsed.window;
    const result: AnnualAnchor = {
      subscriptionId: input.subscriptionId,
      anchorYear: anchor.year,
      anchorDate: anchor.date,
      asOf: asOfDate.toISOString(),
      daysUntil,
      due,
      schemaVersion: ANNUAL_ANCHOR_SCHEMA_VERSION,
    };

    observability.log?.({
      level: 'info',
      event: due ? 'annual_anchor.due' : 'annual_anchor.resolved',
      subscriptionId: input.subscriptionId,
      details: { anchorDate: anchor.date, daysUntil },
    });
    observability.metric?.({
      name: due ? 'annual_anchor.due' : 'annual_anchor.resolutions',
      value: 1,
      tags: { subscriptionId: input.subscriptionId, due: String(due) },
    });
    observability.trace?.({
      event: 'annual_anchor.resolved',
      subscriptionId: input.subscriptionId,
      at,
      anchorDate: anchor.date,
    });
    return result;
  } catch (error) {
    throw emitRejection(observability, subscriptionId, at, error);
  }
}

export function isAnnualAnchorDue(
  input: AnnualAnchorInput,
  clock: AnnualAnchorClock = createAnnualAnchorClock()
): boolean {
  return resolveAnnualAnchor(input, clock).due;
}

export function formatAnnualAnchor(date: string, locale = 'en-US'): string {
  const ms = Date.parse(date);
  if (Number.isNaN(ms))
    throw new AnnualAnchorError('INVALID_AS_OF', 'date must be an ISO-8601 date', 'date');
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(ms));
}
