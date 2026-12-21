import {
  applyOperatorOverride,
  buildMonthlyDigestEvent,
  decideMonthlyDigestDispatch,
  isValidPeriod,
  maskUserId,
  MonthlyDigestError,
  planMonthlyDigest,
  type MonthlyDigest,
} from '../../monthly_digest';

const AT = '2026-11-01T08:00:00.000Z';

function digest(overrides: Record<string, unknown> = {}): MonthlyDigest {
  return planMonthlyDigest({
    userId: 'user-1',
    period: '2026-11',
    scheduledFor: AT,
    entries: [
      {
        subscriptionId: 'sub-1',
        name: 'Streaming',
        amountMinor: 1299,
        currency: 'USD',
        renewedAt: '2026-11-02T00:00:00.000Z',
      },
      {
        subscriptionId: 'sub-2',
        name: 'Music',
        amountMinor: 899,
        currency: 'USD',
        renewedAt: '2026-11-05T00:00:00.000Z',
      },
    ],
    ...overrides,
  });
}

describe('monthly digest planning', () => {
  it('plans a scheduled digest with totals and currency', () => {
    const d = digest();
    expect(d.status).toBe('scheduled');
    expect(d.totalMinor).toBe(2198);
    expect(d.currency).toBe('USD');
    expect(d.entries).toHaveLength(2);
    expect(d.overrides).toEqual([]);
  });

  it('marks empty and zero-value digests skipped', () => {
    expect(
      planMonthlyDigest({ userId: 'u', period: '2026-11', scheduledFor: AT, entries: [] }).status
    ).toBe('skipped');
    expect(
      planMonthlyDigest({
        userId: 'u',
        period: '2026-11',
        scheduledFor: AT,
        entries: [
          { subscriptionId: 's', name: 'x', amountMinor: 0, currency: 'USD', renewedAt: AT },
        ],
      }).status
    ).toBe('skipped');
  });

  it('validates periods', () => {
    expect(isValidPeriod('2026-11')).toBe(true);
    expect(isValidPeriod('2026-13')).toBe(false);
    expect(isValidPeriod('11-2026')).toBe(false);
    expect(() => digest({ period: '2026-13' })).toThrow(MonthlyDigestError);
  });

  it('rejects malformed entries', () => {
    expect(() =>
      digest({
        entries: [
          { subscriptionId: '', name: 'x', amountMinor: 1, currency: 'USD', renewedAt: AT },
        ],
      })
    ).toThrow('subscriptionId must be a non-empty string');
    expect(() =>
      digest({
        entries: [
          { subscriptionId: 's', name: 'x', amountMinor: -1, currency: 'USD', renewedAt: AT },
        ],
      })
    ).toThrow('amountMinor must be a non-negative number');
    expect(() =>
      digest({
        entries: [
          { subscriptionId: 's', name: 'x', amountMinor: 1, currency: 'US', renewedAt: AT },
        ],
      })
    ).toThrow('currency must be a 3-letter code');
  });
});

describe('operator override', () => {
  it('send_now forces an immediate send with an audit trail and no mutation', () => {
    const original = digest();
    const overridden = applyOperatorOverride(original, {
      action: 'send_now',
      operatorId: 'op-7',
      reason: 'Customer asked for the summary after a failed charge',
      appliedAt: '2026-11-01T09:00:00.000Z',
    });
    expect(overridden.scheduledFor).toBe('2026-11-01T09:00:00.000Z');
    expect(overridden.overrides).toHaveLength(1);
    expect(overridden.overrides[0]).toMatchObject({ operatorId: 'op-7', action: 'send_now' });
    expect(original.overrides).toEqual([]);
    expect(original.scheduledFor).toBe(AT);
  });

  it('decides send with reason operator_override after send_now', () => {
    const overridden = applyOperatorOverride(digest(), {
      action: 'send_now',
      operatorId: 'op-7',
      reason: 'support follow-up',
      appliedAt: AT,
    });
    expect(decideMonthlyDigestDispatch(overridden, AT)).toEqual({
      decision: 'send',
      reason: 'operator_override',
    });
  });

  it('skip, reschedule and cancel each change the plan', () => {
    const skipped = applyOperatorOverride(digest(), {
      action: 'skip',
      operatorId: 'op-7',
      reason: 'no renewals this month',
      appliedAt: AT,
    });
    expect(skipped.status).toBe('skipped');

    const rescheduled = applyOperatorOverride(digest(), {
      action: 'reschedule',
      operatorId: 'op-7',
      reason: 'billing incident',
      rescheduleTo: '2026-11-15T08:00:00.000Z',
      appliedAt: AT,
    });
    expect(rescheduled.status).toBe('scheduled');
    expect(rescheduled.scheduledFor).toBe('2026-11-15T08:00:00.000Z');

    const cancelled = applyOperatorOverride(digest(), {
      action: 'cancel',
      operatorId: 'op-7',
      reason: 'subscription closed',
      appliedAt: AT,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.overrides).toHaveLength(1);
  });

  it('rejects overrides without operator/reason, unknown action, or a past reschedule', () => {
    expect(() =>
      applyOperatorOverride(digest(), {
        action: 'send_now',
        operatorId: '',
        reason: 'x',
        appliedAt: AT,
      })
    ).toThrow('operatorId must be a non-empty string');
    expect(() =>
      applyOperatorOverride(digest(), {
        action: 'bogus' as never,
        operatorId: 'op',
        reason: 'x',
        appliedAt: AT,
      })
    ).toThrow('action must be one of');
    expect(() =>
      applyOperatorOverride(digest(), {
        action: 'reschedule',
        operatorId: 'op',
        reason: 'x',
        appliedAt: AT,
      })
    ).toThrow('rescheduleTo is required for reschedule');
    expect(() =>
      applyOperatorOverride(digest(), {
        action: 'reschedule',
        operatorId: 'op',
        reason: 'x',
        rescheduleTo: '2026-10-01T00:00:00.000Z',
        appliedAt: AT,
      })
    ).toThrow('rescheduleTo must be after appliedAt');
  });

  it('can never send an empty digest or override a terminal digest', () => {
    const empty = planMonthlyDigest({
      userId: 'u',
      period: '2026-11',
      scheduledFor: AT,
      entries: [],
    });
    expect(() =>
      applyOperatorOverride(empty, {
        action: 'send_now',
        operatorId: 'op',
        reason: 'x',
        appliedAt: AT,
      })
    ).toThrow('cannot send an empty digest');

    const sent: MonthlyDigest = { ...digest(), status: 'sent' };
    expect(() =>
      applyOperatorOverride(sent, {
        action: 'cancel',
        operatorId: 'op',
        reason: 'x',
        appliedAt: AT,
      })
    ).toThrow('cannot override a digest that is already sent');
  });
});

describe('dispatch decision', () => {
  it('waits until the scheduled time and sends once due', () => {
    expect(decideMonthlyDigestDispatch(digest(), '2026-10-31T00:00:00.000Z')).toEqual({
      decision: 'wait',
      reason: 'not_due',
    });
    expect(decideMonthlyDigestDispatch(digest(), AT)).toEqual({ decision: 'send', reason: 'due' });
  });

  it('skips empty, skipped, cancelled, failed and already-sent digests', () => {
    const empty = planMonthlyDigest({
      userId: 'u',
      period: '2026-11',
      scheduledFor: AT,
      entries: [],
    });
    expect(decideMonthlyDigestDispatch(empty, AT).reason).toBe('empty_digest');
    expect(decideMonthlyDigestDispatch({ ...digest(), status: 'sent' }, AT).reason).toBe(
      'already_sent'
    );
    expect(decideMonthlyDigestDispatch({ ...digest(), status: 'cancelled' }, AT).reason).toBe(
      'cancelled'
    );
    expect(decideMonthlyDigestDispatch({ ...digest(), status: 'skipped' }, AT).reason).toBe(
      'skipped'
    );
    expect(decideMonthlyDigestDispatch({ ...digest(), status: 'failed' }, AT).reason).toBe(
      'failed'
    );
  });

  it('never dispatches when the subscriber has opted out', () => {
    expect(decideMonthlyDigestDispatch(digest(), AT, { optedOut: true })).toEqual({
      decision: 'skip',
      reason: 'opted_out',
    });
  });
});

describe('observability', () => {
  it('masks user ids without leaking the raw value', () => {
    expect(maskUserId('user-1234-abcd')).toBe('user***cd');
    expect(maskUserId('user-1234-abcd')).not.toContain('1234');
    expect(maskUserId('ab')).toBe('a***');
  });

  it('builds events with the period and a masked user', () => {
    const event = buildMonthlyDigestEvent('monthly_digest.planned', digest());
    expect(event.userId).toBe('user***-1');
    expect(event.details).toEqual({ period: '2026-11' });
  });
});
