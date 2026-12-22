import {
  applyJurisdictionalLimits,
  buildSavingsTargetBody,
  createDefaultPolicy,
  createInitialSavingsTargetScreenState,
  JURISDICTION_RULES,
  reduceSavingsTargetScreenState,
  resolveJurisdiction,
  savingsTargetErrorMessage,
  type SavingsTargetFormValues,
} from './savings_target';

describe('savings target screen adapter', () => {
  describe('resolveJurisdiction', () => {
    it('maps .com to US', () => {
      expect(resolveJurisdiction('https://app.subtrackr.com')).toBe('US');
    });

    it('maps .eu to EU', () => {
      expect(resolveJurisdiction('https://app.subtrackr.eu')).toBe('EU');
    });

    it('maps .co.uk to GB', () => {
      expect(resolveJurisdiction('https://app.subtrackr.co.uk')).toBe('GB');
    });

    it('maps .ca to CA', () => {
      expect(resolveJurisdiction('https://app.subtrackr.ca')).toBe('CA');
    });

    it('maps .com.au to AU', () => {
      expect(resolveJurisdiction('https://app.subtrackr.com.au')).toBe('AU');
    });

    it('returns UNKNOWN for unrecognized origins', () => {
      expect(resolveJurisdiction(undefined)).toBe('UNKNOWN');
      expect(resolveJurisdiction('https://example.xyz')).toBe('UNKNOWN');
    });
  });

  describe('applyJurisdictionalLimits', () => {
    it('accepts valid US target', () => {
      const result = applyJurisdictionalLimits(
        { amountCents: 1000, currency: 'USD', deadline: '2027-01-01T00:00:00Z' },
        'US',
      );
      expect(result.ok).toBe(true);
    });

    it('rejects wrong currency for jurisdiction', () => {
      const result = applyJurisdictionalLimits(
        { amountCents: 1000, currency: 'EUR' },
        'US',
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
    });

    it('rejects amount above jurisdictional cap', () => {
      const result = applyJurisdictionalLimits(
        { amountCents: 999_999_999, currency: 'USD' },
        'US',
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
    });

    it('rejects deadline beyond max days', () => {
      const farFuture = new Date(Date.now() + 4000 * 24 * 60 * 60 * 1000).toISOString();
      const result = applyJurisdictionalLimits(
        { amountCents: 1000, currency: 'USD', deadline: farFuture },
        'US',
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
    });

    it('applies UNKNOWN jurisdiction limits', () => {
      const result = applyJurisdictionalLimits(
        { amountCents: 20_000_000, currency: 'USD' },
        'UNKNOWN',
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
    });
  });

  describe('state machine', () => {
    const values: SavingsTargetFormValues = {
      targetId: 't1',
      userId: 'u1',
      amountCents: 5000,
      currency: 'USD',
      deadline: '2027-01-01T00:00:00Z',
      origin: 'https://app.subtrackr.com',
    };

    it('starts idle', () => {
      const initial = createInitialSavingsTargetScreenState();
      expect(initial.status).toBe('idle');
      expect(initial.targetId).toBeNull();
      expect(initial.jurisdiction).toBeNull();
    });

    it('transitions submit -> accepted', () => {
      const initial = createInitialSavingsTargetScreenState();
      const loading = reduceSavingsTargetScreenState(initial, { type: 'submit', values });
      expect(loading.status).toBe('loading');

      const accepted = reduceSavingsTargetScreenState(loading, {
        type: 'accepted',
        targetId: 't1',
        jurisdiction: 'US',
      });
      expect(accepted.status).toBe('accepted');
      expect(accepted.targetId).toBe('t1');
      expect(accepted.jurisdiction).toBe('US');
    });

    it('transitions submit -> rejected', () => {
      const initial = createInitialSavingsTargetScreenState();
      const loading = reduceSavingsTargetScreenState(initial, { type: 'submit', values });
      const rejected = reduceSavingsTargetScreenState(loading, {
        type: 'rejected',
        code: 'INVALID_INPUT',
        message: 'Amount exceeds cap',
      });
      expect(rejected.status).toBe('rejected');
      expect(rejected.error).toBe('INVALID_INPUT: Amount exceeds cap');
    });

    it('resets to initial state', () => {
      const accepted = reduceSavingsTargetScreenState(
        createInitialSavingsTargetScreenState(),
        { type: 'accepted', targetId: 't1', jurisdiction: 'US' },
      );
      const reset = reduceSavingsTargetScreenState(accepted, { type: 'reset' });
      expect(reset).toEqual(createInitialSavingsTargetScreenState());
    });
  });

  describe('buildSavingsTargetBody', () => {
    it('builds body without optional deadline', () => {
      const body = buildSavingsTargetBody({ targetId: 't1', userId: 'u1', amountCents: 1000, currency: 'USD' });
      expect(body).toEqual({ targetId: 't1', userId: 'u1', amountCents: 1000, currency: 'USD' });
    });

    it('includes deadline when provided', () => {
      const body = buildSavingsTargetBody({ targetId: 't1', userId: 'u1', amountCents: 1000, currency: 'USD', deadline: '2027-01-01T00:00:00Z' });
      expect(body.deadline).toBe('2027-01-01T00:00:00Z');
    });
  });

  describe('createDefaultPolicy', () => {
    it('returns policy with savings-api audience', () => {
      const policy = createDefaultPolicy();
      expect(policy.allowedAudiences).toContain('savings-api');
      expect(policy.requireAudience).toBe(true);
      expect(policy.requireOrigin).toBe(true);
    });
  });

  describe('savingsTargetErrorMessage', () => {
    it('extracts message from Error', () => {
      expect(savingsTargetErrorMessage(new Error('boom'))).toBe('boom');
    });

    it('stringifies non-Error values', () => {
      expect(savingsTargetErrorMessage('plain string')).toBe('plain string');
    });
  });

  describe('JURISDICTION_RULES', () => {
    it('has entries for all known jurisdictions', () => {
      for (const jurisdiction of ['US', 'EU', 'GB', 'CA', 'AU', 'UNKNOWN']) {
        expect(JURISDICTION_RULES.has(jurisdiction)).toBe(true);
      }
    });

    it('UNKNOWN has the most restrictive cap', () => {
      const unknownCap = JURISDICTION_RULES.get('UNKNOWN')!.maxAmountCents;
      for (const [, rule] of JURISDICTION_RULES) {
        if (rule.jurisdiction !== 'UNKNOWN') {
          expect(unknownCap).toBeLessThanOrEqual(rule.maxAmountCents);
        }
      }
    });
  });
});
