import {
  ConnectedAccountBillingAdapter,
  type ConnectedAccount,
  type ConnectedAccountEvent,
} from '../../../subscriptions/connected_account';
import {
  CONNECTED_ACCOUNT_SCHEMA_VERSION,
  ConnectedAccountError,
  createConnectedAccount,
  createFixedClock,
  createManualClock,
  evaluateConnectedAccount,
  readClock,
  resolveClock,
  systemClock,
  transitionConnectedAccount,
  type Clock,
  type ConnectedAccountEvent as DomainEvent,
  type ConnectedAccountObservability,
} from '../index';

const T0 = '2026-12-21T10:00:00.000Z';
const T0_MS = Date.parse(T0);

function expectErrorCode(run: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ConnectedAccountError);
  expect((thrown as ConnectedAccountError).code).toBe(code);
}

function connectedAt(clock: Clock, id = 'acct-1'): ConnectedAccount {
  const pending = createConnectedAccount(
    { id, userId: 'user-1', provider: 'quickbooks' },
    { clock }
  );
  return transitionConnectedAccount(pending, { type: 'connected' }, { clock });
}

describe('connected account clock abstraction', () => {
  it('exposes one system clock and validates injected clocks', () => {
    expect(systemClock.now()).toBeInstanceOf(Date);
    expect(resolveClock()).toBe(systemClock);
    const custom = createFixedClock(T0);
    expect(resolveClock(custom)).toBe(custom);
    expectErrorCode(() => resolveClock({ now: 'nope' } as unknown as Clock), 'INVALID_CLOCK');
    expectErrorCode(() => readClock({ now: () => new Date('invalid') }), 'INVALID_CLOCK');
  });

  it('returns fresh Date copies from fixed clocks and rejects invalid instants', () => {
    const clock = createFixedClock(T0);
    const first = clock.now();
    first.setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe(T0);
    expect(createFixedClock(T0_MS).now().toISOString()).toBe(T0);
    expect(createFixedClock(new Date(T0)).now().toISOString()).toBe(T0);
    expectErrorCode(() => createFixedClock('yesterday'), 'INVALID_CLOCK');
    expectErrorCode(() => createFixedClock(Number.NaN), 'INVALID_CLOCK');
  });

  it('supports manual clocks for advancing and pinning time', () => {
    const clock = createManualClock(T0);
    expect(clock.advance(60_000).toISOString()).toBe('2026-12-21T10:01:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-21T10:01:00.000Z');
    expect(clock.advance(-60_000).toISOString()).toBe(T0);
    expect(clock.set('2027-01-01T00:00:00.000Z').toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expectErrorCode(() => clock.advance(Number.NaN), 'INVALID_CLOCK');
    expectErrorCode(() => clock.set('not-a-date'), 'INVALID_CLOCK');
  });

  it('reads the clock exactly once per readClock call', () => {
    const now = jest.fn(() => new Date(T0));
    expect(readClock({ now })).toMatchObject({ nowMs: T0_MS, asOf: T0 });
    expect(now).toHaveBeenCalledTimes(1);
    expectErrorCode(
      () => readClock({ now: () => ({ toISOString: () => T0 }) as unknown as Date }),
      'INVALID_CLOCK'
    );
  });
});

describe('connected account lifecycle', () => {
  it('creates a pending account stamped by the injected clock, not the ambient clock', () => {
    const farFuture = '2035-06-01T12:00:00.000Z';
    const log = jest.fn();
    const trace = jest.fn();
    const account = createConnectedAccount(
      { id: ' acct-9 ', userId: ' user-1 ', provider: 'freshbooks' },
      { clock: createFixedClock(farFuture), observability: { log, trace } }
    );
    expect(account).toEqual({
      schemaVersion: CONNECTED_ACCOUNT_SCHEMA_VERSION,
      id: 'acct-9',
      userId: 'user-1',
      provider: 'freshbooks',
      status: 'pending',
      createdAt: farFuture,
      updatedAt: farFuture,
    });
    expect(Object.isFrozen(account)).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'connected_account.created', asOf: farFuture })
    );
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'connected_account.create', status: 'ok' })
    );
  });

  it.each([
    ['null input', null],
    ['blank id', { id: ' ', userId: 'user-1', provider: 'quickbooks' }],
    ['blank user', { id: 'acct-1', userId: '', provider: 'quickbooks' }],
    ['unknown provider', { id: 'acct-1', userId: 'user-1', provider: 'xero' }],
  ])('rejects invalid account input: %s', (_label, input) => {
    expectErrorCode(
      () =>
        createConnectedAccount(input as unknown as Parameters<typeof createConnectedAccount>[0], {
          clock: createFixedClock(T0),
        }),
      'INVALID_ACCOUNT'
    );
  });

  it('walks the happy-path lifecycle using one clock reading per transition', () => {
    const manual = createManualClock(T0);
    const now = jest.fn(() => manual.now());
    const clock: Clock = { now };
    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };

    const pending = createConnectedAccount(
      { id: 'acct-1', userId: 'user-1', provider: 'quickbooks' },
      { clock, observability }
    );
    const connected = transitionConnectedAccount(pending, { type: 'connected' }, { clock });
    expect(connected).toMatchObject({ status: 'connected', connectedAt: T0, updatedAt: T0 });
    expect(now).toHaveBeenCalledTimes(2); // create + connect

    now.mockClear();
    manual.advance(5 * 60_000);
    const synced = transitionConnectedAccount(connected, { type: 'sync_completed' }, { clock });
    expect(synced).toMatchObject({
      status: 'connected',
      lastSyncedAt: '2026-12-21T10:05:00.000Z',
      updatedAt: '2026-12-21T10:05:00.000Z',
      connectedAt: T0,
    });
    expect(now).toHaveBeenCalledTimes(1);

    manual.advance(60_000);
    const refreshed = transitionConnectedAccount(
      synced,
      { type: 'token_refreshed', expiresInMs: 3_600_000 },
      { clock }
    );
    expect(refreshed.tokenExpiresAt).toBe('2026-12-21T11:06:00.000Z');
    expect(refreshed.status).toBe('connected');

    manual.advance(60_000);
    const reauth = transitionConnectedAccount(refreshed, { type: 'reauth_required' }, { clock });
    expect(reauth.status).toBe('needs_reauth');

    // Refreshing the token resolves reauth and accepts an absolute expiry.
    manual.advance(60_000);
    const restored = transitionConnectedAccount(
      reauth,
      { type: 'token_refreshed', expiresAt: '2026-12-21T13:00:00.000+01:00' },
      { clock }
    );
    expect(restored.status).toBe('connected');
    expect(restored.tokenExpiresAt).toBe('2026-12-21T12:00:00.000Z');

    manual.advance(60_000);
    const disconnected = transitionConnectedAccount(restored, { type: 'disconnected' }, { clock });
    expect(disconnected.status).toBe('disconnected');
    expect(disconnected.disconnectedAt).toBe('2026-12-21T10:09:00.000Z');
    expect(disconnected.tokenExpiresAt).toBeUndefined();
    expect(disconnected.lastSyncedAt).toBe(synced.lastSyncedAt);

    // Reconnecting keeps the first connectedAt and clears disconnectedAt.
    manual.advance(60_000);
    const reconnected = transitionConnectedAccount(
      disconnected,
      { type: 'connected' },
      { clock, observability }
    );
    expect(reconnected).toMatchObject({ status: 'connected', connectedAt: T0 });
    expect(reconnected.disconnectedAt).toBeUndefined();
    expect(observability.metric).toHaveBeenCalledWith({
      name: 'connected_account.transitions',
      value: 1,
      tags: { event: 'connected', from: 'disconnected', to: 'connected' },
    });
  });

  it('keeps the original connectedAt when connected is re-applied and allows repeated reauth', () => {
    const manual = createManualClock(T0);
    const connected = connectedAt(manual);
    manual.advance(1_000);
    const again = transitionConnectedAccount(connected, { type: 'connected' }, { clock: manual });
    expect(again.connectedAt).toBe(T0);
    expect(again.updatedAt).toBe('2026-12-21T10:00:01.000Z');

    const reauth = transitionConnectedAccount(
      again,
      { type: 'reauth_required' },
      { clock: manual }
    );
    const reauthAgain = transitionConnectedAccount(
      reauth,
      { type: 'reauth_required' },
      { clock: manual }
    );
    expect(reauthAgain.status).toBe('needs_reauth');
  });

  it('rejects illegal transitions with typed errors and rejection hooks', () => {
    const clock = createFixedClock(T0);
    const observability: ConnectedAccountObservability = {
      log: jest.fn(),
      metric: jest.fn(),
      trace: jest.fn(),
    };
    const pending = createConnectedAccount(
      { id: 'acct-1', userId: 'user-1', provider: 'quickbooks' },
      { clock }
    );

    expectErrorCode(
      () =>
        transitionConnectedAccount(pending, { type: 'sync_completed' }, { clock, observability }),
      'INVALID_TRANSITION'
    );
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'connected_account.transition_rejected',
        details: expect.objectContaining({ event: 'sync_completed', from: 'pending' }),
      })
    );
    expect(observability.metric).toHaveBeenCalledWith({
      name: 'connected_account.transition_rejected',
      value: 1,
      tags: { event: 'sync_completed', from: 'pending', code: 'INVALID_TRANSITION' },
    });
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'connected_account.transition', status: 'error' })
    );

    expectErrorCode(
      () =>
        transitionConnectedAccount(
          pending,
          { type: 'token_refreshed', expiresInMs: 1_000 },
          { clock }
        ),
      'INVALID_TRANSITION'
    );

    const connected = connectedAt(clock);
    const disconnected = transitionConnectedAccount(connected, { type: 'disconnected' }, { clock });
    expectErrorCode(
      () => transitionConnectedAccount(disconnected, { type: 'sync_completed' }, { clock }),
      'INVALID_TRANSITION'
    );
    expectErrorCode(
      () =>
        transitionConnectedAccount(
          connected,
          { type: 'exploded' } as unknown as ConnectedAccountEvent,
          { clock }
        ),
      'INVALID_EVENT'
    );
  });

  it.each([
    ['both expiry forms', { type: 'token_refreshed', expiresAt: T0, expiresInMs: 1_000 }],
    ['no expiry', { type: 'token_refreshed' }],
    ['non-positive expiry', { type: 'token_refreshed', expiresInMs: 0 }],
    ['non-numeric expiry', { type: 'token_refreshed', expiresInMs: Number.NaN }],
    ['invalid absolute expiry', { type: 'token_refreshed', expiresAt: 'tomorrow' }],
    ['expiry not after now', { type: 'token_refreshed', expiresAt: T0 }],
    ['past expiry', { type: 'token_refreshed', expiresInMs: -1 }],
  ])('rejects invalid token_refreshed payloads: %s', (_label, event) => {
    const clock = createFixedClock(T0);
    const connected = connectedAt(clock);
    expectErrorCode(
      () =>
        transitionConnectedAccount(connected, event as unknown as ConnectedAccountEvent, { clock }),
      'INVALID_EVENT'
    );
  });

  it('rejects malformed account records', () => {
    const clock = createFixedClock(T0);
    const connected = connectedAt(clock);
    expectErrorCode(
      () =>
        transitionConnectedAccount(
          { ...connected, schemaVersion: 2 } as unknown as ConnectedAccount,
          { type: 'sync_completed' },
          { clock }
        ),
      'INVALID_ACCOUNT'
    );
    expectErrorCode(
      () => evaluateConnectedAccount({ ...connected, lastSyncedAt: 'yesterday' }, { clock }),
      'INVALID_ACCOUNT'
    );
    expectErrorCode(
      () => evaluateConnectedAccount(null as unknown as ConnectedAccount),
      'INVALID_ACCOUNT'
    );
  });
});

describe('connected account evaluation', () => {
  it('treats a connected account that never synced as due immediately', () => {
    const clock = createFixedClock(T0);
    const snapshot = evaluateConnectedAccount(connectedAt(clock), { clock });
    expect(snapshot).toEqual({
      accountId: 'acct-1',
      provider: 'quickbooks',
      asOf: T0,
      status: 'connected',
      syncDue: true,
      syncStale: false,
      tokenExpired: false,
      tokenRefreshDue: false,
      nextSyncAt: T0,
    });
  });

  it('applies sync interval and staleness boundaries from the policy', () => {
    const manual = createManualClock(T0);
    const synced = transitionConnectedAccount(
      connectedAt(manual),
      { type: 'sync_completed' },
      { clock: manual }
    );

    manual.set(T0_MS + 4 * 60_000);
    const beforeDue = evaluateConnectedAccount(synced, { clock: manual });
    expect(beforeDue.syncDue).toBe(false);
    expect(beforeDue.nextSyncAt).toBe('2026-12-21T10:05:00.000Z');

    manual.set(T0_MS + 5 * 60_000);
    const atDue = evaluateConnectedAccount(synced, { clock: manual });
    expect(atDue).toMatchObject({ syncDue: true, syncStale: false, status: 'connected' });

    manual.set(T0_MS + 15 * 60_000);
    expect(evaluateConnectedAccount(synced, { clock: manual }).syncStale).toBe(false);

    manual.set(T0_MS + 15 * 60_000 + 1);
    expect(evaluateConnectedAccount(synced, { clock: manual }).syncStale).toBe(true);

    const custom = evaluateConnectedAccount(synced, {
      clock: createFixedClock(T0_MS + 90_000),
      policy: { syncIntervalMs: 60_000, staleAfterMs: 120_000, tokenRefreshLeewayMs: 30_000 },
    });
    expect(custom).toMatchObject({ syncDue: true, syncStale: false });
  });

  it('derives token refresh windows and downgrades expired tokens to needs_reauth', () => {
    const manual = createManualClock(T0);
    const connected = connectedAt(manual);
    const withToken = transitionConnectedAccount(
      connected,
      { type: 'token_refreshed', expiresInMs: 10 * 60_000 },
      { clock: manual }
    );
    const synced = transitionConnectedAccount(
      withToken,
      { type: 'sync_completed' },
      { clock: manual }
    );
    expect(withToken.tokenExpiresAt).toBe('2026-12-21T10:10:00.000Z');

    const leewayStart = evaluateConnectedAccount(synced, {
      clock: createFixedClock(T0_MS + 4 * 60_000),
    });
    expect(leewayStart).toMatchObject({
      tokenExpired: false,
      tokenRefreshDue: false,
      status: 'connected',
      tokenRefreshAt: '2026-12-21T10:05:00.000Z',
    });

    const refreshWindow = evaluateConnectedAccount(synced, {
      clock: createFixedClock(T0_MS + 5 * 60_000),
    });
    expect(refreshWindow).toMatchObject({
      tokenExpired: false,
      tokenRefreshDue: true,
      status: 'connected',
    });

    const expired = evaluateConnectedAccount(synced, {
      clock: createFixedClock('2026-12-21T10:10:00.000Z'),
    });
    expect(expired).toMatchObject({
      status: 'needs_reauth',
      tokenExpired: true,
      tokenRefreshDue: true,
      syncDue: false,
    });
    expect(expired.nextSyncAt).toBeUndefined();
  });

  it('reports pending and disconnected accounts without scheduling sync', () => {
    const manual = createManualClock(T0);
    const pending = createConnectedAccount(
      { id: 'acct-p', userId: 'user-1', provider: 'freshbooks' },
      { clock: manual }
    );
    expect(evaluateConnectedAccount(pending, { clock: manual })).toMatchObject({
      status: 'pending',
      syncDue: false,
      syncStale: false,
    });

    const connected = connectedAt(manual, 'acct-d');
    const disconnected = transitionConnectedAccount(
      connected,
      { type: 'disconnected' },
      { clock: manual }
    );
    manual.advance(30_000);
    const snapshot = evaluateConnectedAccount(disconnected, { clock: manual });
    expect(snapshot).toMatchObject({
      status: 'disconnected',
      syncDue: false,
      disconnectedForMs: 30_000,
    });
    expect(snapshot.nextSyncAt).toBeUndefined();
  });

  it('validates policy values and emits evaluation observability', () => {
    const clock = createFixedClock(T0);
    const account = connectedAt(clock);
    expectErrorCode(
      () => evaluateConnectedAccount(account, { clock, policy: { syncIntervalMs: 0 } }),
      'INVALID_POLICY'
    );
    expectErrorCode(
      () => evaluateConnectedAccount(account, { clock, policy: { staleAfterMs: -1 } }),
      'INVALID_POLICY'
    );
    expectErrorCode(
      () =>
        evaluateConnectedAccount(account, { clock, policy: { tokenRefreshLeewayMs: Number.NaN } }),
      'INVALID_POLICY'
    );

    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };
    evaluateConnectedAccount(account, { clock, observability });
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'connected_account.evaluated',
        asOf: T0,
        details: expect.objectContaining({ syncDue: true }),
      })
    );
    expect(observability.metric).toHaveBeenCalledWith({
      name: 'connected_account.sync_due',
      value: 1,
      tags: { provider: 'quickbooks', status: 'connected' },
    });
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'connected_account.evaluate', asOf: T0, status: 'ok' })
    );
  });
});

describe('ConnectedAccountBillingAdapter', () => {
  it('rejects an invalid clock at construction', () => {
    expectErrorCode(
      () => new ConnectedAccountBillingAdapter({ clock: { now: 1 } as unknown as Clock }),
      'INVALID_CLOCK'
    );
    expect(new ConnectedAccountBillingAdapter()).toBeInstanceOf(ConnectedAccountBillingAdapter);
  });

  it('routes creation, transitions and syncs through the single adapter clock', () => {
    const manual = createManualClock(T0);
    const adapter = new ConnectedAccountBillingAdapter({ clock: manual });

    const pending = adapter.createAccount({
      id: 'acct-1',
      userId: 'user-1',
      provider: 'freshbooks',
    });
    expect(pending).toMatchObject({ status: 'pending', createdAt: T0, updatedAt: T0 });

    const connected = adapter.applyEvent(pending, { type: 'connected' });
    expect(connected).toMatchObject({ status: 'connected', connectedAt: T0 });

    manual.advance(5 * 60_000);
    const synced = adapter.recordSync(connected);
    expect(synced.lastSyncedAt).toBe('2026-12-21T10:05:00.000Z');

    manual.advance(60_000);
    const reauth = adapter.applyEvent(synced, { type: 'reauth_required' });
    expect(reauth).toMatchObject({
      status: 'needs_reauth',
      updatedAt: '2026-12-21T10:06:00.000Z',
    });
  });

  it('assesses renewal readiness and reports blockers', () => {
    const manual = createManualClock(T0);
    const adapter = new ConnectedAccountBillingAdapter({ clock: manual });

    const pending = adapter.createAccount({ id: 'p', userId: 'user-1', provider: 'quickbooks' });
    expect(adapter.assessRenewalReadiness(pending, 'sub-1')).toMatchObject({
      accountId: 'p',
      subscriptionId: 'sub-1',
      ready: false,
      blockers: ['not_connected'],
    });

    const connected = adapter.applyEvent(pending, { type: 'connected' });
    const firstSync = adapter.assessRenewalReadiness(connected);
    expect(firstSync).toMatchObject({ ready: true, blockers: [], syncDue: true });
    expect('subscriptionId' in firstSync).toBe(false);

    const synced = adapter.recordSync(connected);
    manual.advance(4 * 60_000);
    expect(adapter.assessRenewalReadiness(synced)).toMatchObject({
      ready: true,
      blockers: [],
      syncDue: false,
    });

    manual.advance(12 * 60_000);
    expect(adapter.assessRenewalReadiness(synced)).toMatchObject({
      ready: false,
      blockers: ['sync_stale'],
      syncDue: true,
    });

    manual.set(T0);
    const withToken = adapter.applyEvent(connected, {
      type: 'token_refreshed',
      expiresAt: '2026-12-21T10:10:00.000Z',
    });
    manual.set('2026-12-21T10:09:00.000Z');
    const fresh = adapter.recordSync(withToken);
    manual.set('2026-12-21T10:10:00.000Z');
    const expired = adapter.assessRenewalReadiness(fresh);
    expect(expired).toMatchObject({ ready: false, blockers: ['needs_reauth'] });
    expect(expired.asOf).toBe('2026-12-21T10:10:00.000Z');

    const disconnected = adapter.applyEvent(fresh, { type: 'disconnected' });
    expect(adapter.assessRenewalReadiness(disconnected)).toMatchObject({
      ready: false,
      blockers: ['disconnected'],
    });
  });

  it('plans a batch against exactly one clock reading and isolates invalid accounts', () => {
    const manual = createManualClock('2026-12-21T09:40:00.000Z');
    const setup = new ConnectedAccountBillingAdapter({
      clock: manual,
      policy: { syncIntervalMs: 5 * 60_000, staleAfterMs: 15 * 60_000 },
    });
    const connected = (id: string): ConnectedAccount =>
      setup.applyEvent(setup.createAccount({ id, userId: 'user-1', provider: 'quickbooks' }), {
        type: 'connected',
      });

    // synced 20 minutes before T0 → due and stale
    const stale = setup.recordSync(connected('stale'));
    manual.set('2026-12-21T09:59:00.000Z');
    // synced 1 minute before T0 → not due
    const fresh = setup.recordSync(connected('fresh'));
    const neverSynced = connected('never-synced');
    const pending = setup.createAccount({
      id: 'pending',
      userId: 'user-1',
      provider: 'freshbooks',
    });
    const refresh = setup.applyEvent(setup.recordSync(connected('refresh')), {
      type: 'token_refreshed',
      expiresAt: '2026-12-21T10:02:00.000Z',
    });
    const disconnected = setup.applyEvent(setup.recordSync(connected('disconnected')), {
      type: 'disconnected',
    });
    const broken = {
      ...neverSynced,
      id: 'broken',
      schemaVersion: 2,
    } as unknown as ConnectedAccount;

    manual.set(T0);
    const now = jest.fn(() => manual.now());
    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };
    const adapter = new ConnectedAccountBillingAdapter({
      clock: { now },
      policy: { syncIntervalMs: 5 * 60_000, staleAfterMs: 15 * 60_000 },
      observability,
    });

    const plan = adapter.planSync([
      neverSynced,
      fresh,
      stale,
      pending,
      refresh,
      disconnected,
      broken,
    ]);

    expect(now).toHaveBeenCalledTimes(1);
    expect(plan).toEqual({
      asOf: T0,
      dueAccountIds: ['never-synced', 'stale'],
      staleAccountIds: ['stale'],
      refreshAccountIds: ['refresh'],
      blockedAccountIds: ['pending', 'disconnected'],
      invalidAccountIds: ['broken'],
    });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'connected_account.evaluation_failed',
        accountId: 'broken',
        asOf: T0,
      })
    );
    expect(observability.metric).toHaveBeenCalledWith({
      name: 'connected_account.evaluation_failed',
      value: 1,
      tags: { code: 'INVALID_ACCOUNT' },
    });
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'connected_account.plan_sync', asOf: T0, status: 'ok' })
    );
  });

  it('propagates policy errors and rejects non-array batches', () => {
    const adapter = new ConnectedAccountBillingAdapter({
      clock: createFixedClock(T0),
      policy: { syncIntervalMs: 0 },
    });
    const account = connectedAt(createFixedClock(T0));
    expectErrorCode(() => adapter.planSync([account]), 'INVALID_POLICY');
    expectErrorCode(
      () => adapter.planSync('not-an-array' as unknown as ConnectedAccount[]),
      'INVALID_ACCOUNT'
    );
    expectErrorCode(
      () =>
        transitionConnectedAccount(account, { type: 'connected' } as DomainEvent, {
          clock: createFixedClock('bad'),
        }),
      'INVALID_CLOCK'
    );
  });
});
