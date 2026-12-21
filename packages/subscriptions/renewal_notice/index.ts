/**
 * packages/subscriptions/renewal_notice/index.ts
 *
 * Issue #2477 — Cache renewal notices at worker boot.
 *
 * Worker handlers previously fetched renewal-notice payloads/templates from the
 * primary store on every job execution, creating avoidable round-trip latency
 * and tail-latency spikes. This module provides a bounded, TTL-aware LRU cache
 * with a deterministic boot-time warmer and single-flight fallback loader.
 *
 * Design rules:
 *  - Zero external dependencies. Clock, source, metrics, logger and tracer are
 *    injected so behavior is deterministic and testable.
 *  - Bounded memory & CPU: `maxEntries`, `bootBatchSize`, `bootMaxRecords`
 *    and `bootTimeoutMs` cap memory footprint and boot duration.
 *  - Stale-write protection: lower `revision` records never overwrite newer
 *    revisions already in cache.
 *  - Realistic failure handling: malformed boot records are skipped and
 *    counted; boot timeouts/errors can fail open (default) or fail closed.
 */

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export type RenewalNoticeKind = 'upcoming' | 'price_change' | 'final_reminder';

export const RENEWAL_NOTICE_KINDS: readonly RenewalNoticeKind[] = Object.freeze([
  'upcoming',
  'price_change',
  'final_reminder',
]);

const VALID_KINDS = new Set<string>(RENEWAL_NOTICE_KINDS);

export interface RenewalNoticeRecord {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly kind: RenewalNoticeKind;
  /** ISO-8601 date or timestamp; bucketed to UTC YYYY-MM-DD in cache keys. */
  readonly renewalDate: string;
  readonly templateId: string;
  readonly subject: string;
  readonly body: string;
  /** Amount in minor currency units (non-negative safe integer). */
  readonly amountMinor: number;
  /** ISO-4217 3-letter currency code (e.g. USD, EUR). */
  readonly currency: string;
  /** Monotonically increasing revision number for staleness protection. */
  readonly revision: number;
  /** ISO-8601 timestamp of last update. */
  readonly updatedAt: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface RenewalNoticeBootBatch {
  readonly items: readonly RenewalNoticeRecord[];
  readonly nextCursor?: string;
}

export interface RenewalNoticeSource {
  loadBootBatch(cursor: string | undefined, limit: number): Promise<RenewalNoticeBootBatch>;
  loadOne(
    subscriptionId: string,
    kind: RenewalNoticeKind,
    renewalDate: string
  ): Promise<RenewalNoticeRecord | undefined>;
}

export interface RenewalNoticeCacheConfig {
  /** Maximum entries retained in the LRU cache (default: 5000). */
  readonly maxEntries: number;
  /** Entry time-to-live in milliseconds (default: 15 minutes). */
  readonly ttlMs: number;
  /** Page size requested per boot batch (default: 500). */
  readonly bootBatchSize: number;
  /** Hard cap on total records loaded during boot (default: 5000). */
  readonly bootMaxRecords: number;
  /** Maximum wall-clock budget in ms for boot warm-up (default: 5000). */
  readonly bootTimeoutMs: number;
  /**
   * When true (default), boot errors or timeouts log/emit metrics and allow
   * the worker to start with a partial/empty cache and fall back to `loadOne`.
   * When false, `warmAtBoot` throws `RenewalNoticeCacheError`.
   */
  readonly failOpenOnBootError: boolean;
}

export const DEFAULT_RENEWAL_NOTICE_CACHE_CONFIG: Readonly<RenewalNoticeCacheConfig> =
  Object.freeze({
    maxEntries: 5_000,
    ttlMs: 15 * 60 * 1_000,
    bootBatchSize: 500,
    bootMaxRecords: 5_000,
    bootTimeoutMs: 5_000,
    failOpenOnBootError: true,
  });

export type BootWarmupStatus = 'ok' | 'partial' | 'failed' | 'timed_out';

export interface BootWarmupReport {
  readonly ok: boolean;
  readonly status: BootWarmupStatus;
  readonly loaded: number;
  readonly skippedInvalid: number;
  readonly evicted: number;
  readonly cacheSize: number;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly error?: string;
}

export interface RenewalNoticeCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly hits: number;
  readonly misses: number;
  readonly hitRate: number;
  readonly evictions: number;
  readonly expirations: number;
  readonly invalidations: number;
  readonly fallbackLoads: number;
  readonly lastBootReport: BootWarmupReport | null;
}

// ---------------------------------------------------------------------------
// Observability hooks (no-op defaults)
// ---------------------------------------------------------------------------

export interface RenewalNoticeCacheMetrics {
  recordBootWarmup(report: BootWarmupReport): void;
  recordCacheHit(key: string): void;
  recordCacheMiss(key: string, reason: 'not_found' | 'expired'): void;
  recordCacheEviction(key: string, reason: 'capacity' | 'expired' | 'invalidated'): void;
  recordFallbackLoad(key: string, durationMs: number, outcome: 'hit' | 'miss' | 'error'): void;
}

export interface RenewalNoticeCacheLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
  error(message: string, details?: Readonly<Record<string, unknown>>): void;
}

export interface RenewalNoticeTraceSpan {
  end(status?: 'ok' | 'error', attributes?: Readonly<Record<string, unknown>>): void;
}

export interface RenewalNoticeCacheTracer {
  startSpan(name: string, attributes?: Readonly<Record<string, unknown>>): RenewalNoticeTraceSpan;
}

export const noopRenewalNoticeCacheMetrics: Readonly<RenewalNoticeCacheMetrics> = Object.freeze({
  recordBootWarmup(): void {},
  recordCacheHit(): void {},
  recordCacheMiss(): void {},
  recordCacheEviction(): void {},
  recordFallbackLoad(): void {},
});

export const noopRenewalNoticeCacheLogger: Readonly<RenewalNoticeCacheLogger> = Object.freeze({
  info(): void {},
  warn(): void {},
  error(): void {},
});

export const noopRenewalNoticeCacheTracer: Readonly<RenewalNoticeCacheTracer> = Object.freeze({
  startSpan(): RenewalNoticeTraceSpan {
    return { end(): void {} };
  },
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type RenewalNoticeCacheErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_RECORD'
  | 'INVALID_KEY'
  | 'BOOT_FAILED'
  | 'BOOT_TIMEOUT'
  | 'SOURCE_FAILED';

export class RenewalNoticeCacheError extends Error {
  readonly code: RenewalNoticeCacheErrorCode;
  readonly field?: string;

  constructor(code: RenewalNoticeCacheErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'RenewalNoticeCacheError';
    this.code = code;
    this.field = field;
    Object.setPrototypeOf(this, RenewalNoticeCacheError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Validation & Keying
// ---------------------------------------------------------------------------

function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RenewalNoticeCacheError(
      'INVALID_CONFIG',
      `${field} must be a positive safe integer`,
      field
    );
  }
  return value;
}

function assertNonEmptyString(
  value: unknown,
  field: string,
  code: RenewalNoticeCacheErrorCode = 'INVALID_RECORD'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RenewalNoticeCacheError(code, `${field} must be a non-empty string`, field);
  }
  return value.trim();
}

function assertIsoDateBucket(
  value: unknown,
  field: string,
  code: RenewalNoticeCacheErrorCode = 'INVALID_RECORD'
): string {
  const raw = assertNonEmptyString(value, field, code);
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new RenewalNoticeCacheError(code, `${field} must be a valid ISO-8601 date`, field);
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function assertKind(
  value: unknown,
  code: RenewalNoticeCacheErrorCode = 'INVALID_RECORD'
): RenewalNoticeKind {
  if (typeof value !== 'string' || !VALID_KINDS.has(value)) {
    throw new RenewalNoticeCacheError(
      code,
      `kind must be one of: ${RENEWAL_NOTICE_KINDS.join(', ')}`,
      'kind'
    );
  }
  return value as RenewalNoticeKind;
}

/**
 * Compute the deterministic cache key for a renewal notice tuple.
 * Format: `renewal-notice:<subscriptionId>:<kind>:<YYYY-MM-DD>`
 */
export function renewalNoticeCacheKey(
  subscriptionId: string,
  kind: RenewalNoticeKind,
  renewalDate: string
): string {
  const sub = assertNonEmptyString(subscriptionId, 'subscriptionId', 'INVALID_KEY');
  const k = assertKind(kind, 'INVALID_KEY');
  const day = assertIsoDateBucket(renewalDate, 'renewalDate', 'INVALID_KEY');
  return `renewal-notice:${sub}:${k}:${day}`;
}

/** Validate and freeze a `RenewalNoticeRecord` before caching. */
export function normalizeRenewalNoticeRecord(record: RenewalNoticeRecord): RenewalNoticeRecord {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new RenewalNoticeCacheError('INVALID_RECORD', 'record must be an object');
  }
  const subscriptionId = assertNonEmptyString(record.subscriptionId, 'subscriptionId');
  const userId = assertNonEmptyString(record.userId, 'userId');
  const kind = assertKind(record.kind);
  const renewalDateRaw = assertNonEmptyString(record.renewalDate, 'renewalDate');
  const renewalMs = Date.parse(renewalDateRaw);
  if (Number.isNaN(renewalMs)) {
    throw new RenewalNoticeCacheError(
      'INVALID_RECORD',
      'renewalDate must be a valid ISO-8601 date',
      'renewalDate'
    );
  }
  const templateId = assertNonEmptyString(record.templateId, 'templateId');
  const subject = assertNonEmptyString(record.subject, 'subject');
  const body = assertNonEmptyString(record.body, 'body');

  if (
    typeof record.amountMinor !== 'number' ||
    !Number.isSafeInteger(record.amountMinor) ||
    record.amountMinor < 0
  ) {
    throw new RenewalNoticeCacheError(
      'INVALID_RECORD',
      'amountMinor must be a non-negative safe integer',
      'amountMinor'
    );
  }

  const currency = assertNonEmptyString(record.currency, 'currency').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new RenewalNoticeCacheError(
      'INVALID_RECORD',
      'currency must be a 3-letter ISO-4217 code',
      'currency'
    );
  }

  if (
    typeof record.revision !== 'number' ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0
  ) {
    throw new RenewalNoticeCacheError(
      'INVALID_RECORD',
      'revision must be a non-negative safe integer',
      'revision'
    );
  }

  const updatedAtRaw = assertNonEmptyString(record.updatedAt, 'updatedAt');
  const updatedMs = Date.parse(updatedAtRaw);
  if (Number.isNaN(updatedMs)) {
    throw new RenewalNoticeCacheError(
      'INVALID_RECORD',
      'updatedAt must be a valid ISO-8601 timestamp',
      'updatedAt'
    );
  }

  let frozenMetadata: Readonly<Record<string, string | number | boolean | null>> | undefined;
  if (record.metadata !== undefined) {
    if (
      record.metadata === null ||
      typeof record.metadata !== 'object' ||
      Array.isArray(record.metadata)
    ) {
      throw new RenewalNoticeCacheError(
        'INVALID_RECORD',
        'metadata must be a plain object',
        'metadata'
      );
    }
    frozenMetadata = Object.freeze({ ...record.metadata });
  }

  return Object.freeze({
    subscriptionId,
    userId,
    kind,
    renewalDate: new Date(renewalMs).toISOString(),
    templateId,
    subject,
    body,
    amountMinor: record.amountMinor,
    currency,
    revision: record.revision,
    updatedAt: new Date(updatedMs).toISOString(),
    ...(frozenMetadata !== undefined ? { metadata: frozenMetadata } : {}),
  });
}

// ---------------------------------------------------------------------------
// Cache Implementation
// ---------------------------------------------------------------------------

interface CacheEntry {
  readonly key: string;
  readonly record: RenewalNoticeRecord;
  readonly insertedAt: number;
  readonly expiresAt: number;
}

export interface RenewalNoticeCacheOptions {
  readonly config?: Partial<RenewalNoticeCacheConfig>;
  readonly now?: () => number;
  readonly metrics?: RenewalNoticeCacheMetrics;
  readonly logger?: RenewalNoticeCacheLogger;
  readonly tracer?: RenewalNoticeCacheTracer;
}

export interface SetCacheResult {
  readonly key: string;
  readonly stored: boolean;
  readonly reason?: 'stale_revision';
  readonly evictedKey?: string;
}

export class RenewalNoticeCache {
  readonly config: Readonly<RenewalNoticeCacheConfig>;
  private readonly now: () => number;
  private readonly metrics: RenewalNoticeCacheMetrics;
  private readonly logger: RenewalNoticeCacheLogger;
  private readonly tracer: RenewalNoticeCacheTracer;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RenewalNoticeRecord | undefined>>();

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;
  private invalidations = 0;
  private fallbackLoads = 0;
  private lastBootReport: BootWarmupReport | null = null;

  constructor(options: RenewalNoticeCacheOptions = {}) {
    const merged: RenewalNoticeCacheConfig = {
      ...DEFAULT_RENEWAL_NOTICE_CACHE_CONFIG,
      ...(options.config ?? {}),
    };
    assertPositiveInt(merged.maxEntries, 'maxEntries');
    assertPositiveInt(merged.ttlMs, 'ttlMs');
    assertPositiveInt(merged.bootBatchSize, 'bootBatchSize');
    assertPositiveInt(merged.bootMaxRecords, 'bootMaxRecords');
    assertPositiveInt(merged.bootTimeoutMs, 'bootTimeoutMs');
    if (typeof merged.failOpenOnBootError !== 'boolean') {
      throw new RenewalNoticeCacheError(
        'INVALID_CONFIG',
        'failOpenOnBootError must be a boolean',
        'failOpenOnBootError'
      );
    }

    this.config = Object.freeze(merged);
    this.now = options.now ?? (() => Date.now());
    this.metrics = options.metrics ?? noopRenewalNoticeCacheMetrics;
    this.logger = options.logger ?? noopRenewalNoticeCacheLogger;
    this.tracer = options.tracer ?? noopRenewalNoticeCacheTracer;
  }

  /** Look up a cached renewal notice by its computed cache key. */
  get(key: string): RenewalNoticeRecord | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      this.metrics.recordCacheMiss(key, 'not_found');
      return undefined;
    }

    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      this.misses += 1;
      this.expirations += 1;
      this.evictions += 1;
      this.metrics.recordCacheMiss(key, 'expired');
      this.metrics.recordCacheEviction(key, 'expired');
      return undefined;
    }

    // Refresh LRU order: delete and re-insert at the tail of Map.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    this.metrics.recordCacheHit(key);
    return entry.record;
  }

  /** Look up a cached renewal notice by `(subscriptionId, kind, renewalDate)`. */
  getByTuple(
    subscriptionId: string,
    kind: RenewalNoticeKind,
    renewalDate: string
  ): RenewalNoticeRecord | undefined {
    const key = renewalNoticeCacheKey(subscriptionId, kind, renewalDate);
    return this.get(key);
  }

  /** Insert or update a renewal notice in the bounded LRU cache. */
  set(record: RenewalNoticeRecord): SetCacheResult {
    const normalized = normalizeRenewalNoticeRecord(record);
    const key = renewalNoticeCacheKey(
      normalized.subscriptionId,
      normalized.kind,
      normalized.renewalDate
    );

    const existing = this.entries.get(key);
    const currentNow = this.now();

    if (
      existing &&
      currentNow < existing.expiresAt &&
      existing.record.revision > normalized.revision
    ) {
      return { key, stored: false, reason: 'stale_revision' };
    }

    let evictedKey: string | undefined;
    if (existing) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.config.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions += 1;
        evictedKey = oldestKey;
        this.metrics.recordCacheEviction(oldestKey, 'capacity');
      }
    }

    this.entries.set(key, {
      key,
      record: normalized,
      insertedAt: currentNow,
      expiresAt: currentNow + this.config.ttlMs,
    });

    return { key, stored: true, ...(evictedKey !== undefined ? { evictedKey } : {}) };
  }

  /** Invalidate a single key if present. Returns true if an entry was removed. */
  invalidate(key: string): boolean {
    if (!this.entries.delete(key)) {
      return false;
    }
    this.invalidations += 1;
    this.evictions += 1;
    this.metrics.recordCacheEviction(key, 'invalidated');
    return true;
  }

  /** Invalidate all cached notices for a subscription (e.g. on cancellation/update). */
  invalidateBySubscription(subscriptionId: string): number {
    const sub = assertNonEmptyString(subscriptionId, 'subscriptionId', 'INVALID_KEY');
    const prefix = `renewal-notice:${sub}:`;
    let removed = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        if (this.invalidate(key)) {
          removed += 1;
        }
      }
    }
    return removed;
  }

  /** Remove all expired entries eagerly and return the count purged. */
  pruneExpired(): number {
    const currentNow = this.now();
    let purged = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (currentNow >= entry.expiresAt) {
        this.entries.delete(key);
        this.expirations += 1;
        this.evictions += 1;
        this.metrics.recordCacheEviction(key, 'expired');
        purged += 1;
      }
    }
    return purged;
  }

  /** Clear all cached entries without resetting cumulative counters. */
  clear(): void {
    this.entries.clear();
  }

  /**
   * Warm the cache at worker boot by paginating `source.loadBootBatch` within
   * configured `bootBatchSize`, `bootMaxRecords`, and `bootTimeoutMs` bounds.
   */
  async warmAtBoot(source: RenewalNoticeSource): Promise<BootWarmupReport> {
    const span = this.tracer.startSpan('renewal_notice.cache.boot_warmup', {
      maxEntries: this.config.maxEntries,
      bootBatchSize: this.config.bootBatchSize,
      bootMaxRecords: this.config.bootMaxRecords,
      bootTimeoutMs: this.config.bootTimeoutMs,
    });
    const startedAt = this.now();

    let loaded = 0;
    let skippedInvalid = 0;
    let evicted = 0;
    let truncated = false;
    let cursor: string | undefined = undefined;
    const seenCursors = new Set<string>();

    const finalize = (status: BootWarmupStatus, errorMessage?: string): BootWarmupReport => {
      const durationMs = Math.max(0, this.now() - startedAt);
      const ok = status === 'ok' || status === 'partial';
      const report: BootWarmupReport = Object.freeze({
        ok,
        status,
        loaded,
        skippedInvalid,
        evicted,
        cacheSize: this.entries.size,
        durationMs,
        truncated,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      });
      this.lastBootReport = report;
      this.metrics.recordBootWarmup(report);
      span.end(ok ? 'ok' : 'error', {
        status,
        loaded,
        skippedInvalid,
        evicted,
        durationMs,
      });
      return report;
    };

    try {
      while (loaded < this.config.bootMaxRecords) {
        const elapsed = this.now() - startedAt;
        const remainingMs = this.config.bootTimeoutMs - elapsed;
        if (remainingMs <= 0) {
          truncated = true;
          const msg = `boot warm-up exceeded timeout of ${this.config.bootTimeoutMs}ms`;
          this.logger.warn('renewal_notice.boot_warmup.timeout', {
            loaded,
            skippedInvalid,
            bootTimeoutMs: this.config.bootTimeoutMs,
          });
          if (!this.config.failOpenOnBootError) {
            finalize('timed_out', msg);
            throw new RenewalNoticeCacheError('BOOT_TIMEOUT', msg);
          }
          return finalize('timed_out', msg);
        }

        const remainingCapacity = this.config.bootMaxRecords - loaded;
        const pageLimit = Math.min(this.config.bootBatchSize, remainingCapacity);

        const batch: RenewalNoticeBootBatch = await withTimeout(
          source.loadBootBatch(cursor, pageLimit),
          remainingMs,
          () =>
            new RenewalNoticeCacheError(
              'BOOT_TIMEOUT',
              `boot warm-up batch timed out after ${this.config.bootTimeoutMs}ms`
            )
        );

        for (const item of batch.items) {
          if (loaded >= this.config.bootMaxRecords) {
            truncated = true;
            break;
          }
          try {
            const res = this.set(item);
            if (res.stored) {
              loaded += 1;
            }
            if (res.evictedKey !== undefined) {
              evicted += 1;
            }
          } catch (err) {
            skippedInvalid += 1;
            this.logger.warn('renewal_notice.boot_warmup.invalid_record', {
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (!batch.nextCursor || loaded >= this.config.bootMaxRecords) {
          if (batch.nextCursor && loaded >= this.config.bootMaxRecords) {
            truncated = true;
          }
          break;
        }

        if (seenCursors.has(batch.nextCursor)) {
          truncated = true;
          this.logger.warn('renewal_notice.boot_warmup.duplicate_cursor', {
            cursor: batch.nextCursor,
          });
          break;
        }
        seenCursors.add(batch.nextCursor);
        cursor = batch.nextCursor;
      }

      const status: BootWarmupStatus = truncated || skippedInvalid > 0 ? 'partial' : 'ok';
      this.logger.info('renewal_notice.boot_warmup.completed', {
        status,
        loaded,
        skippedInvalid,
        evicted,
        cacheSize: this.entries.size,
      });
      return finalize(status);
    } catch (err) {
      const isTimeout = err instanceof RenewalNoticeCacheError && err.code === 'BOOT_TIMEOUT';
      const status: BootWarmupStatus = isTimeout ? 'timed_out' : 'failed';
      const message = err instanceof Error ? err.message : String(err);

      this.logger.error('renewal_notice.boot_warmup.failed', {
        status,
        loaded,
        skippedInvalid,
        error: message,
      });

      if (!this.config.failOpenOnBootError) {
        finalize(status, message);
        if (err instanceof RenewalNoticeCacheError) {
          throw err;
        }
        throw new RenewalNoticeCacheError('BOOT_FAILED', `boot warm-up failed: ${message}`);
      }

      return finalize(status, message);
    }
  }

  /**
   * Read from cache, falling back to `source.loadOne` on miss.
   * Concurrent misses for the same key share a single in-flight source call.
   */
  async getOrLoad(
    source: RenewalNoticeSource,
    subscriptionId: string,
    kind: RenewalNoticeKind,
    renewalDate: string
  ): Promise<{ record: RenewalNoticeRecord | undefined; cacheHit: boolean }> {
    const key = renewalNoticeCacheKey(subscriptionId, kind, renewalDate);
    const cached = this.get(key);
    if (cached !== undefined) {
      return { record: cached, cacheHit: true };
    }

    const existingFlight = this.inflight.get(key);
    if (existingFlight) {
      const record = await existingFlight;
      return { record, cacheHit: false };
    }

    const span = this.tracer.startSpan('renewal_notice.cache.fallback_load', { key });
    const startedAt = this.now();

    const loadPromise = (async (): Promise<RenewalNoticeRecord | undefined> => {
      try {
        this.fallbackLoads += 1;
        const loaded = await source.loadOne(subscriptionId, kind, renewalDate);
        const durationMs = Math.max(0, this.now() - startedAt);
        if (!loaded) {
          this.metrics.recordFallbackLoad(key, durationMs, 'miss');
          span.end('ok', { hit: false });
          return undefined;
        }
        const normalized = normalizeRenewalNoticeRecord(loaded);
        this.set(normalized);
        this.metrics.recordFallbackLoad(key, durationMs, 'hit');
        span.end('ok', { hit: true });
        return normalized;
      } catch (err) {
        const durationMs = Math.max(0, this.now() - startedAt);
        const message = err instanceof Error ? err.message : String(err);
        this.metrics.recordFallbackLoad(key, durationMs, 'error');
        span.end('error', { error: message });
        if (err instanceof RenewalNoticeCacheError) {
          throw err;
        }
        throw new RenewalNoticeCacheError(
          'SOURCE_FAILED',
          `failed to load renewal notice for ${key}: ${message}`
        );
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, loadPromise);
    const record = await loadPromise;
    return { record, cacheHit: false };
  }

  /** Return a snapshot of cache health and hit-rate metrics. */
  stats(): RenewalNoticeCacheStats {
    const totalLookups = this.hits + this.misses;
    return Object.freeze({
      size: this.entries.size,
      maxEntries: this.config.maxEntries,
      ttlMs: this.config.ttlMs,
      hits: this.hits,
      misses: this.misses,
      hitRate: totalLookups === 0 ? 0 : this.hits / totalLookups,
      evictions: this.evictions,
      expirations: this.expirations,
      invalidations: this.invalidations,
      fallbackLoads: this.fallbackLoads,
      lastBootReport: this.lastBootReport,
    });
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(onTimeout());
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
