import {
  createLedgerEntryStore,
  LEDGER_CHAIN_GENESIS_HASH,
  LEDGER_ENTRY_SCOPE,
  type LedgerEntryInput,
} from '../index';

const NOW = 1_700_000_000_000;
const SECRET = 'ledger-test-secret';

function store(now: number | (() => number) = NOW) {
  return createLedgerEntryStore({ secret: SECRET, now });
}

function entry(overrides: Partial<LedgerEntryInput> = {}): LedgerEntryInput {
  return {
    id: 'entry-1',
    accountId: 'account-1',
    actorId: 'actor-1',
    amountMinor: -1250,
    currency: 'USD',
    type: 'subscription_charge',
    actorScopes: [LEDGER_ENTRY_SCOPE],
    ...overrides,
  };
}

describe('signed ledger entry append', () => {
  it('accepts a signed entry and records a verifiable hash chain', () => {
    const ledger = store();
    const signed = ledger.issue(entry(), { nonce: 'nonce-000000000001' });
    const record = ledger.append(signed);

    expect(record).toMatchObject({ sequence: 1, prevHash: LEDGER_CHAIN_GENESIS_HASH });
    expect(record.nonceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(record.acceptedAt).toBe(NOW);
    expect(ledger.getById('entry-1')?.entry.id).toBe('entry-1');
    expect(ledger.list('account-1')).toHaveLength(1);
    expect(ledger.verifyChain()).toEqual({ valid: true, firstInvalidIndex: null });
    expect(ledger.getMetrics()).toMatchObject({ issued: 1, accepted: 1, rejected: 0 });
  });

  it('rejects tampering, wrong scopes and subject confusion', () => {
    const ledger = store();
    const signed = ledger.issue(entry(), { nonce: 'nonce-000000000002' });
    const tampered = { ...signed, amountMinor: -9999 };

    expect(() => ledger.append(tampered)).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() =>
      ledger.append(
        ledger.issue(entry({ actorScopes: ['viewer'] }), { nonce: 'nonce-000000000003' }),
      ),
    ).toThrow(expect.objectContaining({ code: 'SCOPE_MISMATCH' }));
    expect(() =>
      ledger.append(signed, { expectedAccountId: 'account-2' }),
    ).toThrow(expect.objectContaining({ code: 'SUBJECT_MISMATCH' }));
    expect(ledger.size).toBe(0);
    expect(ledger.getMetrics().byCode).toMatchObject({
      INVALID_SIGNATURE: 1,
      SCOPE_MISMATCH: 1,
      SUBJECT_MISMATCH: 1,
    });
  });

  it('burns the nonce so a captured entry cannot be replayed', () => {
    const ledger = store();
    const signed = ledger.issue(entry(), { nonce: 'nonce-000000000004' });
    ledger.append(signed);

    expect(() => ledger.append(signed)).toThrow(
      expect.objectContaining({ code: 'NONCE_REPLAYED' }),
    );
    expect(ledger.size).toBe(1);
    expect(ledger.getMetrics()).toMatchObject({ accepted: 1, replayBlocked: 1 });
  });

  it('rejects expired nonces and duplicate entry ids', () => {
    const ledger = store();
    const signed = ledger.issue(entry(), { nonce: 'nonce-000000000005', ttlSeconds: 60 });

    expect(() => ledger.append(signed, { expectedScope: LEDGER_ENTRY_SCOPE })).not.toThrow();
    const duplicateId = ledger.issue(entry({ id: 'entry-1' }), { nonce: 'nonce-000000000006' });
    expect(() => ledger.append(duplicateId)).toThrow(
      expect.objectContaining({ code: 'STORE_CONFLICT' }),
    );

    let nowMs = NOW;
    const timed = store(() => nowMs);
    const expired = timed.issue(entry({ id: 'entry-2' }), {
      nonce: 'nonce-000000000007',
      ttlSeconds: 60,
    });
    nowMs += 200_000;
    expect(() => timed.append(expired)).toThrow(
      expect.objectContaining({ code: 'NONCE_EXPIRED' }),
    );
  });

  it('detects a mutated stored record', () => {
    const ledger = store();
    const record = ledger.append(ledger.issue(entry(), { nonce: 'nonce-000000000008' }));
    record.entry.amountMinor = 1;

    expect(ledger.verifyChain()).toEqual({ valid: false, firstInvalidIndex: 0 });
  });
});
