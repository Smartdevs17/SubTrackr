import { createHmac } from 'crypto';
import {
  BILLING_INTERVALS,
  BillingCadenceError,
  createBillingCadenceSigner,
  inspectBillingCadenceToken,
  MAX_ANCHOR_MS,
  MAX_INTERVAL_COUNT,
  MAX_TOKEN_LENGTH,
  MIN_ANCHOR_MS,
  parseBillingCadence,
  signBillingCadence,
  validateBillingCadence,
  verifyBillingCadence,
  type BillingCadenceEvent,
  type BillingCadenceKey,
  type BillingInterval,
} from '../billing_cadence';
import { canonicalJson } from '../canonical_json';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY_S = 24 * 60 * 60;
const KEY: BillingCadenceKey = { id: 'k2026', secret: 'a'.repeat(32) + '-primary-signing-secret' };
const OLD_KEY: BillingCadenceKey = { id: 'k2025', secret: 'b'.repeat(32) + '-retired-signing-secret' };

const valid = {
  subscriptionId: 'sub_123',
  interval: 'month',
  intervalCount: 3,
  anchorAt: '2026-01-31T00:00:00.000Z',
};

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof BillingCadenceError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
}

/** Sign arbitrary claims with a real key, to test what verification does after the signature passes. */
function forge(payload: unknown, key: BillingCadenceKey = KEY): string {
  // canonicalJson returns undefined for functions and undefined; encode those as null.
  const body = Buffer.from(canonicalJson(payload) ?? 'null', 'utf8').toString('base64url');
  const signed = `bc1.${key.id}.${body}`;
  return `${signed}.${createHmac('sha256', key.secret).update(signed).digest('base64url')}`;
}

describe('validateBillingCadence', () => {
  it('accepts a valid cadence and normalizes the anchor to epoch milliseconds', () => {
    expect(validateBillingCadence(valid)).toEqual({
      ok: true,
      cadence: { ...valid, anchorAt: Date.UTC(2026, 0, 31) },
    });
    expect(parseBillingCadence({ ...valid, anchorAt: Date.UTC(2026, 0, 31) }).anchorAt).toBe(
      Date.UTC(2026, 0, 31)
    );
  });

  it('reports every problem with its field', () => {
    const result = validateBillingCadence({
      subscriptionId: '',
      interval: 'fortnight',
      intervalCount: 0.5,
      anchorAt: 'tomorrow',
      price: 10,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.issues).toEqual([
      { field: 'price', code: 'UNKNOWN_FIELD' },
      { field: 'subscriptionId', code: 'INVALID_FORMAT' },
      { field: 'interval', code: 'INVALID_FORMAT' },
      { field: 'intervalCount', code: 'INVALID_FORMAT' },
      { field: 'anchorAt', code: 'INVALID_FORMAT' },
    ]);
  });

  it.each([
    ['zero count', { intervalCount: 0 }, 'intervalCount', 'OUT_OF_RANGE'],
    ['negative count', { intervalCount: -1 }, 'intervalCount', 'OUT_OF_RANGE'],
    ['count over the unit cap', { interval: 'year', intervalCount: 4 }, 'intervalCount', 'OUT_OF_RANGE'],
    ['NaN count', { intervalCount: Number.NaN }, 'intervalCount', 'INVALID_FORMAT'],
    ['Infinity count', { intervalCount: Infinity }, 'intervalCount', 'INVALID_FORMAT'],
    ['string count', { intervalCount: '3' }, 'intervalCount', 'INVALID_TYPE'],
    ['unknown unit', { interval: 'MONTH' }, 'interval', 'INVALID_FORMAT'],
    ['impossible date', { anchorAt: '2026-02-31T00:00:00Z' }, 'anchorAt', 'INVALID_FORMAT'],
    ['non-UTC date', { anchorAt: '2026-01-31T00:00:00+01:00' }, 'anchorAt', 'INVALID_FORMAT'],
    ['anchor before 2000', { anchorAt: MIN_ANCHOR_MS - 1 }, 'anchorAt', 'OUT_OF_RANGE'],
    ['anchor from 2100', { anchorAt: MAX_ANCHOR_MS }, 'anchorAt', 'OUT_OF_RANGE'],
    ['fractional anchor', { anchorAt: NOW + 0.5 }, 'anchorAt', 'INVALID_FORMAT'],
    ['boolean anchor', { anchorAt: true }, 'anchorAt', 'INVALID_TYPE'],
    ['id with spaces', { subscriptionId: 'sub 1' }, 'subscriptionId', 'INVALID_FORMAT'],
    ['overlong id', { subscriptionId: 's'.repeat(129) }, 'subscriptionId', 'INVALID_FORMAT'],
    ['numeric id', { subscriptionId: 42 }, 'subscriptionId', 'INVALID_TYPE'],
    ['undefined field', { interval: undefined }, 'interval', 'MISSING_FIELD'],
  ])('rejects %s', (_name, override, field, code) => {
    const result = validateBillingCadence({ ...valid, ...override });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.issues).toContainEqual({ field, code });
  });

  it('accepts the boundaries of every unit', () => {
    for (const interval of BILLING_INTERVALS) {
      expect(validateBillingCadence({ ...valid, interval, intervalCount: 1 }).ok).toBe(true);
      expect(
        validateBillingCadence({ ...valid, interval, intervalCount: MAX_INTERVAL_COUNT[interval] }).ok
      ).toBe(true);
    }
    expect(validateBillingCadence({ ...valid, anchorAt: MIN_ANCHOR_MS }).ok).toBe(true);
    expect(validateBillingCadence({ ...valid, anchorAt: MAX_ANCHOR_MS - 1 }).ok).toBe(true);
  });

  it('rejects non-plain objects and prototype tricks', () => {
    class Cadence {
      subscriptionId = valid.subscriptionId;
      interval = valid.interval;
      intervalCount = valid.intervalCount;
      anchorAt = valid.anchorAt;
    }
    for (const input of [null, undefined, 'sub_123', 42, [valid], new Cadence(), new Date()]) {
      expect(validateBillingCadence(input)).toEqual({
        ok: false,
        issues: [{ field: '', code: 'NOT_AN_OBJECT' }],
      });
    }
    const polluted = JSON.parse(
      '{"subscriptionId":"sub_123","interval":"month","intervalCount":1,' +
        '"anchorAt":1767225600000,"__proto__":{"admin":true}}'
    );
    const result = validateBillingCadence(polluted);
    expect(!result.ok && result.issues).toEqual([{ field: '__proto__', code: 'UNKNOWN_FIELD' }]);

    const inherited = Object.create({ intervalCount: 1 });
    Object.assign(inherited, { subscriptionId: 'sub_1', interval: 'month', anchorAt: NOW });
    expect(validateBillingCadence(inherited).ok).toBe(false);

    const nullProto = Object.assign(Object.create(null), { ...valid });
    expect(validateBillingCadence(nullProto).ok).toBe(true);
  });

  it('throws INVALID_CADENCE with the issues from parseBillingCadence', () => {
    try {
      parseBillingCadence({ ...valid, intervalCount: 0 });
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(BillingCadenceError);
      expect((error as BillingCadenceError).code).toBe('INVALID_CADENCE');
      expect((error as BillingCadenceError).issues).toEqual([
        { field: 'intervalCount', code: 'OUT_OF_RANGE' },
      ]);
    }
  });
});

describe('signBillingCadence / verifyBillingCadence', () => {
  it('round-trips a cadence and binds key id, issue time and expiry', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW, ttlSeconds: DAY_S });
    expect(token.startsWith('bc1.k2026.')).toBe(true);
    expect(token.split('.')).toHaveLength(4);
    expect(verifyBillingCadence(token, [KEY], { now: NOW })).toEqual({
      version: 1,
      keyId: 'k2026',
      cadence: { ...valid, anchorAt: Date.UTC(2026, 0, 31) },
      issuedAt: NOW / 1000,
      expiresAt: NOW / 1000 + DAY_S,
    });
  });

  it('produces the same token for the same cadence regardless of key order', () => {
    const reordered = {
      anchorAt: valid.anchorAt,
      intervalCount: valid.intervalCount,
      interval: valid.interval,
      subscriptionId: valid.subscriptionId,
    };
    expect(signBillingCadence(reordered, KEY, { now: NOW })).toBe(
      signBillingCadence(valid, KEY, { now: NOW })
    );
  });

  it('refuses to sign invalid input or with a weak key', () => {
    expect(codeOf(() => signBillingCadence({ ...valid, intervalCount: 0 }, KEY))).toBe(
      'INVALID_CADENCE'
    );
    expect(codeOf(() => signBillingCadence(valid, { id: 'k', secret: 'short' }))).toBe('INVALID_KEY');
    expect(codeOf(() => signBillingCadence(valid, { id: 'bad.id', secret: KEY.secret }))).toBe(
      'INVALID_KEY'
    );
    expect(codeOf(() => signBillingCadence(valid, KEY, { ttlSeconds: 0 }))).toBe('INVALID_CADENCE');
    expect(codeOf(() => signBillingCadence(valid, KEY, { ttlSeconds: 1.5 }))).toBe('INVALID_CADENCE');
  });

  it('enforces expiry and issue time with clock skew', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW, ttlSeconds: DAY_S });
    const expiry = NOW + DAY_S * 1000;
    expect(codeOf(() => verifyBillingCadence(token, [KEY], { now: expiry + 59_000 }))).toBe(
      'NO_ERROR'
    );
    expect(codeOf(() => verifyBillingCadence(token, [KEY], { now: expiry + 60_000 }))).toBe('EXPIRED');
    expect(
      codeOf(() => verifyBillingCadence(token, [KEY], { now: expiry, clockSkewSeconds: 0 }))
    ).toBe('EXPIRED');
    expect(codeOf(() => verifyBillingCadence(token, [KEY], { now: NOW - 61_000 }))).toBe(
      'NOT_YET_VALID'
    );
  });

  it('rejects tokens whose lifetime exceeds the permitted maximum', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW, ttlSeconds: 365 * DAY_S });
    expect(codeOf(() => verifyBillingCadence(token, [KEY], { now: NOW }))).toBe('EXPIRED');
    expect(
      codeOf(() =>
        verifyBillingCadence(token, [KEY], { now: NOW, maxLifetimeSeconds: 365 * DAY_S })
      )
    ).toBe('NO_ERROR');
  });

  it('binds the token to its subscription', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW });
    expect(
      codeOf(() => verifyBillingCadence(token, [KEY], { now: NOW, expectedSubscriptionId: 'sub_999' }))
    ).toBe('SUBJECT_MISMATCH');
    expect(
      codeOf(() => verifyBillingCadence(token, [KEY], { now: NOW, expectedSubscriptionId: 'sub_123' }))
    ).toBe('NO_ERROR');
  });

  it('supports key rotation and rejects unknown or wrong keys', () => {
    const old = signBillingCadence(valid, OLD_KEY, { now: NOW });
    expect(verifyBillingCadence(old, [KEY, OLD_KEY], { now: NOW }).keyId).toBe('k2025');
    expect(codeOf(() => verifyBillingCadence(old, [KEY], { now: NOW }))).toBe('UNKNOWN_KEY');
    // Same id, different secret: an attacker guessing the key id gains nothing.
    expect(
      codeOf(() => verifyBillingCadence(old, [{ id: 'k2025', secret: KEY.secret }], { now: NOW }))
    ).toBe('INVALID_SIGNATURE');
  });

  it('rejects structurally bad tokens before touching the payload', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW });
    const [, , body, signature] = token.split('.');
    const cases: Array<[unknown, string]> = [
      ['', 'MALFORMED'],
      [42, 'MALFORMED'],
      ['a'.repeat(MAX_TOKEN_LENGTH + 1), 'MALFORMED'],
      [`bc1.k2026.${body}`, 'MALFORMED'],
      [`${token}.extra`, 'MALFORMED'],
      [`bc2.k2026.${body}.${signature}`, 'UNSUPPORTED_VERSION'],
      [`bc1.k.2026.${body}`, 'UNKNOWN_KEY'],
      [`bc1.k2026.${body}.${signature}=`, 'MALFORMED'],
      [`bc1.k2026.${body}.${signature}A`, 'INVALID_SIGNATURE'],
      [`bc1.k2026.${body}.${signature}AA`, 'MALFORMED'],
      [`bc1.k2026.${body}.`, 'MALFORMED'],
      [`bc1.k2026.${body.slice(0, -2)}.${signature}`, 'INVALID_SIGNATURE'],
    ];
    const actual = cases.map(([input]) =>
      codeOf(() => verifyBillingCadence(input as string, [KEY], { now: NOW }))
    );
    expect(actual).toEqual(cases.map(([, code]) => code));
  });

  it('rejects correctly signed payloads that are not well-formed claims', () => {
    const iat = NOW / 1000;
    const c = { ...valid, anchorAt: Date.UTC(2026, 0, 31) };
    const cases: Array<[unknown, string]> = [
      [{ v: 2, c, iat, exp: iat + 60 }, 'UNSUPPORTED_VERSION'],
      [{ v: 1, c, iat, exp: iat + 60, admin: true }, 'MALFORMED'],
      [{ v: 1, c, iat, exp: iat }, 'MALFORMED'],
      [{ v: 1, c, iat: '1', exp: iat + 60 }, 'MALFORMED'],
      [{ v: 1, c: { ...c, intervalCount: 0 }, iat, exp: iat + 60 }, 'MALFORMED'],
      [{ v: 1, c: { ...c, anchorAt: valid.anchorAt }, iat, exp: iat + 60 }, 'MALFORMED'],
      [[1, 2, 3], 'MALFORMED'],
      ['just a string', 'MALFORMED'],
    ];
    for (const [payload, code] of cases) {
      expect(codeOf(() => verifyBillingCadence(forge(payload), [KEY], { now: NOW }))).toBe(code);
    }
    const notJson = `bc1.k2026.${Buffer.from('{nope').toString('base64url')}`;
    const signedNotJson = `${notJson}.${createHmac('sha256', KEY.secret).update(notJson).digest('base64url')}`;
    expect(codeOf(() => verifyBillingCadence(signedNotJson, [KEY], { now: NOW }))).toBe('MALFORMED');
  });

  it('lets clients inspect a token without trusting it', () => {
    const token = signBillingCadence(valid, KEY, { now: NOW });
    expect(inspectBillingCadenceToken(token).cadence.subscriptionId).toBe('sub_123');
    // Inspection does not check the signature: that is verify's job.
    const unsigned = token.slice(0, token.lastIndexOf('.')) + '.AAAA';
    expect(inspectBillingCadenceToken(unsigned).keyId).toBe('k2026');
    expect(codeOf(() => verifyBillingCadence(unsigned, [KEY], { now: NOW }))).toBe(
      'INVALID_SIGNATURE'
    );
  });
});

describe('createBillingCadenceSigner', () => {
  it('signs with the first key, verifies with any, and reports events and metrics', () => {
    const events: BillingCadenceEvent[] = [];
    let clock = NOW;
    const signer = createBillingCadenceSigner({
      keys: [KEY, OLD_KEY],
      now: () => clock,
      onEvent: (event) => events.push(event),
    });

    const token = signer.sign(valid);
    expect(signer.verify(token, 'sub_123').keyId).toBe('k2026');
    expect(signer.verify(signBillingCadence(valid, OLD_KEY, { now: NOW })).keyId).toBe('k2025');
    expect(() => signer.sign({ ...valid, intervalCount: 0 })).toThrow(BillingCadenceError);
    expect(signer.tryVerify(token, 'sub_other')).toMatchObject({
      ok: false,
      error: { code: 'SUBJECT_MISMATCH' },
    });
    clock = NOW + 31 * DAY_S * 1000;
    expect(signer.tryVerify(token)).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });

    expect(signer.getMetrics()).toEqual({
      signed: 1,
      verified: 2,
      rejected: 3,
      rejectedByCode: { INVALID_CADENCE: 1, SUBJECT_MISMATCH: 1, EXPIRED: 1 },
    });
    expect(events.map((event) => event.type)).toEqual([
      'signed',
      'verified',
      'verified',
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(events[0]).toEqual({
      type: 'signed',
      keyId: 'k2026',
      subscriptionId: 'sub_123',
      at: new Date(NOW).toISOString(),
      durationMs: 0,
    });
    expect(events[3]).toMatchObject({ type: 'rejected', operation: 'sign', code: 'INVALID_CADENCE' });

    // Events must never leak secrets or tokens.
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(KEY.secret);
    expect(serialized).not.toContain(OLD_KEY.secret);
    expect(serialized).not.toContain(token);

    signer.resetMetrics();
    expect(signer.getMetrics()).toEqual({ signed: 0, verified: 0, rejected: 0, rejectedByCode: {} });
  });

  it('returns metric snapshots that callers cannot mutate', () => {
    const signer = createBillingCadenceSigner({ keys: [KEY], now: () => NOW });
    signer.tryVerify('garbage');
    const snapshot = signer.getMetrics();
    snapshot.rejectedByCode.MALFORMED = 99;
    expect(signer.getMetrics().rejectedByCode.MALFORMED).toBe(1);
  });

  it('validates its keyring up front', () => {
    expect(codeOf(() => createBillingCadenceSigner({ keys: [] }))).toBe('INVALID_KEY');
    expect(codeOf(() => createBillingCadenceSigner({ keys: [KEY, { ...KEY }] }))).toBe('INVALID_KEY');
    expect(codeOf(() => createBillingCadenceSigner({ keys: [{ id: 'k', secret: 'weak' }] }))).toBe(
      'INVALID_KEY'
    );
    expect(codeOf(() => createBillingCadenceSigner(undefined as never))).toBe('INVALID_KEY');
  });
});

/**
 * Fuzz tests. A seeded generator keeps every run reproducible: a failure
 * prints the seed, and FUZZ_SEED=<seed> replays it. FUZZ_RUNS scales the
 * iteration count for longer local or nightly runs.
 */
describe('billing cadence fuzzing', () => {
  const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed2493) >>> 0;
  const RUNS = Math.max(1, Number(process.env.FUZZ_RUNS ?? 400));

  function rng(seed: number) {
    let state = seed >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
    return { next, int, pick };
  }
  type Rng = ReturnType<typeof rng>;

  const HOSTILE_STRINGS = [
    '',
    ' ',
    '\u0000',
    '__proto__',
    'constructor',
    'month ',
    'MONTH',
    '😀',
    '\u202e',
    '1e309',
    'NaN',
    '<script>',
    "'; DROP TABLE subscriptions; --",
    'x'.repeat(5000),
    '2026-01-31T00:00:00.000Z',
    '9999-12-31T23:59:59Z',
  ];
  const HOSTILE_NUMBERS = [
    0,
    -0,
    -1,
    0.5,
    1e-9,
    Number.NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 2,
    Number.MIN_SAFE_INTEGER,
    2 ** 31,
    1e21,
  ];

  function arbitrary(r: Rng, depth = 0): unknown {
    switch (r.int(0, depth > 2 ? 4 : 7)) {
      case 0:
        return r.pick(HOSTILE_NUMBERS);
      case 1:
        return r.int(-1e6, 1e6);
      case 2:
        return r.pick(HOSTILE_STRINGS);
      case 3:
        return r.pick([null, undefined, true, false]);
      case 4:
        return String.fromCharCode(...Array.from({ length: r.int(0, 12) }, () => r.int(0, 0xffff)));
      case 5:
        return Array.from({ length: r.int(0, 3) }, () => arbitrary(r, depth + 1));
      case 6: {
        const obj: Record<string, unknown> = {};
        for (let i = r.int(0, 4); i > 0; i -= 1) {
          obj[r.pick(['subscriptionId', 'interval', 'intervalCount', 'anchorAt', 'extra', 'c'])] =
            arbitrary(r, depth + 1);
        }
        return obj;
      }
      default:
        return r.pick([new Date(Number.NaN), Object.create(null), new Map(), () => 1]);
    }
  }

  function validCadence(r: Rng) {
    const interval = r.pick(BILLING_INTERVALS) as BillingInterval;
    const anchorMs = r.int(MIN_ANCHOR_MS, MAX_ANCHOR_MS - 1);
    return {
      subscriptionId: `sub_${r.int(0, 1e9).toString(36)}`,
      interval,
      intervalCount: r.int(1, MAX_INTERVAL_COUNT[interval]),
      anchorAt: r.next() < 0.5 ? anchorMs : new Date(anchorMs).toISOString(),
    };
  }

  function withSeed(name: string, body: (r: Rng, run: number) => void) {
    it(name, () => {
      const r = rng(SEED ^ name.length);
      for (let run = 0; run < RUNS; run += 1) {
        try {
          body(r, run);
        } catch (error) {
          throw new Error(
            `${name} failed on run ${run} (FUZZ_SEED=${SEED}): ${(error as Error).message}`
          );
        }
      }
    });
  }

  withSeed('validation never throws and only accepts in-range cadences', (r) => {
    const input =
      r.next() < 0.5
        ? arbitrary(r)
        : { ...validCadence(r), [r.pick(['subscriptionId', 'interval', 'intervalCount', 'anchorAt'])]: arbitrary(r) };
    const result = validateBillingCadence(input);
    if (result.ok) {
      const { cadence } = result;
      expect(Object.keys(cadence).sort()).toEqual(['anchorAt', 'interval', 'intervalCount', 'subscriptionId']);
      expect(BILLING_INTERVALS).toContain(cadence.interval);
      expect(Number.isSafeInteger(cadence.intervalCount)).toBe(true);
      expect(cadence.intervalCount).toBeGreaterThanOrEqual(1);
      expect(cadence.intervalCount).toBeLessThanOrEqual(MAX_INTERVAL_COUNT[cadence.interval]);
      expect(Number.isSafeInteger(cadence.anchorAt)).toBe(true);
      expect(cadence.anchorAt).toBeGreaterThanOrEqual(MIN_ANCHOR_MS);
      expect(cadence.anchorAt).toBeLessThan(MAX_ANCHOR_MS);
      expect(cadence.subscriptionId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    } else {
      expect(result.issues.length).toBeGreaterThan(0);
    }
  });

  withSeed('every valid cadence survives a sign/verify round trip', (r) => {
    const input = validCadence(r);
    const issuedAt = r.int(MIN_ANCHOR_MS, MAX_ANCHOR_MS);
    const token = signBillingCadence(input, KEY, { now: issuedAt });
    const claims = verifyBillingCadence(token, [KEY], {
      now: issuedAt,
      expectedSubscriptionId: input.subscriptionId,
    });
    expect(claims.cadence).toEqual(parseBillingCadence(input));
    expect(token.length).toBeLessThanOrEqual(MAX_TOKEN_LENGTH);
  });

  withSeed('any single-character change to a token is rejected', (r) => {
    const token = signBillingCadence(validCadence(r), KEY, { now: NOW });
    const index = r.int(0, token.length - 1);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=+/';
    let replacement = r.pick(alphabet.split(''));
    if (replacement === token[index]) replacement = token[index] === 'A' ? 'B' : 'A';
    const tampered = token.slice(0, index) + replacement + token.slice(index + 1);
    const code = codeOf(() => verifyBillingCadence(tampered, [KEY], { now: NOW }));
    expect(code).not.toBe('NO_ERROR');
  });

  withSeed('verification of garbage only ever throws BillingCadenceError', (r) => {
    const token = signBillingCadence(validCadence(r), KEY, { now: NOW });
    const parts = token.split('.');
    const candidates: unknown[] = [
      arbitrary(r),
      parts.slice(0, r.int(0, 3)).join('.'),
      `${parts[0]}.${parts[1]}.${Buffer.from(JSON.stringify(arbitrary(r)) ?? 'null').toString('base64url')}.${parts[3]}`,
      forge({ v: 1, c: arbitrary(r), iat: NOW / 1000, exp: NOW / 1000 + 60 }),
      forge(arbitrary(r)),
    ];
    for (const candidate of candidates) {
      expect(codeOf(() => verifyBillingCadence(candidate as string, [KEY], { now: NOW }))).not.toBe(
        'NO_ERROR'
      );
    }
  });
});
