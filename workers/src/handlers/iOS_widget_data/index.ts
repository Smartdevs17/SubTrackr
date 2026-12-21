/**
 * workers/src/handlers/iOS_widget_data/index.ts
 *
 * Issue #2487 — precompute iOS widget data with an incremental cache.
 *
 * iOS Home Screen widgets poll their host app extension for data at OS-decided
 * intervals. If data is computed synchronously on each poll, every refresh
 * re-scans the full subscription list, re-aggregates spend and re-serialises,
 * producing latency spikes that cause WidgetKit to throttle refreshes.
 *
 * This handler precomputes a frozen, wire-ready snapshot from raw subscription
 * inputs and stores it in an in-memory incremental cache keyed by a stable
 * content hash. On the next run, unchanged subscriptions are skipped (the
 * hot-path bypass), so only deltas are recomputed. The result is a
 * deterministic `WidgetSnapshot` that the job (`iOS_widget_data.ts`) writes to
 * its data store without touching this module's cache logic.
 *
 * Design rules:
 *  - Zero external dependencies: cache and builder are pure TS.
 *  - Clock and metrics/logger are injected; defaults are no-ops.
 *  - Every output is frozen; the builder is idempotent for a given input set.
 *  - Typed `WidgetDataError` codes throughout.
 */

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export type WidgetSubscriptionStatus = 'active' | 'paused' | 'cancelled';

export interface WidgetSubscriptionInput {
  readonly id: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly billingCycle: 'monthly' | 'yearly' | 'weekly' | 'quarterly';
  readonly nextBillingDate: string;
  readonly status?: WidgetSubscriptionStatus;
}

export interface WidgetSubscriptionRow {
  readonly id: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly billingCycle: string;
  readonly nextBillingDate: string;
  readonly status: WidgetSubscriptionStatus;
  /** Stable content hash used for incremental cache bypass. */
  readonly contentHash: string;
}

export interface WidgetSummary {
  /** Total monthly equivalent spend in minor units, grouped by currency. */
  readonly monthlyTotalsByCurrency: Readonly<Record<string, number>>;
  /** Count of active subscriptions. */
  readonly activeCount: number;
  /** Count of subscriptions renewing within the next 7 days. */
  readonly renewingWithin7Days: number;
  /** ISO-8601 timestamp of the next renewal across all active subscriptions. */
  readonly nextRenewalAt: string | null;
}

export interface WidgetSnapshot {
  readonly subscriptions: readonly WidgetSubscriptionRow[];
  readonly summary: WidgetSummary;
  /** ISO-8601 build timestamp. */
  readonly builtAt: string;
  /** Number of subscriptions whose cached row was reused unchanged. */
  readonly cacheHits: number;
  /** Number of subscriptions that required a recompute. */
  readonly cacheMisses: number;
  /** Stable fingerprint of the full snapshot — changes only when any row changes. */
  readonly snapshotHash: string;
}

export type WidgetDataErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SUBSCRIPTION'
  | 'INVALID_AMOUNT'
  | 'INVALID_BILLING_CYCLE'
  | 'INVALID_DATE'
  | 'INVALID_CURRENCY'
  | 'INVALID_STATUS'
  | 'INVALID_CONFIG';

export class WidgetDataError extends Error {
  readonly code: WidgetDataErrorCode;
  readonly field?: string;

  constructor(code: WidgetDataErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'WidgetDataError';
    this.code = code;
    this.field = field;
  }
}

export interface WidgetDataMetrics {
  recordBuild(cacheHits: number, cacheMisses: number, durationMs: number): void;
  recordCacheEviction(evicted: number): void;
}

export interface WidgetDataLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
}

export const noopWidgetDataMetrics: Readonly<WidgetDataMetrics> = Object.freeze({
  recordBuild(): void {},
  recordCacheEviction(): void {},
});

export const noopWidgetDataLogger: Readonly<WidgetDataLogger> = Object.freeze({
  info(): void {},
  warn(): void {},
});

export interface WidgetDataHandlerConfig {
  /** Maximum cached row entries before LRU eviction (default 2000). */
  readonly cacheMaxEntries: number;
  /** Milliseconds a snapshot stays fresh before the caller should rebuild (default 5 min). */
  readonly snapshotTtlMs: number;
}

export const DEFAULT_WIDGET_DATA_CONFIG: Readonly<WidgetDataHandlerConfig> = Object.freeze({
  cacheMaxEntries: 2_000,
  snapshotTtlMs: 5 * 60 * 1_000,
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const BILLING_CYCLE_MONTHLY: Readonly<Record<string, number>> = Object.freeze({
  weekly: 4.33,
  monthly: 1,
  quarterly: 1 / 3,
  yearly: 1 / 12,
});

const VALID_CYCLES = new Set(['weekly', 'monthly', 'quarterly', 'yearly']);
const VALID_STATUSES = new Set<WidgetSubscriptionStatus>(['active', 'paused', 'cancelled']);
const CURRENCY_PATTERN = /^[A-Za-z]{3}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function djb2(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(i);
    hash >>>= 0;
  }
  return hash;
}

/** Deterministic content hash for one subscription row. */
export function rowContentHash(input: WidgetSubscriptionInput): string {
  const key = `${input.id}|${input.name}|${input.amountMinor}|${input.currency}|${input.billingCycle}|${input.nextBillingDate}|${input.status ?? 'active'}`;
  return djb2(key).toString(16).padStart(8, '0');
}

/** Deterministic snapshot-level hash from the concatenated row hashes (sorted by id). */
export function snapshotHash(rows: readonly WidgetSubscriptionRow[]): string {
  const combined = rows
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => r.contentHash)
    .join('|');
  return djb2(combined).toString(16).padStart(8, '0');
}

/** Monthly equivalent spend in minor units for one subscription. */
export function toMonthlyMinor(amountMinor: number, cycle: string): number {
  const factor = BILLING_CYCLE_MONTHLY[cycle] ?? 1;
  return Math.round(amountMinor * factor);
}

export function validateSubscriptionInput(input: WidgetSubscriptionInput): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new WidgetDataError('INVALID_SUBSCRIPTION', 'subscription must be an object');
  }
  if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id.trim())) {
    throw new WidgetDataError('INVALID_SUBSCRIPTION', 'id must be a valid non-empty slug', 'id');
  }
  if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > 128) {
    throw new WidgetDataError('INVALID_SUBSCRIPTION', 'name must be a non-empty string of at most 128 characters', 'name');
  }
  if (
    typeof input.amountMinor !== 'number' ||
    !Number.isSafeInteger(input.amountMinor) ||
    input.amountMinor < 0
  ) {
    throw new WidgetDataError('INVALID_AMOUNT', 'amountMinor must be a non-negative integer', 'amountMinor');
  }
  if (!CURRENCY_PATTERN.test(input.currency ?? '')) {
    throw new WidgetDataError('INVALID_CURRENCY', 'currency must be a 3-letter code', 'currency');
  }
  if (!VALID_CYCLES.has(input.billingCycle)) {
    throw new WidgetDataError(
      'INVALID_BILLING_CYCLE',
      `billingCycle must be one of ${[...VALID_CYCLES].join(', ')}`,
      'billingCycle'
    );
  }
  if (Number.isNaN(Date.parse(input.nextBillingDate))) {
    throw new WidgetDataError('INVALID_DATE', 'nextBillingDate must be an ISO-8601 date', 'nextBillingDate');
  }
  if (input.status !== undefined && !VALID_STATUSES.has(input.status)) {
    throw new WidgetDataError('INVALID_STATUS', 'status must be active, paused or cancelled', 'status');
  }
}

// ---------------------------------------------------------------------------
// Incremental row cache (LRU-capped)
// ---------------------------------------------------------------------------

interface CacheEntry {
  row: WidgetSubscriptionRow;
  lastUsed: number;
}

export class WidgetRowCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_WIDGET_DATA_CONFIG.cacheMaxEntries) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new WidgetDataError('INVALID_CONFIG', 'cacheMaxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
  }

  get(id: string, contentHash: string, tickMs: number): WidgetSubscriptionRow | null {
    const entry = this.entries.get(id);
    if (entry && entry.row.contentHash === contentHash) {
      entry.lastUsed = tickMs;
      return entry.row;
    }
    return null;
  }

  set(row: WidgetSubscriptionRow, tickMs: number): void {
    this.entries.set(row.id, { row, lastUsed: tickMs });
    if (this.entries.size > this.maxEntries) {
      let oldest: [string, number] | null = null;
      for (const [key, entry] of this.entries) {
        if (oldest === null || entry.lastUsed < oldest[1]) oldest = [key, entry.lastUsed];
      }
      if (oldest) this.entries.delete(oldest[0]);
    }
  }

  delete(id: string): boolean {
    return this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }

  pruneStale(activeIds: ReadonlySet<string>): number {
    let evicted = 0;
    for (const key of [...this.entries.keys()]) {
      if (!activeIds.has(key)) {
        this.entries.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export interface BuildWidgetSnapshotResult {
  readonly snapshot: WidgetSnapshot;
  readonly unchanged: boolean;
}

export interface WidgetDataHandler {
  build(subscriptions: readonly WidgetSubscriptionInput[], nowMs?: number): BuildWidgetSnapshotResult;
  isFresh(nowMs?: number): boolean;
  readonly cache: WidgetRowCache;
}

function buildSummary(rows: readonly WidgetSubscriptionRow[], nowMs: number): WidgetSummary {
  const totals: Record<string, number> = {};
  let activeCount = 0;
  let renewingWithin7Days = 0;
  let nextRenewalMs: number | null = null;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1_000;

  for (const row of rows) {
    if (row.status !== 'active') continue;
    activeCount += 1;
    const currency = row.currency.toUpperCase();
    totals[currency] = (totals[currency] ?? 0) + toMonthlyMinor(row.amountMinor, row.billingCycle);
    const billingMs = Date.parse(row.nextBillingDate);
    if (Number.isFinite(billingMs)) {
      if (nextRenewalMs === null || billingMs < nextRenewalMs) nextRenewalMs = billingMs;
      if (billingMs - nowMs <= sevenDaysMs && billingMs >= nowMs) renewingWithin7Days += 1;
    }
  }

  return Object.freeze({
    monthlyTotalsByCurrency: Object.freeze(totals),
    activeCount,
    renewingWithin7Days,
    nextRenewalAt: nextRenewalMs !== null ? new Date(nextRenewalMs).toISOString() : null,
  });
}

export function createWidgetDataHandler(
  config: Partial<WidgetDataHandlerConfig> = {},
  metrics: Partial<WidgetDataMetrics> = {},
  logger: Partial<WidgetDataLogger> = {}
): WidgetDataHandler {
  if (config !== null && typeof config !== 'object') {
    throw new WidgetDataError('INVALID_CONFIG', 'config must be an object');
  }
  const resolved = { ...DEFAULT_WIDGET_DATA_CONFIG, ...config };
  if (!Number.isSafeInteger(resolved.cacheMaxEntries) || resolved.cacheMaxEntries < 1) {
    throw new WidgetDataError('INVALID_CONFIG', 'cacheMaxEntries must be a positive integer');
  }
  const resolvedMetrics: WidgetDataMetrics = { ...noopWidgetDataMetrics, ...metrics };
  const resolvedLogger: WidgetDataLogger = { ...noopWidgetDataLogger, ...logger };
  const cache = new WidgetRowCache(resolved.cacheMaxEntries);
  let lastSnapshotHash: string | null = null;
  let lastSnapshotMs = 0;
  let lastSnapshot: WidgetSnapshot | null = null;

  function build(
    subscriptions: readonly WidgetSubscriptionInput[],
    nowMs?: number
  ): BuildWidgetSnapshotResult {
    if (!Array.isArray(subscriptions)) {
      throw new WidgetDataError('INVALID_INPUT', 'subscriptions must be an array');
    }
    const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const startMs = at;
    const rows: WidgetSubscriptionRow[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;

    for (const input of subscriptions) {
      validateSubscriptionInput(input as WidgetSubscriptionInput);
      const hash = rowContentHash(input as WidgetSubscriptionInput);
      const cached = cache.get(input.id, hash, at);
      if (cached) {
        rows.push(cached);
        cacheHits += 1;
      } else {
        const row: WidgetSubscriptionRow = Object.freeze({
          id: input.id.trim(),
          name: input.name.trim(),
          amountMinor: input.amountMinor,
          currency: input.currency.toUpperCase(),
          billingCycle: input.billingCycle,
          nextBillingDate: input.nextBillingDate.trim(),
          status: input.status ?? 'active',
          contentHash: hash,
        });
        cache.set(row, at);
        rows.push(row);
        cacheMisses += 1;
      }
    }

    const activeIds = new Set(subscriptions.map((s) => s.id.trim()));
    const evicted = cache.pruneStale(activeIds);
    if (evicted > 0) {
      resolvedMetrics.recordCacheEviction(evicted);
      resolvedLogger.info('widget row cache pruned', { evicted });
    }

    const hash = snapshotHash(rows);
    if (hash === lastSnapshotHash && lastSnapshot !== null) {
      resolvedMetrics.recordBuild(cacheHits, cacheMisses, Date.now() - startMs);
      return { snapshot: lastSnapshot, unchanged: true };
    }

    const summary = buildSummary(rows, at);
    const snapshot: WidgetSnapshot = Object.freeze({
      subscriptions: Object.freeze(rows),
      summary,
      builtAt: new Date(at).toISOString(),
      cacheHits,
      cacheMisses,
      snapshotHash: hash,
    });

    lastSnapshotHash = hash;
    lastSnapshotMs = at;
    lastSnapshot = snapshot;
    resolvedMetrics.recordBuild(cacheHits, cacheMisses, Date.now() - startMs);
    resolvedLogger.info('widget snapshot built', { hash, cacheHits, cacheMisses });
    return { snapshot, unchanged: false };
  }

  function isFresh(nowMs?: number): boolean {
    if (lastSnapshot === null) return false;
    const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    return at - lastSnapshotMs < resolved.snapshotTtlMs;
  }

  return Object.freeze({ build, isFresh, cache });
}
