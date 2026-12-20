import {
  buildMeteredEventInput,
  createInitialMeteredEventScreenState,
  createMeteredEventClock,
  defaultMeteredEventWindow,
  formatMeteredQuantity,
  reduceMeteredEventScreenState,
} from './metered_event';

const NOW = '2026-12-19T12:00:00.000Z';

describe('metered event mobile screen', () => {
  it('uses the shared clock for event timestamps and default windows', () => {
    const clock = createMeteredEventClock(() => NOW);
    const event = buildMeteredEventInput(
      { id: 'evt_1', subscriptionId: 'sub_1', meter: 'api_calls', quantity: 3, source: 'import' },
      clock,
    );
    expect(event).toEqual({
      id: 'evt_1',
      subscriptionId: 'sub_1',
      meter: 'api_calls',
      quantity: 3,
      occurredAt: NOW,
      source: 'import',
    });
    expect(defaultMeteredEventWindow('sub_1', clock)).toEqual({
      subscriptionId: 'sub_1',
      from: '2026-12-12T12:00:00.000Z',
      to: NOW,
    });
  });

  it('reduces submission state immutably', () => {
    const initial = createInitialMeteredEventScreenState();
    const event = buildMeteredEventInput(
      { id: 'evt_1', subscriptionId: 'sub_1', meter: 'api_calls', quantity: 1 },
      createMeteredEventClock(() => NOW),
    );
    const submitting = reduceMeteredEventScreenState(initial, { type: 'submit', event });
    const success = reduceMeteredEventScreenState(submitting, { type: 'success' });
    const failed = reduceMeteredEventScreenState(success, { type: 'failure', error: 'offline' });

    expect(submitting).toMatchObject({ status: 'submitting', attempts: 1 });
    expect(success.status).toBe('success');
    expect(failed).toMatchObject({ status: 'error', error: 'offline', attempts: 1 });
    expect(reduceMeteredEventScreenState(failed, { type: 'clear' })).toEqual(initial);
    expect(initial.event).toBeNull();
  });

  it('formats quantities for display', () => {
    expect(formatMeteredQuantity(1234, 'api_calls')).toBe('1,234 api calls');
    expect(formatMeteredQuantity(Number.NaN, 'storage_gb')).toBe('0 storage gb');
  });
});
