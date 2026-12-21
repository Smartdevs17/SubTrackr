import {
  createExportBundleAuditStore,
  EXPORT_BUNDLE_CHAIN_GENESIS_HASH,
  EXPORT_BUNDLE_SCOPE,
} from '../index';

const NOW = 1_700_000_000_000;
const SECRET = 'export-step-up-test-secret';

function store(now: number | (() => number) = NOW) {
  return createExportBundleAuditStore({ secret: SECRET, now });
}

function input(overrides: Record<string, string> = {}) {
  return { userId: 'user-1', credentialId: 'credential-1', ...overrides };
}

describe('export bundle step-up audit', () => {
  it('records a proof issued after WebAuthn and links its hash chain', () => {
    const audit = store();
    const proof = audit.issue(input(), { nonce: 'nonce-000000000001' });
    const record = audit.record(proof);

    expect(proof.scope).toBe(EXPORT_BUNDLE_SCOPE);
    expect(record).toMatchObject({ sequence: 1, prevHash: EXPORT_BUNDLE_CHAIN_GENESIS_HASH });
    expect(record.nonceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(record.authorizedAt).toBe(NOW);
    expect(audit.list('user-1')).toHaveLength(1);
    expect(audit.verifyChain()).toEqual({ valid: true, firstInvalidIndex: null });
    expect(audit.getMetrics()).toMatchObject({ issued: 1, authorized: 1, rejected: 0 });
  });

  it('rejects tampering, scope confusion and subject mismatch', () => {
    const audit = store();
    const proof = audit.issue(input(), { nonce: 'nonce-000000000002' });

    expect(() => audit.record({ ...proof, credentialId: 'other-credential' })).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() =>
      audit.record(audit.issue(input({ scope: 'profile:write' }), { nonce: 'nonce-000000000003' })),
    ).toThrow(expect.objectContaining({ code: 'SCOPE_MISMATCH' }));
    expect(() => audit.record(proof, { expectedUserId: 'user-2' })).toThrow(
      expect.objectContaining({ code: 'SUBJECT_MISMATCH' }),
    );
    expect(audit.size).toBe(0);
    expect(audit.getMetrics().byCode).toMatchObject({
      INVALID_SIGNATURE: 1,
      SCOPE_MISMATCH: 1,
      SUBJECT_MISMATCH: 1,
    });
  });

  it('burns the nonce so a captured proof cannot authorize a second export', () => {
    const audit = store();
    const proof = audit.issue(input(), { nonce: 'nonce-000000000004' });
    audit.record(proof);

    expect(() => audit.record(proof)).toThrow(
      expect.objectContaining({ code: 'NONCE_REPLAYED' }),
    );
    expect(audit.size).toBe(1);
    expect(audit.getMetrics()).toMatchObject({ authorized: 1, replayBlocked: 1 });
  });

  it('rejects an expired proof and detects a mutated audit record', () => {
    let nowMs = NOW;
    const timed = store(() => nowMs);
    const expired = timed.issue(input(), {
      nonce: 'nonce-000000000005',
      ttlSeconds: 60,
    });
    nowMs += 200_000;
    expect(() => timed.record(expired)).toThrow(
      expect.objectContaining({ code: 'NONCE_EXPIRED' }),
    );

    const audit = store();
    const record = audit.record(audit.issue(input(), { nonce: 'nonce-000000000006' }));
    record.proof.credentialId = 'tampered';
    expect(audit.verifyChain()).toEqual({ valid: false, firstInvalidIndex: 0 });
  });
});
