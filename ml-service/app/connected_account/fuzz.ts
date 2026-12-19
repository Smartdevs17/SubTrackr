/**
 * ml-service/app/connected_account/fuzz.ts
 *
 * Issue #2499 — deterministic fuzz harness for connected-account parsing.
 *
 * Hostile payloads are generated from a seeded xorshift PRNG so every run is
 * reproducible in unit tests and in CI without adding a fuzzing dependency.
 * Every generated case is pushed through `parseConnectedAccount` and checked
 * against the module invariants; any violation is reported by name instead of
 * crashing the suite, which keeps the harness diagnostic-friendly.
 */

import {
  ConnectedAccountError,
  CONNECTED_ACCOUNT_PROVIDERS,
  PROVIDER_SCOPES,
  parseConnectedAccount,
  serializeConnectedAccount,
  tryParseConnectedAccount,
  type ConnectedAccount,
  type ParseConnectedAccountOptions,
} from './index';

// ---------------------------------------------------------------------------
// Seeded PRNG (xorshift32) — no dependencies, stable across Node versions.
// ---------------------------------------------------------------------------

class SeededRandom {
  private state: number;

  constructor(seed: number) {
    // Avoid the fixed point at zero.
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  nextUint32(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x;
  }

  nextInt(maxExclusive: number): number {
    return this.nextUint32() % maxExclusive;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextInt(items.length)];
  }

  nextBool(): boolean {
    return (this.nextUint32() & 0x1) === 0;
  }
}

// ---------------------------------------------------------------------------
// Hostile value generators
// ---------------------------------------------------------------------------

const HOSTILE_STRINGS: readonly string[] = [
  '',
  '   ',
  '\u0000control\u0007chars\u001b',
  '<script>alert(1)</script>',
  ' "../../../etc/passwd"',
  'x'.repeat(512),
  '\ud83d\ude00 emoji 🎉',
  "Robert'); DROP TABLE accounts;--",
  '${jest.mock}',
  'node:fs',
  '__proto__',
  'constructor',
  '\u00e9\u0301 combining',
];

const HOSTILE_SCOPES: readonly unknown[] = [
  'read:balance',
  'write:everything',
  '',
  42,
  null,
  { scope: 'read:balance' },
  ['read:balance'],
  'read:balance ',
];

function hostileTimestamp(random: SeededRandom, now: number): unknown {
  switch (random.nextInt(8)) {
    case 0:
      return now - random.nextInt(90 * 24 * 60 * 60 * 1000);
    case 1:
      return now + 10 * 365 * 24 * 60 * 60 * 1000;
    case 2:
      return 'not-a-date';
    case 3:
      return Number.NaN;
    case 4:
      return Number.POSITIVE_INFINITY;
    case 5:
      return null;
    case 6:
      return new Date(now - random.nextInt(24 * 60 * 60 * 1000)).toISOString();
    default:
      return random.nextInt(10) === 0 ? random.nextUint32() : '2024-02-30T00:00:00.000Z';
  }
}

function hostileAccountId(random: SeededRandom): unknown {
  switch (random.nextInt(6)) {
    case 0:
      return random.pick(HOSTILE_STRINGS);
    case 1:
      return 'G' + 'A'.repeat(random.nextInt(80) + 40);
    case 2:
      return 12345;
    case 3:
      return ['acct-1'];
    case 4:
      return { id: 'acct-1' };
    default:
      return `acct-${random.nextInt(1000)}`;
  }
}

/** Generate one hostile-or-valid connected-account payload. */
export function generateConnectedAccountPayload(random: SeededRandom, now: number): unknown {
  if (random.nextInt(12) === 0) {
    return random.pick([null, undefined, 42, 'account', [], [{ provider: 'stellar' }], true]);
  }

  const payload: Record<string, unknown> = {};
  const provider = random.pick(CONNECTED_ACCOUNT_PROVIDERS as unknown as string[]);
  if (random.nextBool()) {
    payload.provider = random.nextInt(6) === 0 ? random.pick(HOSTILE_STRINGS) : provider;
  }
  if (random.nextBool()) {
    payload.accountId = hostileAccountId(random);
  }
  if (random.nextBool()) {
    payload.connectedAt = hostileTimestamp(random, now);
  }
  if (random.nextInt(3) === 0) {
    payload.status = random.nextInt(4) === 0 ? random.pick(HOSTILE_STRINGS) : random.pick(['active', 'revoked', 'expired']);
  }
  if (random.nextInt(3) === 0) {
    payload.displayName = random.pick(HOSTILE_STRINGS);
  }
  if (random.nextInt(2) === 0) {
    const scopeCount = random.nextInt(12);
    payload.scopes = Array.from({ length: scopeCount }, () => random.pick(HOSTILE_SCOPES));
  }
  // Occasionally plant fields that must never survive parsing.
  if (random.nextInt(8) === 0) {
    payload.notes = random.pick(HOSTILE_STRINGS);
    payload.internal = { pii: random.pick(HOSTILE_STRINGS) };
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface ConnectedAccountFuzzSummary {
  readonly cases: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly violations: readonly string[];
  readonly codes: Readonly<Record<string, number>>;
}

const ALLOWED_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CANONICAL_KEYS = new Set(['provider', 'accountId', 'connectedAt', 'status', 'scopes', 'displayName']);

function checkInvariants(account: ConnectedAccount, options: ParseConnectedAccountOptions): string[] {
  const violations: string[] = [];
  const keys = Object.keys(account);
  for (const key of keys) {
    if (!CANONICAL_KEYS.has(key)) {
      violations.push(`unexpected-field:${key}`);
    }
  }
  if (!(CONNECTED_ACCOUNT_PROVIDERS as readonly string[]).includes(account.provider)) {
    violations.push(`unknown-provider:${String(account.provider)}`);
  }
  if (!ALLOWED_ACCOUNT_ID.test(account.accountId)) {
    violations.push('invalid-account-id');
  }
  if (Number.isNaN(Date.parse(account.connectedAt))) {
    violations.push('invalid-connected-at');
  }
  const allowed = PROVIDER_SCOPES[account.provider];
  const scopeList = account.scopes;
  if (
    !Array.isArray(scopeList) ||
    scopeList.some((scope) => typeof scope !== 'string' || !allowed.includes(scope)) ||
    new Set(scopeList).size !== scopeList.length
  ) {
    violations.push('invalid-or-duplicated-scopes');
  }
  if (account.displayName !== undefined && (typeof account.displayName !== 'string' || account.displayName.length > 512)) {
    violations.push('unsafe-display-name');
  }
  // Idempotence: parsing the canonical serialisation must reproduce it exactly.
  const serialized = serializeConnectedAccount(account);
  const reparsed = tryParseConnectedAccount(JSON.parse(serialized), options);
  if (!reparsed.ok) {
    violations.push('reparse-failed');
  } else if (serializeConnectedAccount(reparsed.account) !== serialized) {
    violations.push('reparse-not-canonical');
  }
  return violations;
}

/**
 * Run `count` deterministic fuzz cases for `seed` and report invariant health.
 *
 * Invariants:
 *  1. Only typed `ConnectedAccountError`s escape the parser.
 *  2. Accepted accounts are canonical, provider-scoped and idempotent.
 *  3. Every rejection carries one of the documented error codes.
 */
export function runConnectedAccountFuzz(
  seed: number,
  count: number,
  options: ParseConnectedAccountOptions = {}
): ConnectedAccountFuzzSummary {
  const random = new SeededRandom(seed);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const resolvedOptions: ParseConnectedAccountOptions = { ...options, now };
  const violations: string[] = [];
  const codes: Record<string, number> = {};
  let accepted = 0;
  let rejected = 0;

  for (let index = 0; index < count; index += 1) {
    const payload = generateConnectedAccountPayload(random, now);
    try {
      const account = parseConnectedAccount(payload, resolvedOptions);
      accepted += 1;
      violations.push(...checkInvariants(account, resolvedOptions));
    } catch (error) {
      rejected += 1;
      if (error instanceof ConnectedAccountError) {
        codes[error.code] = (codes[error.code] ?? 0) + 1;
      } else {
        violations.push(`unexpected-exception:${String(error).slice(0, 120)}`);
      }
    }
  }

  return Object.freeze({
    cases: count,
    accepted,
    rejected,
    violations: Object.freeze(violations),
    codes: Object.freeze({ ...codes }),
  });
}
