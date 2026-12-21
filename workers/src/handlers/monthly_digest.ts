/** Worker handler for the monthly digest (issue #2404). */
import { sendMonthlyDigest, summarize, type DigestRecipient, type DigestSender, type DigestResult } from '../../../packages/pricing/monthly_digest/index.js';

export interface MonthlyDigestJob {
  readonly period: string;
  readonly recipients: readonly DigestRecipient[];
}

export interface MonthlyDigestContext {
  readonly sender: DigestSender;
  log?(message: string, fields?: Record<string, unknown>): void;
  metric?(name: string, value: number): void;
}

export async function handleMonthlyDigest(
  job: MonthlyDigestJob,
  ctx: MonthlyDigestContext
): Promise<{ results: DigestResult[]; summary: ReturnType<typeof summarize> }> {
  ctx.log?.('monthly_digest.started', { period: job.period, recipients: job.recipients.length });
  const results = await sendMonthlyDigest(job.recipients, ctx.sender, job.period, {
    log: ctx.log,
    metric: ctx.metric,
  });
  const summary = summarize(results);
  ctx.log?.('monthly_digest.completed', { period: job.period, ...summary });
  // Partial failures are reported, not thrown: the job is considered handled.
  return { results, summary };
}
