import {
  createConnectedAccountCardController,
  formatConnectedAtLabel,
  maskConnectedAccountId,
  requestDisconnectReview,
  toConnectedAccountViewState,
  type ConnectedAccountCardEvent,
} from '../../connected_account';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

const payload = {
  provider: 'stellar',
  accountId: 'acct-4242-abcd',
  connectedAt: '2026-11-30T09:15:00.000Z',
  scopes: ['read:balance', 'read:payments'],
  displayName: 'Savings wallet',
  status: 'active',
  injectedField: '<script>alert(1)</script>',
};

describe('connected account web adapter', () => {
  it('renders safe view state from a hostile payload', () => {
    const state = toConnectedAccountViewState(payload, { now: NOW });
    expect(state.status).toBe('ready');
    if (state.status !== 'ready') return;
    expect(state.view.providerLabel).toBe('Stellar wallet');
    expect(state.view.maskedAccountId).toBe('ac••••abcd');
    expect(state.view.displayName).toBe('Savings wallet');
    expect(state.view.connectedAtLabel).toBe('2026-11-30');
    expect(state.view.statusBadge).toBe('active');
    expect(state.view.scopeChips).toEqual(['read:balance', 'read:payments']);
    expect(JSON.stringify(state)).not.toContain('injectedField');
    expect(JSON.stringify(state)).not.toContain('<script>');
  });

  it('masks short identifiers completely and formats bad dates defensively', () => {
    expect(maskConnectedAccountId('ab')).toBe('••••');
    expect(maskConnectedAccountId('abcd')).toBe('••••');
    expect(formatConnectedAtLabel('not-a-date')).toBe('unknown');
    expect(formatConnectedAtLabel('2026-02-03T01:02:03.000Z')).toBe('2026-02-03');
  });

  it('maps typed parser failures onto form fields without throwing', () => {
    const events: ConnectedAccountCardEvent[] = [];
    const onEvent = (event: ConnectedAccountCardEvent) => events.push(event);
    const invalid = toConnectedAccountViewState(
      { provider: 'paypal', accountId: 'acct-1', connectedAt: NOW },
      { now: NOW, onEvent }
    );
    expect(invalid.status).toBe('invalid');
    if (invalid.status === 'invalid') {
      expect(invalid.fieldErrors.provider).toContain('unsupported provider');
    }
    const hostile = toConnectedAccountViewState('<script>alert(1)</script>', { now: NOW, onEvent });
    expect(hostile.status).toBe('invalid');
    expect(events.map((event) => event.type)).toEqual(['rejected', 'rejected']);
    expect(events[0].code).toBe('UNKNOWN_PROVIDER');
  });

  it('gates disconnect intents on an active, known account', () => {
    const ready = toConnectedAccountViewState(payload, { now: NOW });
    expect(requestDisconnectReview(ready)).toEqual({ ok: true, intent: 'disconnect-review' });
    const revoked = toConnectedAccountViewState({ ...payload, status: 'revoked' }, { now: NOW });
    expect(requestDisconnectReview(revoked)).toEqual({ ok: false, reason: 'not-active' });
    const invalid = toConnectedAccountViewState({ provider: 'nope' }, { now: NOW });
    expect(requestDisconnectReview(invalid)).toEqual({ ok: false, reason: 'unknown-account' });
  });

  it('counts renders and rejections through the controller', () => {
    const events: ConnectedAccountCardEvent[] = [];
    const controller = createConnectedAccountCardController({
      now: NOW,
      onEvent: (event) => events.push(event),
    });
    controller.render(payload);
    controller.render({ provider: 'stellar', accountId: 'bad id', connectedAt: NOW });
    expect(controller.getMetrics()).toEqual({ ready: 1, rejected: 1 });
    expect(events.map((event) => event.type)).toEqual(['rendered', 'rejected']);
    controller.resetMetrics();
    expect(controller.getMetrics()).toEqual({ ready: 0, rejected: 0 });
  });
});
