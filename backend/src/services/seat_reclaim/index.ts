/**
 * Seat reclaim service behind a typed boundary (issue #2463).
 *
 * The boundary is the contract consumers depend on; the in-memory
 * implementation is suitable for unit tests and as a reference adapter.
 * Reclaim decisions are pure and auditable.
 */

export type SeatReclaimReason = 'expired' | 'inactive' | 'manual';

export interface SeatReclaimCandidate {
  seatId: string;
  subscriptionId: string;
  userId: string;
  status: 'active' | 'revoked' | 'expired';
  lastActiveAt: number;
  freshUntil: number;
}

export interface SeatReclaimPolicy {
  /** A seat inactive for longer than this is reclaimable. */
  inactiveAfterMs: number;
  /** When true, expired seats are reclaimable even if recently active. */
  reclaimExpired: boolean;
}

export const DEFAULT_SEAT_RECLAIM_POLICY: SeatReclaimPolicy = {
  inactiveAfterMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  reclaimExpired: true,
};

export interface SeatReclaimDecision {
  seatId: string;
  eligible: boolean;
  reason: SeatReclaimReason | null;
  evaluatedAt: string;
}

export interface SeatReclaimResult extends SeatReclaimDecision {
  reclaimed: boolean;
}

export interface SeatReclaimErrorShape {
  code: 'INVALID_INPUT' | 'NOT_FOUND' | 'NOT_ELIGIBLE';
  message: string;
}

export class SeatReclaimError extends Error implements SeatReclaimErrorShape {
  readonly code: SeatReclaimErrorShape['code'];

  constructor(code: SeatReclaimErrorShape['code'], message: string) {
    super(message);
    this.name = 'SeatReclaimError';
    this.code = code;
  }
}

export interface SeatReclaimLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SeatReclaimMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface SeatReclaimClock {
  now(): Date;
}

export interface SeatReclaimStore {
  get(seatId: string): SeatReclaimCandidate | null;
  listBySubscription(subscriptionId: string): SeatReclaimCandidate[];
  markReclaimed(seatId: string, reclaimedAt: string, reason: SeatReclaimReason): SeatReclaimCandidate | null;
}

export interface SeatReclaimReport {
  evaluated: number;
  reclaimed: number;
  skipped: number;
  decisions: SeatReclaimResult[];
}

/** Typed boundary: consumers depend on this interface, not the implementation. */
export interface SeatReclaimBoundary {
  evaluate(candidate: SeatReclaimCandidate, now?: Date): SeatReclaimDecision;
  reclaim(seatId: string, reason?: SeatReclaimReason): SeatReclaimResult;
  reclaimInactive(subscriptionId: string): SeatReclaimReport;
}

export interface SeatReclaimServiceOptions {
  store: SeatReclaimStore;
  policy?: Partial<SeatReclaimPolicy>;
  clock?: SeatReclaimClock;
  logger?: SeatReclaimLogger;
  metrics?: SeatReclaimMetrics;
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SeatReclaimError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizePolicy(policy?: Partial<SeatReclaimPolicy>): SeatReclaimPolicy {
  const merged = { ...DEFAULT_SEAT_RECLAIM_POLICY, ...(policy ?? {}) };
  if (!Number.isFinite(merged.inactiveAfterMs) || merged.inactiveAfterMs <= 0) {
    throw new SeatReclaimError('INVALID_INPUT', 'inactiveAfterMs must be a positive number');
  }
  return merged;
}

function isExpired(candidate: SeatReclaimCandidate, nowMs: number): boolean {
  return candidate.freshUntil <= nowMs;
}

function isInactive(candidate: SeatReclaimCandidate, nowMs: number, policy: SeatReclaimPolicy): boolean {
  return nowMs - candidate.lastActiveAt >= policy.inactiveAfterMs;
}

/** Pure decision: determines whether a seat is reclaimable under policy. */
export function decideSeatReclaim(
  candidate: SeatReclaimCandidate,
  now: Date,
  policy: SeatReclaimPolicy = DEFAULT_SEAT_RECLAIM_POLICY,
): SeatReclaimDecision {
  const evaluatedAt = now.toISOString();
  const nowMs = now.getTime();
  if (candidate.status === 'revoked') {
    return { seatId: candidate.seatId, eligible: false, reason: null, evaluatedAt };
  }
  if (policy.reclaimExpired && (candidate.status === 'expired' || isExpired(candidate, nowMs))) {
    return { seatId: candidate.seatId, eligible: true, reason: 'expired', evaluatedAt };
  }
  if (candidate.status === 'active' && isInactive(candidate, nowMs, policy)) {
    return { seatId: candidate.seatId, eligible: true, reason: 'inactive', evaluatedAt };
  }
  return { seatId: candidate.seatId, eligible: false, reason: null, evaluatedAt };
}

/** In-memory store for tests and local wiring. */
export class InMemorySeatReclaimStore implements SeatReclaimStore {
  private readonly seats = new Map<string, SeatReclaimCandidate>();

  seed(seats: SeatReclaimCandidate[]): void {
    for (const seat of seats) this.seats.set(seat.seatId, { ...seat });
  }

  get(seatId: string): SeatReclaimCandidate | null {
    const seat = this.seats.get(seatId);
    return seat ? { ...seat } : null;
  }

  listBySubscription(subscriptionId: string): SeatReclaimCandidate[] {
    return [...this.seats.values()]
      .filter((seat) => seat.subscriptionId === subscriptionId)
      .map((seat) => ({ ...seat }));
  }

  markReclaimed(
    seatId: string,
    _reclaimedAt: string,
    _reason: SeatReclaimReason,
  ): SeatReclaimCandidate | null {
    const seat = this.seats.get(seatId);
    if (!seat) return null;
    const next: SeatReclaimCandidate = { ...seat, status: 'revoked' };
    this.seats.set(seatId, next);
    return { ...next };
  }
}

export function createSeatReclaimService(options: SeatReclaimServiceOptions): SeatReclaimBoundary {
  const policy = normalizePolicy(options.policy);
  const clock = options.clock ?? { now: () => new Date() };
  const { store, logger, metrics } = options;

  function evaluate(candidate: SeatReclaimCandidate, now: Date = clock.now()): SeatReclaimDecision {
    const decision = decideSeatReclaim(candidate, now, policy);
    metrics?.increment('seat_reclaim.evaluate_total', 1, {
      eligible: String(decision.eligible),
      reason: decision.reason ?? 'none',
    });
    logger?.info('seat_reclaim.evaluated', {
      seatId: candidate.seatId,
      eligible: decision.eligible,
      reason: decision.reason,
      evaluatedAt: decision.evaluatedAt,
    });
    return decision;
  }

  function reclaim(seatId: string, reason?: SeatReclaimReason): SeatReclaimResult {
    const id = assertNonEmpty(seatId, 'seatId');
    const candidate = store.get(id);
    if (!candidate) {
      metrics?.increment('seat_reclaim.not_found_total', 1);
      logger?.warn('seat_reclaim.not_found', { seatId: id });
      throw new SeatReclaimError('NOT_FOUND', `seat ${id} not found`);
    }

    const now = clock.now();
    const decision = evaluate(candidate, now);
    const reclaimReason = reason ?? decision.reason;
    if (!decision.eligible || !reclaimReason) {
      metrics?.increment('seat_reclaim.skipped_total', 1, { reason: 'not_eligible' });
      logger?.warn('seat_reclaim.skipped', { seatId: id, reason: 'not_eligible' });
      return { ...decision, reclaimed: false };
    }

    const updated = store.markReclaimed(id, decision.evaluatedAt, reclaimReason);
    if (!updated) {
      throw new SeatReclaimError('NOT_FOUND', `seat ${id} not found`);
    }
    metrics?.increment('seat_reclaim.reclaimed_total', 1, { reason: reclaimReason });
    logger?.info('seat_reclaim.reclaimed', {
      seatId: id,
      reason: reclaimReason,
      evaluatedAt: decision.evaluatedAt,
    });
    return { ...decision, reason: reclaimReason, reclaimed: true };
  }

  function reclaimInactive(subscriptionId: string): SeatReclaimReport {
    const subId = assertNonEmpty(subscriptionId, 'subscriptionId');
    const candidates = store.listBySubscription(subId);
    const decisions: SeatReclaimResult[] = [];
    let reclaimed = 0;
    let skipped = 0;

    for (const candidate of candidates) {
      const result = reclaim(candidate.seatId);
      decisions.push(result);
      if (result.reclaimed) reclaimed += 1;
      else skipped += 1;
    }

    logger?.info('seat_reclaim.batch_completed', {
      subscriptionId: subId,
      evaluated: candidates.length,
      reclaimed,
      skipped,
    });
    metrics?.increment('seat_reclaim.batch_total', 1);
    return { evaluated: candidates.length, reclaimed, skipped, decisions };
  }

  return { evaluate, reclaim, reclaimInactive };
}
