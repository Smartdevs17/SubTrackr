import {
  buildRetryContext,
  createInitialPaymentRetryScreenState,
  decideRetryForScreen,
  failureReasonLabel,
  formatRetryDelay,
  paymentRetryErrorMessage,
  reducePaymentRetryScreenState,
  type PaymentRetryFormValues,
} from './payment_retry';

const values: PaymentRetryFormValues = {
  subscriptionId: 'sub-1',
  invoiceId: 'inv-1',
  failureReason: 'insufficient_funds',
  attempt: 1,
  amountCents: 1999,
  currency: 'USD',
};

describe('payment retry screen adapter', () => {
  it('builds a retry context from form values', () => {
    const ctx = buildRetryContext(values);
    expect(ctx.attempt).toBe(1);
    expect(ctx.reason).toBe('insufficient_funds');
  });

  it('normalizes unknown reasons', () => {
    const ctx = buildRetryContext({ ...values, failureReason: 'some-weird-error' });
    expect(ctx.reason).toBe('unknown');
  });

  it('decides retry correctly for retryable reason', () => {
    const decision = decideRetryForScreen(values);
    expect(decision.retryable).toBe(true);
    expect(decision.terminal).toBe(false);
    expect(decision.nextDelayMs).toBeGreaterThan(0);
  });

  it('marks hard_decline as terminal', () => {
    const decision = decideRetryForScreen({ ...values, failureReason: 'hard_decline' });
    expect(decision.terminal).toBe(true);
    expect(decision.retryable).toBe(false);
  });

  it('runs the state machine through the full happy-path lifecycle', () => {
    const initial = createInitialPaymentRetryScreenState();
    expect(initial.status).toBe('idle');

    const loading = reducePaymentRetryScreenState(initial, {
      type: 'submit',
      subscriptionId: 'sub-1',
      invoiceId: 'inv-1',
    });
    expect(loading.status).toBe('loading');
    expect(loading.subscriptionId).toBe('sub-1');

    const decision = decideRetryForScreen(values);
    const decided = reducePaymentRetryScreenState(loading, { type: 'decided', decision });
    expect(decided.decision).toBe(decision);

    const retrying = reducePaymentRetryScreenState(decided, { type: 'retrying' });
    expect(retrying.status).toBe('retrying');

    const success = reducePaymentRetryScreenState(retrying, { type: 'success' });
    expect(success.status).toBe('success');

    expect(reducePaymentRetryScreenState(success, { type: 'reset' })).toEqual(initial);
  });

  it('transitions to error on failure', () => {
    const state = reducePaymentRetryScreenState(
      createInitialPaymentRetryScreenState(),
      { type: 'failed', error: 'network down' },
    );
    expect(state.status).toBe('error');
    expect(state.error).toBe('network down');
  });

  it('transitions to terminal when decision is terminal', () => {
    const initial = createInitialPaymentRetryScreenState();
    const loading = reducePaymentRetryScreenState(initial, {
      type: 'submit',
      subscriptionId: 'sub-1',
      invoiceId: 'inv-1',
    });
    const hardDecision = decideRetryForScreen({ ...values, failureReason: 'hard_decline' });
    const decided = reducePaymentRetryScreenState(loading, { type: 'decided', decision: hardDecision });
    expect(decided.status).toBe('terminal');
  });

  it('formats retry delays correctly', () => {
    expect(formatRetryDelay(null)).toBe('No retry');
    expect(formatRetryDelay(0)).toBe('No retry');
    expect(formatRetryDelay(30_000)).toBe('30s');
    expect(formatRetryDelay(90_000)).toBe('2m');
    expect(formatRetryDelay(7_200_000)).toBe('2h');
    expect(formatRetryDelay(172_800_000)).toBe('2d');
  });

  it('provides human-readable failure reason labels', () => {
    expect(failureReasonLabel('insufficient_funds')).toBe('Insufficient funds');
    expect(failureReasonLabel('hard_decline')).toBe('Payment declined');
    expect(failureReasonLabel('expired_card')).toBe('Card expired');
    expect(failureReasonLabel('unknown')).toBe('Unknown error');
  });

  it('extracts message from error values', () => {
    expect(paymentRetryErrorMessage(new Error('oops'))).toBe('oops');
    expect(paymentRetryErrorMessage('string error')).toBe('string error');
  });
});
