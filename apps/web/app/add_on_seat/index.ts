/**
 * Add-on seat web-app adapter.
 *
 * Maps the ml-service domain model to form-friendly field errors and exposes a
 * controller suitable for use in page-level components.
 */

import {
  AddOnSeatError,
  createAddOnSeatService,
  DEFAULT_STALENESS_POLICY,
  isSeatFresh,
  InMemorySeatStore,
  type AddOnSeat,
  type AddOnSeatLogger,
  type AddOnSeatServiceOptions,
  type GrantSeatInput,
  type RevokeSeatInput,
  type SeatErrorCode,
  type SeatEvent,
  type SeatMetrics,
  type SeatStalenessPolicy,
} from '../../../../ml-service/app/add_on_seat';

export type {
  AddOnSeat,
  GrantSeatInput,
  RevokeSeatInput,
  SeatErrorCode,
  SeatEvent,
  SeatMetrics,
  SeatStalenessPolicy,
};
export { AddOnSeatError, DEFAULT_STALENESS_POLICY, InMemorySeatStore, isSeatFresh };

// ─── Field mapping ────────────────────────────────────────────────────────────

const FIELD_BY_CODE: Record<SeatErrorCode, string> = {
  INVALID_INPUT: 'form',
  STALE_SEAT: 'seat',
  SEAT_NOT_FOUND: 'seatId',
  ALREADY_EXISTS: 'id',
  INVALID_STATE: 'status',
  POLICY_VIOLATION: 'ttlSeconds',
};

export interface SeatFormResult<T = AddOnSeat> {
  ok: true;
  data: T;
}

export interface SeatFormError {
  ok: false;
  fieldErrors: Record<string, string>;
  code: SeatErrorCode;
}

export type SeatActionResult<T = AddOnSeat> = SeatFormResult<T> | SeatFormError;

function wrapError(error: unknown): SeatFormError {
  if (error instanceof AddOnSeatError) {
    return {
      ok: false,
      fieldErrors: { [FIELD_BY_CODE[error.code] ?? 'form']: error.message },
      code: error.code,
    };
  }
  return {
    ok: false,
    fieldErrors: { form: error instanceof Error ? error.message : String(error) },
    code: 'INVALID_INPUT',
  };
}

// ─── Controller ───────────────────────────────────────────────────────────────

export interface AddOnSeatControllerOptions extends AddOnSeatServiceOptions {
  logger?: AddOnSeatLogger;
}

/**
 * Creates a page-level add-on-seat controller.  All operations return a
 * discriminated `SeatActionResult` so callers never need to catch.
 */
export function createAddOnSeatController(options: AddOnSeatControllerOptions = {}) {
  const service = createAddOnSeatService(options);

  return {
    grant(input: GrantSeatInput): SeatActionResult {
      try {
        return { ok: true, data: service.grant(input) };
      } catch (error) {
        return wrapError(error);
      }
    },

    get(seatId: string): SeatActionResult {
      try {
        return { ok: true, data: service.get(seatId) };
      } catch (error) {
        return wrapError(error);
      }
    },

    revoke(input: RevokeSeatInput): SeatActionResult {
      try {
        return { ok: true, data: service.revoke(input) };
      } catch (error) {
        return wrapError(error);
      }
    },

    refresh(seatId: string, ttlSeconds?: number): SeatActionResult {
      try {
        return { ok: true, data: service.refresh(seatId, ttlSeconds) };
      } catch (error) {
        return wrapError(error);
      }
    },

    listBySubscription(subscriptionId: string): AddOnSeat[] {
      return service.listBySubscription(subscriptionId);
    },

    getMetrics(): SeatMetrics {
      return service.getMetrics();
    },

    resetMetrics(): void {
      service.resetMetrics();
    },
  };
}
