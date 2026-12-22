import {
  buildAllocation,
  computePercentageShares,
  computeFixedShares,
  computeRetryDelayMs,
  computeNextRetryAt,
  createInitialWebSplitBillingState,
  reduceWebSplitBillingState,
  buildWebAllocation,
  webSplitBillingErrorMessage,
  type WebSplitBillingFormValues,
} from './split_billing_allocation';

describe('web split billing allocation', () => {
  const input: WebSplitBillingFormValues = {
    totalAmountCents: 1000,
    currency: 'USD',
    strategy: 'percentage',
    payers: [
      { payerId: 'p1', payerName: 'Alice', percentage: 60 },
      { payerId: 'p2', payerName: 'Bob', percentage: 40 },
    ],
  };

  describe('createInitialWebSplitBillingState', () => {
    it('starts idle', () => {
      const initial = createInitialWebSplitBillingState();
      expect(initial.status).toBe('idle');
      expect(initial.allocation).toBeNull();
      expect(initial.error).toBeNull();
    });
  });

  describe('reduceWebSplitBillingState', () => {
    it('builds allocation from form values', () => {
      const initial = createInitialWebSplitBillingState();
      const building = reduceWebSplitBillingState(initial, { type: 'build', input: input });
      expect(building.status).toBe('building');
      expect(building.allocation).toBeDefined();
      expect(building.allocation?.totalAllocatedCents).toBe(1000);
    });

    it('rejects invalid allocation input', () => {
      const initial = createInitialWebSplitBillingState();
      const errorState = reduceWebSplitBillingState(initial, {
        type: 'build',
        input: { ...input, strategy: 'percentage', payers: [{ payerId: 'p1', payerName: 'Alice', percentage: 60 }, { payerId: 'p2', payerName: 'Bob', percentage: 50 }] },
      });
      expect(errorState.status).toBe('error');
      expect(errorState.error).toBeDefined();
    });

    it('transitions submitting -> allocated', () => {
      const allocation = buildAllocation(input);
      const initial = createInitialWebSplitBillingState();
      const submitting = reduceWebSplitBillingState(initial, { type: 'submitting' });
      expect(submitting.status).toBe('submitting');

      const allocated = reduceWebSplitBillingState(submitting, { type: 'allocated', allocation });
      expect(allocated.status).toBe('allocated');
      expect(allocated.allocation).toBe(allocation);
    });

    it('transitions to failed on allocation failure', () => {
      const initial = createInitialWebSplitBillingState();
      const failed = reduceWebSplitBillingState(initial, {
        type: 'failed',
        code: 'ALLOCATION_FAILED',
        message: 'Payer not found',
        retryable: true,
      });
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('ALLOCATION_FAILED');
    });

    it('resets to initial state', () => {
      const allocation = buildAllocation(input);
      const allocated = reduceWebSplitBillingState(createInitialWebSplitBillingState(), { type: 'allocated', allocation });
      const reset = reduceWebSplitBillingState(allocated, { type: 'reset' });
      expect(reset).toEqual(createInitialWebSplitBillingState());
    });
  });

  describe('buildWebAllocation', () => {
    it('builds allocation from form values', () => {
      const allocation = buildWebAllocation(input);
      expect(allocation.totalAllocatedCents).toBe(1000);
      expect(allocation.payers[0].shareCents).toBe(600);
      expect(allocation.payers[1].shareCents).toBe(400);
    });

    it('supports fixed strategy', () => {
      const fixed: WebSplitBillingFormValues = {
        totalAmountCents: 1000,
        currency: 'USD',
        strategy: 'fixed',
        payers: [
          { payerId: 'p1', payerName: 'Alice', amountCents: 400 },
          { payerId: 'p2', payerName: 'Bob', amountCents: 300 },
        ],
      };
      const allocation = buildWebAllocation(fixed);
      expect(allocation.payers[0].shareCents).toBe(400);
      expect(allocation.payers[1].shareCents).toBe(300);
      expect(allocation.remainderCents).toBe(300);
    });
  });

  describe('computeRetryDelayMs', () => {
    it('grows exponentially with attempt', () => {
      const d1 = computeRetryDelayMs(1);
      const d2 = computeRetryDelayMs(2);
      expect(d2).toBeGreaterThan(d1);
    });

    it('caps at max delay', () => {
      expect(computeRetryDelayMs(100)).toBeLessThanOrEqual(60_000);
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

  describe('webSplitBillingErrorMessage', () => {
    it('extracts message from Error', () => {
      expect(webSplitBillingErrorMessage(new Error('boom'))).toBe('boom');
    });

    it('stringifies non-Error values', () => {
      expect(webSplitBillingErrorMessage('plain string')).toBe('plain string');
    });
  });
});
