import {
  PaymentRetryJobError,
  runPaymentRetryJob,
  type PaymentRetryJobDeps,
  type PaymentRetryJobPayload,
  type WebhookDeliveryResult,
} from '../index';

function makeDispatcher(statusCode = 200) {
  return {
    dispatch: jest.fn().mockResolvedValue({ statusCode }),
  };
}

function failingDispatcher(message = 'connection refused') {
  return {
    dispatch: jest.fn().mockRejectedValue(new Error(message)),
  };
}

const basePayload: PaymentRetryJobPayload = {
  subscriptionId: 'sub-1',
  invoiceId: 'inv-1',
  failureReason: 'insufficient_funds',
  attempt: 1,
  amountCents: 1999,
  currency: 'USD',
};

const endpoint1 = { id: 'ep-1', url: 'https://example.com/webhooks/1' };
const endpoint2 = { id: 'ep-2', url: 'https://example.com/webhooks/2' };

let tick = 0;
const now = () => (tick += 10);

describe('runPaymentRetryJob', () => {
  beforeEach(() => {
    tick = 0;
  });

  it('decides retry and delivers to all webhooks on the happy path', async () => {
    const dispatcher = makeDispatcher(200);
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = { increment: jest.fn() };
    const deps: PaymentRetryJobDeps = {
      endpoints: [endpoint1, endpoint2],
      dispatcher,
      logger,
      metrics,
      now,
    };

    const result = await runPaymentRetryJob(basePayload, deps);

    expect(result.ok).toBe(true);
    expect(result.status).toBe('scheduled');
    expect(result.decision?.retryable).toBe(true);
    expect(result.decision?.terminal).toBe(false);
    expect(result.webhookSucceeded).toBe(2);
    expect(result.webhookFailed).toBe(0);
    expect(dispatcher.dispatch).toHaveBeenCalledTimes(2);

    const [, webhookPayload] = dispatcher.dispatch.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(webhookPayload.event).toBe('payment.retry_scheduled');
    expect(webhookPayload.subscriptionId).toBe('sub-1');
    expect(webhookPayload.amountCents).toBe(1999);

    expect(metrics.increment).toHaveBeenCalledWith(
      'payment_retry.job_completed_total',
      1,
      { status: 'scheduled' },
    );
  });

  it('marks as terminal for a non-retryable reason (hard_decline)', async () => {
    const dispatcher = makeDispatcher(200);
    const result = await runPaymentRetryJob(
      { ...basePayload, failureReason: 'hard_decline', attempt: 1 },
      { endpoints: [endpoint1], dispatcher, now },
    );
    expect(result.ok).toBe(true);
    expect(result.status).toBe('terminal');
    expect(result.decision?.terminal).toBe(true);
    expect(result.decision?.retryable).toBe(false);
  });

  it('records partial failure when some webhooks succeed and some fail', async () => {
    const mixedDispatcher = {
      dispatch: jest
        .fn()
        .mockResolvedValueOnce({ statusCode: 200 })
        .mockRejectedValueOnce(new Error('timeout')),
    };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const result = await runPaymentRetryJob(basePayload, {
      endpoints: [endpoint1, endpoint2],
      dispatcher: mixedDispatcher,
      logger,
      now,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('partial');
    expect(result.code).toBe('PARTIAL_FAILURE');
    expect(result.webhookSucceeded).toBe(1);
    expect(result.webhookFailed).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'payment_retry.webhook_failed',
      expect.objectContaining({ endpointId: 'ep-2' }),
    );
  });

  it('returns failed with WEBHOOK_FAILED when all endpoints fail', async () => {
    const dispatcher = failingDispatcher('network error');
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const result = await runPaymentRetryJob(basePayload, {
      endpoints: [endpoint1, endpoint2],
      dispatcher,
      logger,
      now,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.code).toBe('WEBHOOK_FAILED');
    expect(result.webhookFailed).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(
      'payment_retry.all_webhooks_failed',
      expect.objectContaining({ failed: 2 }),
    );
  });

  it('succeeds with no endpoints registered (no fan-out needed)', async () => {
    const dispatcher = makeDispatcher();
    const result = await runPaymentRetryJob(basePayload, {
      endpoints: [],
      dispatcher,
      now,
    });
    expect(result.ok).toBe(true);
    expect(result.webhookSucceeded).toBe(0);
    expect(result.webhookFailed).toBe(0);
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('returns failed for an empty subscriptionId', async () => {
    const result = await runPaymentRetryJob(
      { ...basePayload, subscriptionId: '' },
      { endpoints: [], dispatcher: makeDispatcher(), now },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_PAYLOAD');
  });

  it('returns failed for a non-positive attempt', async () => {
    const result = await runPaymentRetryJob(
      { ...basePayload, attempt: 0 },
      { endpoints: [], dispatcher: makeDispatcher(), now },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_PAYLOAD');
  });

  it('normalizes unknown failure reason to unknown policy', async () => {
    const dispatcher = makeDispatcher(200);
    const result = await runPaymentRetryJob(
      { ...basePayload, failureReason: 'some-weird-error' },
      { endpoints: [endpoint1], dispatcher, now },
    );
    expect(result.ok).toBe(true);
    expect(result.decision?.reason).toBe('unknown');
  });

  it('records durationMs in every webhook delivery result', async () => {
    const dispatcher = makeDispatcher(201);
    const result = await runPaymentRetryJob(basePayload, {
      endpoints: [endpoint1],
      dispatcher,
      now,
    });
    const delivery = result.webhookResults?.[0] as WebhookDeliveryResult;
    expect(typeof delivery.durationMs).toBe('number');
    expect(delivery.durationMs).toBeGreaterThan(0);
  });

  it('PaymentRetryJobError carries the correct code', () => {
    const err = new PaymentRetryJobError('WEBHOOK_FAILED', 'all down');
    expect(err.code).toBe('WEBHOOK_FAILED');
    expect(err.name).toBe('PaymentRetryJobError');
    expect(err instanceof PaymentRetryJobError).toBe(true);
  });
});
