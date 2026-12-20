import {
  createTrialWindowHandler,
  evaluateTrialWindowTransition,
  TRIAL_WINDOW_TRANSITIONS,
  type TrialWindowEvent,
  type TrialWindowRecord,
} from '../index';

const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const DAY = 86_400_000;

function startHandler() {
  const events: TrialWindowEvent[] = [];
  const logger = { info: jest.fn(), warn: jest.fn() };
  const metrics = { increment: jest.fn() };
  const handler = createTrialWindowHandler(undefined, {
    id: () => 'trial_fixed',
    logger,
    metrics,
    onEvent: (event) => events.push(event),
  });
  return { handler, events, logger, metrics };
}

function start(handler: ReturnType<typeof createTrialWindowHandler>) {
  return handler.dispatch({
    type: 'START',
    subscriptionId: 'sub_1',
    userId: 'user_1',
    planId: 'plan_1',
    durationDays: 14,
    at: NOW,
  });
}

describe('trial window handler', () => {
  it('exposes one explicit transition table with terminal states', () => {
    expect(TRIAL_WINDOW_TRANSITIONS.trialing).toEqual({
      CONVERT: 'active',
      EXPIRE: 'expired',
      CANCEL: 'cancelled',
    });
    expect(TRIAL_WINDOW_TRANSITIONS.active).toEqual({});
    expect(TRIAL_WINDOW_TRANSITIONS.converted).toEqual({});
    expect(TRIAL_WINDOW_TRANSITIONS.expired).toEqual({});
    expect(TRIAL_WINDOW_TRANSITIONS.cancelled).toEqual({});
  });

  it('starts a bounded trial window exactly once', () => {
    const { handler } = startHandler();
    const result = start(handler);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record).toMatchObject({
        id: 'trial_fixed',
        status: 'trialing',
        startedAt: NOW,
        endsAt: NOW + 14 * DAY,
      });
    }
    const duplicate = start(handler);
    expect(duplicate).toMatchObject({ ok: false, code: 'DUPLICATE_START' });
  });

  it('guards conversion and expiry against the window', () => {
    const { handler } = startHandler();
    start(handler);
    expect(
      handler.dispatch({ type: 'CONVERT', subscriptionId: 'sub_1', at: NOW - DAY })
    ).toMatchObject({ ok: false, code: 'WINDOW_NOT_STARTED' });
    expect(
      handler.dispatch({ type: 'EXPIRE', subscriptionId: 'sub_1', at: NOW + 7 * DAY })
    ).toMatchObject({ ok: false, code: 'WINDOW_RUNNING' });

    const converted = handler.dispatch({ type: 'CONVERT', subscriptionId: 'sub_1', at: NOW + DAY });
    expect(converted.ok).toBe(true);
    if (converted.ok) expect(converted.record.status).toBe('active');
    expect(
      handler.dispatch({ type: 'EXPIRE', subscriptionId: 'sub_1', at: NOW + 15 * DAY })
    ).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
  });

  it('expires a trial only once the window has ended', () => {
    const { handler, events, logger, metrics } = startHandler();
    start(handler);
    const expired = handler.dispatch({ type: 'EXPIRE', subscriptionId: 'sub_1', at: NOW + 14 * DAY });
    expect(expired.ok).toBe(true);
    if (expired.ok) expect(expired.record.status).toBe('expired');
    expect(events.map((event) => event.type)).toEqual(['transition', 'rejected', 'transition']);
    expect(logger.info).toHaveBeenCalledWith('trial_window.transition', expect.any(Object));
    expect(metrics.increment).toHaveBeenCalledWith('trial_window.transition_total', 1, expect.any(Object));
  });

  it('rejects unknown subscriptions and invalid commands', () => {
    const result = evaluateTrialWindowTransition(undefined, {
      type: 'CONVERT',
      subscriptionId: 'missing',
      at: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const { handler, logger, metrics } = startHandler();
    start(handler);
    expect(
      handler.dispatch({ type: 'START', subscriptionId: 'other', at: NOW })
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(logger.warn).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('trial_window.rejected_total', 1, expect.any(Object));
  });

  it('cancels an active trial and keeps the record queryable', () => {
    const { handler } = startHandler();
    start(handler);
    const cancelled = handler.dispatch({ type: 'CANCEL', subscriptionId: 'sub_1', at: NOW + DAY });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) expect(cancelled.record.cancelledAt).toBe(NOW + DAY);
    expect((handler.get('sub_1') as TrialWindowRecord).status).toBe('cancelled');
  });
});
