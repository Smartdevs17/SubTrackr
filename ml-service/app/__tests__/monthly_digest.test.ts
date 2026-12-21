import {
  buildDigestContent,
  DIGEST_TRANSITIONS,
  DigestError,
  emptyDigestRecord,
  isValidPeriod,
  MONTHLY_DIGEST_SCHEMA_VERSION,
  reduceDigest,
  type DigestContent,
  type DigestEventInput,
  type DigestStateRecord,
} from '../monthly_digest';

const period = '2026-11' as const;
const at = '2026-11-15T00:00:00.000Z';

function input(
  event: DigestEventInput['event'],
  occurredAt = at,
  content?: DigestContent,
): DigestEventInput {
  return { userId: 'user-1', period, event, occurredAt, content, now: occurredAt };
}

function record(state: DigestStateRecord['state'], updatedAt = at): DigestStateRecord {
  return {
    userId: 'user-1',
    period,
    state,
    attempt: 0,
    updatedAt,
    schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
  };
}

const content = buildDigestContent(period, [
  {
    subscriptionId: 'sub-1',
    name: 'Streaming',
    amountMinor: 1299,
    currency: 'USD',
    renewedAt: '2026-11-02T00:00:00.000Z',
  },
]);

describe('monthly digest transition guards', () => {
  it('validates periods', () => {
    expect(isValidPeriod('2026-11')).toBe(true);
    expect(isValidPeriod('2026-13')).toBe(false);
    expect(isValidPeriod('11-2026')).toBe(false);
  });

  it('walks the happy path from idle to sent', () => {
    let current: DigestStateRecord | undefined;
    for (const step of [
      input('COLLECTION_STARTED'),
      input('COLLECTION_COMPLETED', at, content),
      input('SEND_STARTED'),
      input('SEND_SUCCEEDED'),
    ]) {
      const decision = reduceDigest(current, step);
      expect(decision.allowed).toBe(true);
      current = decision.record;
    }
    expect(current?.state).toBe('sent');
  });

  it('rejects illegal transitions', () => {
    const decision = reduceDigest(record('idle'), input('SEND_SUCCEEDED'));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('illegal_transition');
  });

  it('rejects duplicate period sends as a replay', () => {
    const decision = reduceDigest(record('sent'), input('SEND_SUCCEEDED'));
    expect(decision.allowed).toBe(false);
    expect(decision.replay).toBe(true);
    expect(decision.reason).toBe('duplicate_period');
  });

  it('rejects stale events', () => {
    const decision = reduceDigest(
      record('collecting', '2026-11-20T00:00:00.000Z'),
      input('COLLECTION_COMPLETED', at, content),
    );
    expect(decision.reason).toBe('stale_event');
  });

  it('rejects empty digests', () => {
    const decision = reduceDigest(
      record('collecting'),
      input('COLLECTION_COMPLETED', at, buildDigestContent(period, [])),
    );
    expect(decision.reason).toBe('empty_digest');
  });

  it('blocks collection after the send window closes', () => {
    const decision = reduceDigest(
      undefined,
      input('COLLECTION_STARTED', '2026-12-02T00:00:00.000Z'),
    );
    expect(decision.reason).toBe('send_window_closed');
  });

  it('bounds retries', () => {
    const failing = { ...record('failed'), attempt: 3 };
    const decision = reduceDigest(failing, input('RETRY_SCHEDULED'));
    expect(decision.allowed).toBe(false);
  });

  it('validates input and schema', () => {
    expect(() => reduceDigest(undefined, input('COLLECTION_STARTED', 'bad'))).toThrow(
      DigestError,
    );
    expect(() =>
      reduceDigest(
        { ...record('idle'), schemaVersion: 99 as DigestStateRecord['schemaVersion'] },
        input('COLLECTION_STARTED'),
      ),
    ).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SCHEMA' }));
  });

  it('exposes the shared transition matrix and empty record', () => {
    expect(DIGEST_TRANSITIONS.length).toBeGreaterThan(0);
    expect(
      emptyDigestRecord({ userId: 'user-1', period }, at).state,
    ).toBe('idle');
  });
});
