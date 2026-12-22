/**
 * backend/src/services/cancel_reason.ts
 *
 * Cancel-reason stream service (issue #2466).
 *
 * Wires the framework-free debouncer from `packages/subscriptions/cancel_reason`
 * to the in-process domain event bus (`backend/src/events/bus.ts`):
 *
 *  - Client reason edits go through `recordEdit()` and are collapsed per
 *    (subscriptionId, userId) into one trailing `subscription.cancel_reason.updated`
 *    emission instead of one write per keystroke / toggle.
 *  - `confirm()` (cancel confirmed) and every `subscription.cancelled` event
 *    published on the bus flush the pending reason for that subscription
 *    immediately, so the final reason is never stuck behind a timer.
 *  - Emissions go to the injected `publish` sink. Without one, they are
 *    published on the bus itself, which requires a non-strict bus because the
 *    bus vocabulary is closed in strict mode.
 *
 * Usage:
 *   const service = createCancelReasonStreamService({ bus, publish: stream.send });
 *   service.recordEdit({ subscriptionId, userId, sequence: 3, reason: 'too_expensive' });
 *   await service.dispose(); // on shutdown: unsubscribes and flushes
 */

import {
  DomainEventType,
  type DomainEvent,
  type EventBus,
  type EventSubscription,
  type SubscriptionCancelledEvent,
} from '../events/bus';
import {
  CancelReasonDebounceError,
  createCancelReasonDebouncer,
  type CancelReasonDebounceLogger,
  type CancelReasonDebouncer,
  type CancelReasonDebouncerOptions,
  type CancelReasonPublish,
  type CancelReasonSubmitResult,
  type CancelReasonUpdate,
} from '../../../packages/subscriptions/cancel_reason';

export interface CancelReasonStreamServiceOptions
  extends Omit<CancelReasonDebouncerOptions, 'publish'> {
  /** Bus used to observe `subscription.cancelled` (and, if non-strict, to publish). */
  readonly bus: EventBus;
  /** Destination stream for debounced emissions. Defaults to the bus when non-strict. */
  readonly publish?: CancelReasonPublish;
}

export type CancelReasonEdit = Omit<CancelReasonUpdate, 'terminal'>;

export interface CancelReasonStreamService {
  /** Record a reason edit; debounced per (subscriptionId, userId). */
  recordEdit(update: CancelReasonEdit): CancelReasonSubmitResult;
  /** Record the final reason when the user confirms cancellation; flushes immediately. */
  confirm(update: CancelReasonEdit): CancelReasonSubmitResult;
  flushAll(): Promise<number>;
  pendingCount(): number;
  whenIdle(): Promise<void>;
  /** Unsubscribe from the bus, flush pending reasons and stop accepting edits. */
  dispose(): Promise<number>;
  readonly debouncer: CancelReasonDebouncer;
}

/** Publish debounced emissions on a (non-strict) domain event bus. */
export function busCancelReasonPublisher(bus: EventBus): CancelReasonPublish {
  return async (event) => {
    // The envelope matches DomainEvent; the type is outside the closed bus
    // vocabulary, which a non-strict bus accepts and dispatches by raw type.
    await bus.publish(event as unknown as DomainEvent);
  };
}

export function createCancelReasonStreamService(
  options: CancelReasonStreamServiceOptions
): CancelReasonStreamService {
  const bus = options?.bus;
  if (!bus || typeof bus.subscribe !== 'function' || typeof bus.publish !== 'function') {
    throw new CancelReasonDebounceError('INVALID_CONFIG', 'bus must be an EventBus');
  }
  if (!options.publish && bus.config.strict) {
    throw new CancelReasonDebounceError(
      'INVALID_CONFIG',
      'a strict event bus rejects subscription.cancel_reason.updated; pass `publish` or a non-strict bus'
    );
  }

  const { bus: _bus, publish, ...debounceOptions } = options;
  const logger: Partial<CancelReasonDebounceLogger> = options.logger ?? {};
  const debouncer = createCancelReasonDebouncer({
    ...debounceOptions,
    publish: publish ?? busCancelReasonPublisher(bus),
  });

  let subscription: EventSubscription | null = bus.subscribe(
    DomainEventType.SUBSCRIPTION_CANCELLED,
    async (event: SubscriptionCancelledEvent) => {
      // Flush every user's pending reason for this subscription. The
      // debouncer never rejects, so a publish failure cannot fail the handler.
      const flushed = await debouncer.flush(event.payload.subscriptionId, undefined, 'terminal');
      logger.debug?.('cancel_reason.flushed_on_cancelled', {
        eventId: event.id,
        subscriptionId: event.payload.subscriptionId,
        flushed,
      });
    }
  );

  return Object.freeze({
    recordEdit: (update: CancelReasonEdit) => debouncer.submit({ ...update, terminal: false }),
    confirm: (update: CancelReasonEdit) => debouncer.submit({ ...update, terminal: true }),
    flushAll: () => debouncer.flushAll(),
    pendingCount: () => debouncer.pendingCount(),
    whenIdle: () => debouncer.whenIdle(),
    async dispose(): Promise<number> {
      if (subscription) {
        subscription.unsubscribe();
        subscription = null;
      }
      return debouncer.dispose();
    },
    debouncer,
  });
}
