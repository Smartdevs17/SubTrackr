/**
 * Shared payer resolution with Suspense-like inline boundaries.
 *
 * The "inline" path returns a cached or fallback payer snapshot immediately
 * (no blocking I/O) so callers can render/respond without waiting on the
 * canonical payer record. Slow/authoritative resolution is isolated behind a
 * boundary that can be awaited separately (hydration) and is coalesced per key.
 *
 * This keeps the hot path bounded: cache hit => inline; miss => fallback inline
 * + single in-flight resolve.
 */

export type SharedPayerStatus = 'inline' | 'resolved' | 'fallback';

export interface SharedPayerRecord {
  payerId: string;
  householdId: string;
  displayName: string;
  shareRatio: number; // 0..1
  currency: string;
  updatedAt: string;
}

export interface SharedPayerSnapshot {
  status: SharedPayerStatus;
  payer: SharedPayerRecord;
  source: 'cache' | 'fallback' | 'resolver';
}

export interface SharedPayerBoundaryMetrics {
  inlineHits: number;
  fallbackInline: number;
  resolves: number;
  coalescedResolves: number;
  errors: number;
}

export interface SharedPayerResolver {
  resolve(householdId: string): Promise<SharedPayerRecord | null>;
}

export interface SharedPayerBoundaryOptions {
  resolver: SharedPayerResolver;
  now?: () => Date;
  /** Max age for cached resolved records. Default: 60_000ms. */
  ttlMs?: number;
  logger?: { info?: (m: string, meta?: Record<string, unknown>) => void; warn?: (m: string, meta?: Record<string, unknown>) => void };
  onMetrics?: (m: SharedPayerBoundaryMetrics) => void;
}

const DEFAULT_TTL_MS = 60_000;

function fallbackPayer(householdId: string, now: Date): SharedPayerRecord {
  return {
    payerId: `pending:${householdId}`,
    householdId,
    displayName: 'Shared payer',
    shareRatio: 1,
    currency: 'USD',
    updatedAt: now.toISOString(),
  };
}

export function createSharedPayerBoundary(options: SharedPayerBoundaryOptions) {
  const now = () => options.now?.() ?? new Date();
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const cache = new Map<string, { record: SharedPayerRecord; expiresAt: number }>();
  const inflight = new Map<string, Promise<SharedPayerRecord | null>>();
  let metrics: SharedPayerBoundaryMetrics = { inlineHits: 0, fallbackInline: 0, resolves: 0, coalescedResolves: 0, errors: 0 };

  function emit(): void { options.onMetrics?.({ ...metrics }); }

  function getCached(householdId: string): SharedPayerRecord | null {
    const entry = cache.get(householdId);
    if (!entry) return null;
    if (entry.expiresAt <= now().getTime()) {
      cache.delete(householdId);
      return null;
    }
    return entry.record;
  }

  async function resolveAuthoritative(householdId: string): Promise<SharedPayerRecord | null> {
    const existing = inflight.get(householdId);
    if (existing) {
      metrics = { ...metrics, coalescedResolves: metrics.coalescedResolves + 1 };
      emit();
      return existing;
    }
    const work = Promise.resolve()
      .then(() => options.resolver.resolve(householdId))
      .then((record) => {
        metrics = { ...metrics, resolves: metrics.resolves + 1 };
        if (record) {
          cache.set(householdId, { record, expiresAt: now().getTime() + ttlMs });
          options.logger?.info?.('shared_payer.resolved', { householdId, payerId: record.payerId });
        }
        emit();
        return record;
      })
      .catch((err) => {
        metrics = { ...metrics, errors: metrics.errors + 1 };
        options.logger?.warn?.('shared_payer.resolve_failed', { householdId, message: err instanceof Error ? err.message : String(err) });
        emit();
        return null;
      })
      .finally(() => { inflight.delete(householdId); });
    inflight.set(householdId, work);
    return work;
  }

  return {
    /**
     * Inline boundary read: returns cached record immediately, otherwise a
     * fallback snapshot without blocking. Triggers background hydration.
     */
    readInline(householdId: string): SharedPayerSnapshot {
      const id = String(householdId ?? '').trim();
      if (!id) throw new Error('householdId is required');
      const cached = getCached(id);
      if (cached) {
        metrics = { ...metrics, inlineHits: metrics.inlineHits + 1 };
        emit();
        return { status: 'inline', payer: cached, source: 'cache' };
      }
      metrics = { ...metrics, fallbackInline: metrics.fallbackInline + 1 };
      emit();
      // Fire-and-forget hydration; callers who need authoritative data await hydrate().
      void resolveAuthoritative(id);
      return { status: 'fallback', payer: fallbackPayer(id, now()), source: 'fallback' };
    },

    /** Await authoritative resolution (used outside the inline boundary). */
    async hydrate(householdId: string): Promise<SharedPayerSnapshot> {
      const id = String(householdId ?? '').trim();
      if (!id) throw new Error('householdId is required');
      const cached = getCached(id);
      if (cached) {
        metrics = { ...metrics, inlineHits: metrics.inlineHits + 1 };
        emit();
        return { status: 'resolved', payer: cached, source: 'cache' };
      }
      const record = await resolveAuthoritative(id);
      if (record) return { status: 'resolved', payer: record, source: 'resolver' };
      return { status: 'fallback', payer: fallbackPayer(id, now()), source: 'fallback' };
    },

    invalidate(householdId: string): void {
      cache.delete(String(householdId ?? '').trim());
    },

    getMetrics(): SharedPayerBoundaryMetrics { return { ...metrics }; },
    resetMetrics(): void { metrics = { inlineHits: 0, fallbackInline: 0, resolves: 0, coalescedResolves: 0, errors: 0 }; },
  };
}
