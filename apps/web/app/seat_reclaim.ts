/**
 * Seat reclaim web adapter (issue #2463).
 *
 * Exposes seat-reclaim operations behind the typed boundary with
 * form-friendly results and observability hooks.
 */

import {
  createSeatReclaimService,
  DEFAULT_SEAT_RECLAIM_POLICY,
  InMemorySeatReclaimStore,
  SeatReclaimError,
  type SeatReclaimBoundary,
  type SeatReclaimDecision,
  type SeatReclaimLogger,
  type SeatReclaimMetrics,
  type SeatReclaimPolicy,
  type SeatReclaimReport,
  type SeatReclaimResult,
} from '../../../backend/src/services/seat_reclaim';

export {
  createSeatReclaimService,
  DEFAULT_SEAT_RECLAIM_POLICY,
  InMemorySeatReclaimStore,
  SeatReclaimError,
};
export type {
  SeatReclaimBoundary,
  SeatReclaimDecision,
  SeatReclaimLogger,
  SeatReclaimMetrics,
  SeatReclaimPolicy,
  SeatReclaimReport,
  SeatReclaimResult,
};

export interface SeatReclaimActionSuccess<T> {
  ok: true;
  data: T;
}

export interface SeatReclaimActionFailure {
  ok: false;
  fieldErrors: Record<string, string>;
  code: string;
}

export type SeatReclaimActionResult<T> = SeatReclaimActionSuccess<T> | SeatReclaimActionFailure;

export interface SeatReclaimControllerOptions {
  service: SeatReclaimBoundary;
  logger?: SeatReclaimLogger;
  metrics?: SeatReclaimMetrics;
}

function toFieldError(error: unknown): SeatReclaimActionFailure {
  if (error instanceof SeatReclaimError) {
    const field =
      error.code === 'NOT_FOUND' ? 'seatId' : error.code === 'NOT_ELIGIBLE' ? 'seatId' : 'form';
    return { ok: false, fieldErrors: { [field]: error.message }, code: error.code };
  }
  return {
    ok: false,
    fieldErrors: { form: error instanceof Error ? error.message : String(error) },
    code: 'INTERNAL_ERROR',
  };
}

/**
 * Create a web controller over a typed seat-reclaim boundary.
 * The controller never exposes raw throws to the UI layer.
 */
export function createSeatReclaimController(options: SeatReclaimControllerOptions) {
  const { service, logger, metrics } = options;

  return {
    reclaim(seatId: string): SeatReclaimActionResult<SeatReclaimResult> {
      try {
        const data = service.reclaim(seatId);
        metrics?.increment('seat_reclaim.ui.reclaim_total', 1, {
          reclaimed: String(data.reclaimed),
        });
        logger?.info('seat_reclaim.ui.reclaim', { seatId, reclaimed: data.reclaimed });
        return { ok: true, data };
      } catch (error) {
        metrics?.increment('seat_reclaim.ui.error_total', 1, { action: 'reclaim' });
        logger?.warn('seat_reclaim.ui.error', {
          action: 'reclaim',
          error: error instanceof Error ? error.message : String(error),
        });
        return toFieldError(error);
      }
    },

    reclaimInactive(subscriptionId: string): SeatReclaimActionResult<SeatReclaimReport> {
      try {
        const data = service.reclaimInactive(subscriptionId);
        metrics?.increment('seat_reclaim.ui.batch_total', 1);
        logger?.info('seat_reclaim.ui.batch', {
          subscriptionId,
          evaluated: data.evaluated,
          reclaimed: data.reclaimed,
        });
        return { ok: true, data };
      } catch (error) {
        metrics?.increment('seat_reclaim.ui.error_total', 1, { action: 'reclaimInactive' });
        logger?.warn('seat_reclaim.ui.error', {
          action: 'reclaimInactive',
          error: error instanceof Error ? error.message : String(error),
        });
        return toFieldError(error);
      }
    },
  };
}
