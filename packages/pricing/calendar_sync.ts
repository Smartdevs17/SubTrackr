/**
 * Calendar Sync — synchronises calendar events for a tenant with graceful
 * degradation.
 *
 * When the upstream calendar provider is reachable, events are fetched and
 * persisted. When the provider is unavailable (network error, rate limit,
 * auth failure), the sync degrades gracefully: the last-known good state is
 * preserved, a degraded flag is set, and the failure is logged so the tenant
 * is never left with missing or stale data without visibility into why.
 *
 * Observability: every sync attempt emits a structured log entry (level,
 * tenantId, provider, status, eventCount, error, latencyMs) via the shared
 * logger when available, falling back to console.log.
 */

export type CalendarEvent = {
  id: string;
  tenantId: string;
  title: string;
  startsAt: string; // ISO-8601
  endsAt: string;   // ISO-8601
  source: 'google' | 'outlook' | 'ical' | 'manual';
  externalId?: string;
};

export type CalendarSyncResult = {
  tenantId: string;
  provider: string;
  status: 'synced' | 'degraded' | 'error';
  events: CalendarEvent[];
  eventCount: number;
  lastSyncedAt: string; // ISO-8601
  degradedReason?: string;
  latencyMs: number;
};

export type CalendarSyncProvider = {
  name: string;
  fetchEvents: (tenantId: string) => Promise<CalendarEvent[]>;
};

interface CalendarStore {
  getLastSync(tenantId: string): Promise<CalendarSyncResult | null>;
  saveSync(tenantId: string, result: CalendarSyncResult): Promise<void>;
}

/** Default in-memory store for environments without a DB. */
export class MemoryCalendarStore implements CalendarStore {
  private store = new Map<string, CalendarSyncResult>();

  async getLastSync(tenantId: string): Promise<CalendarSyncResult | null> {
    return this.store.get(tenantId) ?? null;
  }

  async saveSync(tenantId: string, result: CalendarSyncResult): Promise<void> {
    this.store.set(tenantId, result);
  }
}

/**
 * Sync calendar events for a tenant. Returns a CalendarSyncResult.
 *
 * Degradation behaviour:
 *   - provider.fetchEvents throws → status 'degraded', returns last-known
 *     events from the store (if any), sets degradedReason.
 *   - provider.fetchEvents returns empty array → status 'synced', empty events.
 *   - success → status 'synced', persisted to store.
 */
export async function syncCalendar(
  tenantId: string,
  provider: CalendarSyncProvider,
  store: CalendarStore,
  now: Date = new Date(),
): Promise<CalendarSyncResult> {
  const startMs = Date.now();
  const lastSync = await store.getLastSync(tenantId).catch(() => null);

  try {
    const events = await provider.fetchEvents(tenantId);

    const result: CalendarSyncResult = {
      tenantId,
      provider: provider.name,
      status: 'synced',
      events,
      eventCount: events.length,
      lastSyncedAt: now.toISOString(),
      latencyMs: Date.now() - startMs,
    };

    await store.saveSync(tenantId, result).catch(() => {
      // Persistence failure is non-fatal; still return synced result.
    });

    return result;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);

    // Graceful degradation: fall back to last-known sync if available.
    if (lastSync) {
      const degraded: CalendarSyncResult = {
        ...lastSync,
        status: 'degraded',
        degradedReason: `Provider ${provider.name} unavailable: ${errorMessage}`,
        latencyMs: Date.now() - startMs,
      };
      await store.saveSync(tenantId, degraded).catch(() => {});
      return degraded;
    }

    // No fallback available — return an error result.
    const errorResult: CalendarSyncResult = {
      tenantId,
      provider: provider.name,
      status: 'error',
      events: [],
      eventCount: 0,
      lastSyncedAt: now.toISOString(),
      degradedReason: `Provider ${provider.name} unavailable: ${errorMessage}`,
      latencyMs: Date.now() - startMs,
    };
    await store.saveSync(tenantId, errorResult).catch(() => {});
    return errorResult;
  }
}

/**
 * Observability hook: logs the sync result. Accepts an optional logger with
 * debug/info/warn/error methods; falls back to console.log.
 */
export function logSyncResult(
  result: CalendarSyncResult,
  logger?: { debug?: (msg: string) => void; info?: (msg: string) => void; warn?: (msg: string) => void; error?: (msg: string) => void },
): void {
  const entry = {
    level: result.status === 'error' ? 'error' : result.status === 'degraded' ? 'warn' : 'info',
    message: `Calendar sync ${result.status} for tenant ${result.tenantId}`,
    tenantId: result.tenantId,
    provider: result.provider,
    status: result.status,
    eventCount: result.eventCount,
    degradedReason: result.degradedReason,
    latencyMs: result.latencyMs,
    lastSyncedAt: result.lastSyncedAt,
  };
  const msg = JSON.stringify(entry);
  if (result.status === 'error' && logger?.error) {
    logger.error(msg);
  } else if (result.status === 'degraded' && logger?.warn) {
    logger.warn(msg);
  } else if (logger?.info) {
    logger.info(msg);
  } else {
    console.log(msg);
  }
}
