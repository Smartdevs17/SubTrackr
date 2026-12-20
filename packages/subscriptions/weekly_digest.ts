/**
 * Weekly digest builder (issue #2437).
 *
 * Pure, dependency-free domain logic for the weekly subscription digest.
 * All time reads go through an injected clock so the same rules run in the
 * worker, the web view and tests. Callers own persistence and delivery.
 */

export type WeeklyDigestErrorCode = 'INVALID_OPTIONS' | 'INVALID_DATE' | 'INVALID_SUBSCRIPTION';

export interface DigestSubscription {
  id: string;
  name: string;
  renewalAt: Date | string | number;
  amount?: number;
  currency?: string;
  status?: string;
}

export interface WeeklyDigestWindow {
  /** Inclusive ISO-8601 start (Monday 00:00:00 UTC). */
  weekStart: string;
  /** Exclusive ISO-8601 end (following Monday 00:00:00 UTC). */
  weekEndExclusive: string;
  generatedAt: string;
}

export interface DigestEntry {
  id: string;
  name: string;
  renewalAt: string;
  /** UTC calendar day (`YYYY-MM-DD`) used to group entries in the UI. */
  day: string;
  amount: number;
  currency: string;
}

export interface CurrencyTotal {
  currency: string;
  amount: number;
  count: number;
}

export interface WeeklyDigest extends WeeklyDigestWindow {
  entries: DigestEntry[];
  totals: CurrencyTotal[];
  included: number;
  skipped: number;
}

export interface WeeklyDigestLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface WeeklyDigestMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface WeeklyDigestOptions {
  /** Injected clock: `now()` may return a Date, epoch ms, or ISO string. */
  now?: () => Date | string | number;
  logger?: WeeklyDigestLogger;
  metrics?: WeeklyDigestMetrics;
}

export class WeeklyDigestError extends Error {
  readonly code: WeeklyDigestErrorCode;

  constructor(code: WeeklyDigestErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'WeeklyDigestError';
  }
}

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function toDate(value: Date | string | number, field: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new WeeklyDigestError('INVALID_DATE', `${field} must be a valid date`);
  }
  return date;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WeeklyDigestError('INVALID_SUBSCRIPTION', `${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Return the Monday-to-Monday UTC window containing `reference`.
 * Both bounds are deterministic for any instant in the week.
 */
export function weekWindow(reference: Date | string | number = new Date()): WeeklyDigestWindow {
  const at = toDate(reference, 'reference').getTime();
  const day = new Date(at).getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  const midnight = Math.floor(at / DAY_MS) * DAY_MS;
  const weekStart = midnight - daysSinceMonday * DAY_MS;
  return {
    weekStart: new Date(weekStart).toISOString(),
    weekEndExclusive: new Date(weekStart + WEEK_MS).toISOString(),
    generatedAt: new Date(at).toISOString(),
  };
}

function withinWindow(
  renewalAt: string,
  window: Pick<WeeklyDigestWindow, 'weekStart' | 'weekEndExclusive'>
): boolean {
  const value = Date.parse(renewalAt);
  return value >= Date.parse(window.weekStart) && value < Date.parse(window.weekEndExclusive);
}

/** Build a digest from subscriptions, skipping invalid or cancelled records. */
export function buildWeeklyDigest(
  subscriptions: readonly DigestSubscription[],
  options: WeeklyDigestOptions = {}
): WeeklyDigest {
  if (!Array.isArray(subscriptions)) {
    throw new WeeklyDigestError('INVALID_OPTIONS', 'subscriptions must be an array');
  }

  const now = options.now ?? (() => new Date());
  const window = weekWindow(now());
  const entries: DigestEntry[] = [];
  const skipped: string[] = [];
  const totals = new Map<string, CurrencyTotal>();

  for (const subscription of subscriptions) {
    try {
      if (!subscription || typeof subscription !== 'object' || Array.isArray(subscription)) {
        throw new WeeklyDigestError('INVALID_SUBSCRIPTION', 'subscription must be an object');
      }
      const id = requiredString(subscription.id, 'id');
      const name = requiredString(subscription.name, 'name');
      if (subscription.status === 'cancelled') {
        skipped.push(id);
        continue;
      }
      const renewalDate = toDate(subscription.renewalAt, 'renewalAt');
      const renewalAt = renewalDate.toISOString();
      if (!withinWindow(renewalAt, window)) {
        skipped.push(id);
        continue;
      }
      const amount = subscription.amount ?? 0;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        throw new WeeklyDigestError('INVALID_SUBSCRIPTION', 'amount must be a non-negative number');
      }
      const currency = (subscription.currency ?? 'USD').toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new WeeklyDigestError('INVALID_SUBSCRIPTION', 'currency must be a 3-letter code');
      }
      const entry: DigestEntry = {
        id,
        name,
        renewalAt,
        day: renewalAt.slice(0, 10),
        amount,
        currency,
      };
      entries.push(entry);
      const total = totals.get(currency) ?? { currency, amount: 0, count: 0 };
      total.amount += amount;
      total.count += 1;
      totals.set(currency, total);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      skipped.push(String(subscription?.id ?? 'unknown'));
      options.logger?.warn('weekly_digest.entry_skipped', { reason });
      options.metrics?.increment('weekly_digest.entry_skipped_total', 1);
    }
  }

  entries.sort((a, b) => a.renewalAt.localeCompare(b.renewalAt) || a.id.localeCompare(b.id));
  const sortedTotals = [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency));

  options.metrics?.increment('weekly_digest.subscriptions_total', subscriptions.length);
  options.metrics?.increment('weekly_digest.entries_total', entries.length);
  options.metrics?.increment('weekly_digest.generated_total', 1);
  options.logger?.info('weekly_digest.generated', {
    weekStart: window.weekStart,
    weekEndExclusive: window.weekEndExclusive,
    included: entries.length,
    skipped: skipped.length,
  });

  return {
    ...window,
    entries,
    totals: sortedTotals,
    included: entries.length,
    skipped: skipped.length,
  };
}

/** Stable identifier for a digest, safe to use as a cache or idempotency key. */
export function weeklyDigestId(window: Pick<WeeklyDigestWindow, 'weekStart'>): string {
  return `digest_${window.weekStart.slice(0, 10)}`;
}
