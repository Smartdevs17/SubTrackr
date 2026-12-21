/**
 * Included allotment domain (issue #2461).
 *
 * Trait-based adapter: consumers depend on the `IncludedAllotmentTrait`
 * interface; concrete adapters provide storage/transport-specific behavior.
 */

export interface IncludedAllotment {
  subscriptionId: string;
  meter: string;
  /** Total units included by the plan for the current window. */
  includedUnits: number;
  /** Units already consumed. */
  consumedUnits: number;
  /** Units remaining (never negative). */
  remainingUnits: number;
  periodStart: string;
  periodEnd: string;
}

export interface AllotmentConsumption {
  subscriptionId: string;
  meter: string;
  units: number;
  consumedAt: string;
}

export interface IncludedAllotmentLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface IncludedAllotmentMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export type IncludedAllotmentErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'ALLOTMENT_EXCEEDED';

export class IncludedAllotmentError extends Error {
  readonly code: IncludedAllotmentErrorCode;

  constructor(code: IncludedAllotmentErrorCode, message: string) {
    super(message);
    this.name = 'IncludedAllotmentError';
    this.code = code;
  }
}

/** Trait (interface) that all allotment adapters must implement. */
export interface IncludedAllotmentTrait {
  getAllotment(subscriptionId: string, meter: string): Promise<IncludedAllotment | null>;
  consume(request: {
    subscriptionId: string;
    meter: string;
    units: number;
  }): Promise<IncludedAllotment>;
}

export interface IncludedAllotmentRecord {
  subscriptionId: string;
  meter: string;
  includedUnits: number;
  consumedUnits: number;
  periodStart: string;
  periodEnd: string;
}

export interface InMemoryIncludedAllotmentAdapterOptions {
  now?: () => Date;
  logger?: IncludedAllotmentLogger;
  metrics?: IncludedAllotmentMetrics;
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new IncludedAllotmentError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertUnits(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new IncludedAllotmentError('INVALID_INPUT', 'units must be a positive finite number');
  }
  return value;
}

function keyOf(subscriptionId: string, meter: string): string {
  return `${subscriptionId}::${meter}`;
}

function toAllotment(record: IncludedAllotmentRecord): IncludedAllotment {
  return {
    ...record,
    remainingUnits: Math.max(0, record.includedUnits - record.consumedUnits),
  };
}

/** In-memory adapter implementing the allotment trait. */
export class InMemoryIncludedAllotmentAdapter implements IncludedAllotmentTrait {
  private readonly records = new Map<string, IncludedAllotmentRecord>();
  private readonly now: () => Date;
  private readonly logger?: IncludedAllotmentLogger;
  private readonly metrics?: IncludedAllotmentMetrics;

  constructor(options: InMemoryIncludedAllotmentAdapterOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  /** Seed an allotment record (test/setup helper). */
  seed(record: IncludedAllotmentRecord): IncludedAllotment {
    const subscriptionId = assertNonEmpty(record.subscriptionId, 'subscriptionId');
    const meter = assertNonEmpty(record.meter, 'meter');
    if (!Number.isFinite(record.includedUnits) || record.includedUnits < 0) {
      throw new IncludedAllotmentError('INVALID_INPUT', 'includedUnits must be a non-negative number');
    }
    if (!Number.isFinite(record.consumedUnits) || record.consumedUnits < 0) {
      throw new IncludedAllotmentError('INVALID_INPUT', 'consumedUnits must be a non-negative number');
    }
    const normalized: IncludedAllotmentRecord = {
      subscriptionId,
      meter,
      includedUnits: record.includedUnits,
      consumedUnits: record.consumedUnits,
      periodStart: assertNonEmpty(record.periodStart, 'periodStart'),
      periodEnd: assertNonEmpty(record.periodEnd, 'periodEnd'),
    };
    this.records.set(keyOf(subscriptionId, meter), normalized);
    return toAllotment(normalized);
  }

  async getAllotment(subscriptionId: string, meter: string): Promise<IncludedAllotment | null> {
    const sub = assertNonEmpty(subscriptionId, 'subscriptionId');
    const m = assertNonEmpty(meter, 'meter');
    const record = this.records.get(keyOf(sub, m));
    if (!record) {
      this.metrics?.increment('included_allotment.miss_total', 1, { meter: m });
      this.logger?.info('included_allotment.miss', { subscriptionId: sub, meter: m });
      return null;
    }
    this.metrics?.increment('included_allotment.hit_total', 1, { meter: m });
    return toAllotment(record);
  }

  async consume(request: { subscriptionId: string; meter: string; units: number }): Promise<IncludedAllotment> {
    const subscriptionId = assertNonEmpty(request.subscriptionId, 'subscriptionId');
    const meter = assertNonEmpty(request.meter, 'meter');
    const units = assertUnits(request.units);
    const key = keyOf(subscriptionId, meter);
    const record = this.records.get(key);
    if (!record) {
      this.metrics?.increment('included_allotment.not_found_total', 1, { meter });
      this.logger?.warn('included_allotment.not_found', { subscriptionId, meter });
      throw new IncludedAllotmentError('NOT_FOUND', `allotment ${subscriptionId}/${meter} not found`);
    }

    const remaining = record.includedUnits - record.consumedUnits;
    if (units > remaining) {
      this.metrics?.increment('included_allotment.exceeded_total', 1, { meter });
      this.logger?.warn('included_allotment.exceeded', {
        subscriptionId,
        meter,
        units,
        remaining,
      });
      throw new IncludedAllotmentError(
        'ALLOTMENT_EXCEEDED',
        `requested ${units} units but only ${remaining} remain for ${meter}`,
      );
    }

    const next: IncludedAllotmentRecord = {
      ...record,
      consumedUnits: record.consumedUnits + units,
    };
    this.records.set(key, next);
    this.metrics?.increment('included_allotment.consumed_total', 1, { meter });
    this.logger?.info('included_allotment.consumed', {
      subscriptionId,
      meter,
      units,
      remainingUnits: next.includedUnits - next.consumedUnits,
      consumedAt: this.now().toISOString(),
    });
    return toAllotment(next);
  }
}

/** Convenience factory that returns the trait-typed adapter. */
export function createIncludedAllotmentAdapter(
  options: InMemoryIncludedAllotmentAdapterOptions = {},
): IncludedAllotmentTrait & { seed(record: IncludedAllotmentRecord): IncludedAllotment } {
  return new InMemoryIncludedAllotmentAdapter(options);
}
