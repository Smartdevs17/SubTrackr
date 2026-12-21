/**
 * Annual anchor date worker job (issue #2424).
 *
 * Resolves the next annual anchor date for a subscription and persists the
 * result. All time reads use the injected clock so the job is deterministic
 * under test. Errors are typed with stable codes; observability is injected.
 */

import {
  AnnualAnchorError,
  createAnnualAnchorClock,
  resolveAnnualAnchor,
  type AnnualAnchor,
  type AnnualAnchorClock,
  type AnnualAnchorInput,
  type AnnualAnchorObservability,
} from '../../../../packages/categorization/annual_anchor_date/index';

export {
  AnnualAnchorError,
  createAnnualAnchorClock,
  type AnnualAnchor,
  type AnnualAnchorClock,
  type AnnualAnchorInput,
  type AnnualAnchorObservability,
};

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export type AnnualAnchorJobErrorCode =
  | 'INVALID_INPUT'
  | 'ANCHOR_FAILED'
  | 'STORE_FAILED';

export class AnnualAnchorJobError extends Error {
  readonly code: AnnualAnchorJobErrorCode;

  constructor(code: AnnualAnchorJobErrorCode, message: string) {
    super(message);
    this.name = 'AnnualAnchorJobError';
    this.code = code;
    Object.setPrototypeOf(this, AnnualAnchorJobError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Observability hooks
// ---------------------------------------------------------------------------

export interface AnnualAnchorJobLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AnnualAnchorJobMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface AnnualAnchorJobPayload {
  /** The subscription to resolve an anchor date for. */
  subscriptionId: string;
  /** Month of the annual anchor (1–12). */
  anchorMonth: number;
  /** Day of the annual anchor (1–31). */
  anchorDay: number;
  /** Number of days before the anchor that it is considered due. */
  dueWindowDays?: number;
}

export interface AnnualAnchorJobResult {
  ok: boolean;
  status: 'resolved' | 'failed';
  anchor?: AnnualAnchor;
  error?: string;
  code?: AnnualAnchorJobErrorCode;
}

export interface AnnualAnchorJobStore {
  save(subscriptionId: string, anchor: AnnualAnchor): Promise<void>;
}

export interface AnnualAnchorJobDeps {
  clock?: AnnualAnchorClock;
  store: AnnualAnchorJobStore;
  logger?: AnnualAnchorJobLogger;
  metrics?: AnnualAnchorJobMetrics;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AnnualAnchorJobError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function requireInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new AnnualAnchorJobError(
      'INVALID_INPUT',
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Job entry point
// ---------------------------------------------------------------------------

/**
 * Resolves the annual anchor date for a subscription and persists the result.
 *
 * Returns `{ ok: false }` on any failure rather than throwing, so callers can
 * treat the job result as a discriminated union.
 */
export async function runAnnualAnchorDateJob(
  payload: AnnualAnchorJobPayload,
  deps: AnnualAnchorJobDeps,
): Promise<AnnualAnchorJobResult> {
  let subscriptionId = 'unknown';

  try {
    subscriptionId = requireString(payload?.subscriptionId, 'subscriptionId');
    const anchorMonth = requireInt(payload?.anchorMonth, 'anchorMonth', 1, 12);
    const anchorDay = requireInt(payload?.anchorDay, 'anchorDay', 1, 31);

    const clock = deps.clock ?? createAnnualAnchorClock();

    const input: AnnualAnchorInput = {
      subscriptionId,
      anchorMonth,
      anchorDay,
      ...(payload.dueWindowDays !== undefined ? { dueWindowDays: payload.dueWindowDays } : {}),
      asOf: clock.toISOString(),
    };

    let anchor: AnnualAnchor;
    try {
      const observability: AnnualAnchorObservability = {
        metric: (entry) => {
          deps.metrics?.increment(`annual_anchor.${entry.name}`, entry.value, entry.tags);
        },
      };
      anchor = resolveAnnualAnchor(input, clock, observability);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AnnualAnchorJobError('ANCHOR_FAILED', message);
    }

    try {
      await deps.store.save(subscriptionId, anchor);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AnnualAnchorJobError('STORE_FAILED', message);
    }

    deps.logger?.info('annual_anchor_date.job_completed', {
      subscriptionId,
      anchorDate: anchor.anchorDate,
      daysUntil: anchor.daysUntil,
      due: anchor.due,
    });
    deps.metrics?.increment('annual_anchor_date.job_completed_total', 1, {
      due: String(anchor.due),
    });

    return { ok: true, status: 'resolved', anchor };
  } catch (error) {
    const code =
      error instanceof AnnualAnchorJobError ? error.code : 'ANCHOR_FAILED';
    const message = error instanceof Error ? error.message : String(error);

    deps.logger?.error('annual_anchor_date.job_failed', { subscriptionId, code, message });
    deps.metrics?.increment('annual_anchor_date.job_failed_total', 1, { code });

    return { ok: false, status: 'failed', code, error: message };
  }
}

// ---------------------------------------------------------------------------
// In-memory store (for tests and local runs)
// ---------------------------------------------------------------------------

export class InMemoryAnnualAnchorStore implements AnnualAnchorJobStore {
  private readonly anchors = new Map<string, AnnualAnchor>();

  async save(subscriptionId: string, anchor: AnnualAnchor): Promise<void> {
    this.anchors.set(subscriptionId, anchor);
  }

  load(subscriptionId: string): AnnualAnchor | undefined {
    return this.anchors.get(subscriptionId);
  }

  get size(): number {
    return this.anchors.size;
  }
}
