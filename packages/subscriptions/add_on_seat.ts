/**
 * Add-on Seat with Operator Override — SubTrackr subscription domain.
 *
 * Models add-on seats (seats purchased beyond the base plan allowance) and
 * operator overrides (temporary seat-cap adjustments by support staff).
 *
 * The effective seat limit for a subscription is:
 *   planSeats + addOnSeats + overrideAdjustment (when an override is active)
 *
 * Every override and add-on change is logged for auditability.
 */

export type SeatRole = 'admin' | 'member' | 'viewer';

export interface AddOnSeat {
  id: string;
  subscriptionId: string;
  seatCount: number;
  monthlyPriceCents: number;
  activeFrom: Date;
  activeUntil?: Date;
}

export interface OperatorOverride {
  id: string;
  subscriptionId: string;
  overrideAdjustment: number; // positive = extra seats, negative = reduction
  reason: string;
  operatorId: string;
  operatorNote?: string;
  createdAt: Date;
  expiresAt?: Date;
}

export interface SeatEntitlement {
  subscriptionId: string;
  planSeats: number;
  addOnSeats: number;
  overrideAdjustment: number;
  effectiveLimit: number;
  usedSeats: number;
  availableSeats: number;
  overrideActive: boolean;
}

export interface AddOnSeatManagerOptions {
  logger?: {
    info: (msg: string, ctx?: Record<string, unknown>) => void;
    warn: (msg: string, ctx?: Record<string, unknown>) => void;
    error: (msg: string, ctx?: Record<string, unknown>) => void;
  };
}

/**
 * Manages add-on seats and operator overrides for subscriptions.
 */
export class AddOnSeatManager {
  private addOnSeats = new Map<string, AddOnSeat[]>(); // subscriptionId -> seats
  private overrides = new Map<string, OperatorOverride[]>(); // subscriptionId -> overrides
  private logger: AddOnSeatManagerOptions['logger'];

  constructor(options: AddOnSeatManagerOptions = {}) {
    this.logger = options.logger ?? {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
  }

  /** Add add-on seats to a subscription. */
  addAddOnSeats(
    subscriptionId: string,
    seatCount: number,
    monthlyPriceCents: number,
    activeFrom: Date = new Date(),
    activeUntil?: Date,
  ): AddOnSeat {
    if (seatCount <= 0) {
      throw new Error('seatCount must be positive');
    }
    if (monthlyPriceCents < 0) {
      throw new Error('monthlyPriceCents must be non-negative');
    }

    const seat: AddOnSeat = {
      id: `addon-${subscriptionId}-${Date.now()}`,
      subscriptionId,
      seatCount,
      monthlyPriceCents,
      activeFrom,
      activeUntil,
    };

    const existing = this.addOnSeats.get(subscriptionId) ?? [];
    existing.push(seat);
    this.addOnSeats.set(subscriptionId, existing);

    this.logger.info('Add-on seats added', {
      subscriptionId,
      seatCount,
      monthlyPriceCents,
      addOnSeatId: seat.id,
    });

    return seat;
  }

  /** Create an operator override for a subscription. */
  createOverride(
    subscriptionId: string,
    overrideAdjustment: number,
    reason: string,
    operatorId: string,
    operatorNote?: string,
    expiresAt?: Date,
  ): OperatorOverride {
    if (!reason.trim()) {
      throw new Error('reason is required');
    }
    if (!operatorId.trim()) {
      throw new Error('operatorId is required');
    }

    const override: OperatorOverride = {
      id: `override-${subscriptionId}-${Date.now()}`,
      subscriptionId,
      overrideAdjustment,
      reason: reason.trim(),
      operatorId: operatorId.trim(),
      operatorNote: operatorNote?.trim(),
      createdAt: new Date(),
      expiresAt,
    };

    const existing = this.overrides.get(subscriptionId) ?? [];
    existing.push(override);
    this.overrides.set(subscriptionId, existing);

    this.logger.warn('Operator override created', {
      subscriptionId,
      overrideAdjustment,
      reason,
      operatorId,
      overrideId: override.id,
      expiresAt: expiresAt?.toISOString(),
    });

    return override;
  }

  /**
   * Get the effective seat entitlement for a subscription.
   *
   * Computes: effectiveLimit = planSeats + addOnSeats + overrideAdjustment
   * (using the most recent active override if one exists).
   */
  getSeatEntitlement(
    subscriptionId: string,
    planSeats: number,
    usedSeats: number,
    now: Date = new Date(),
  ): SeatEntitlement {
    const addOnSeatsList = this.addOnSeats.get(subscriptionId) ?? [];
    const totalAddOnSeats = addOnSeatsList.reduce((sum, s) => {
      if (s.activeUntil && s.activeUntil < now) return sum;
      if (s.activeFrom > now) return sum;
      return sum + s.seatCount;
    }, 0);

    // Find the most recent active override (not expired).
    const overridesList = this.overrides.get(subscriptionId) ?? [];
    const activeOverride = overridesList
      .filter((o) => !o.expiresAt || o.expiresAt >= now)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];

    const overrideAdjustment = activeOverride ? activeOverride.overrideAdjustment : 0;
    const overrideActive = activeOverride !== undefined;

    const effectiveLimit = planSeats + totalAddOnSeats + overrideAdjustment;
    const availableSeats = Math.max(0, effectiveLimit - usedSeats);

    return {
      subscriptionId,
      planSeats,
      addOnSeats: totalAddOnSeats,
      overrideAdjustment,
      effectiveLimit,
      usedSeats,
      availableSeats,
      overrideActive,
    };
  }

  /** List all add-on seats for a subscription. */
  listAddOnSeats(subscriptionId: string): AddOnSeat[] {
    return this.addOnSeats.get(subscriptionId) ?? [];
  }

  /** List all overrides for a subscription. */
  listOverrides(subscriptionId: string): OperatorOverride[] {
    return this.overrides.get(subscriptionId) ?? [];
  }

  /** Revoke (deactivate) an override by setting its expiry to now. */
  revokeOverride(overrideId: string, now: Date = new Date()): void {
    for (const [subscriptionId, overrides] of this.overrides.entries()) {
      const override = overrides.find((o) => o.id === overrideId);
      if (override) {
        override.expiresAt = now;
        this.logger.info('Operator override revoked', {
          subscriptionId,
          overrideId,
        });
        return;
      }
    }
    throw new Error(`Override ${overrideId} not found`);
  }
}

export const defaultAddOnSeatManager = new AddOnSeatManager();
