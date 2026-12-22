/**
 * workers/src/handlers/quiet_hours_rule.ts
 *
 * Issue #2479 — Lazy-load quiet hours rules with an incremental cache.
 *
 * Every notification the workers dispatch asks "is this tenant/user inside
 * their quiet-hours window right now?". Fetching the rule from the primary
 * store on each check put a network round-trip on the hot path and produced
 * stampedes when a burst of notifications hit the same key.
 *
 * `createQuietHoursRuleCache` fixes that:
 *  - Lazy: a rule is fetched through the injected `loader` only on first
 *    access for that key. Nothing is loaded at construction time.
 *  - Incremental: per-key entries with TTL and a rule `version`; changes are
 *    applied one key at a time (`applyDelta`, `invalidate`) instead of
 *    flushing the whole cache. A delta older than the cached version is
 *    ignored, and a load that was in flight when a delta/invalidation landed
 *    never overwrites it.
 *  - Bounded: LRU eviction at `maxEntries`.
 *  - Coalesced: concurrent misses for one key share a single loader call.
 *  - Failures are never cached: loader errors and invalid rules propagate as
 *    `QuietHoursRuleError` with a stable `code`. A `null` result ("no rule
 *    configured") is cached for `negativeTtlMs`.
 *  - Compiled: each cached rule keeps its parsed window and a reusable
 *    `Intl.DateTimeFormat`, so a cache hit evaluates without re-parsing.
 *
 * Observability (logger / metrics / tracer) is injected and defaults to
 * no-ops. The clock is injected; there is no ambient I/O or timer.
 */

import {
  parseTime,
  type QuietHoursConfig,
} from '../../../scripts/quiet_hours_rule/quiet-hours-rule';

export type { QuietHoursConfig };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A quiet-hours config plus the monotonically increasing source version. */
export interface QuietHoursRule extends QuietHoursConfig {
  readonly version: number;
}

/** Fetches the rule for a key; resolves `null` when no rule is configured. */
export type QuietHoursRuleLoader = (key: string) => Promise<QuietHoursRule | null>;

/** A single-key change pushed by the rule store (e.g. from a change feed). */
export type QuietHoursRuleDelta =
  | { readonly kind: 'upsert'; readonly key: string; readonly rule: QuietHoursRule }
  | { readonly kind: 'delete'; readonly key: string; readonly version: number };

export type QuietHoursReason = 'no-rule' | 'disabled' | 'within-window' | 'outside-window';

export interface QuietHoursCheck {
  readonly key: string;
  readonly inQuietHours: boolean;
  readonly reason: QuietHoursReason;
  /** Local "HH:mm" in the rule's timezone, or null when no enabled rule applies. */
  readonly localTime: string | null;
  readonly version: number | null;
  readonly source: 'cache' | 'loader';
}

export interface QuietHoursRuleCacheStats {
  readonly size: number;
  readonly inflight: number;
  readonly hits: number;
  readonly misses: number;
  readonly coalesced: number;
  readonly evictions: number;
  readonly expirations: number;
  readonly invalidations: number;
  readonly patches: number;
  readonly stalePatches: number;
  readonly loadErrors: number;
}

export interface QuietHoursRuleLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface QuietHoursRuleMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  histogram(name: string, value: number, tags?: Record<string, string>): void;
}

export interface QuietHoursRuleTracer {
  startSpan(
    name: string,
    attributes?: Record<string, unknown>
  ): { end: (attributes?: Record<string, unknown>) => void };
}

export interface QuietHoursRuleCacheOptions {
  loader: QuietHoursRuleLoader;
  /** TTL for found rules and delete tombstones. Default 300_000 ms. */
  ttlMs?: number;
  /** TTL for "no rule configured" results. Default 60_000 ms; 0 disables. */
  negativeTtlMs?: number;
  /** Maximum cached keys before LRU eviction. Default 10_000. */
  maxEntries?: number;
  /** Epoch-millisecond clock. Default `Date.now`. */
  now?: () => number;
  logger?: QuietHoursRuleLogger;
  metrics?: QuietHoursRuleMetrics;
  tracer?: QuietHoursRuleTracer;
}

export const noopQuietHoursRuleLogger: Readonly<QuietHoursRuleLogger> = Object.freeze({
  info(): void {},
  warn(): void {},
  error(): void {},
});

export const noopQuietHoursRuleMetrics: Readonly<QuietHoursRuleMetrics> = Object.freeze({
  increment(): void {},
  histogram(): void {},
});

export const noopQuietHoursRuleTracer: Readonly<QuietHoursRuleTracer> = Object.freeze({
  startSpan() {
    return { end(): void {} };
  },
});

/** Stable metric names. */
export const QUIET_HOURS_RULE_METRICS = Object.freeze({
  hit: 'quiet_hours_rule.cache.hit',
  miss: 'quiet_hours_rule.cache.miss',
  coalesced: 'quiet_hours_rule.cache.coalesced',
  eviction: 'quiet_hours_rule.cache.eviction',
  invalidation: 'quiet_hours_rule.cache.invalidation',
  patch: 'quiet_hours_rule.cache.patch',
  loadError: 'quiet_hours_rule.load.error',
  loadLatency: 'quiet_hours_rule.load.latency_ms',
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type QuietHoursRuleErrorCode =
  | 'INVALID_KEY'
  | 'INVALID_RULE'
  | 'INVALID_TIME'
  | 'INVALID_OPTIONS'
  | 'LOAD_FAILED';

export class QuietHoursRuleError extends Error {
  readonly code: QuietHoursRuleErrorCode;
  readonly field?: string;
  readonly key?: string;
  readonly underlying?: unknown;

  constructor(
    code: QuietHoursRuleErrorCode,
    message: string,
    details: { field?: string; key?: string; underlying?: unknown } = {}
  ) {
    super(message);
    this.name = 'QuietHoursRuleError';
    this.code = code;
    this.field = details.field;
    this.key = details.key;
    this.underlying = details.underlying;
    Object.setPrototypeOf(this, QuietHoursRuleError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Validation and evaluation
// ---------------------------------------------------------------------------

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A validated rule with its window pre-parsed and a reusable formatter. */
export interface CompiledQuietHoursRule {
  readonly config: QuietHoursConfig;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly formatter: Intl.DateTimeFormat;
}

function invalid(field: string, message: string): QuietHoursRuleError {
  return new QuietHoursRuleError('INVALID_RULE', message, { field });
}

/** Validate and compile a config. Throws `QuietHoursRuleError('INVALID_RULE')`. */
export function compileQuietHoursRule(input: unknown): CompiledQuietHoursRule {
  if (!input || typeof input !== 'object') throw invalid('rule', 'rule must be an object');
  const config = input as QuietHoursConfig;
  if (typeof config.tenantId !== 'string' || !config.tenantId.trim()) {
    throw invalid('tenantId', 'tenantId must be a non-empty string');
  }
  if (typeof config.enabled !== 'boolean') throw invalid('enabled', 'enabled must be a boolean');
  for (const field of ['startTime', 'endTime'] as const) {
    if (typeof config[field] !== 'string' || !HH_MM.test(config[field])) {
      throw invalid(field, `${field} must be in HH:mm 24-hour format`);
    }
  }
  if (typeof config.timezone !== 'string' || !config.timezone.trim()) {
    throw invalid('timezone', 'timezone must be a non-empty IANA name');
  }
  let formatter: Intl.DateTimeFormat;
  try {
    // hourCycle h23 avoids engines that render midnight as "24:xx" for hour12:false.
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: config.timezone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    throw invalid('timezone', `unknown timezone: ${config.timezone}`);
  }
  return {
    config,
    startMinutes: parseTime(config.startTime),
    endMinutes: parseTime(config.endTime),
    formatter,
  };
}

interface VersionedRule {
  readonly rule: QuietHoursRule;
  readonly compiled: CompiledQuietHoursRule;
}

function compileVersionedRule(input: unknown): VersionedRule {
  const compiled = compileQuietHoursRule(input);
  const version = (compiled.config as QuietHoursRule).version;
  if (!Number.isInteger(version) || version < 0) {
    throw invalid('version', 'version must be a non-negative integer');
  }
  // Frozen copy: later mutation of the loader's object cannot corrupt the cache.
  const rule: QuietHoursRule = Object.freeze({ ...(compiled.config as QuietHoursRule) });
  return { rule, compiled: { ...compiled, config: rule } };
}

/** Validate a cacheable rule (config + non-negative integer `version`). */
export function validateQuietHoursRule(input: unknown): QuietHoursRule {
  return compileVersionedRule(input).rule;
}

function assertDate(at: unknown): Date {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new QuietHoursRuleError('INVALID_TIME', 'at must be a valid Date', { field: 'at' });
  }
  return at;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Evaluate a compiled rule. Window semantics match `evaluateQuietHours` in
 * scripts/quiet_hours_rule: start inclusive, end exclusive, `end < start` is an
 * overnight window crossing midnight, `start === end` means all day.
 */
export function evaluateCompiledQuietHours(
  compiled: CompiledQuietHoursRule,
  at: Date
): { inQuietHours: boolean; reason: Exclude<QuietHoursReason, 'no-rule'>; localTime: string | null } {
  assertDate(at);
  if (!compiled.config.enabled) return { inQuietHours: false, reason: 'disabled', localTime: null };
  let hour = 0;
  let minute = 0;
  for (const part of compiled.formatter.formatToParts(at)) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  const nowMinutes = hour * 60 + minute;
  const { startMinutes: start, endMinutes: end } = compiled;
  const inQuietHours =
    start < end
      ? nowMinutes >= start && nowMinutes < end
      : start > end
        ? nowMinutes >= start || nowMinutes < end
        : true;
  return {
    inQuietHours,
    reason: inQuietHours ? 'within-window' : 'outside-window',
    localTime: `${pad(hour)}:${pad(minute)}`,
  };
}

/** Is `at` inside the rule's quiet-hours window? Validates both arguments. */
export function isWithinQuietHours(rule: QuietHoursConfig, at: Date): boolean {
  return evaluateCompiledQuietHours(compileQuietHoursRule(rule), at).inQuietHours;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

interface Entry {
  readonly rule: QuietHoursRule | null;
  readonly compiled: CompiledQuietHoursRule | null;
  readonly version: number;
  readonly expiresAt: number;
}

interface Inflight {
  promise: Promise<Entry> | null;
  superseded: boolean;
}

function assertKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim()) {
    throw new QuietHoursRuleError('INVALID_KEY', 'key must be a non-empty string', { field: 'key' });
  }
  return key.trim();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createQuietHoursRuleCache(options: QuietHoursRuleCacheOptions) {
  if (!options || typeof options.loader !== 'function') {
    throw new QuietHoursRuleError('INVALID_OPTIONS', 'loader must be a function', { field: 'loader' });
  }
  const ttlMs = options.ttlMs ?? 300_000;
  const negativeTtlMs = options.negativeTtlMs ?? 60_000;
  const maxEntries = options.maxEntries ?? 10_000;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new QuietHoursRuleError('INVALID_OPTIONS', 'ttlMs must be > 0', { field: 'ttlMs' });
  }
  if (!Number.isFinite(negativeTtlMs) || negativeTtlMs < 0) {
    throw new QuietHoursRuleError('INVALID_OPTIONS', 'negativeTtlMs must be >= 0', { field: 'negativeTtlMs' });
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new QuietHoursRuleError('INVALID_OPTIONS', 'maxEntries must be a positive integer', { field: 'maxEntries' });
  }
  const loader = options.loader;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? noopQuietHoursRuleLogger;
  const metrics = options.metrics ?? noopQuietHoursRuleMetrics;
  const tracer = options.tracer ?? noopQuietHoursRuleTracer;
  const M = QUIET_HOURS_RULE_METRICS;

  /** Map insertion order doubles as LRU order (oldest first). */
  const entries = new Map<string, Entry>();
  const inflight = new Map<string, Inflight>();
  const counters = {
    hits: 0, misses: 0, coalesced: 0, evictions: 0, expirations: 0,
    invalidations: 0, patches: 0, stalePatches: 0, loadErrors: 0,
  };

  function makeEntry(versioned: VersionedRule | null): Entry {
    return {
      rule: versioned ? versioned.rule : null,
      compiled: versioned ? versioned.compiled : null,
      version: versioned ? versioned.rule.version : 0,
      expiresAt: now() + (versioned ? ttlMs : negativeTtlMs),
    };
  }

  function store(key: string, entry: Entry): void {
    entries.delete(key);
    if (entry.expiresAt <= now()) return; // e.g. negativeTtlMs = 0
    entries.set(key, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value as string;
      entries.delete(oldest);
      counters.evictions += 1;
      metrics.increment(M.eviction, 1, { reason: 'capacity' });
    }
  }

  function lookup(key: string): Entry | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    entries.delete(key);
    if (entry.expiresAt <= now()) {
      counters.expirations += 1;
      metrics.increment(M.eviction, 1, { reason: 'expired' });
      return undefined;
    }
    entries.set(key, entry); // touch: move to most-recently-used
    return entry;
  }

  function supersede(key: string): void {
    const pending = inflight.get(key);
    if (pending) pending.superseded = true;
  }

  async function runLoad(key: string, record: Inflight): Promise<Entry> {
    const startedAt = now();
    const span = tracer.startSpan('quiet_hours_rule.load', { key });
    try {
      let raw: QuietHoursRule | null;
      try {
        raw = await loader(key);
      } catch (err) {
        throw new QuietHoursRuleError('LOAD_FAILED', `quiet hours rule load failed: ${errorMessage(err)}`, {
          key,
          underlying: err,
        });
      }
      const entry = makeEntry(raw === null || raw === undefined ? null : compileVersionedRule(raw));
      const durationMs = now() - startedAt;
      const outcome = entry.rule ? 'found' : 'absent';
      metrics.histogram(M.loadLatency, durationMs, { outcome });
      span.end({ outcome, durationMs, version: entry.version });
      if (record.superseded) {
        // A delta or invalidation landed mid-load: never overwrite it.
        logger.info('quiet_hours_rule.load_discarded', { key, version: entry.version });
        return lookup(key) ?? entry;
      }
      store(key, entry);
      logger.info('quiet_hours_rule.loaded', { key, outcome, version: entry.version, durationMs });
      return entry;
    } catch (err) {
      const error =
        err instanceof QuietHoursRuleError
          ? new QuietHoursRuleError(err.code, err.message, { field: err.field, key, underlying: err.underlying })
          : new QuietHoursRuleError('LOAD_FAILED', errorMessage(err), { key, underlying: err });
      const durationMs = now() - startedAt;
      counters.loadErrors += 1;
      metrics.increment(M.loadError, 1, { code: error.code });
      metrics.histogram(M.loadLatency, durationMs, { outcome: 'error' });
      span.end({ outcome: 'error', code: error.code, durationMs });
      logger.warn('quiet_hours_rule.load_failed', { key, code: error.code, message: error.message });
      throw error;
    } finally {
      if (inflight.get(key) === record) inflight.delete(key);
    }
  }

  function load(key: string): Promise<Entry> {
    const existing = inflight.get(key);
    // Never join a superseded load: it predates an invalidation and won't be cached.
    if (existing && existing.promise && !existing.superseded) {
      counters.coalesced += 1;
      metrics.increment(M.coalesced);
      return existing.promise;
    }
    const record: Inflight = { promise: null, superseded: false };
    inflight.set(key, record); // registered before the loader runs (sync throws are safe)
    record.promise = runLoad(key, record);
    return record.promise;
  }

  async function resolve(rawKey: string): Promise<{ key: string; entry: Entry; source: 'cache' | 'loader' }> {
    const key = assertKey(rawKey);
    const hit = lookup(key);
    if (hit) {
      counters.hits += 1;
      metrics.increment(M.hit);
      return { key, entry: hit, source: 'cache' };
    }
    counters.misses += 1;
    metrics.increment(M.miss);
    return { key, entry: await load(key), source: 'loader' };
  }

  return Object.freeze({
    /** Cached rule for `key`, loading it on first access. `null` = no rule. */
    async get(key: string): Promise<QuietHoursRule | null> {
      return (await resolve(key)).entry.rule;
    },

    /** Lazily resolve the rule and evaluate it at `at` (default: injected clock). */
    async isQuiet(key: string, at?: Date): Promise<QuietHoursCheck> {
      const when = at === undefined ? new Date(now()) : assertDate(at);
      const { key: k, entry, source } = await resolve(key);
      if (!entry.compiled) {
        return { key: k, inQuietHours: false, reason: 'no-rule', localTime: null, version: null, source };
      }
      return { key: k, ...evaluateCompiledQuietHours(entry.compiled, when), version: entry.version, source };
    },

    /**
     * Apply one change without touching other keys. Returns false (and keeps
     * the cache as is) when the delta is older than the cached version.
     */
    applyDelta(delta: QuietHoursRuleDelta): boolean {
      const key = assertKey(delta?.key);
      const versioned = delta.kind === 'upsert' ? compileVersionedRule(delta.rule) : null;
      const version = versioned ? versioned.rule.version : delta.kind === 'delete' ? delta.version : NaN;
      if (!versioned && (!Number.isInteger(version) || version < 0)) {
        throw new QuietHoursRuleError('INVALID_RULE', 'delta must be an upsert or a delete with a version', {
          field: 'version',
          key,
        });
      }
      const current = entries.get(key);
      if (current && current.version > version) {
        counters.stalePatches += 1;
        metrics.increment(M.patch, 1, { result: 'stale' });
        logger.info('quiet_hours_rule.stale_delta_ignored', { key, version, cachedVersion: current.version });
        return false;
      }
      supersede(key);
      // Delete tombstones use the full TTL so late, older loads cannot resurrect the rule.
      store(key, { ...makeEntry(versioned), version, expiresAt: now() + ttlMs });
      counters.patches += 1;
      metrics.increment(M.patch, 1, { result: 'applied', kind: delta.kind });
      return true;
    },

    /** Drop one key; the next access reloads it. In-flight loads are discarded. */
    invalidate(key: string): boolean {
      const k = assertKey(key);
      supersede(k);
      const removed = entries.delete(k);
      counters.invalidations += 1;
      metrics.increment(M.invalidation, 1, { scope: 'key' });
      return removed;
    },

    /** Drop everything (e.g. on store failover). */
    clear(): void {
      for (const record of inflight.values()) record.superseded = true;
      entries.clear();
      counters.invalidations += 1;
      metrics.increment(M.invalidation, 1, { scope: 'all' });
    },

    /** Read without loading, LRU touch or metrics. `undefined` = not cached. */
    peek(key: string): QuietHoursRule | null | undefined {
      const entry = entries.get(assertKey(key));
      return entry && entry.expiresAt > now() ? entry.rule : undefined;
    },

    stats(): QuietHoursRuleCacheStats {
      return { size: entries.size, inflight: inflight.size, ...counters };
    },
  });
}

export type QuietHoursRuleCache = ReturnType<typeof createQuietHoursRuleCache>;
