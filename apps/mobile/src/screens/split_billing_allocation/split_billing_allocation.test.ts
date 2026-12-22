import {
  buildAllocation,
  computePercentageShares,
  computeFixedShares,
  computeRetryDelayMs,
  computeNextRetryAt,
  createInitialSplitScreenState,
  reduceSplitScreenState,
  formatAllocationStatus,
  splitBillingErrorMessage,
  type SplitAllocationInput,
  type SplitStrategy,
} from './index';

describe('split billing allocation', () => {
  describe('computePercentageShares', () => {
    it('splits evenly across two payers', () => {
      const { shares, remainderCents } = computePercentageShares(1000, [{ percentage: 50 }, { percentage: 50 }]);
      expect(shares).toEqual([500, 500]);
      expect(remainderCents).toBe(0);
    });

    it('splits 70/30 across two payers', () => {
      const { shares } = computePercentageShares(1000, [{ percentage: 70 }, { percentage: 30 }]);
      expect(shares).toEqual([700, 300]);
    });

    it('distributes remainder to first payer', () => {
      const { shares, remainderCents } = computePercentageShares(1001, [{ percentage: 50 }, { percentage: 50 }]);
      expect(shares[0] + shares[1]).toBe(1001);
      expect(remainderCents).toBe(0);
    });

    it('rejects percentages over 100', () => {
      expect(() => computePercentageShares(1000, [{ percentage: 60 }, { percentage: 50 }])).toThrow();
    });

    it('rejects zero total percentage', () => {
      expect(() => computePercentageShares(1000, [{ percentage: 0 }, { percentage: 0 }])).toThrow();
    });
  });

  describe('computeFixedShares', () => {
    it('splits fixed amounts', () => {
      const { shares, remainderCents } = computeFixedShares(1000, [{ amountCents: 400 }, { amountCents: 300 }]);
      expect(shares).toEqual([400, 300]);
      expect(remainderCents).toBe(300);
    });

    it('rejects allocations exceeding total', () => {
      expect(() => computeFixedShares(1000, [{ amountCents: 600 }, { amountCents: 500 }])).toThrow();
    });
  });

  describe('buildAllocation', () => {
    const input: SplitAllocationInput = {
      totalAmountCents: 1000,
      currency: 'USD',
      strategy: 'percentage',
      payers: [
        { payerId: 'p1', payerName: 'Alice', percentage: 60 },
        { payerId: 'p2', payerName: 'Bob', percentage: 40 },
      ],
    };

    it('creates allocation with pending payers', () => {
      const result = buildAllocation(input);
      expect(result.allocationId).toMatch(/^alloc-/);
      expect(result.totalAllocatedCents).toBe(1000);
      expect(result.payers.length).toBe(2);
      expect(result.payers[0].shareCents).toBe(600);
      expect(result.payers[1].shareCents).toBe(400);
      expect(result.payers[0].status).toBe('pending');
      expect(result.payers[0].attempt).toBe(0);
      expect(result.payers[0].maxAttempts).toBe(5);
    });

    it('uses fixed strategy correctly', () => {
      const result = buildAllocation({ ...input, strategy: 'fixed', payers: [{ payerId: 'p1', payerName: 'Alice', amountCents: 400 }, { payerId: 'p2', payerName: 'Bob', amountCents: 300 }] });
      expect(result.payers[0].shareCents).toBe(400);
      expect(result.payers[1].shareCents).toBe(300);
      expect(result.remainderCents).toBe(300);
    });
  });

  describe('computeRetryDelayMs', () => {
    it('grows exponentially with attempt', () => {
      const d1 = computeRetryDelayMs(1);
      const d2 = computeRetryDelayMs(2);
      const d3 = computeRetryDelayMs(3);
      expect(d2).toBeGreaterThan(d1);
      expect(d3).toBeGreaterThan(d2);
    });

    it('caps at max delay', () => {
      const d = computeRetryDelayMs(100);
      expect(d).toBeLessThanOrEqual(60_000);
    });

    it('includes jitter (delay varies across calls)', () => {
      const delays = Array.from({ length: 10 }, () => computeRetryDelayMs(3));
      const unique = new Set(delays);
      expect(unique.size).toBeGreaterThan(1);
    });
  });

  describe('computeNextRetryAt', () => {
    it('returns future ISO timestamp', () => {
      const before = Date.now();
      const next = computeNextRetryAt(1);
      const after = Date.now();
      expect(new Date(next).getTime()).toBeGreaterThanOrEqual(before);
      expect(new Date(next).getTime()).toBeLessThanOrEqual(after + 60_000);
    });
  });

  describe('screen state machine', () => {
    const allocation = buildAllocation({
      totalAmountCents: 1000,
      currency: 'USD',
      strategy: 'percentage',
      payers: [{ payerId: 'p1', payerName: 'Alice', percentage: 50 }, { payerId: 'p2', payerName: 'Bob', percentage: 50 }],
    });

    it('starts idle', () => {
      const initial = createInitialSplitScreenState();
      expect(initial.status).toBe('idle');
      expect(initial.allocation).toBeNull();
    });

    it('transitions build -> submitting -> allocated', () => {
      const initial = createInitialSplitScreenState();
      const building = reduceSplitScreenState(initial, { type: 'build', allocation });
      expect(building.status).toBe('building');
      expect(building.allocation).toBe(allocation);

      const submitting = reduceSplitScreenState(building, { type: 'submitting' });
      expect(submitting.status).toBe('submitting');

      const allocated = reduceSplitScreenState(submitting, { type: 'allocated', allocation });
      expect(allocated.status).toBe('allocated');
      expect(allocated.allocation).toBe(allocation);
    });

    it('transitions to failed on allocation failure', () => {
      const initial = createInitialSplitScreenState();
      const failed = reduceSplitScreenState(initial, {
        type: 'failed',
        code: 'ALLOCATION_FAILED',
        message: 'Payer not found',
        retryable: true,
      });
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('ALLOCATION_FAILED');
      expect(failed.error).toContain('retryable: true');
    });

    it('resets to initial state', () => {
      const allocated = reduceSplitScreenState(
        createInitialSplitScreenState(),
        { type: 'allocated', allocation },
      );
      const reset = reduceSplitScreenState(allocated, { type: 'reset' });
      expect(reset).toEqual(createInitialSplitScreenState());
    });
  });

  describe('formatAllocationStatus', () => {
    it('maps statuses to labels', () => {
      expect(formatAllocationStatus('pending')).toBe('Pending');
      expect(formatAllocationStatus('allocated')).toBe('Allocated');
      expect(formatAllocationStatus('failed')).toBe('Failed');
      expect(formatAllocationStatus('retried')).toBe('Retrying');
      expect(formatAllocationStatus('terminal')).toBe('Terminal');
    });
  });

  describe('splitBillingErrorMessage', () => {
    it('extracts message from Error', () => {
      expect(splitBillingErrorMessage(new Error('boom'))).toBe('boom');
    });

    it('stringifies non-Error values', () => {
      expect(splitBillingErrorMessage('plain string')).toBe('plain string');
    });
  });
});
