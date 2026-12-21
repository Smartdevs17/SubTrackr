/**
 * Payment retry mobile screen adapter (issue #2425).
 *
 * Imports the canonical retry decision logic from the backend service and the
 * mobile feature coalescer. The screen adds only a form-mapping helper, an
 * immutable state machine and display utilities: no React Native imports, no
 * duplicated retry arithmetic.
 */

import {
  decideRetry,
  normalizeFailureReason,
  type PaymentFailureReason,
  type RetryContext,
  type RetryDecision,
} from '../../../../backend/src/services/payment_retry/index';

export {
  decideRetry,
  normalizeFailureReason,
  type PaymentFailureReason,
  type RetryContext,
  type RetryDecision,
};

// ---------------------------------------------------------------------------
// Screen state machine
// ---------------------------------------------------------------------------

export type PaymentRetryScreenStatus =
  | 'idle'
  | 'loading'
  | 'retrying'
  | 'success'
  | 'terminal'
  | 'error';

export interface PaymentRetryScreenState {
  readonly status: PaymentRetryScreenStatus;
  readonly subscriptionId: string | null;
  readonly invoiceId: string | null;
  readonly decision: RetryDecision | null;
  readonly error: string | null;
}

export type PaymentRetryScreenAction =
  | { readonly type: 'submit'; readonly subscriptionId: string; readonly invoiceId: string }
  | { readonly type: 'decided'; readonly decision: RetryDecision }
  | { readonly type: 'retrying' }
  | { readonly type: 'success' }
  | { readonly type: 'terminal' }
  | { readonly type: 'failed'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialPaymentRetryScreenState(): PaymentRetryScreenState {
  return {
    status: 'idle',
    subscriptionId: null,
    invoiceId: null,
    decision: null,
    error: null,
  };
}

export function reducePaymentRetryScreenState(
  state: PaymentRetryScreenState,
  action: PaymentRetryScreenAction,
): PaymentRetryScreenState {
  switch (action.type) {
    case 'submit':
      return {
        ...state,
        status: 'loading',
        subscriptionId: action.subscriptionId,
        invoiceId: action.invoiceId,
        error: null,
      };
    case 'decided':
      return {
        ...state,
        status: action.decision.terminal ? 'terminal' : 'loading',
        decision: action.decision,
      };
    case 'retrying':
      return { ...state, status: 'retrying', error: null };
    case 'success':
      return { ...state, status: 'success', error: null };
    case 'terminal':
      return { ...state, status: 'terminal' };
    case 'failed':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialPaymentRetryScreenState();
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Form values and mapping
// ---------------------------------------------------------------------------

export interface PaymentRetryFormValues {
  readonly subscriptionId: string;
  readonly invoiceId: string;
  readonly failureReason: string;
  readonly attempt: number;
  readonly amountCents?: number;
  readonly currency?: string;
}

/** Build a RetryContext from form values, normalizing the raw failure reason. */
export function buildRetryContext(values: PaymentRetryFormValues): RetryContext {
  return {
    attempt: Math.max(1, values.attempt),
    reason: normalizeFailureReason(values.failureReason),
  };
}

/** Decide the retry policy for the current form values. */
export function decideRetryForScreen(values: PaymentRetryFormValues): RetryDecision {
  return decideRetry(buildRetryContext(values));
}

// ---------------------------------------------------------------------------
// Display utilities
// ---------------------------------------------------------------------------

/** Format a delay in milliseconds as a human-readable string for display. */
export function formatRetryDelay(delayMs: number | null): string {
  if (delayMs === null || delayMs <= 0) return 'No retry';
  const seconds = Math.round(delayMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return `${days}d`;
}

/** Map a failure reason to a user-visible label. */
export function failureReasonLabel(reason: PaymentFailureReason): string {
  switch (reason) {
    case 'transient_network': return 'Network error';
    case 'processor_unavailable': return 'Processor unavailable';
    case 'insufficient_funds': return 'Insufficient funds';
    case 'card_declined': return 'Card declined';
    case 'expired_card': return 'Card expired';
    case 'auth_required': return 'Authentication required';
    case 'hard_decline': return 'Payment declined';
    case 'unknown': return 'Unknown error';
    default: return 'Unknown error';
  }
}

export function paymentRetryErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
