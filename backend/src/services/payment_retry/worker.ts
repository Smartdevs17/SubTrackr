export interface PaymentRetryJob {
  id: string;
  subscriptionId: string;
  invoiceId: string;
  idempotencyKey: string;
  attempt: number;
  reason: string;
  amountCents: number;
  currency: string;
}

export interface PaymentAttemptResult {
  ok: boolean;
  reason?: string;
  providerChargeId?: string;
}

export interface PaymentRetryLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
}

export type ChargeFn = (job: PaymentRetryJob) => Promise<PaymentAttemptResult>;
export type ScheduleFn = (job: PaymentRetryJob, delayMs: number) => Promise<void> | void;

export interface PaymentRetryWorkerDeps {
  charge: ChargeFn;
  schedule: ScheduleFn;
  logger?: PaymentRetryLogger;
  now?: () => Date;
  random?: () => number;
}

import { decideRetry, normalizeFailureReason } from './index';

export async function processPaymentRetryJob(
  job: PaymentRetryJob,
  deps: PaymentRetryWorkerDeps,
): Promise<{ status: 'succeeded' | 'scheduled' | 'terminal'; nextDelayMs?: number; reason?: string }> {
  const log = deps.logger ?? { info: () => undefined, warn: () => undefined };
  const result = await deps.charge(job);

  if (result.ok) {
    log.info('payment_retry.succeeded', {
      jobId: job.id,
      subscriptionId: job.subscriptionId,
      attempt: job.attempt,
      providerChargeId: result.providerChargeId,
    });
    return { status: 'succeeded' };
  }

  const reason = normalizeFailureReason(result.reason || job.reason);
  const decision = decideRetry({ attempt: job.attempt, reason, random: deps.random });

  const meta = {
    jobId: job.id,
    subscriptionId: job.subscriptionId,
    attempt: decision.attempt,
    reason: decision.reason,
    terminal: decision.terminal,
    nextDelayMs: decision.nextDelayMs,
  };

  if (decision.terminal || decision.nextDelayMs == null) {
    log.warn('payment_retry.terminal', meta);
    return { status: 'terminal', reason: decision.reason };
  }

  await deps.schedule({ ...job, attempt: job.attempt + 1, reason: decision.reason }, decision.nextDelayMs);
  log.info('payment_retry.scheduled', meta);
  return { status: 'scheduled', nextDelayMs: decision.nextDelayMs, reason: decision.reason };
}
