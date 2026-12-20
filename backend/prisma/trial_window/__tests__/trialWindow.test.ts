import {
  createTrialWindowStore,
  TRIAL_ACTIVATION_SCOPE,
  TRIAL_WINDOW_CHAIN_GENESIS_HASH,
  type TrialWindowInput,
} from '../index';

const NOW = 1_700_000_000_000;
const SECRET = 'trial-window-test-secret';

function store(now: number | (() => number) = NOW) {
  return createTrialWindowStore({ secret: SECRET, now });
}

function input(overrides: Partial<TrialWindowInput> = {}): TrialWindowInput {
  return {
    subscriptionId: 'sub-1',
    planId: 'plan-pro',
    userId: 'user-1',
    durationDays: 14,
    actorScopes: [TRIAL_ACTIVATION_SCOPE],
    ...overrides,
  };
}

describe('hardened trial window activation', () => {
  it('activates a signed grant and records a verifiable chain', () => {
    const trials = store();
    const signed = trials.issue(input(), { nonce: 'nonce-000000000001' });
    const record = trials.activate(signed);

    expect(record).toMatchObject({ sequence: 1, prevHash: TRIAL_WINDOW_CHAIN_GENESIS_HASH });
    expect(record.window.endsAt - record.window.startsAt).toBe(14 * 86_400);
    expect(record.nonceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(record.activatedAt).toBe(NOW);
    expect(trials.getBySubscription('sub-1')?.window.subscriptionId).toBe('sub-1');
    expect(trials.list()).toHaveLength(1);
    expect(trials.verifyChain()).toEqual({ valid: true, firstInvalidIndex: null });
    expect(trials.getMetrics()).toMatchObject({ issued: 1, activated: 1, rejected: 0 });
  });

  it('rejects tampering, excessive durations, wrong scopes and subject confusion', () => {
    const trials = store();
    const signed = trials.issue(input(), { nonce: 'nonce-000000000002' });

    expect(() => trials.activate({ ...signed, durationDays: 90 })).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() => trials.issue(input({ durationDays: 91 }))).toThrow(
      expect.objectContaining({ code: 'INVALID_DURATION' }),
    );
    expect(() =>
      trials.activate(
        trials.issue(input({ actorScopes: ['viewer'] }), { nonce: 'nonce-000000000003' }),
      ),
    ).toThrow(expect.objectContaining({ code: 'SCOPE_MISMATCH' }));
    expect(() =>
      trials.activate(signed, { expectedPlanId: 'plan-free' }),
    ).toThrow(expect.objectContaining({ code: 'SUBJECT_MISMATCH' }));
    expect(trials.size).toBe(0);
    expect(trials.getMetrics().byCode).toMatchObject({
      INVALID_SIGNATURE: 1,
      SCOPE_MISMATCH: 1,
      SUBJECT_MISMATCH: 1,
    });
  });

  it('burns the nonce so a captured grant cannot be replayed', () => {
    const trials = store();
    const signed = trials.issue(input(), { nonce: 'nonce-000000000004' });
    trials.activate(signed);

    expect(() => trials.activate(signed)).toThrow(
      expect.objectContaining({ code: 'NONCE_REPLAYED' }),
    );
    expect(trials.size).toBe(1);
    expect(trials.getMetrics()).toMatchObject({ activated: 1, replayBlocked: 1 });
  });

  it('rejects a second active grant for the same subscription', () => {
    const trials = store();
    trials.activate(trials.issue(input(), { nonce: 'nonce-000000000005' }));

    expect(() =>
      trials.activate(trials.issue(input(), { nonce: 'nonce-000000000006' })),
    ).toThrow(expect.objectContaining({ code: 'WINDOW_CONFLICT' }));
    expect(trials.size).toBe(1);
  });

  it('rejects an expired grant and detects a mutated record', () => {
    let nowMs = NOW;
    const timed = store(() => nowMs);
    const expired = timed.issue(input(), {
      nonce: 'nonce-000000000007',
      ttlSeconds: 60,
    });
    nowMs += 200_000;
    expect(() => timed.activate(expired)).toThrow(
      expect.objectContaining({ code: 'NONCE_EXPIRED' }),
    );

    const trials = store();
    const record = trials.activate(trials.issue(input(), { nonce: 'nonce-000000000008' }));
    record.window.durationDays = 30;
    expect(trials.verifyChain()).toEqual({ valid: false, firstInvalidIndex: 0 });
  });
});
