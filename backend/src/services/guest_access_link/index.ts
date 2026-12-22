/**
 * Boot-time inlined guest access links (issue #2470).
 *
 * Resolving a guest access link per request costs a database round-trip
 * (`SELECT ... FROM guest_access_links WHERE token_hash = $1`), which shows up
 * as tail latency on the guest view hot path. Instead, a worker calls
 * `bootGuestAccessLinks` once at boot: links are streamed from an injected
 * source, validated, and inlined into an immutable in-memory index keyed by
 * SHA-256 token hash (raw tokens are never held). `resolve` is then a hash +
 * Map lookup with expiry checked against the request clock. `refresh` reloads
 * and atomically swaps the snapshot; a failed refresh never leaves a partial
 * index behind.
 *
 * Hashing and token rules are reused from `packages/subscriptions/guest_access_link`.
 * Observability hooks (logger / metrics / tracer) default to no-ops.
 */
import { hashGuestAccessToken } from '../../../../packages/subscriptions/guest_access_link';
import type {
  BootGuestAccessLinksOptions,
  GuestAccessBootErrorCode,
  GuestAccessBootStats,
  GuestAccessFailureMode,
  GuestAccessInlineLogger,
  GuestAccessInlineMetrics,
  GuestAccessInlineTracer,
  GuestAccessLinkPage,
  GuestAccessLinkRegistry,
  GuestAccessLinkSnapshot,
  GuestAccessLinkSource,
  GuestAccessLinkSourceRecord,
  GuestAccessRefreshResult,
  GuestAccessResolution,
  GuestAccessScope,
  InlinedGuestAccessLink,
} from './types';

export * from './types';

/** Raw token shape accepted by the guest-links route (base64url, 32 bytes). */
export const GUEST_ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,50}$/;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const ALLOWED_SCOPES: ReadonlyArray<GuestAccessScope> = ['read:subscription', 'read:invoices', 'read:usage'];
const DEFAULT_SCOPES: ReadonlyArray<GuestAccessScope> = Object.freeze(['read:subscription'] as GuestAccessScope[]);
export const DEFAULT_BOOT_BUDGET_MS = 5_000;
export const DEFAULT_MAX_LINKS = 100_000;

export class GuestAccessBootError extends Error {
  readonly code: GuestAccessBootErrorCode;
  cause?: unknown;

  constructor(code: GuestAccessBootErrorCode, message: string, cause?: unknown) {
    super(message);
    Object.setPrototypeOf(this, GuestAccessBootError.prototype);
    this.name = 'GuestAccessBootError';
    this.code = code;
    this.cause = cause;
  }
}

const NOOP_LOGGER: GuestAccessInlineLogger = { info: () => undefined, warn: () => undefined };
const NOOP_METRICS: GuestAccessInlineMetrics = { increment: () => undefined };
const NOOP_TRACER: GuestAccessInlineTracer = { startSpan: () => ({ end: () => undefined }) };

export type GuestAccessRecordClassification =
  | { kind: 'active'; link: InlinedGuestAccessLink }
  | { kind: 'revoked'; id: string; tokenHash: string }
  | { kind: 'skip'; reason: 'invalid' | 'expired' | 'exhausted'; id?: string; detail?: string };

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && value.length > 0) return Date.parse(value);
  return NaN;
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Pure validation/classification of one source record at `nowMs`. */
export function classifyGuestAccessLinkRecord(record: unknown, nowMs: number): GuestAccessRecordClassification {
  const r = record as Partial<GuestAccessLinkSourceRecord> | null;
  const invalid = (detail: string): GuestAccessRecordClassification => ({
    kind: 'skip',
    reason: 'invalid',
    id: r && isNonEmpty(r.id) ? r.id : undefined,
    detail,
  });
  if (!r || typeof r !== 'object') return invalid('record must be an object');
  if (!isNonEmpty(r.id)) return invalid('id must be a non-empty string');
  if (typeof r.tokenHash !== 'string' || !TOKEN_HASH_PATTERN.test(r.tokenHash)) {
    return invalid('tokenHash must be a lowercase hex SHA-256 digest');
  }
  if (!isNonEmpty(r.resourceId)) return invalid('resourceId must be a non-empty string');
  const expiresAtMs = toMs(r.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return invalid('expiresAt must be a valid timestamp');
  if (r.revokedAt !== undefined && r.revokedAt !== null && !Number.isFinite(toMs(r.revokedAt))) {
    return invalid('revokedAt must be a valid timestamp when set');
  }
  let scopes = DEFAULT_SCOPES;
  if (r.scopes !== undefined) {
    if (!Array.isArray(r.scopes) || r.scopes.length === 0) return invalid('scopes must be a non-empty array');
    for (const scope of r.scopes) {
      if (ALLOWED_SCOPES.indexOf(scope) === -1) return invalid(`unsupported scope: ${String(scope)}`);
    }
    scopes = Object.freeze(Array.from(new Set(r.scopes)));
  }
  if (r.revokedAt !== undefined && r.revokedAt !== null) {
    return { kind: 'revoked', id: r.id, tokenHash: r.tokenHash };
  }
  if (expiresAtMs <= nowMs) return { kind: 'skip', reason: 'expired', id: r.id };
  if (typeof r.maxUses === 'number' && (r.useCount ?? 0) >= r.maxUses) {
    return { kind: 'skip', reason: 'exhausted', id: r.id };
  }
  const link: InlinedGuestAccessLink = Object.freeze({
    id: r.id,
    tokenHash: r.tokenHash,
    resourceId: r.resourceId,
    expiresAtMs,
    scopes,
    ...(isNonEmpty(r.region) ? { region: r.region } : {}),
  });
  return { kind: 'active', link };
}

/** Source over an in-memory record list, split into pages. */
export function sourceFromRecords(
  records: ReadonlyArray<GuestAccessLinkSourceRecord>,
  pageSize = 500
): GuestAccessLinkSource {
  return () => {
    const pages: GuestAccessLinkPage[] = [];
    for (let i = 0; i < records.length; i += pageSize) pages.push(records.slice(i, i + pageSize));
    return pages;
  };
}

/** Source over a cursor-paged loader (e.g. keyset-paginated SQL). */
export function sourceFromPagedLoader(
  fetchPage: (cursor: string | undefined) => Promise<{ items: GuestAccessLinkPage; nextCursor?: string | null }>
): GuestAccessLinkSource {
  return () => {
    let cursor: string | undefined;
    let done = false;
    const iterator: AsyncIterator<GuestAccessLinkPage> = {
      next: async () => {
        if (done) return { done: true, value: undefined };
        const page = await fetchPage(cursor);
        cursor = page.nextCursor ?? undefined;
        done = !cursor;
        return { done: false, value: page.items };
      },
    };
    return { [Symbol.asyncIterator]: () => iterator };
  };
}

interface InlineIndex {
  active: Map<string, InlinedGuestAccessLink>;
  revoked: Map<string, string>;
  conflicted: Set<string>;
}

interface RegistryState {
  snapshot: GuestAccessLinkSnapshot;
  index: InlineIndex;
}

interface NormalizedOptions {
  source: GuestAccessLinkSource;
  bootBudgetMs: number;
  maxLinks: number;
  failureMode: GuestAccessFailureMode;
  now: () => Date;
  logger: GuestAccessInlineLogger;
  metrics: GuestAccessInlineMetrics;
  tracer: GuestAccessInlineTracer;
}

type AnyIterator = {
  next(): IteratorResult<GuestAccessLinkPage> | Promise<IteratorResult<GuestAccessLinkPage>>;
  return?(): unknown;
};

function normalizeOptions(options: BootGuestAccessLinksOptions): NormalizedOptions {
  if (!options || typeof options.source !== 'function') {
    throw new GuestAccessBootError('INVALID_OPTIONS', 'source must be a function');
  }
  const bootBudgetMs = options.bootBudgetMs ?? DEFAULT_BOOT_BUDGET_MS;
  if (!Number.isFinite(bootBudgetMs) || bootBudgetMs <= 0) {
    throw new GuestAccessBootError('INVALID_OPTIONS', 'bootBudgetMs must be a positive number');
  }
  const maxLinks = options.maxLinks ?? DEFAULT_MAX_LINKS;
  if (!Number.isInteger(maxLinks) || maxLinks <= 0) {
    throw new GuestAccessBootError('INVALID_OPTIONS', 'maxLinks must be a positive integer');
  }
  const failureMode = options.failureMode ?? 'strict';
  if (failureMode !== 'strict' && failureMode !== 'degraded') {
    throw new GuestAccessBootError('INVALID_OPTIONS', `unsupported failureMode: ${String(failureMode)}`);
  }
  return {
    source: options.source,
    bootBudgetMs,
    maxLinks,
    failureMode,
    now: options.now ?? (() => new Date()),
    logger: options.logger ?? NOOP_LOGGER,
    metrics: options.metrics ?? NOOP_METRICS,
    tracer: options.tracer ?? NOOP_TRACER,
  };
}

function emptyStats(): GuestAccessBootStats {
  return {
    loaded: 0, inlined: 0, skippedInvalid: 0, skippedExpired: 0, skippedRevoked: 0,
    skippedExhausted: 0, duplicates: 0, conflicts: 0, pages: 0, durationMs: 0,
  };
}

function makeState(version: number, bootedAt: Date, degraded: boolean, stats: GuestAccessBootStats, index: InlineIndex): RegistryState {
  const snapshot: GuestAccessLinkSnapshot = Object.freeze({
    version,
    bootedAt: bootedAt.toISOString(),
    degraded,
    size: index.active.size,
    stats: Object.freeze({ ...stats }),
    get: (tokenHash: string) => index.active.get(tokenHash),
  });
  return { snapshot, index };
}

function openIterator(iterable: unknown): AnyIterator {
  const it = iterable as { [Symbol.asyncIterator]?: () => AnyIterator; [Symbol.iterator]?: () => AnyIterator } | null;
  if (it && typeof it[Symbol.asyncIterator] === 'function') return it[Symbol.asyncIterator]!();
  if (it && typeof it[Symbol.iterator] === 'function') return it[Symbol.iterator]!();
  throw new GuestAccessBootError('SOURCE_FAILED', 'source must return an iterable of pages');
}

function withDeadline<T>(work: Promise<T>, ms: number, budgetMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new GuestAccessBootError('BOOT_TIMEOUT', `guest access link boot exceeded ${budgetMs}ms budget`)),
      Math.max(0, ms)
    );
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

function toBootError(err: unknown): GuestAccessBootError {
  if (err instanceof GuestAccessBootError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new GuestAccessBootError('SOURCE_FAILED', `guest access link source failed: ${message}`, err);
}

function ingest(record: unknown, nowMs: number, index: InlineIndex, idByHash: Map<string, string>, stats: GuestAccessBootStats): void {
  const c = classifyGuestAccessLinkRecord(record, nowMs);
  if (c.kind === 'skip') {
    if (c.reason === 'invalid') stats.skippedInvalid += 1;
    else if (c.reason === 'expired') stats.skippedExpired += 1;
    else stats.skippedExhausted += 1;
    return;
  }
  const id = c.kind === 'active' ? c.link.id : c.id;
  const hash = c.kind === 'active' ? c.link.tokenHash : c.tokenHash;
  const firstId = idByHash.get(hash);
  if (firstId !== undefined) {
    if (firstId === id && !index.conflicted.has(hash)) {
      stats.duplicates += 1; // overlapping pages: first occurrence wins
      return;
    }
    // Two links claim one token hash: fail closed for that token.
    stats.conflicts += 1;
    index.active.delete(hash);
    index.revoked.delete(hash);
    index.conflicted.add(hash);
    return;
  }
  idByHash.set(hash, id);
  if (c.kind === 'active') index.active.set(hash, c.link);
  else {
    stats.skippedRevoked += 1;
    index.revoked.set(hash, id);
  }
}

async function loadState(cfg: NormalizedOptions, version: number, phase: 'boot' | 'refresh'): Promise<RegistryState> {
  const span = cfg.tracer.startSpan('guest_access_link.inline_load', { phase, version });
  const startedAt = cfg.now();
  const startMs = startedAt.getTime();
  const stats = emptyStats();
  const index: InlineIndex = { active: new Map(), revoked: new Map(), conflicted: new Set() };
  const idByHash = new Map<string, string>();
  let iterator: AnyIterator | undefined;
  try {
    iterator = openIterator(cfg.source());
    for (;;) {
      const remaining = cfg.bootBudgetMs - (cfg.now().getTime() - startMs);
      if (remaining <= 0) {
        throw new GuestAccessBootError('BOOT_TIMEOUT', `guest access link boot exceeded ${cfg.bootBudgetMs}ms budget`);
      }
      const step = await withDeadline(Promise.resolve(iterator.next()), remaining, cfg.bootBudgetMs);
      if (step.done) break;
      const page = step.value;
      if (!Array.isArray(page)) throw new GuestAccessBootError('SOURCE_FAILED', 'source page must be an array');
      stats.pages += 1;
      if (stats.loaded + page.length > cfg.maxLinks) {
        throw new GuestAccessBootError('MAX_LINKS_EXCEEDED', `source yielded more than ${cfg.maxLinks} guest access links`);
      }
      stats.loaded += page.length;
      for (let i = 0; i < page.length; i += 1) ingest(page[i], startMs, index, idByHash, stats);
    }
    stats.inlined = index.active.size;
    stats.durationMs = Math.max(0, cfg.now().getTime() - startMs);
    const tags = { phase, outcome: 'ok' };
    cfg.metrics.timing?.('guest_access_link.inline_boot_duration_ms', stats.durationMs, tags);
    cfg.metrics.increment('guest_access_link.inline_boot_total', 1, tags);
    cfg.metrics.gauge?.('guest_access_link.inline_links', stats.inlined);
    const skipped: Array<[string, number]> = [
      ['invalid', stats.skippedInvalid], ['expired', stats.skippedExpired], ['revoked', stats.skippedRevoked],
      ['exhausted', stats.skippedExhausted], ['duplicate', stats.duplicates], ['conflict', stats.conflicts],
    ];
    for (const [reason, count] of skipped) {
      if (count > 0) cfg.metrics.increment('guest_access_link.inline_skipped_total', count, { reason });
    }
    if (stats.skippedInvalid > 0 || stats.conflicts > 0) {
      cfg.logger.warn('guest_access_link.inline_records_rejected', {
        phase, version, invalid: stats.skippedInvalid, conflicts: stats.conflicts,
      });
    }
    cfg.logger.info('guest_access_link.inline_boot_completed', { phase, version, ...stats });
    span.setAttribute?.('inlined', stats.inlined);
    span.setAttribute?.('duration_ms', stats.durationMs);
    return makeState(version, startedAt, false, stats, index);
  } catch (err) {
    if (iterator && typeof iterator.return === 'function') {
      try {
        Promise.resolve(iterator.return()).catch(() => undefined);
      } catch {
        /* best effort close */
      }
    }
    const bootErr = toBootError(err);
    const durationMs = Math.max(0, cfg.now().getTime() - startMs);
    cfg.metrics.timing?.('guest_access_link.inline_boot_duration_ms', durationMs, { phase, outcome: 'error' });
    cfg.metrics.increment('guest_access_link.inline_boot_failures_total', 1, {
      phase, code: bootErr.code, mode: cfg.failureMode,
    });
    (cfg.logger.error ?? cfg.logger.warn).call(cfg.logger, 'guest_access_link.inline_boot_failed', {
      phase, version, code: bootErr.code, message: bootErr.message, durationMs, failureMode: cfg.failureMode,
    });
    span.recordError?.(bootErr);
    throw bootErr;
  } finally {
    span.end();
  }
}

/**
 * Load all active guest access links once and return an in-memory registry.
 * Rejects with `GuestAccessBootError` in strict mode; in degraded mode resolves
 * with an empty, `degraded: true` snapshot instead.
 */
export async function bootGuestAccessLinks(options: BootGuestAccessLinksOptions): Promise<GuestAccessLinkRegistry> {
  const cfg = normalizeOptions(options);
  let state: RegistryState;
  try {
    state = await loadState(cfg, 1, 'boot');
  } catch (err) {
    if (cfg.failureMode === 'strict') throw err;
    cfg.logger.warn('guest_access_link.inline_boot_degraded', { reason: (err as GuestAccessBootError).code });
    state = makeState(1, cfg.now(), true, emptyStats(), { active: new Map(), revoked: new Map(), conflicted: new Set() });
  }

  let inflight: Promise<GuestAccessRefreshResult> | null = null;

  const runRefresh = async (): Promise<GuestAccessRefreshResult> => {
    const nextVersion = state.snapshot.version + 1;
    try {
      const next = await loadState(cfg, nextVersion, 'refresh');
      state = next; // single assignment: readers see old or new, never partial
      return { swapped: true, degraded: false, stats: next.snapshot.stats };
    } catch (err) {
      if (cfg.failureMode === 'strict') throw err;
      const prev = state;
      state = makeState(nextVersion, new Date(prev.snapshot.bootedAt), true, prev.snapshot.stats, prev.index);
      cfg.logger.warn('guest_access_link.inline_refresh_degraded', {
        reason: (err as GuestAccessBootError).code, keptVersion: prev.snapshot.version,
      });
      return { swapped: false, degraded: true, stats: state.snapshot.stats, error: err as Error };
    }
  };

  const registry: GuestAccessLinkRegistry = {
    resolve(token: string, now?: Date): GuestAccessResolution {
      const record = (outcome: string) =>
        cfg.metrics.increment('guest_access_link.inline_resolve_total', 1, { outcome });
      const trimmed = typeof token === 'string' ? token.trim() : '';
      if (!GUEST_ACCESS_TOKEN_PATTERN.test(trimmed)) {
        record('invalid');
        return { status: 'invalid', reason: 'malformed_token' };
      }
      const hash = hashGuestAccessToken(trimmed);
      const { index } = state;
      if (index.conflicted.has(hash)) {
        record('invalid');
        return { status: 'invalid', reason: 'conflict' };
      }
      const link = index.active.get(hash);
      if (link) {
        const nowMs = (now ?? cfg.now()).getTime();
        if (link.expiresAtMs <= nowMs) {
          record('expired');
          return { status: 'expired', linkId: link.id };
        }
        record('hit');
        return { status: 'ok', link };
      }
      const revokedId = index.revoked.get(hash);
      if (revokedId !== undefined) {
        record('revoked');
        return { status: 'revoked', linkId: revokedId };
      }
      record('miss');
      return { status: 'unknown' };
    },
    snapshot: () => state.snapshot,
    get degraded() {
      return state.snapshot.degraded;
    },
    refresh(): Promise<GuestAccessRefreshResult> {
      if (inflight) return inflight;
      const current = runRefresh();
      inflight = current;
      const clear = () => {
        if (inflight === current) inflight = null;
      };
      current.then(clear, clear);
      return current;
    },
  };
  return Object.freeze(registry);
}
