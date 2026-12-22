/**
 * Web split billing allocation entrypoint (issue #2419).
 *
 * Adapts the canonical split billing allocation domain model into an
 * immutable UI state machine with form mapping and display utilities. All
 * allocation math, retry scheduling, and status tracking live in the shared
 * domain module.
 */

import {
  buildAllocation,
  computeRetryDelayMs,
  computeNextRetryAt,
  formatAllocationStatus,
  splitBillingErrorMessage,
  type SplitAllocationInput,
  type SplitBillingAllocation,
  type PayerAllocation,
  type SplitScreenState,
  type SplitScreenAction,
} from '../../mobile/src/screens/split_billing_allocation';

export type WebSplitBillingStatus = 'idle' | 'building' | 'submitting' | 'allocated' | 'failed' | 'error';

export interface WebSplitBillingState {
  readonly status: WebSplitBillingStatus;
  readonly allocation: SplitBillingAllocation | null;
  readonly error: string | null;
}

export type WebSplitBillingAction =
  | { readonly type: 'build'; readonly input: SplitAllocationInput }
  | { readonly type: 'submitting' }
  | { readonly type: 'allocated'; readonly allocation: SplitBillingAllocation }
  | { readonly type: 'failed'; readonly code: string; readonly message: string; readonly retryable: boolean }
  | { readonly type: 'error'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialWebSplitBillingState(): WebSplitBillingState {
  return { status: 'idle', allocation: null, error: null };
}

export function reduceWebSplitBillingState(
  state: WebSplitBillingState,
  action: WebSplitBillingAction,
): WebSplitBillingState {
  switch (action.type) {
    case 'build': {
      try {
        const allocation = buildAllocation(action.input);
        return { ...state, status: 'building', allocation, error: null };
      } catch (error) {
        return { ...state, status: 'error', error: splitBillingErrorMessage(error) };
      }
    }
    case 'submitting':
      return { ...state, status: 'submitting', error: null };
    case 'allocated':
      return { ...state, status: 'allocated', allocation: action.allocation, error: null };
    case 'failed':
      return { ...state, status: 'failed', error: `${action.code}: ${action.message} (retryable: ${action.retryable})` };
    case 'error':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialWebSplitBillingState();
    default:
      return state;
  }
}

export interface WebSplitBillingFormValues {
  readonly totalAmountCents: number;
  readonly currency: string;
  readonly strategy: 'percentage' | 'fixed';
  readonly payers: readonly { payerId: string; payerName: string; percentage?: number; amountCents?: number }[];
}

export function buildWebAllocation(values: WebSplitBillingFormValues): SplitBillingAllocation {
  return buildAllocation({
    totalAmountCents: values.totalAmountCents,
    currency: values.currency,
    strategy: values.strategy as 'percentage' | 'fixed',
    payers: values.payers,
  });
}

export function webSplitBillingErrorMessage(error: unknown): string {
  return splitBillingErrorMessage(error);
}

export type { SplitBillingAllocation, PayerAllocation, SplitScreenState, SplitScreenAction };
export { createInitialSplitScreenState as createInitialSplitState, reduceSplitScreenState as reduceSplitState, computeRetryDelayMs, computeNextRetryAt, formatAllocationStatus };
