/**
 * Metered event mobile screen adapter (issue #2441).
 *
 * The screen shares the route's single clock abstraction and the ledger's
 * input validation. It adds only form mapping, an immutable submission state
 * and display formatting; no networking or React Native imports.
 */

import type { MeteredEventInput } from '../../../../packages/subscriptions/metered_event';
import {
  createMeteredEventClock,
  type MeteredEventClock,
} from '../../../../backend/src/routes/metered_event';

export { createMeteredEventClock, type MeteredEventClock } from '../../../../backend/src/routes/metered_event';
export type {
  MeteredAggregate,
  MeteredEvent,
  MeteredEventSource,
  MeteredEventWindow,
} from '../../../../packages/subscriptions/metered_event';

export type MeteredEventScreenStatus = 'idle' | 'submitting' | 'success' | 'error';

export interface MeteredEventScreenState {
  status: MeteredEventScreenStatus;
  event: MeteredEventInput | null;
  error: string | null;
  attempts: number;
}

export type MeteredEventScreenAction =
  | { type: 'submit'; event: MeteredEventInput }
  | { type: 'success' }
  | { type: 'failure'; error: string }
  | { type: 'clear' };

export interface MeteredEventFormValues {
  id: string;
  subscriptionId: string;
  meter: string;
  quantity: number;
  source?: MeteredEventInput['source'];
}

export function createInitialMeteredEventScreenState(): MeteredEventScreenState {
  return { status: 'idle', event: null, error: null, attempts: 0 };
}

export function reduceMeteredEventScreenState(
  state: MeteredEventScreenState,
  action: MeteredEventScreenAction
): MeteredEventScreenState {
  switch (action.type) {
    case 'submit':
      return {
        status: 'submitting',
        event: action.event,
        error: null,
        attempts: state.attempts + 1,
      };
    case 'success':
      return { ...state, status: 'success', error: null };
    case 'failure':
      return { ...state, status: 'error', error: action.error };
    case 'clear':
      return createInitialMeteredEventScreenState();
    default:
      return state;
  }
}

/** Build a ledger input using the shared clock for `occurredAt`. */
export function buildMeteredEventInput(
  values: MeteredEventFormValues,
  clock: MeteredEventClock = createMeteredEventClock()
): MeteredEventInput {
  return {
    id: values.id,
    subscriptionId: values.subscriptionId,
    meter: values.meter,
    quantity: values.quantity,
    occurredAt: clock.toISOString(),
    ...(values.source === undefined ? {} : { source: values.source }),
  };
}

export function formatMeteredQuantity(quantity: number, meter: string): string {
  const safe = Number.isFinite(quantity) ? quantity : 0;
  return `${safe.toLocaleString('en-US')} ${meter.replace(/_/g, ' ')}`;
}

/** Default query window for a screen: the current week ending at `now`. */
export function defaultMeteredEventWindow(
  subscriptionId: string,
  clock: MeteredEventClock = createMeteredEventClock()
): { subscriptionId: string; from: string; to: string } {
  const to = clock.now().getTime();
  return {
    subscriptionId,
    from: new Date(to - 7 * 86_400_000).toISOString(),
    to: new Date(to).toISOString(),
  };
}
