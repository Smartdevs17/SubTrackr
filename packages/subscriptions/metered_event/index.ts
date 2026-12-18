/**
 * Metered usage event model + in-memory ledger with a hot cache.
 *
 * "Turbo cache": aggregates are memoized per subscription+window so repeated
 * reads (billing, dashboards) avoid re-scanning the full event log.
 */
export type MeteredEventSource = 'api' | 'import' | 'system';

export interface MeteredEventInput {
  id: string;
  subscriptionId: string;
  meter: string;
  quantity: number;
  occurredAt: string; // ISO-8601
  source?: MeteredEventSource;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface MeteredEvent extends MeteredEventInput {
  source: MeteredEventSource;
  recordedAt: string;
}

export interface MeteredEventWindow {
  subscriptionId: string;
  meter?: string;
  from?: string;
  to?: string;
}

export interface MeteredAggregate {
  subscriptionId: string;
  meter: string;
  totalQuantity: number;
  eventCount: number;
  from?: string;
  to?: string;
}

export interface MeteredEventLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface MeteredEventMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface MeteredEventLedgerOptions {
  now?: () => Date;
  logger?: MeteredEventLogger;
  metrics?: MeteredEventMetrics;
  /** Max cached aggregate entries. Oldest inserted entries are evicted first. */
  cacheMaxEntries?: number;
}

export class MeteredEventError extends Error {
  readonly code: 'INVALID_EVENT' | 'DUPLICATE_EVENT';

  constructor(code: MeteredEventError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'MeteredEventError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MeteredEventError('INVALID_EVENT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertIsoDate(value: unknown, field: string): string {
  const s = assertNonEmptyString(value, field);
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new MeteredEventError('INVALID_EVENT', `${field} must be an ISO-8601 date`);
  }
  return new Date(ms).toISOString();
}

function assertQuantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MeteredEventError('INVALID_EVENT', 'quantity must be a positive finite number');
  }
  return value;
}

function normalizeMetadata(
  value: unknown
): Record<string, string | number | boolean | null> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new MeteredEventError('INVALID_EVENT', 'metadata must be an object');
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(value)) {
    if (
      v === null ||
      typeof v === 'string' ||
      typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v))
    ) {
      out[k] = v as string | number | boolean | null;
    } else {
      throw new MeteredEventError('INVALID_EVENT', `metadata.${k} has an unsupported value`);
    }
  }
  return out;
}

export function validateMeteredEventInput(input: unknown): MeteredEventInput {
  if (!isRecord(input)) {
    throw new MeteredEventError('INVALID_EVENT', 'event must be an object');
  }
  const source = input.source;
  if (source !== undefined && source !== 'api' && source !== 'import' && source !== 'system') {
    throw new MeteredEventError('INVALID_EVENT', 'source must be api, import, or system');
  }
  return {
    id: assertNonEmptyString(input.id, 'id'),
    subscriptionId: assertNonEmptyString(input.subscriptionId, 'subscriptionId'),
    meter: assertNonEmptyString(input.meter, 'meter'),
    quantity: assertQuantity(input.quantity),
    occurredAt: assertIsoDate(input.occurredAt, 'occurredAt'),
    source,
    metadata: normalizeMetadata(input.metadata),
  };
}

function withinWindow(event: MeteredEvent, window: MeteredEventWindow): boolean {
  if (event.subscriptionId !== window.subscriptionId) return false;
  if (window.meter && event.meter !== window.meter) return false;
  const t = Date.parse(event.occurredAt);
  if (window.from && t < Date.parse(window.from)) return false;
  if (window.to && t > Date.parse(window.to)) return false;
  return true;
}

function aggregateCacheKey(window: MeteredEventWindow): string {
  return [window.subscriptionId, window.meter ?? '*', window.from ?? '', window.to ?? ''].join('|');
}

export class MeteredEventLedger {
  private readonly events = new Map<string, MeteredEvent>();
  private readonly order: string[] = [];
  private readonly aggregateCache = new Map<string, MeteredAggregate>();
  private readonly now: () => Date;
  private readonly logger?: MeteredEventLogger;
  private readonly metrics?: MeteredEventMetrics;
  private readonly cacheMaxEntries: number;

  constructor(options: MeteredEventLedgerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.cacheMaxEntries = Math.max(1, options.cacheMaxEntries ?? 256);
  }

  record(input: unknown): { event: MeteredEvent; duplicate: false } {
    const normalized = validateMeteredEventInput(input);
    if (this.events.has(normalized.id)) {
      this.metrics?.increment('metered_event.duplicate_total', 1, { meter: normalized.meter });
      this.logger?.warn('metered_event.duplicate', {
        eventId: normalized.id,
        subscriptionId: normalized.subscriptionId,
      });
      throw new MeteredEventError('DUPLICATE_EVENT', `event ${normalized.id} already recorded`);
    }

    const event: MeteredEvent = {
      ...normalized,
      source: normalized.source ?? 'api',
      recordedAt: this.now().toISOString(),
    };
    this.events.set(event.id, event);
    this.order.push(event.id);
    this.aggregateCache.clear(); // invalidate turbo cache on write

    this.metrics?.increment('metered_event.recorded_total', 1, {
      meter: event.meter,
      source: event.source,
    });
    this.logger?.info('metered_event.recorded', {
      eventId: event.id,
      subscriptionId: event.subscriptionId,
      meter: event.meter,
      quantity: event.quantity,
      source: event.source,
    });
    return { event, duplicate: false };
  }

  get(id: string): MeteredEvent | null {
    return this.events.get(id) ?? null;
  }

  list(window: MeteredEventWindow): MeteredEvent[] {
    assertNonEmptyString(window.subscriptionId, 'subscriptionId');
    if (window.meter !== undefined) assertNonEmptyString(window.meter, 'meter');
    if (window.from !== undefined) assertIsoDate(window.from, 'from');
    if (window.to !== undefined) assertIsoDate(window.to, 'to');
    return this.order
      .map((id) => this.events.get(id) as MeteredEvent)
      .filter((event) => withinWindow(event, window));
  }

  aggregate(window: MeteredEventWindow): MeteredAggregate[] {
    const key = aggregateCacheKey(window);
    const meterKey = window.meter ?? '*';
    const cached = window.meter ? this.aggregateCache.get(key) : undefined;
    if (cached) {
      this.metrics?.increment('metered_event.cache_hit_total', 1, { meter: meterKey });
      return [cached];
    }
    if (window.meter) {
      this.metrics?.increment('metered_event.cache_miss_total', 1, { meter: meterKey });
    }

    const events = this.list(window);
    const byMeter = new Map<string, MeteredAggregate>();
    for (const event of events) {
      const current = byMeter.get(event.meter) ?? {
        subscriptionId: window.subscriptionId,
        meter: event.meter,
        totalQuantity: 0,
        eventCount: 0,
        from: window.from,
        to: window.to,
      };
      current.totalQuantity += event.quantity;
      current.eventCount += 1;
      byMeter.set(event.meter, current);
    }

    const result = [...byMeter.values()].sort((a, b) => a.meter.localeCompare(b.meter));
    if (window.meter) {
      const single = result[0] ?? {
        subscriptionId: window.subscriptionId,
        meter: window.meter,
        totalQuantity: 0,
        eventCount: 0,
        from: window.from,
        to: window.to,
      };
      this.setCache(key, single);
      return [single];
    }
    return result;
  }

  private setCache(key: string, value: MeteredAggregate): void {
    if (this.aggregateCache.has(key)) this.aggregateCache.delete(key);
    this.aggregateCache.set(key, value);
    while (this.aggregateCache.size > this.cacheMaxEntries) {
      const oldest = this.aggregateCache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.aggregateCache.delete(oldest);
    }
  }
}

export function createMeteredEventLedger(options?: MeteredEventLedgerOptions): MeteredEventLedger {
  return new MeteredEventLedger(options);
}

