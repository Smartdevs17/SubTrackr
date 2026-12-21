/**
 * ml-service/app/connected_account/index.ts
 *
 * Issue #2499 — harden connected-account inputs before they reach the ML
 * feature store or any downstream consumer.
 *
 * Connected-account payloads arrive from wallet providers, storefronts and
 * mobile OS integrations, so every field is treated as hostile: providers are
 * matched against a closed set, identifiers follow a strict charset, scopes are
 * filtered per provider, timestamps are canonicalised to ISO-8601 UTC and the
 * output contains only whitelisted keys (unknown fields are dropped, never
 * forwarded). Rejections are typed `ConnectedAccountError`s with stable codes
 * so operators can alert on them; the deterministic fuzz harness in `./fuzz.ts`
 * pins the invariants that hostile inputs can never bypass.
 *
 * Design rules:
 *  - Zero dependencies beyond `../canonical_json` for canonical serialisation.
 *  - Pure and synchronous; the clock and policy are injected for determinism.
 *  - Outputs are frozen; parsing is idempotent (canonical form re-parses to an
 *    identical canonical form).
 */

import { canonicalJson, sha256Hex } from '../canonical_json';

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export const CONNECTED_ACCOUNT_PROVIDERS = ['stellar', 'shopify', 'google', 'apple'] as const;
export type ConnectedAccountProvider = (typeof CONNECTED_ACCOUNT_PROVIDERS)[number];

export const CONNECTED_ACCOUNT_STATUSES = ['active', 'revoked', 'expired'] as const;
export type ConnectedAccountStatus = (typeof CONNECTED_ACCOUNT_STATUSES)[number];

/** Stable, machine-readable rejection codes. */
export type ConnectedAccountErrorCode =
  | 'INVALID_INPUT'
  | 'TOO_MANY_FIELDS'
  | 'UNKNOWN_PROVIDER'
  | 'INVALID_ACCOUNT_ID'
  | 'INVALID_DISPLAY_NAME'
  | 'INVALID_CONNECTED_AT'
  | 'INVALID_STATUS'
  | 'INVALID_SCOPE'
  | 'TOO_MANY_SCOPES';

/** Scopes a provider may grant; anything else is rejected, not ignored. */
export const PROVIDER_SCOPES: Readonly<Record<ConnectedAccountProvider, readonly string[]>> = {
  stellar: ['read:balance', 'read:payments', 'read:wallet'],
  shopify: ['read:subscriptions', 'read:orders'],
  google: ['read:email', 'read:subscriptions'],
  apple: ['read:subscriptions'],
};

export interface ConnectedAccountPolicy {
  /** Longest accepted display name, in UTF-16 code units. */
  readonly maxDisplayNameLength: number;
  /** Most distinct scopes a single account may carry. */
  readonly maxScopeCount: number;
  /** Most own fields accepted on an inbound payload object. */
  readonly maxFieldCount: number;
  /** Accounts older than this are treated as stale metadata and rejected. */
  readonly maxAccountAgeMs: number;
  /** Clock tolerance for `connectedAt` values slightly in the future. */
  readonly clockSkewMs: number;
}

export const DEFAULT_CONNECTED_ACCOUNT_POLICY: Readonly<ConnectedAccountPolicy> = Object.freeze({
  maxDisplayNameLength: 64,
  maxScopeCount: 8,
  maxFieldCount: 24,
  maxAccountAgeMs: 2 * 365 * 24 * 60 * 60 * 1000,
  clockSkewMs: 5 * 60 * 1000,
});

/** Canonical, whitelisted connected-account record. */
export interface ConnectedAccount {
  readonly provider: ConnectedAccountProvider;
  readonly accountId: string;
  readonly connectedAt: string;
  readonly status: ConnectedAccountStatus;
  readonly scopes: readonly string[];
  readonly displayName?: string;
}

/** Options accepted by {@link parseConnectedAccount}. */
export interface ParseConnectedAccountOptions {
  readonly policy?: ConnectedAccountPolicy;
  readonly now?: number | (() => number);
}

export type ConnectedAccountParseResult =
  | { readonly ok: true; readonly account: ConnectedAccount }
  | { readonly ok: false; readonly error: ConnectedAccountError };

export class ConnectedAccountError extends Error {
  readonly code: ConnectedAccountErrorCode;
  readonly field?: string;

  constructor(code: ConnectedAccountErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'ConnectedAccountError';
    this.code = code;
    this.field = field;
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u200b-\u200f]/g;
const CANONICAL_FIELDS = ['provider', 'accountId', 'connectedAt', 'status', 'scopes', 'displayName'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readString(record: Record<string, unknown>, key: string): unknown {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function resolveNow(now: number | (() => number) | undefined): number {
  const value = typeof now === 'function' ? now() : now;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Strip control characters and collapse runs of whitespace in free text. */
export function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, '').replace(/\s+/g, ' ').trim();
}

function parseTimestamp(value: unknown, field: string, policy: ConnectedAccountPolicy, now: number): string {
  let ms: number;
  if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    ms = Date.parse(value.trim());
  } else {
    throw new ConnectedAccountError('INVALID_CONNECTED_AT', `${field} must be an ISO date or epoch ms`, field);
  }
  if (!Number.isFinite(ms)) {
    throw new ConnectedAccountError('INVALID_CONNECTED_AT', `${field} is not a parseable timestamp`, field);
  }
  if (ms > now + policy.clockSkewMs) {
    throw new ConnectedAccountError('INVALID_CONNECTED_AT', `${field} is in the future`, field);
  }
  if (ms < now - policy.maxAccountAgeMs) {
    throw new ConnectedAccountError('INVALID_CONNECTED_AT', `${field} is older than the retention window`, field);
  }
  return new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse a hostile connected-account payload into its canonical form.
 *
 * Throws a typed {@link ConnectedAccountError} on the first violation; use
 * {@link tryParseConnectedAccount} for a non-throwing variant.
 */
export function parseConnectedAccount(
  input: unknown,
  options: ParseConnectedAccountOptions = {}
): ConnectedAccount {
  const policy = options.policy ?? DEFAULT_CONNECTED_ACCOUNT_POLICY;
  const now = resolveNow(options.now);

  if (!isRecord(input)) {
    throw new ConnectedAccountError('INVALID_INPUT', 'a connected account payload object is required');
  }
  const fieldCount = Object.keys(input).length;
  if (fieldCount === 0) {
    throw new ConnectedAccountError('INVALID_INPUT', 'connected account payload has no fields');
  }
  if (fieldCount > policy.maxFieldCount) {
    throw new ConnectedAccountError(
      'TOO_MANY_FIELDS',
      `connected account payload has ${fieldCount} fields (max ${policy.maxFieldCount})`
    );
  }

  const providerRaw = hasOwn(input, 'provider') ? input.provider : undefined;
  if (typeof providerRaw !== 'string') {
    throw new ConnectedAccountError('UNKNOWN_PROVIDER', 'provider must be a string', 'provider');
  }
  const provider = providerRaw.trim().toLowerCase();
  if (!(CONNECTED_ACCOUNT_PROVIDERS as readonly string[]).includes(provider)) {
    throw new ConnectedAccountError('UNKNOWN_PROVIDER', `unsupported provider: ${providerRaw.slice(0, 32)}`, 'provider');
  }

  const accountIdRaw = readString(input, 'accountId');
  if (accountIdRaw === undefined) {
    throw new ConnectedAccountError('INVALID_ACCOUNT_ID', 'accountId must be a string', 'accountId');
  }
  const accountId = accountIdRaw.trim();
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new ConnectedAccountError(
      'INVALID_ACCOUNT_ID',
      'accountId must match [A-Za-z0-9._:-] and be 1-128 characters',
      'accountId'
    );
  }

  if (!hasOwn(input, 'connectedAt')) {
    throw new ConnectedAccountError('INVALID_CONNECTED_AT', 'connectedAt is required', 'connectedAt');
  }
  const connectedAt = parseTimestamp(input.connectedAt, 'connectedAt', policy, now);

  const statusRaw = readString(input, 'status');
  let status: ConnectedAccountStatus = 'active';
  if (statusRaw !== undefined) {
    const candidate = statusRaw.trim().toLowerCase();
    if (!(CONNECTED_ACCOUNT_STATUSES as readonly string[]).includes(candidate)) {
      throw new ConnectedAccountError(
        'INVALID_STATUS',
        `status must be one of ${CONNECTED_ACCOUNT_STATUSES.join(', ')}`,
        'status'
      );
    }
    status = candidate as ConnectedAccountStatus;
  }

  const allowedScopes = PROVIDER_SCOPES[provider as ConnectedAccountProvider];
  const scopesRaw = hasOwn(input, 'scopes') ? input.scopes : undefined;
  const scopes: string[] = [];
  if (scopesRaw !== undefined) {
    if (!Array.isArray(scopesRaw)) {
      throw new ConnectedAccountError('INVALID_SCOPE', 'scopes must be an array of strings', 'scopes');
    }
    if (scopesRaw.length > policy.maxScopeCount * 4) {
      throw new ConnectedAccountError(
        'TOO_MANY_SCOPES',
        `scopes array exceeds ${policy.maxScopeCount * 4} entries`,
        'scopes'
      );
    }
    for (const scope of scopesRaw) {
      if (typeof scope !== 'string') {
        throw new ConnectedAccountError('INVALID_SCOPE', 'each scope must be a string', 'scopes');
      }
      const trimmed = scope.trim();
      if (trimmed.length === 0) {
        throw new ConnectedAccountError('INVALID_SCOPE', 'scopes must be non-empty', 'scopes');
      }
      if (!allowedScopes.includes(trimmed)) {
        throw new ConnectedAccountError(
          'INVALID_SCOPE',
          `scope ${trimmed.slice(0, 48)} is not granted by provider ${provider}`,
          'scopes'
        );
      }
      if (!scopes.includes(trimmed)) {
        scopes.push(trimmed);
      }
    }
  }
  if (scopes.length > policy.maxScopeCount) {
    throw new ConnectedAccountError(
      'TOO_MANY_SCOPES',
      `at most ${policy.maxScopeCount} distinct scopes are allowed`,
      'scopes'
    );
  }

  const account: ConnectedAccount = {
    provider: provider as ConnectedAccountProvider,
    accountId,
    connectedAt,
    status,
    scopes: Object.freeze(scopes),
  };

  if (hasOwn(input, 'displayName')) {
    const displayNameRaw = readString(input, 'displayName');
    if (displayNameRaw === undefined) {
      throw new ConnectedAccountError(
        'INVALID_DISPLAY_NAME',
        'displayName must be a string when present',
        'displayName'
      );
    }
    const displayName = sanitizeText(displayNameRaw);
    if (displayName.length === 0) {
      throw new ConnectedAccountError('INVALID_DISPLAY_NAME', 'displayName cannot be empty', 'displayName');
    }
    if (displayName.length > policy.maxDisplayNameLength) {
      throw new ConnectedAccountError(
        'INVALID_DISPLAY_NAME',
        `displayName must be at most ${policy.maxDisplayNameLength} characters`,
        'displayName'
      );
    }
    (account as { displayName?: string }).displayName = displayName;
  }

  return Object.freeze(account);
}

/** Non-throwing variant of {@link parseConnectedAccount}. */
export function tryParseConnectedAccount(
  input: unknown,
  options: ParseConnectedAccountOptions = {}
): ConnectedAccountParseResult {
  try {
    return { ok: true, account: parseConnectedAccount(input, options) };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof ConnectedAccountError
          ? error
          : new ConnectedAccountError('INVALID_INPUT', 'connected account payload could not be parsed'),
    };
  }
}

// ---------------------------------------------------------------------------
// Canonical serialisation
// ---------------------------------------------------------------------------

/** Deterministic JSON encoding of the canonical form (sorted keys). */
export function serializeConnectedAccount(account: ConnectedAccount): string {
  return canonicalJson(account);
}

/** Stable content fingerprint used for dedupe keys and cache-busting. */
export function fingerprintConnectedAccount(account: ConnectedAccount): string {
  return sha256Hex(canonicalJson(account));
}

/**
 * Guard used by consumers: only whitelisted fields may ever leave this module.
 * Exported for the fuzz harness and defensive call sites.
 */
export function isCanonicalConnectedAccountShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !CANONICAL_FIELDS.includes(key))) return false;
  for (const field of CANONICAL_FIELDS) {
    if (field === 'displayName' && !hasOwn(value, field)) continue;
    if (!hasOwn(value, field)) return false;
  }
  return true;
 * ml-service/app/connected_account
 *
 * Issue #2434: Rebase connected account into a trait-based adapter.
 *
 * Provides a trait-based adapter for connected account operations that can
 * be swapped between implementations (e.g. stub for tests, real OAuth adapter
 * for production). All methods are pure/synchronous where possible and follow
 * the same interface as the worker-side traits.
 */

// ---------------------------------------------------------------------------
// Trait interface
// ---------------------------------------------------------------------------

/** Traits that can operate on a connected account. */
export interface ConnectedAccountTraits {
  /** Validate the access token and return its claims, or reject. */
  validateToken: (token: string) => Promise<{ ok: boolean; claims?: any; error?: string }>;
  /** Refresh the access token using a refresh token. */
  refreshToken: (refreshToken: string) => Promise<{ ok: boolean; newAccessToken?: string; error?: string }>;
  /** Revoke an access token. */
  revokeToken: (accessToken: string) => Promise<{ ok: boolean; error?: string }>;
  /** Get the list of scopes granted to the account. */
  getScopes: (claims: any) => string[];
}

// ---------------------------------------------------------------------------
// Default stub traits (no I/O, records intent only)
// ---------------------------------------------------------------------------

/** Default no-op traits that record intent without external I/O. */
export class DefaultConnectedAccountTraits implements ConnectedAccountTraits {
  async validateToken(_token: string) {
    return { ok: false, error: 'not_implemented' };
  }
  async refreshToken(_refreshToken: string) {
    return { ok: false, error: 'not_implemented' };
  }
  async revokeToken(_accessToken: string) {
    return { ok: false, error: 'not_implemented' };
  }
  getScopes(_claims: any) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Traits factory
// ---------------------------------------------------------------------------

/** Create a traits instance from an adapter config. */
export function createConnectedAccountTraits(
  adapter: {
    validateToken: (token: string) => Promise<{ ok: boolean; claims?: any; error?: string }>;
    refreshToken: (refreshToken: string) => Promise<{ ok: boolean; newAccessToken?: string; error?: string }>;
    revokeToken: (accessToken: string) => Promise<{ ok: boolean; error?: string }>;
    getScopes: (claims: any) => string[];
  },
): ConnectedAccountTraits {
  return {
    validateToken: adapter.validateToken,
    refreshToken: adapter.refreshToken,
    revokeToken: adapter.revokeToken,
    getScopes: adapter.getScopes,
  };
}
