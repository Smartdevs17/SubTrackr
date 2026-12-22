import {
  createEventBus,
  DomainEventType,
  type DomainEvent,
  type SubscriptionCancelledEvent,
} from '../../events/bus';
import {
  CANCEL_REASON_UPDATED_EVENT,
  CancelReasonDebounceError,
  type CancelReasonUpdatedEvent,
  type DebounceScheduler,
} from '../../../../packages/subscriptions/cancel_reason';
import { createCancelReasonStreamService } from '../cancel_reason';

/** Minimal manual scheduler: `run()` fires every armed timer once. */
function manualScheduler() {
  const timers = new Map<number, () => void>();
  let id = 0;
  const scheduler: DebounceScheduler = {
    setTimeout: (fn) => {
      timers.set(++id, fn);
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    scheduler,
    size: () => timers.size,
    run(): void {
      const due = [...timers.values()];
      timers.clear();
      due.forEach((fn) => fn());
    },
  };
}

function cancelledEvent(subscriptionId: string, userId = 'usr_1'): SubscriptionCancelledEvent {
  return {
    id: `evt_${subscriptionId}`,
    type: DomainEventType.SUBSCRIPTION_CANCELLED,
    occurredAt: '2026-12-01T00:00:00.000Z',
    aggregateId: subscriptionId,
    payload: { subscriptionId, userId, reason: 'too_expensive' },
  };
}

const edit = (sequence: number, reason: string, subscriptionId = 'sub_1') => ({
  subscriptionId,
  userId: 'usr_1',
  sequence,
  reason,
});

describe('createCancelReasonStreamService', () => {
  it('publishes debounced reasons on a non-strict bus and flushes on subscription.cancelled', async () => {
    const bus = createEventBus({ strict: false });
    const seen: CancelReasonUpdatedEvent[] = [];
    bus.subscribe(CANCEL_REASON_UPDATED_EVENT as unknown as DomainEventType, (event: DomainEvent) => {
      seen.push(event as unknown as CancelReasonUpdatedEvent);
    });
    const time = manualScheduler();
    const service = createCancelReasonStreamService({ bus, scheduler: time.scheduler, waitMs: 500 });

    service.recordEdit(edit(1, 'too_expensive'));
    service.recordEdit(edit(2, 'not_using'));
    service.recordEdit(edit(3, 'too_expensive'));
    expect(seen).toHaveLength(0);
    expect(service.pendingCount()).toBe(1);

    await bus.publish(cancelledEvent('sub_1'));
    expect(seen).toHaveLength(1);
    expect(seen[0].type).toBe(CANCEL_REASON_UPDATED_EVENT);
    expect(seen[0].payload).toMatchObject({
      sequence: 3,
      coalescedCount: 3,
      cause: 'terminal',
      reason: { reason: 'too_expensive' },
    });
    expect(service.pendingCount()).toBe(0);
    expect(time.size()).toBe(0);
    await service.dispose();
  });

  it('uses an injected publish sink with a strict bus and flushes on quiet', async () => {
    const bus = createEventBus();
    const publish = jest.fn();
    const time = manualScheduler();
    const service = createCancelReasonStreamService({ bus, publish, scheduler: time.scheduler });

    service.recordEdit(edit(1, 'other'));
    service.recordEdit(edit(2, 'missing_features'));
    time.run();
    await service.whenIdle();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0].payload).toMatchObject({ sequence: 2, cause: 'quiet' });

    const confirmed = service.confirm(edit(3, 'not_using'));
    expect(confirmed.status).toBe('flushing');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1][0].payload.cause).toBe('terminal');
    await service.dispose();
  });

  it('ignores cancellations without pending reasons and survives publish failures', async () => {
    const bus = createEventBus();
    const logger = { error: jest.fn() };
    const publish = jest.fn().mockRejectedValue(new Error('stream down'));
    const time = manualScheduler();
    const service = createCancelReasonStreamService({
      bus,
      publish,
      logger,
      scheduler: time.scheduler,
      maxRetries: 0,
    });

    const quiet = await bus.publish(cancelledEvent('sub_none'));
    expect(quiet.failed).toBe(0);
    expect(publish).not.toHaveBeenCalled();

    service.recordEdit(edit(1, 'other'));
    const result = await bus.publish(cancelledEvent('sub_1'));
    await service.whenIdle();
    expect(result.failed).toBe(0);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('cancel_reason.publish_failed', expect.any(Object));
    expect(service.pendingCount()).toBe(0);
    await service.dispose();
  });

  it('dispose unsubscribes from the bus and flushes pending reasons', async () => {
    const bus = createEventBus();
    const publish = jest.fn();
    const time = manualScheduler();
    const service = createCancelReasonStreamService({ bus, publish, scheduler: time.scheduler });
    expect(bus.handlers(DomainEventType.SUBSCRIPTION_CANCELLED)).toHaveLength(1);

    service.recordEdit(edit(1, 'other', 'sub_a'));
    service.recordEdit(edit(1, 'not_using', 'sub_b'));
    await expect(service.dispose()).resolves.toBe(2);
    expect(publish.mock.calls.map((call) => call[0].payload.cause)).toEqual(['dispose', 'dispose']);
    expect(bus.handlers(DomainEventType.SUBSCRIPTION_CANCELLED)).toHaveLength(0);
    expect(time.size()).toBe(0);
    expect(() => service.recordEdit(edit(2, 'other', 'sub_a'))).toThrow(CancelReasonDebounceError);
    await expect(service.dispose()).resolves.toBe(0);
  });

  it('rejects a strict bus without a publish sink', () => {
    expect(() => createCancelReasonStreamService({ bus: createEventBus() })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    );
    expect(() =>
      createCancelReasonStreamService({ bus: undefined as never, publish: jest.fn() })
    ).toThrow(CancelReasonDebounceError);
  });
});
