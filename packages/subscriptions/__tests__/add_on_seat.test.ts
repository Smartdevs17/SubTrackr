import { AddOnSeatManager, defaultAddOnSeatManager } from '../add_on_seat';
import type { OperatorOverride } from '../add_on_seat';

const SUBSCRIPTION_ID = 'sub-123';

describe('AddOnSeatManager', () => {
  describe('addAddOnSeats', () => {
    it('adds add-on seats to a subscription', () => {
      const manager = new AddOnSeatManager();
      const seat = manager.addAddOnSeats(SUBSCRIPTION_ID, 5, 999, new Date('2024-01-01'));

      expect(seat.seatCount).toBe(5);
      expect(seat.monthlyPriceCents).toBe(999);
      expect(seat.subscriptionId).toBe(SUBSCRIPTION_ID);
    });

    it('throws on non-positive seatCount', () => {
      const manager = new AddOnSeatManager();
      expect(() => manager.addAddOnSeats(SUBSCRIPTION_ID, 0, 100)).toThrow(
        'seatCount must be positive'
      );
      expect(() => manager.addAddOnSeats(SUBSCRIPTION_ID, -1, 100)).toThrow(
        'seatCount must be positive'
      );
    });

    it('throws on negative monthlyPriceCents', () => {
      const manager = new AddOnSeatManager();
      expect(() => manager.addAddOnSeats(SUBSCRIPTION_ID, 1, -1)).toThrow(
        'monthlyPriceCents must be non-negative'
      );
    });

    it('tracks multiple add-on seats per subscription', () => {
      const manager = new AddOnSeatManager();
      manager.addAddOnSeats(SUBSCRIPTION_ID, 3, 100);
      manager.addAddOnSeats(SUBSCRIPTION_ID, 2, 200);

      const seats = manager.listAddOnSeats(SUBSCRIPTION_ID);
      expect(seats).toHaveLength(2);
    });
  });

  describe('createOverride', () => {
    it('creates an operator override', () => {
      const manager = new AddOnSeatManager();
      const override = manager.createOverride(
        SUBSCRIPTION_ID,
        10,
        'Temporary overflow for enterprise client',
        'op-42',
        'Approved by VP',
        new Date('2024-12-31')
      );

      expect(override.overrideAdjustment).toBe(10);
      expect(override.reason).toBe('Temporary overflow for enterprise client');
      expect(override.operatorId).toBe('op-42');
      expect(override.operatorNote).toBe('Approved by VP');
    });

    it('throws on empty reason', () => {
      const manager = new AddOnSeatManager();
      expect(() => manager.createOverride(SUBSCRIPTION_ID, 5, '', 'op-1')).toThrow(
        'reason is required'
      );
    });

    it('throws on empty operatorId', () => {
      const manager = new AddOnSeatManager();
      expect(() => manager.createOverride(SUBSCRIPTION_ID, 5, 'reason', '')).toThrow(
        'operatorId is required'
      );
    });

    it('tracks multiple overrides per subscription', () => {
      const manager = new AddOnSeatManager();
      manager.createOverride(SUBSCRIPTION_ID, 5, 'reason one', 'op-1');
      manager.createOverride(SUBSCRIPTION_ID, 3, 'reason two', 'op-2');

      const overrides = manager.listOverrides(SUBSCRIPTION_ID);
      expect(overrides).toHaveLength(2);
    });
  });

  describe('getSeatEntitlement', () => {
    it('computes effective limit from plan + add-on seats', () => {
      const manager = new AddOnSeatManager();
      manager.addAddOnSeats(SUBSCRIPTION_ID, 5, 100);

      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 10, 3);

      expect(entitlement.planSeats).toBe(10);
      expect(entitlement.addOnSeats).toBe(5);
      expect(entitlement.overrideAdjustment).toBe(0);
      expect(entitlement.effectiveLimit).toBe(15);
      expect(entitlement.usedSeats).toBe(3);
      expect(entitlement.availableSeats).toBe(12);
      expect(entitlement.overrideActive).toBe(false);
    });

    it('applies active override adjustment', () => {
      const manager = new AddOnSeatManager();
      manager.createOverride(SUBSCRIPTION_ID, 10, 'Extra seats', 'op-1');

      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 10, 5);

      expect(entitlement.overrideAdjustment).toBe(10);
      expect(entitlement.effectiveLimit).toBe(20);
      expect(entitlement.availableSeats).toBe(15);
      expect(entitlement.overrideActive).toBe(true);
    });

    it('ignores expired overrides', () => {
      const manager = new AddOnSeatManager();
      manager.createOverride(
        SUBSCRIPTION_ID,
        10,
        'Expired override',
        'op-1',
        undefined,
        new Date('2020-01-01')
      );

      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 10, 3);

      expect(entitlement.overrideAdjustment).toBe(0);
      expect(entitlement.effectiveLimit).toBe(10);
      expect(entitlement.overrideActive).toBe(false);
    });

    it('uses the most recent active override', () => {
      const manager = new AddOnSeatManager();
      manager.createOverride(SUBSCRIPTION_ID, 5, 'First', 'op-1');
      manager.createOverride(SUBSCRIPTION_ID, 20, 'Second', 'op-2');

      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 10, 0);

      expect(entitlement.overrideAdjustment).toBe(20);
      expect(entitlement.effectiveLimit).toBe(30);
    });

    it('clamps availableSeats to zero when over limit', () => {
      const manager = new AddOnSeatManager();
      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 5, 10);

      expect(entitlement.availableSeats).toBe(0);
    });
  });

  describe('revokeOverride', () => {
    it('revokes an override by setting its expiry to now', () => {
      const manager = new AddOnSeatManager();
      const override = manager.createOverride(SUBSCRIPTION_ID, 10, 'reason', 'op-1');

      manager.revokeOverride(override.id);

      const entitlement = manager.getSeatEntitlement(SUBSCRIPTION_ID, 10, 0);
      expect(entitlement.overrideActive).toBe(false);
      expect(entitlement.overrideAdjustment).toBe(0);
    });

    it('throws when override not found', () => {
      const manager = new AddOnSeatManager();
      expect(() => manager.revokeOverride('nonexistent')).toThrow(
        'Override nonexistent not found'
      );
    });
  });

  describe('defaultAddOnSeatManager', () => {
    it('is a singleton instance', () => {
      expect(defaultAddOnSeatManager).toBeInstanceOf(AddOnSeatManager);
    });
  });
});

describe('OperatorOverride type', () => {
  it('has the expected shape', () => {
    const override: OperatorOverride = {
      id: 'override-1',
      subscriptionId: SUBSCRIPTION_ID,
      overrideAdjustment: 5,
      reason: 'Test reason',
      operatorId: 'op-1',
      createdAt: new Date(),
    };
    expect(override.id).toBe('override-1');
    expect(override.overrideAdjustment).toBe(5);
  });
});
