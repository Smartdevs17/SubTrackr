/**
 * backend/prisma/email_reminder.ts
 *
 * Issue #2473: Incremental cache for email reminder state.
 *
 * Provides a time-bounded LRU cache that sits between the middleware and the
 * persistence layer.  On hit the middleware returns immediately; on miss it
 * lazy-loads from the backing store (Prisma or any async loader), caches the
 * result, and proceeds.
 *
 * Design rules:
 *  - Zero new runtime dependencies (no Redis, no external cache library).
 *  - Bounded memory: entries are evicted by count (maxEntries) and by age
 *    (ttlMs).  Both are configurable; sane defaults are exported.
 *  - Thread-safe for single-process Node: all mutations are synchronous
 *    between awaits.
 *  - Observable: hit/miss/evict counters are exposed for metrics.
 */

export interface CacheEntry<T> {
  value: T;
  createdAt: number;
}

export interface EmailReminderCacheOptions {
  /** Maximum cached entries before the least-recently-used is evicted. */
  maxEntries?: number;
  /** Time-to-live in milliseconds; entries older than this are stale. */
  ttlMs?: number;
  /** Injectable clock for testing. */
  now?: () => number;
}

export interface EmailReminderCacheStats {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
}

export const DEFAULT_MAX_ENTRIES = 1024;
export const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class EmailReminderCache<T = unknown> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  hits = 0;
  misses = 0;
  evictions = 0;

  constructor(opts: EmailReminderCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Get a cached value, or `undefined` if absent or stale. */
  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.store.delete(key);
      this.evictions++;
      this.misses++;
      return undefined;
    }
    // Move to end for LRU ordering (Map iteration order = insertion order).
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return entry.value;
  }

  /** Insert or update a cache entry. Evicts oldest if at capacity. */
  set(key: string, value: T): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) {
        this.store.delete(oldest);
        this.evictions++;
      }
    }
    this.store.set(key, { value, createdAt: this.now() });
  }

  /** Remove a specific entry. */
  delete(key: string): boolean {
    return this.store.delete(key);
  }

  /** Remove all entries. */
  clear(): void {
    this.store.clear();
  }

  /** Snapshot of cache metrics. */
  stats(): EmailReminderCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      size: this.store.size,
    };
  }

  /**
   * Lazy-load pattern: return cached value or call `loader`, cache the result,
   * and return it.  Concurrent calls for the same key while the loader is
   * in-flight share the same promise (deduplication).
   */
  private inflight = new Map<string, Promise<T>>();

  async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const promise = loader().then((value) => {
      this.set(key, value);
      this.inflight.delete(key);
      return value;
    }).catch((err) => {
      this.inflight.delete(key);
      throw err;
    });

    this.inflight.set(key, promise);
    return promise;
  }
}
