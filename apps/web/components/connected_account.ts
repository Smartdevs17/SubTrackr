/**
 * apps/web/components/connected_account.ts
 *
 * Issue #2499 — web adapter for connected accounts.
 *
 * The raw payload stays untrusted until it crosses the hardened parsing
 * boundary in `ml-service/app/connected_account`, which is the single source of
 * truth for provider, identifier, scope and timestamp rules. This module only
 * adds presentation-shaped, XSS-safe view state: the account identifier is
 * masked before it can reach the DOM, display names are sanitised by the
 * parser, and card intents (connect/disconnect review) are recorded through
 * injected event/metrics hooks that default to no-ops.
 *
 * Pure and synchronous: no React, no network, no ambient state.
 */

import {
  ConnectedAccountError,
  tryParseConnectedAccount,
  type ConnectedAccount,
  type ConnectedAccountStatus,
  type ParseConnectedAccountOptions,
} from '../../../ml-service/app/connected_account';

export type ConnectedAccountCardStatus = 'active' | 'revoked' | 'expired';

export interface ConnectedAccountView {
  readonly provider: string;
  readonly providerLabel: string;
  readonly maskedAccountId: string;
  readonly displayName: string;
  readonly connectedAtLabel: string;
  readonly statusBadge: ConnectedAccountCardStatus | 'inactive';
  readonly scopeChips: readonly string[];
}

export type ConnectedAccountViewState =
  | { readonly status: 'ready'; readonly view: ConnectedAccountView }
  | { readonly status: 'invalid'; readonly fieldErrors: Readonly<Record<string, string>> };

export interface ConnectedAccountCardEvent {
  readonly type: 'rendered' | 'rejected';
  readonly provider: string;
  readonly at: string;
  readonly code?: string;
}

export interface ConnectedAccountCardMetrics {
  readonly ready: number;
  readonly rejected: number;
}

export interface ConnectedAccountCardOptions {
  readonly now?: number | (() => number);
  readonly parseOptions?: ParseConnectedAccountOptions;
  readonly onEvent?: (event: ConnectedAccountCardEvent) => void;
  readonly mask?: (accountId: string) => string;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  stellar: 'Stellar wallet',
  shopify: 'Shopify store',
  google: 'Google account',
  apple: 'Apple account',
};

const FIELD_BY_CODE: Readonly<Record<string, string>> = {
  INVALID_INPUT: 'form',
  TOO_MANY_FIELDS: 'form',
  UNKNOWN_PROVIDER: 'provider',
  INVALID_ACCOUNT_ID: 'accountId',
  INVALID_DISPLAY_NAME: 'displayName',
  INVALID_CONNECTED_AT: 'connectedAt',
  INVALID_STATUS: 'status',
  INVALID_SCOPE: 'scopes',
  TOO_MANY_SCOPES: 'scopes',
};

/** Mask an identifier so full account ids never reach rendered markup. */
export function maskConnectedAccountId(accountId: string): string {
  if (accountId.length <= 4) return '••••';
  return `${accountId.slice(0, 2)}••••${accountId.slice(-4)}`;
}

/** Render `connectedAt` as a stable YYYY-MM-DD label, independent of locale. */
export function formatConnectedAtLabel(connectedAt: string): string {
  const ms = Date.parse(connectedAt);
  if (!Number.isFinite(ms)) return 'unknown';
  return new Date(ms).toISOString().slice(0, 10);
}

function resolveNow(now: number | (() => number) | undefined): number {
  const value = typeof now === 'function' ? now() : now;
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

function toView(account: ConnectedAccount, mask: (accountId: string) => string): ConnectedAccountView {
  return Object.freeze({
    provider: account.provider,
    providerLabel: PROVIDER_LABELS[account.provider] ?? account.provider,
    maskedAccountId: mask(account.accountId),
    displayName: account.displayName ?? account.providerLabel,
    connectedAtLabel: formatConnectedAtLabel(account.connectedAt),
    statusBadge: account.status === 'active' ? 'active' : (account.status as ConnectedAccountStatus),
    scopeChips: Object.freeze([...account.scopes]),
  });
}

/**
 * Convert an untrusted connected-account payload into safe view state.
 *
 * Never throws: hostile payloads surface as `status: 'invalid'` with field
 * errors mapped from the typed parser codes, so the UI can render a rejection
 * without ever handling raw hostile values.
 */
export function toConnectedAccountViewState(
  payload: unknown,
  options: ConnectedAccountCardOptions = {}
): ConnectedAccountViewState {
  const now = resolveNow(options.now);
  const parseOptions: ParseConnectedAccountOptions = { ...options.parseOptions, now };
  const mask = options.mask ?? maskConnectedAccountId;
  const result = tryParseConnectedAccount(payload, parseOptions);

  if (result.ok) {
    const provider = result.account.provider;
    options.onEvent?.({
      type: 'rendered',
      provider,
      at: new Date(now).toISOString(),
    });
    return { status: 'ready', view: toView(result.account, mask) };
  }

  const fieldErrors: Record<string, string> = {
    [FIELD_BY_CODE[result.error.code] ?? 'form']: result.error.message,
  };
  options.onEvent?.({
    type: 'rejected',
    provider: 'unknown',
    at: new Date(now).toISOString(),
    code: result.error.code,
  });
  return { status: 'invalid', fieldErrors: Object.freeze(fieldErrors) };
}

/** Result of a card intent, ready to be replayed by a real adapter. */
export type ConnectedAccountIntentResult =
  | { readonly ok: true; readonly intent: 'disconnect-review' }
  | { readonly ok: false; readonly reason: 'not-active' | 'unknown-account' };

/** Intent reducer: only active accounts may queue a disconnect review. */
export function requestDisconnectReview(
  state: ConnectedAccountViewState,
  account?: { status: ConnectedAccountStatus }
): ConnectedAccountIntentResult {
  if (state.status !== 'ready') return { ok: false, reason: 'unknown-account' };
  const status = account?.status ?? (state.view.statusBadge === 'active' ? 'active' : state.view.statusBadge);
  if (status !== 'active') return { ok: false, reason: 'not-active' };
  return { ok: true, intent: 'disconnect-review' };
}

/**
 * Create an isolated card controller with counters for dashboards.
 *
 * Every method is deterministic for the given inputs; metrics accumulate
 * locally so no ambient state is shared between instances.
 */
export function createConnectedAccountCardController(
  options: ConnectedAccountCardOptions = {}
): {
  render(payload: unknown): ConnectedAccountViewState;
  requestDisconnect(payload: unknown): ConnectedAccountIntentResult;
  getMetrics(): ConnectedAccountCardMetrics;
  resetMetrics(): void;
} {
  let metrics: ConnectedAccountCardMetrics = { ready: 0, rejected: 0 };
  const events: ConnectedAccountCardEvent[] = [];
  const emit = (event: ConnectedAccountCardEvent): void => {
    events.push(event);
    options.onEvent?.(event);
  };
  const scoped: ConnectedAccountCardOptions = { ...options, onEvent: emit };

  function render(payload: unknown): ConnectedAccountViewState {
    const state = toConnectedAccountViewState(payload, scoped);
    metrics = {
      ready: metrics.ready + (state.status === 'ready' ? 1 : 0),
      rejected: metrics.rejected + (state.status === 'invalid' ? 1 : 0),
    };
    return state;
  }

  return Object.freeze({
    render,
    requestDisconnect(payload: unknown): ConnectedAccountIntentResult {
      const state = toConnectedAccountViewState(payload, scoped);
      return requestDisconnectReview(state);
    },
    getMetrics(): ConnectedAccountCardMetrics {
      return { ...metrics };
    },
    resetMetrics(): void {
      metrics = { ready: 0, rejected: 0 };
    },
  });
}

export { ConnectedAccountError };
