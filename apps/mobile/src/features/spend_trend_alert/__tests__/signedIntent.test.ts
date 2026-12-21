import {
  createSpendTrendIntent,
  createSpendTrendIntentService,
  hashSpendTrendIntent,
  SpendTrendIntentError,
  tryVerifySpendTrendIntent,
  verifySpendTrendIntent,
} from '../signed_intent';

const NOW = 1_700_000_000_000;
const SECRET = 'unit-test-spend-trend-secret';

function tokenFor(
  overrides: Partial<{ userId: string; alertId: string; action: 'mute' | 'enable' }> = {},
): string {
  return createSpendTrendIntent(
    {
      userId: 'user-1',
      alertId: 'alert-1',
      action: 'mute',
      ...overrides,
    },
    SECRET,
    { now: () => NOW, ttlSeconds: 600, nonce: 'fixed-nonce' },
  );
}

describe('spend-trend signed intents', () => {
  it('round-trips a signed intent', () => {
    const token = tokenFor({ action: 'enable', thresholdBps: 1500 } as never);
    const withThreshold = createSpendTrendIntent(
      { userId: 'user-1', alertId: 'alert-1', action: 'enable', thresholdBps: 1500 },
      SECRET,
      { now: () => NOW, ttlSeconds: 600, nonce: 'n1' },
    );
    const payload = verifySpendTrendIntent(withThreshold, SECRET, { now: NOW + 1000 });
    expect(payload).toMatchObject({
      userId: 'user-1',
      alertId: 'alert-1',
      action: 'enable',
      thresholdBps: 1500,
    });
    expect(hashSpendTrendIntent(token)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects tampering, expiry and action confusion', () => {
    const token = tokenFor();
    expect(() => verifySpendTrendIntent(`${token.slice(0, -2)}aa`, SECRET, { now: NOW })).toThrow(
      SpendTrendIntentError,
    );
    expect(() => verifySpendTrendIntent(token, 'other', { now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() => verifySpendTrendIntent(token, SECRET, { now: NOW + 2_000_000 })).toThrow(
      expect.objectContaining({ code: 'EXPIRED' }),
    );
    expect(() =>
      verifySpendTrendIntent(token, SECRET, { now: NOW, expectedAction: 'enable' }),
    ).toThrow(expect.objectContaining({ code: 'ACTION_MISMATCH' }));
    expect(() =>
      verifySpendTrendIntent(token, SECRET, { now: NOW, expectedUserId: 'user-2' }),
    ).toThrow(expect.objectContaining({ code: 'SUBJECT_MISMATCH' }));
    expect(tryVerifySpendTrendIntent('bad', SECRET).ok).toBe(false);
  });
});

describe('spend-trend intent service', () => {
  it('issues, verifies once, and rejects replay', () => {
    const events: Array<{ type: string }> = [];
    const service = createSpendTrendIntentService({
      secret: SECRET,
      now: () => NOW,
      onEvent: (event) => events.push(event),
    });
    const { token } = service.issue({
      userId: 'user-1',
      alertId: 'alert-1',
      action: 'acknowledge',
    });
    expect(service.verify(token, { expectedAction: 'acknowledge' }).ok).toBe(true);
    expect(service.verify(token).ok).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['issued', 'verified', 'rejected']);
    expect(service.getMetrics()).toMatchObject({ issued: 1, verified: 1, rejected: 1 });
  });
});
