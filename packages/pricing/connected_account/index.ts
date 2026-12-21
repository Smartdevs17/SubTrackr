/**
 * Connected account domain folded behind a single clock abstraction (#2456).
 *
 * Every connected-account concept that depends on time — creation, sync
 * cadence, sync staleness, token refresh and re-authentication — reads time
 * through one injected `Clock`. `systemClock` below is the only place in the
 * connected-account modules that reads the ambient clock; every function takes
 * an optional `clock` and reads it exactly once per operation, so a single
 * instant governs the whole decision.
 *
 * Design rules:
 *  - Transitions are guarded by an explicit table; illegal transitions throw a
 *    typed `ConnectedAccountError` and emit a rejection log and metric.
 *  - Accounts and snapshots are validated and frozen before they leave this
 *    module.
 *  - Observability hooks (log/metric/trace) are optional and carry the pinned
 *    `asOf` instant rather than reading the clock again.
 */

export const CONNECTED_ACCOUNT_SCHEMA_VERSION = 1 as const;

export const DEFAULT_SYNC_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_SYNC_STALE_AFTER_MS = 15 * 60_000;
export const DEFAULT_TOKEN_REFRESH_LEEWAY_MS = 5 * 60_000;

export const CONNECTED_ACCOUNT_PROVIDERS = ['quickbooks', 'freshbooks'] as const;
export type ConnectedAccountProvider = (typeof CONNECTED_ACCOUNT_PROVIDERS)[number];

export const CONNECTED_ACCOUNT_STATUSES = [
  'pending',
  'connected',
  'needs_reauth',
  'disconnected',
] as const;
export type ConnectedAccountStatus = (typeof CONNECTED_ACCOUNT_STATUSES)[number];

// ---------------------------------------------------------------------------
// Clock abstraction
// ---------------------------------------------------------------------------

/** The single time abstraction for connected-account behaviour. */
export interface Clock {
  /** Current instant. Must return a valid `Date` on every call. */
  now(): Date;
}

/**
 * The one and only ambient-clock read for connected accounts. Everything else
 * receives a `Clock` (defaulting to this).
 */
export const systemClock: Clock = Object.freeze({
  now: () => new Date(),
});

/** A clock frozen at a single instant; returns fresh `Date` copies on every read. */
export function createFixedClock(instant: Date | string | number): Clock {
  const ms = toEpochMs(instant);
  return Object.freeze({ now: () => new Date(ms) });
}

export interface ManualClock extends Clock {
  /** Move the clock forward (or backward) by `deltaMs` and return the new instant. */
  advance(deltaMs: number): Date;
  /** Pin the clock to a new instant and return it. */
  set(instant: Date | string | number): Date;
}

/** A deterministic clock for tests and simulations. */
export function createManualClock(start: Date | string | number): ManualClock {
  let currentMs = toEpochMs(start);
  return {
    now: () => new Date(currentMs),
    advance(deltaMs: number): Date {
      if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs)) {
        throw new ConnectedAccountError('INVALID_CLOCK', 'deltaMs must be a finite number');
      }
      currentMs += deltaMs;
      return new Date(currentMs);
    },
    set(instant: Date | string | number): Date {
      currentMs = toEpochMs(instant);
      return new Date(currentMs);
    },
  };
}

/** Validate an injected clock, falling back to the single system clock. */
export function resolveClock(clock?: Clock): Clock {
  if (clock === undefined) return systemClock;
  if (!clock || typeof clock.now !== 'function') {
    throw new ConnectedAccountError('INVALID_CLOCK', 'clock must implement now(): Date');
  }
  return clock;
}

export interface ClockReading {
  readonly clock: Clock;
  readonly nowMs: number;
  readonly asOf: string;
}

/** Read the clock exactly once and normalise the result. */
export function readClock(clock?: Clock): ClockReading {
  const resolved = resolveClock(clock);
  const now = resolved.now();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new ConnectedAccountError('INVALID_CLOCK', 'clock.now() must return a valid Date');
  }
  const nowMs = now.getTime();
  return { clock: resolved, nowMs, asOf: new Date(nowMs).toISOString() };
}

// ---------------------------------------------------------------------------
// Errors and observability
// ---------------------------------------------------------------------------

export type ConnectedAccountErrorCode =
  'INVALID_CLOCK' | 'INVALID_ACCOUNT' | 'INVALID_EVENT' | 'INVALID_TRANSITION' | 'INVALID_POLICY';

export class ConnectedAccountError extends Error {
  readonly code: ConnectedAccountErrorCode;

  constructor(code: ConnectedAccountErrorCode, message: string) {
    super(message);
    this.name = 'ConnectedAccountError';
    this.code = code;
  }
}

export interface ConnectedAccountObservability {
  log?(entry: ConnectedAccountLogEntry): void;
  metric?(entry: ConnectedAccountMetric): void;
  trace?(entry: ConnectedAccountTrace): void;
}

export interface ConnectedAccountLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'connected_account.created'
    | 'connected_account.transition'
    | 'connected_account.transition_rejected'
    | 'connected_account.evaluated'
    | 'connected_account.evaluation_failed';
  readonly accountId?: string;
  readonly asOf: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ConnectedAccountMetric {
  readonly name:
    | 'connected_account.transitions'
    | 'connected_account.transition_rejected'
    | 'connected_account.sync_due'
    | 'connected_account.token_refresh_due'
    | 'connected_account.evaluation_failed';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface ConnectedAccountTrace {
  readonly operation:
    | 'connected_account.create'
    | 'connected_account.transition'
    | 'connected_account.evaluate'
    | 'connected_account.plan_sync';
  readonly asOf: string;
  readonly status: 'ok' | 'error';
  readonly accountId?: string;
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export interface ConnectedAccountInput {
  readonly id: string;
  readonly userId: string;
  readonly provider: ConnectedAccountProvider | string;
}

export interface ConnectedAccount {
  readonly schemaVersion: typeof CONNECTED_ACCOUNT_SCHEMA_VERSION;
  readonly id: string;
  readonly userId: string;
  readonly provider: ConnectedAccountProvider;
  readonly status: ConnectedAccountStatus;
  /** ISO timestamp of account creation. */
  readonly createdAt: string;
  /** ISO timestamp of the first successful connection (kept across reconnects). */
  readonly connectedAt?: string;
  /** ISO timestamp of the last completed sync. */
  readonly lastSyncedAt?: string;
  /** ISO timestamp when the provider access token expires. */
  readonly tokenExpiresAt?: string;
  /** ISO timestamp of the most recent disconnection. */
  readonly disconnectedAt?: string;
  /** ISO timestamp of the most recent state change. */
  readonly updatedAt: string;
}

export interface ConnectedAccountEventMap {
  connected: { readonly type: 'connected' };
  sync_completed: { readonly type: 'sync_completed' };
  token_refreshed: {
    readonly type: 'token_refreshed';
    /** Absolute ISO expiry, or relative `expiresInMs`; supply exactly one. */
    readonly expiresAt?: string;
    readonly expiresInMs?: number;
  };
  reauth_required: { readonly type: 'reauth_required' };
  disconnected: { readonly type: 'disconnected' };
}

export type ConnectedAccountEventType = keyof ConnectedAccountEventMap;
export type ConnectedAccountEvent = ConnectedAccountEventMap[ConnectedAccountEventType];

const KNOWN_EVENTS: readonly ConnectedAccountEventType[] = [
  'connected',
  'sync_completed',
  'token_refreshed',
  'reauth_required',
  'disconnected',
];

const ALLOWED_EVENTS: Readonly<
  Record<ConnectedAccountStatus, readonly ConnectedAccountEventType[]>
> = {
  pending: ['connected', 'disconnected'],
  connected: ['connected', 'sync_completed', 'token_refreshed', 'reauth_required', 'disconnected'],
  needs_reauth: ['connected', 'token_refreshed', 'reauth_required', 'disconnected'],
  disconnected: ['connected'],
};

export interface ConnectedAccountPolicy {
  /** Minimum time between syncs. */
  readonly syncIntervalMs?: number;
  /** Age of the last successful sync after which the account is stale. */
  readonly staleAfterMs?: number;
  /** How long before token expiry a refresh becomes due. */
  readonly tokenRefreshLeewayMs?: number;
}

interface ResolvedPolicy {
  readonly syncIntervalMs: number;
  readonly staleAfterMs: number;
  readonly tokenRefreshLeewayMs: number;
}

export interface ConnectedAccountSnapshot {
  readonly accountId: string;
  readonly provider: ConnectedAccountProvider;
  /** The pinned clock reading every field below is derived from. */
  readonly asOf: string;
  /** Effective status: an expired token or `needs_reauth` reports `needs_reauth`. */
  readonly status: ConnectedAccountStatus;
  readonly syncDue: boolean;
  readonly syncStale: boolean;
  readonly tokenExpired: boolean;
  readonly tokenRefreshDue: boolean;
  /** ISO timestamp of the next permitted sync, when the account is connected. */
  readonly nextSyncAt?: string;
  /** ISO timestamp when a token refresh becomes due, when an expiry is known. */
  readonly tokenRefreshAt?: string;
  /** Milliseconds since disconnection, when disconnected. */
  readonly disconnectedForMs?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIso(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toEpochMs(instant: Date | string | number): number {
  const ms =
    instant instanceof Date
      ? instant.getTime()
      : typeof instant === 'number'
        ? instant
        : parseIso(instant);
  if (ms === null || !Number.isFinite(ms)) {
    throw new ConnectedAccountError(
      'INVALID_CLOCK',
      'Clock instant must be a valid Date, ms or ISO string'
    );
  }
  return ms;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertAccount(account: unknown): asserts account is ConnectedAccount {
  if (!isRecord(account)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account must be an object');
  }
  if (account.schemaVersion !== CONNECTED_ACCOUNT_SCHEMA_VERSION) {
    throw new ConnectedAccountError(
      'INVALID_ACCOUNT',
      'Unsupported connected account schema version'
    );
  }
  if (!isNonEmptyString(account.id)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account id is required');
  }
  if (!isNonEmptyString(account.userId)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account userId is required');
  }
  if (!CONNECTED_ACCOUNT_PROVIDERS.includes(account.provider as ConnectedAccountProvider)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account provider is unsupported');
  }
  if (!CONNECTED_ACCOUNT_STATUSES.includes(account.status as ConnectedAccountStatus)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account status is invalid');
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (parseIso(account[field]) === null) {
      throw new ConnectedAccountError(
        'INVALID_ACCOUNT',
        `Connected account ${field} must be an ISO timestamp`
      );
    }
  }
  for (const field of [
    'connectedAt',
    'lastSyncedAt',
    'tokenExpiresAt',
    'disconnectedAt',
  ] as const) {
    if (account[field] !== undefined && parseIso(account[field]) === null) {
      throw new ConnectedAccountError(
        'INVALID_ACCOUNT',
        `Connected account ${field} must be an ISO timestamp`
      );
    }
  }
}

function positiveMs(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new ConnectedAccountError('INVALID_POLICY', `${name} must be a positive number`);
  }
  return resolved;
}

function resolvePolicy(policy: ConnectedAccountPolicy | undefined): ResolvedPolicy {
  return {
    syncIntervalMs: positiveMs(
      policy?.syncIntervalMs,
      DEFAULT_SYNC_INTERVAL_MS,
      'policy.syncIntervalMs'
    ),
    staleAfterMs: positiveMs(
      policy?.staleAfterMs,
      DEFAULT_SYNC_STALE_AFTER_MS,
      'policy.staleAfterMs'
    ),
    tokenRefreshLeewayMs: positiveMs(
      policy?.tokenRefreshLeewayMs,
      DEFAULT_TOKEN_REFRESH_LEEWAY_MS,
      'policy.tokenRefreshLeewayMs'
    ),
  };
}

function withOptional<T extends object>(base: T, patch: Record<string, string | undefined>): T {
  const next: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return Object.freeze(next) as unknown as T;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export interface ConnectedAccountOperationOptions {
  readonly clock?: Clock;
  readonly observability?: ConnectedAccountObservability;
}

/** Create a pending connected account using the injected clock for timestamps. */
export function createConnectedAccount(
  input: ConnectedAccountInput,
  options: ConnectedAccountOperationOptions = {}
): ConnectedAccount {
  if (!isRecord(input)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account input must be an object');
  }
  if (!isNonEmptyString(input.id)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account id is required');
  }
  if (!isNonEmptyString(input.userId)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account userId is required');
  }
  if (!CONNECTED_ACCOUNT_PROVIDERS.includes(input.provider as ConnectedAccountProvider)) {
    throw new ConnectedAccountError('INVALID_ACCOUNT', 'Connected account provider is unsupported');
  }
  const { asOf } = readClock(options.clock);
  const account: ConnectedAccount = Object.freeze({
    schemaVersion: CONNECTED_ACCOUNT_SCHEMA_VERSION,
    id: input.id.trim(),
    userId: input.userId.trim(),
    provider: input.provider as ConnectedAccountProvider,
    status: 'pending',
    createdAt: asOf,
    updatedAt: asOf,
  });
  options.observability?.log?.({
    level: 'info',
    event: 'connected_account.created',
    accountId: account.id,
    asOf,
    details: { provider: account.provider },
  });
  options.observability?.trace?.({
    operation: 'connected_account.create',
    asOf,
    status: 'ok',
    accountId: account.id,
  });
  return account;
}

/**
 * Apply a guarded lifecycle event to an account. One clock read timestamps the
 * transition; illegal transitions emit a rejection hook and throw.
 */
export function transitionConnectedAccount(
  account: ConnectedAccount,
  event: ConnectedAccountEvent,
  options: ConnectedAccountOperationOptions = {}
): ConnectedAccount {
  assertAccount(account);
  const observability = options.observability;
  const { asOf, nowMs } = readClock(options.clock);
  const eventType = isRecord(event) ? (event.type as ConnectedAccountEventType) : undefined;

  const reject = (code: 'INVALID_EVENT' | 'INVALID_TRANSITION', message: string): never => {
    observability?.log?.({
      level: 'warn',
      event: 'connected_account.transition_rejected',
      accountId: account.id,
      asOf,
      details: { event: eventType ?? 'unknown', from: account.status, code, message },
    });
    observability?.metric?.({
      name: 'connected_account.transition_rejected',
      value: 1,
      tags: { event: eventType ?? 'unknown', from: account.status, code },
    });
    observability?.trace?.({
      operation: 'connected_account.transition',
      asOf,
      status: 'error',
      accountId: account.id,
    });
    throw new ConnectedAccountError(code, message);
  };

  if (!eventType || !KNOWN_EVENTS.includes(eventType)) {
    return reject('INVALID_EVENT', `Unknown connected account event: ${String(eventType)}`);
  }
  if (!ALLOWED_EVENTS[account.status].includes(eventType)) {
    return reject(
      'INVALID_TRANSITION',
      `Cannot apply "${eventType}" to a ${account.status} connected account`
    );
  }

  let next: ConnectedAccount;
  let nextStatus: ConnectedAccountStatus = account.status;
  switch (event.type) {
    case 'connected': {
      nextStatus = 'connected';
      next = withOptional(
        {
          ...account,
          status: nextStatus,
          updatedAt: asOf,
          connectedAt: account.connectedAt ?? asOf,
        },
        { disconnectedAt: undefined }
      );
      break;
    }
    case 'sync_completed': {
      next = withOptional({ ...account, lastSyncedAt: asOf, updatedAt: asOf }, {});
      break;
    }
    case 'token_refreshed': {
      const hasAbsolute = event.expiresAt !== undefined;
      const hasRelative = event.expiresInMs !== undefined;
      if (hasAbsolute === hasRelative) {
        return reject(
          'INVALID_EVENT',
          'token_refreshed requires exactly one of expiresAt or expiresInMs'
        );
      }
      let expiresMs: number | null;
      if (hasAbsolute) {
        expiresMs = parseIso(event.expiresAt);
        if (expiresMs === null) {
          return reject('INVALID_EVENT', 'token_refreshed.expiresAt must be an ISO timestamp');
        }
      } else {
        const expiresInMs = event.expiresInMs as number;
        if (typeof expiresInMs !== 'number' || !Number.isFinite(expiresInMs) || expiresInMs <= 0) {
          return reject('INVALID_EVENT', 'token_refreshed.expiresInMs must be a positive number');
        }
        expiresMs = nowMs + expiresInMs;
      }
      if (expiresMs <= nowMs) {
        return reject(
          'INVALID_EVENT',
          'Refreshed token must expire after the current clock reading'
        );
      }
      nextStatus = 'connected';
      next = withOptional(
        {
          ...account,
          status: nextStatus,
          tokenExpiresAt: new Date(expiresMs).toISOString(),
          updatedAt: asOf,
          connectedAt: account.connectedAt ?? asOf,
        },
        { disconnectedAt: undefined }
      );
      break;
    }
    case 'reauth_required': {
      nextStatus = 'needs_reauth';
      next = Object.freeze({ ...account, status: nextStatus, updatedAt: asOf });
      break;
    }
    case 'disconnected': {
      nextStatus = 'disconnected';
      next = withOptional(
        { ...account, status: nextStatus, disconnectedAt: asOf, updatedAt: asOf },
        { tokenExpiresAt: undefined }
      );
      break;
    }
  }

  observability?.log?.({
    level: 'info',
    event: 'connected_account.transition',
    accountId: account.id,
    asOf,
    details: { event: event.type, from: account.status, to: nextStatus },
  });
  observability?.metric?.({
    name: 'connected_account.transitions',
    value: 1,
    tags: { event: event.type, from: account.status, to: nextStatus },
  });
  observability?.trace?.({
    operation: 'connected_account.transition',
    asOf,
    status: 'ok',
    accountId: account.id,
  });
  return next;
}

export interface EvaluateConnectedAccountOptions extends ConnectedAccountOperationOptions {
  readonly policy?: ConnectedAccountPolicy;
}

/**
 * Evaluate sync cadence, staleness and token state against one pinned clock
 * reading. Expired tokens or `needs_reauth` downgrade the effective status so
 * callers cannot schedule work against an account that needs reconnection.
 */
export function evaluateConnectedAccount(
  account: ConnectedAccount,
  options: EvaluateConnectedAccountOptions = {}
): ConnectedAccountSnapshot {
  assertAccount(account);
  const policy = resolvePolicy(options.policy);
  const { asOf, nowMs } = readClock(options.clock);

  const tokenExpiresMs = parseIso(account.tokenExpiresAt);
  const lastSyncedMs = parseIso(account.lastSyncedAt);
  const disconnectedAtMs = parseIso(account.disconnectedAt);
  const tokenExpired = tokenExpiresMs !== null && tokenExpiresMs <= nowMs;

  const status: ConnectedAccountStatus =
    account.status === 'connected' && tokenExpired ? 'needs_reauth' : account.status;

  const syncDue =
    status === 'connected' &&
    (lastSyncedMs === null || nowMs - lastSyncedMs >= policy.syncIntervalMs);
  const syncStale =
    account.status === 'connected' &&
    lastSyncedMs !== null &&
    nowMs - lastSyncedMs > policy.staleAfterMs;
  const tokenRefreshDue =
    tokenExpiresMs !== null && tokenExpiresMs - nowMs <= policy.tokenRefreshLeewayMs;

  const snapshot: ConnectedAccountSnapshot = Object.freeze({
    accountId: account.id,
    provider: account.provider,
    asOf,
    status,
    syncDue,
    syncStale,
    tokenExpired,
    tokenRefreshDue,
    ...(status === 'connected'
      ? {
          nextSyncAt: new Date(
            lastSyncedMs === null ? nowMs : lastSyncedMs + policy.syncIntervalMs
          ).toISOString(),
        }
      : {}),
    ...(tokenExpiresMs !== null
      ? { tokenRefreshAt: new Date(tokenExpiresMs - policy.tokenRefreshLeewayMs).toISOString() }
      : {}),
    ...(status === 'disconnected' && disconnectedAtMs !== null
      ? { disconnectedForMs: Math.max(0, nowMs - disconnectedAtMs) }
      : {}),
  });

  options.observability?.log?.({
    level: 'info',
    event: 'connected_account.evaluated',
    accountId: account.id,
    asOf,
    details: { status, syncDue, syncStale, tokenRefreshDue },
  });
  options.observability?.metric?.({
    name: 'connected_account.sync_due',
    value: syncDue ? 1 : 0,
    tags: { provider: account.provider, status },
  });
  options.observability?.metric?.({
    name: 'connected_account.token_refresh_due',
    value: tokenRefreshDue ? 1 : 0,
    tags: { provider: account.provider, status },
  });
  options.observability?.trace?.({
    operation: 'connected_account.evaluate',
    asOf,
    status: 'ok',
    accountId: account.id,
  });
  return snapshot;
}
