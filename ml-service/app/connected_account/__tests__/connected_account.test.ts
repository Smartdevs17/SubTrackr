import {
  ConnectedAccountError,
  DEFAULT_CONNECTED_ACCOUNT_POLICY,
  fingerprintConnectedAccount,
  parseConnectedAccount,
  sanitizeText,
  serializeConnectedAccount,
  tryParseConnectedAccount,
} from '../index';
import { runConnectedAccountFuzz } from '../fuzz';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

const validPayload = {
  provider: 'Stellar ',
  accountId: ' acct-42 ',
  connectedAt: '2026-11-30T09:15:00.000Z',
  scopes: ['read:balance', 'read:payments', 'read:balance'],
  displayName: '  Savings   wallet ',
  status: 'ACTIVE',
  notes: 'must be dropped',
};

describe('connected account hardening', () => {
  it('canonicalises valid payloads and drops unknown fields', () => {
    const account = parseConnectedAccount(validPayload, { now: NOW });
    expect(account).toEqual({
      provider: 'stellar',
      accountId: 'acct-42',
      connectedAt: '2026-11-30T09:15:00.000Z',
      status: 'active',
      scopes: ['read:balance', 'read:payments'],
      displayName: 'Savings wallet',
    });
    expect(Object.keys(account).sort()).toEqual([
      'accountId',
      'connectedAt',
      'displayName',
      'provider',
      'scopes',
      'status',
    ]);
    expect(Object.isFrozen(account)).toBe(true);
    expect(Object.isFrozen(account.scopes)).toBe(true);
  });

  it('accepts epoch milliseconds and defaults status plus scopes', () => {
    const account = parseConnectedAccount(
      { provider: 'google', accountId: 'acct-7', connectedAt: NOW - 1000 },
      { now: NOW }
    );
    expect(account.connectedAt).toBe(new Date(NOW - 1000).toISOString());
    expect(account.status).toBe('active');
    expect(account.scopes).toEqual([]);
  });

  it('produces stable fingerprints and idempotent serialisation', () => {
    const account = parseConnectedAccount(validPayload, { now: NOW });
    const serialized = serializeConnectedAccount(account);
    expect(serialized).toBe(serializeConnectedAccount(parseConnectedAccount(validPayload, { now: NOW })));
    expect(fingerprintConnectedAccount(account)).toMatch(/^[a-f0-9]{64}$/);
    expect(serializeConnectedAccount(JSON.parse(serialized))).toBe(serialized);
  });

  it('sanitises control characters in free text', () => {
    expect(sanitizeText('a\u0000b\u007f  c')).toBe('ab c');
  });

  it('rejects each documented violation with a typed error', () => {
    const base = { provider: 'stellar', accountId: 'acct-1', connectedAt: NOW };
    const expectations: ReadonlyArray<[unknown, string]> = [
      [null, 'INVALID_INPUT'],
      ['stellar', 'INVALID_INPUT'],
      [{}, 'INVALID_INPUT'],
      [{ ...base, provider: 'paypal' }, 'UNKNOWN_PROVIDER'],
      [{ ...base, accountId: '<script>' }, 'INVALID_ACCOUNT_ID'],
      [{ ...base, accountId: 'x'.repeat(129) }, 'INVALID_ACCOUNT_ID'],
      [{ ...base, displayName: 'n'.repeat(65) }, 'INVALID_DISPLAY_NAME'],
      [{ ...base, connectedAt: 'nope' }, 'INVALID_CONNECTED_AT'],
      [{ ...base, connectedAt: NOW + DEFAULT_CONNECTED_ACCOUNT_POLICY.clockSkewMs + 1 }, 'INVALID_CONNECTED_AT'],
      [
        { ...base, connectedAt: NOW - DEFAULT_CONNECTED_ACCOUNT_POLICY.maxAccountAgeMs - 1 },
        'INVALID_CONNECTED_AT',
      ],
      [{ ...base, status: 'paused' }, 'INVALID_STATUS'],
      [{ ...base, scopes: ['write:everything'] }, 'INVALID_SCOPE'],
      [{ ...base, scopes: ['read:balance', 'read:orders'] }, 'INVALID_SCOPE'],
      [{ ...base, scopes: 'read:balance' }, 'INVALID_SCOPE'],
      [{ ...base, scopes: ['', 'read:balance'] }, 'INVALID_SCOPE'],
      [{ ...base, scopes: ['read:balance', 42] }, 'INVALID_SCOPE'],
      [{ ...base, provider: 'shopify', scopes: ['read:orders', 'read:subscriptions', 'read:orders'] }, null],
    ];
    for (const [payload, code] of expectations) {
      if (code === null) {
        expect(() => parseConnectedAccount(payload, { now: NOW })).not.toThrow();
        continue;
      }
      let caught: unknown;
      try {
        parseConnectedAccount(payload, { now: NOW });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectedAccountError);
      expect((caught as ConnectedAccountError).code).toBe(code);
    }
  });

  it('caps distinct scopes per provider', () => {
    // 3 valid stellar scopes repeated — passes the array-size guard, fails the distinct-count guard
    const payload = {
      provider: 'stellar',
      accountId: 'acct-1',
      connectedAt: NOW,
      scopes: ['read:balance', 'read:payments', 'read:wallet'],
    };
    expect(() => parseConnectedAccount(payload, { now: NOW })).not.toThrow();
    const strict = { ...DEFAULT_CONNECTED_ACCOUNT_POLICY, maxScopeCount: 2 };
    expect(() => parseConnectedAccount(payload, { now: NOW, policy: strict })).toThrow('distinct scopes');
  });

  it('rejects oversized payload objects', () => {
    const payload: Record<string, unknown> = {
      provider: 'stellar',
      accountId: 'acct-1',
      connectedAt: NOW,
    };
    for (let index = 0; index < DEFAULT_CONNECTED_ACCOUNT_POLICY.maxFieldCount; index += 1) {
      payload[`junk${index}`] = index;
    }
    expect(() => parseConnectedAccount(payload, { now: NOW })).toThrow(ConnectedAccountError);
    try {
      parseConnectedAccount(payload, { now: NOW });
    } catch (error) {
      expect((error as ConnectedAccountError).code).toBe('TOO_MANY_FIELDS');
    }
  });

  it('reports typed failures without throwing from tryParse', () => {
    const failure = tryParseConnectedAccount({ provider: 'nope', accountId: 'a', connectedAt: NOW }, { now: NOW });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error).toBeInstanceOf(ConnectedAccountError);
      expect(failure.error.code).toBe('UNKNOWN_PROVIDER');
    }
    const success = tryParseConnectedAccount(
      { provider: 'apple', accountId: 'acct-9', connectedAt: NOW },
      { now: NOW }
    );
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.account.provider).toBe('apple');
    }
  });

  it('survives targeted hostile payloads', () => {
    const hostile: unknown[] = [
      { __proto__: { provider: 'stellar' }, provider: 'stellar', accountId: 'acct-1', connectedAt: NOW },
      { provider: 'stellar', accountId: 'acct-1', connectedAt: NOW, scopes: Array.from({ length: 40 }, () => 'read:balance') },
      { provider: 'stellar', accountId: 'acct-1', connectedAt: NOW, displayName: '\u0000'.repeat(80) },
      { provider: 'stellar', accountId: 'acct\u0009-1', connectedAt: NOW },
      { provider: 'stellar', accountId: 'acct-1', connectedAt: Number.NaN },
      { provider: 'stellar', accountId: 'acct-1', connectedAt: { iso: NOW } },
    ];
    let accepted = 0;
    for (const payload of hostile) {
      const result = tryParseConnectedAccount(payload, { now: NOW });
      if (result.ok) {
        accepted += 1;
        expect(serializeConnectedAccount(result.account)).not.toContain('notes');
      } else {
        expect(result.error).toBeInstanceOf(ConnectedAccountError);
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });

  it('keeps fuzz invariants over a deterministic seeded run', () => {
    const first = runConnectedAccountFuzz(0xc0ffee, 750, { now: NOW });
    const second = runConnectedAccountFuzz(0xc0ffee, 750, { now: NOW });
    expect(first.violations).toEqual([]);
    expect(second).toEqual(first);
    expect(first.cases).toBe(750);
    expect(first.accepted + first.rejected).toBe(750);
    expect(first.codes.INVALID_INPUT ?? 0).toBeGreaterThanOrEqual(0);
    expect(Object.keys(first.codes).length).toBeGreaterThan(0);

    const hostileRun = runConnectedAccountFuzz(0x1234, 750, { now: NOW });
    expect(hostileRun.violations).toEqual([]);
  });
});
