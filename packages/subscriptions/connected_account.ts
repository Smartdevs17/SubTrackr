/**
 * Subscription-billing view of connected accounts, folded behind one clock (#2456).
 *
 * `ConnectedAccountBillingAdapter` captures a single `Clock` at construction
 * and routes every connected-account operation through it. Callers cannot
 * pass a different clock per method, and batch operations (`planSync`) take
 * one clock reading and pin every account to that same instant, so renewal
 * readiness and sync planning never disagree about "now".
 *
 * All domain rules (transitions, sync cadence, token refresh, staleness) live
 * in `packages/pricing/connected_account`; this module composes them for
 * subscription renewals and re-exports the clock abstraction.
 */

import {
  ConnectedAccountError,
  createConnectedAccount,
  createFixedClock,
  evaluateConnectedAccount,
  readClock,
  resolveClock,
  transitionConnectedAccount,
  type Clock,
  type ConnectedAccount,
  type ConnectedAccountEvent,
  type ConnectedAccountInput,
  type ConnectedAccountObservability,
  type ConnectedAccountPolicy,
  type ConnectedAccountSnapshot,
} from '../pricing/connected_account';

export * from '../pricing/connected_account';

/** Reasons a connected account cannot safely back a subscription renewal yet. */
export type RenewalBlocker = 'not_connected' | 'needs_reauth' | 'disconnected' | 'sync_stale';

export interface ConnectedAccountBillingAdapterOptions {
  /** The single clock for every operation; defaults to `systemClock`. */
  readonly clock?: Clock;
  readonly policy?: ConnectedAccountPolicy;
  readonly observability?: ConnectedAccountObservability;
}

export interface RenewalReadiness {
  readonly accountId: string;
  readonly subscriptionId?: string;
  readonly asOf: string;
  readonly ready: boolean;
  readonly blockers: readonly RenewalBlocker[];
  readonly syncDue: boolean;
  readonly tokenRefreshDue: boolean;
  readonly snapshot: ConnectedAccountSnapshot;
}

export interface ConnectedAccountSyncPlan {
  /** The single clock reading every list below was computed against. */
  readonly asOf: string;
  readonly dueAccountIds: readonly string[];
  readonly staleAccountIds: readonly string[];
  readonly refreshAccountIds: readonly string[];
  readonly blockedAccountIds: readonly string[];
  readonly invalidAccountIds: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ConnectedAccountBillingAdapter {
  private readonly clock: Clock;
  private readonly policy?: ConnectedAccountPolicy;
  private readonly observability?: ConnectedAccountObservability;

  constructor(options: ConnectedAccountBillingAdapterOptions = {}) {
    this.clock = resolveClock(options.clock);
    this.policy = options.policy;
    this.observability = options.observability;
  }

  /** Create a pending connected account using the adapter's clock. */
  createAccount(input: ConnectedAccountInput): ConnectedAccount {
    return createConnectedAccount(input, {
      clock: this.clock,
      observability: this.observability,
    });
  }

  /** Apply a guarded lifecycle event using the adapter's clock. */
  applyEvent(account: ConnectedAccount, event: ConnectedAccountEvent): ConnectedAccount {
    return transitionConnectedAccount(account, event, {
      clock: this.clock,
      observability: this.observability,
    });
  }

  /** Mark the most recent sync as completed at the adapter clock instant. */
  recordSync(account: ConnectedAccount): ConnectedAccount {
    return this.applyEvent(account, { type: 'sync_completed' });
  }

  /** Evaluate sync and token state against one reading of the adapter clock. */
  evaluate(account: ConnectedAccount): ConnectedAccountSnapshot {
    return evaluateConnectedAccount(account, {
      clock: this.clock,
      policy: this.policy,
      observability: this.observability,
    });
  }

  /**
   * Decide whether the connected account is safe to use for a subscription
   * renewal. A connected account that has never synced is not treated as
   * stale (the first sync is merely due); a connected account whose last sync
   * is older than `policy.staleAfterMs` is blocked with `sync_stale`.
   */
  assessRenewalReadiness(account: ConnectedAccount, subscriptionId?: string): RenewalReadiness {
    const snapshot = this.evaluate(account);
    const blockers: RenewalBlocker[] = [];
    if (snapshot.status === 'pending') blockers.push('not_connected');
    else if (snapshot.status === 'needs_reauth') blockers.push('needs_reauth');
    else if (snapshot.status === 'disconnected') blockers.push('disconnected');
    if (snapshot.syncStale) blockers.push('sync_stale');

    return Object.freeze({
      accountId: account.id,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
      asOf: snapshot.asOf,
      ready: blockers.length === 0,
      blockers: Object.freeze(blockers),
      syncDue: snapshot.syncDue,
      tokenRefreshDue: snapshot.tokenRefreshDue,
      snapshot,
    });
  }

  /**
   * Plan sync work for a batch of connected accounts against a single clock
   * reading. Malformed accounts are isolated into `invalidAccountIds` so one
   * corrupt record cannot stall the batch.
   */
  planSync(accounts: readonly ConnectedAccount[]): ConnectedAccountSyncPlan {
    if (!Array.isArray(accounts)) {
      throw new ConnectedAccountError('INVALID_ACCOUNT', 'accounts must be an array');
    }
    const { nowMs, asOf } = readClock(this.clock);
    const pinnedClock = createFixedClock(nowMs);
    const dueAccountIds: string[] = [];
    const staleAccountIds: string[] = [];
    const refreshAccountIds: string[] = [];
    const blockedAccountIds: string[] = [];
    const invalidAccountIds: string[] = [];

    for (let index = 0; index < accounts.length; index += 1) {
      const account = accounts[index];
      let snapshot: ConnectedAccountSnapshot;
      try {
        snapshot = evaluateConnectedAccount(account, {
          clock: pinnedClock,
          policy: this.policy,
          observability: this.observability,
        });
      } catch (error) {
        if (!(error instanceof ConnectedAccountError) || error.code !== 'INVALID_ACCOUNT') {
          throw error;
        }
        const accountId =
          isRecord(account) && typeof account.id === 'string' && account.id.trim().length > 0
            ? account.id.trim()
            : `unknown[${index}]`;
        invalidAccountIds.push(accountId);
        this.observability?.log?.({
          level: 'warn',
          event: 'connected_account.evaluation_failed',
          accountId,
          asOf,
          details: { index, code: error.code, message: error.message },
        });
        this.observability?.metric?.({
          name: 'connected_account.evaluation_failed',
          value: 1,
          tags: { code: error.code },
        });
        continue;
      }

      if (snapshot.syncDue) dueAccountIds.push(snapshot.accountId);
      if (snapshot.syncStale) staleAccountIds.push(snapshot.accountId);
      if (snapshot.tokenRefreshDue) refreshAccountIds.push(snapshot.accountId);
      if (snapshot.status !== 'connected') blockedAccountIds.push(snapshot.accountId);
    }

    this.observability?.trace?.({
      operation: 'connected_account.plan_sync',
      asOf,
      status: 'ok',
    });

    return Object.freeze({
      asOf,
      dueAccountIds: Object.freeze(dueAccountIds),
      staleAccountIds: Object.freeze(staleAccountIds),
      refreshAccountIds: Object.freeze(refreshAccountIds),
      blockedAccountIds: Object.freeze(blockedAccountIds),
      invalidAccountIds: Object.freeze(invalidAccountIds),
    });
  }
}
