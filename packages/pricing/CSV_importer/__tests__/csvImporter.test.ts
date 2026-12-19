import {
  computeFileHash,
  createImportIntentService,
  DEFAULT_INTENT_POLICY,
  ImportIntentError,
  InMemoryIntentStore,
  type IntentEvent,
} from '../index';

const NOW = 1_700_000_000_000;
const SECRET = 'test-signing-secret';

const SAMPLE_CONTENT = 'name,amount\nNetflix,15.99\nSpotify,9.99\n';
const FILE_HASH = computeFileHash(SAMPLE_CONTENT);

function makeService(nowFn?: () => number, overrideSecret?: string) {
  const store = new InMemoryIntentStore();
  const events: IntentEvent[] = [];
  const service = createImportIntentService({
    store,
    secret: overrideSecret ?? SECRET,
    now: nowFn ?? (() => NOW),
    onEvent: (e) => events.push(e),
  });
  return { store, events, service };
}

describe('CSV importer signed intent verification', () => {
  it('issues a token and verifies it against the correct file hash', () => {
    const { service } = makeService();
    const token = service.issue({
      intentId: 'intent-1',
      userId: 'user-1',
      fileHash: FILE_HASH,
      rowCount: 2,
    });

    expect(token.claims.intentId).toBe('intent-1');
    expect(token.sig).toMatch(/^[a-f0-9]{64}$/);

    const claims = service.verify({ token, actualFileHash: FILE_HASH });
    expect(claims.userId).toBe('user-1');
    expect(claims.rowCount).toBe(2);
  });

  it('consumes the token on consume=true and prevents reuse', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-2', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    service.verify({ token, actualFileHash: FILE_HASH }, true);
    expect(() => service.verify({ token, actualFileHash: FILE_HASH })).toThrow(/already been consumed/);
  });

  it('rejects an expired token', () => {
    let tick = NOW;
    const { service } = makeService(() => tick);
    const token = service.issue({ intentId: 'intent-3', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    tick = NOW + 400_000; // past default 300 s ttl + skew
    expect(() => service.verify({ token, actualFileHash: FILE_HASH })).toThrow(/expired/);
  });

  it('rejects a tampered signature', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-4', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    expect(() =>
      service.verify({ token: { ...token, sig: 'bad-sig' }, actualFileHash: FILE_HASH })
    ).toThrow(/signature/);
  });

  it('rejects when file hash does not match the committed hash', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-5', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    expect(() =>
      service.verify({ token, actualFileHash: 'different-hash' })
    ).toThrow(/hash/);
  });

  it('rejects when expectedUserId does not match', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-6', userId: 'user-a', fileHash: FILE_HASH, rowCount: 1 });
    expect(() =>
      service.verify({ token, actualFileHash: FILE_HASH, expectedUserId: 'user-b' })
    ).toThrow(/userId/);
  });

  it('rejects row count exceeding the policy limit', () => {
    const { service } = makeService();
    expect(() =>
      service.issue({ intentId: 'big', userId: 'u', fileHash: FILE_HASH, rowCount: 99_999 })
    ).toThrow(/exceed/);
  });

  it('validates required fields', () => {
    const { service } = makeService();
    expect(() =>
      service.issue({ intentId: '', userId: 'u', fileHash: FILE_HASH, rowCount: 1 })
    ).toThrow(ImportIntentError);
    expect(() =>
      service.issue({ intentId: 'x', userId: '', fileHash: FILE_HASH, rowCount: 1 })
    ).toThrow(ImportIntentError);
    expect(() =>
      service.issue({ intentId: 'y', userId: 'u', fileHash: '', rowCount: 1 })
    ).toThrow(ImportIntentError);
    expect(() =>
      service.issue({ intentId: 'z', userId: 'u', fileHash: FILE_HASH, rowCount: -1 })
    ).toThrow(ImportIntentError);
  });

  it('allows revocation before consume', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-7', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    service.revoke('intent-7');
    expect(() => service.verify({ token, actualFileHash: FILE_HASH })).toThrow(/revoked/);
  });

  it('emits the correct event sequence for a consume flow', () => {
    const { service, events } = makeService();
    const token = service.issue({ intentId: 'intent-8', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    service.verify({ token, actualFileHash: FILE_HASH }, true);
    expect(events.map((e) => e.type)).toEqual(['issued', 'consumed', 'verified']);
  });

  it('tracks metrics and allows reset', () => {
    const { service } = makeService();
    const token = service.issue({ intentId: 'intent-9', userId: 'u', fileHash: FILE_HASH, rowCount: 1 });
    service.verify({ token, actualFileHash: FILE_HASH }, true);
    expect(service.getMetrics()).toMatchObject({ issued: 1, verified: 1, consumed: 1 });
    service.resetMetrics();
    expect(service.getMetrics()).toEqual({ issued: 0, verified: 0, consumed: 0, rejected: 0 });
  });

  it('computeFileHash is deterministic', () => {
    expect(computeFileHash('hello')).toBe(computeFileHash('hello'));
    expect(computeFileHash('hello')).not.toBe(computeFileHash('world'));
    expect(computeFileHash('hello')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('ImportIntentError carries the right code', () => {
    const error = new ImportIntentError('HASH_MISMATCH', 'bad hash');
    expect(error.code).toBe('HASH_MISMATCH');
    expect(error.name).toBe('ImportIntentError');
    expect(error).toBeInstanceOf(Error);
  });
});
