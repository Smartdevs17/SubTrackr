/**
 * Add-on seat domain model with staleness checks.
 *
 * Prevents replayed or stale seat-grant requests from reaching the billing
 * surface.  Every seat record carries a `freshUntil` epoch; callers that
 * present a record past that epoch are rejected before any state change occurs.
 */

import { createHash, createHmac } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────────────

export type SeatStatus = 'active' | 'revoked' | 'expired';

export interface AddOnSeat {
  id: string;
  subscriptionId: string;
  userId: string;
  addOnId: string;
  grantedAt: number;
  freshUntil: number;
  status: SeatStatus;
  etag: string;
}

export interface GrantSeatInput {
  id: string;
  subscriptionId: string;
  userId: string;
  addOnId: string;
  ttlSeconds?: number;
}

export interface RevokeSeatInput {
  seatId: string;
  revokedBy: string;
}

export interface SeatStalenessPolicy {
  /** Default seat lifetime in seconds (default: 300). */
  defaultTtlSeconds: number;
  /** Max seat lifetime in seconds (default: 86400 — 24 h). */
  maxTtlSeconds: number;
  /** Clock skew tolerance in seconds (default: 10). */
  clockSkewSeconds: number;
}

export const DEFAULT_STALENESS_POLICY: SeatStalenessPolicy = {
  defaultTtlSeconds: 300,
  maxTtlSeconds: 86_400,
  clockSkewSeconds: 10,
};

export type SeatErrorCode =
  | 'INVALID_INPUT'
  | 'STALE_SEAT'
  | 'SEAT_NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'INVALID_STATE'
  | 'POLICY_VIOLATION';

export class AddOnSeatError extends Error {
  readonly code: SeatErrorCode;

  constructor(code: SeatErrorCode, message: string) {
    super(message);
    this.name = 'AddOnSeatError';
    this.code = code;
  }
}

export interface SeatEvent {
  type: 'granted' | 'revoked' | 'stale_rejected' | 'refreshed';
  seatId: string;
  subscriptionId: string;
  userId: string;
  at: string;
  code?: string;
}

export interface SeatMetrics {
  granted: number;
  revoked: number;
  staleRejected: number;
  refreshed: number;
}

export interface AddOnSeatLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AddOnSeatError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function computeEtag(seat: Omit<AddOnSeat, 'etag'>): string {
  const payload = [
    seat.id,
    seat.subscriptionId,
    seat.userId,
    seat.addOnId,
    String(seat.grantedAt),
    String(seat.freshUntil),
    seat.status,
  ].join('|');
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/** Returns true when the seat is still within its freshness window. */
export function isSeatFresh(seat: AddOnSeat, now: number, policy: SeatStalenessPolicy): boolean {
  return now <= seat.freshUntil + policy.clockSkewSeconds * 1000;
}

// ─── In-memory store for unit tests (exportable) ─────────────────────────────

export class InMemorySeatStore {
  private seats = new Map<string, AddOnSeat>();

  get(id: string): AddOnSeat | null {
    return this.seats.get(id) ?? null;
  }

  set(seat: AddOnSeat): void {
    this.seats.set(seat.id, seat);
  }

  has(id: string): boolean {
    return this.seats.has(id);
  }

  listBySubscription(subscriptionId: string): AddOnSeat[] {
    return [...this.seats.values()].filter((s) => s.subscriptionId === subscriptionId);
  }

  size(): number {
    return this.seats.size;
  }

  clear(): void {
    this.seats.clear();
  }
}

// ─── Service ─────────────────────────────────────────────────────────────────

export interface AddOnSeatServiceOptions {
  store?: InMemorySeatStore;
  policy?: SeatStalenessPolicy;
  now?: () => number;
  onEvent?: (event: SeatEvent) => void;
  onMetrics?: (metrics: SeatMetrics) => void;
  logger?: AddOnSeatLogger;
}

/**
 * Stateful add-on seat service with staleness enforcement.
 */
export function createAddOnSeatService(options: AddOnSeatServiceOptions = {}) {
  const store = options.store ?? new InMemorySeatStore();
  const policy = options.policy ?? DEFAULT_STALENESS_POLICY;
  const now = options.now ?? (() => Date.now());
  let metrics: SeatMetrics = { granted: 0, revoked: 0, staleRejected: 0, refreshed: 0 };

  function emitMetrics(): void {
    options.onMetrics?.({ ...metrics });
  }

  function emit(event: SeatEvent): void {
    options.onEvent?.(event);
    emitMetrics();
  }

  return {
    /**
     * Grant a new add-on seat.  Fails if a seat with the same id already exists.
     */
    grant(input: GrantSeatInput): AddOnSeat {
      const id = assertNonEmpty(input.id, 'id');
      assertNonEmpty(input.subscriptionId, 'subscriptionId');
      assertNonEmpty(input.userId, 'userId');
      assertNonEmpty(input.addOnId, 'addOnId');

      if (store.has(id)) {
        throw new AddOnSeatError('ALREADY_EXISTS', `seat ${id} already exists`);
      }

      const ttl = input.ttlSeconds ?? policy.defaultTtlSeconds;
      if (!Number.isFinite(ttl) || ttl <= 0) {
        throw new AddOnSeatError('POLICY_VIOLATION', 'ttlSeconds must be a positive number');
      }
      if (ttl > policy.maxTtlSeconds) {
        throw new AddOnSeatError(
          'POLICY_VIOLATION',
          `ttlSeconds cannot exceed ${policy.maxTtlSeconds}`,
        );
      }

      const grantedAt = now();
      const freshUntil = grantedAt + ttl * 1000;
      const partial: Omit<AddOnSeat, 'etag'> = {
        id,
        subscriptionId: input.subscriptionId,
        userId: input.userId,
        addOnId: input.addOnId,
        grantedAt,
        freshUntil,
        status: 'active',
      };
      const seat: AddOnSeat = { ...partial, etag: computeEtag(partial) };
      store.set(seat);

      metrics = { ...metrics, granted: metrics.granted + 1 };
      options.logger?.info('add_on_seat.granted', { seatId: id, userId: input.userId });
      emit({
        type: 'granted',
        seatId: id,
        subscriptionId: input.subscriptionId,
        userId: input.userId,
        at: new Date(grantedAt).toISOString(),
      });

      return { ...seat };
    },

    /**
     * Retrieve a seat and enforce staleness.  Throws `STALE_SEAT` if the seat
     * has passed its `freshUntil` epoch.
     */
    get(seatId: string): AddOnSeat {
      assertNonEmpty(seatId, 'seatId');
      const seat = store.get(seatId);
      if (!seat) throw new AddOnSeatError('SEAT_NOT_FOUND', `seat ${seatId} not found`);

      if (!isSeatFresh(seat, now(), policy)) {
        const code = 'STALE_SEAT';
        metrics = { ...metrics, staleRejected: metrics.staleRejected + 1 };
        options.logger?.warn('add_on_seat.stale', { seatId, freshUntil: seat.freshUntil });
        emit({
          type: 'stale_rejected',
          seatId,
          subscriptionId: seat.subscriptionId,
          userId: seat.userId,
          at: new Date(now()).toISOString(),
          code,
        });
        throw new AddOnSeatError(code, `seat ${seatId} is stale (freshUntil=${seat.freshUntil})`);
      }

      return { ...seat };
    },

    /**
     * Revoke an existing seat.  Checks staleness before mutating.
     */
    revoke(input: RevokeSeatInput): AddOnSeat {
      assertNonEmpty(input.seatId, 'seatId');
      assertNonEmpty(input.revokedBy, 'revokedBy');

      // get() already enforces staleness
      const seat = this.get(input.seatId);
      if (seat.status === 'revoked') {
        throw new AddOnSeatError('INVALID_STATE', `seat ${input.seatId} is already revoked`);
      }

      const updated: AddOnSeat = { ...seat, status: 'revoked' };
      updated.etag = computeEtag({ ...updated, etag: '' } as Omit<AddOnSeat, 'etag'>);
      store.set(updated);

      metrics = { ...metrics, revoked: metrics.revoked + 1 };
      options.logger?.info('add_on_seat.revoked', { seatId: input.seatId, revokedBy: input.revokedBy });
      emit({
        type: 'revoked',
        seatId: input.seatId,
        subscriptionId: updated.subscriptionId,
        userId: updated.userId,
        at: new Date(now()).toISOString(),
      });

      return { ...updated };
    },

    /**
     * Refresh the freshness window of an existing seat.
     */
    refresh(seatId: string, ttlSeconds?: number): AddOnSeat {
      assertNonEmpty(seatId, 'seatId');
      const seat = store.get(seatId);
      if (!seat) throw new AddOnSeatError('SEAT_NOT_FOUND', `seat ${seatId} not found`);
      if (seat.status === 'revoked') {
        throw new AddOnSeatError('INVALID_STATE', `cannot refresh revoked seat ${seatId}`);
      }

      const ttl = ttlSeconds ?? policy.defaultTtlSeconds;
      if (!Number.isFinite(ttl) || ttl <= 0) {
        throw new AddOnSeatError('POLICY_VIOLATION', 'ttlSeconds must be a positive number');
      }
      if (ttl > policy.maxTtlSeconds) {
        throw new AddOnSeatError('POLICY_VIOLATION', `ttlSeconds cannot exceed ${policy.maxTtlSeconds}`);
      }

      const freshUntil = now() + ttl * 1000;
      const updated: AddOnSeat = { ...seat, freshUntil, status: 'active' };
      updated.etag = computeEtag({ ...updated, etag: '' } as Omit<AddOnSeat, 'etag'>);
      store.set(updated);

      metrics = { ...metrics, refreshed: metrics.refreshed + 1 };
      options.logger?.info('add_on_seat.refreshed', { seatId });
      emit({
        type: 'refreshed',
        seatId,
        subscriptionId: updated.subscriptionId,
        userId: updated.userId,
        at: new Date(now()).toISOString(),
      });

      return { ...updated };
    },

    listBySubscription(subscriptionId: string): AddOnSeat[] {
      assertNonEmpty(subscriptionId, 'subscriptionId');
      return store.listBySubscription(subscriptionId).map((s) => ({ ...s }));
    },

    getMetrics(): SeatMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { granted: 0, revoked: 0, staleRejected: 0, refreshed: 0 };
    },
  };
}
