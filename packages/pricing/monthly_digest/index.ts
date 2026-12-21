/**
 * Monthly digest with partial-failure semantics (issue #2404).
 * One recipient's failure never aborts the rest of the rollout.
 */

export interface DigestRecipient {
  readonly id: string;
  readonly email: string;
  readonly subscriptions: readonly { readonly name: string; readonly amount: number }[];
}

export interface DigestResult {
  readonly recipientId: string;
  readonly status: 'sent' | 'failed';
  readonly error?: string;
}

export interface DigestSender {
  send(recipient: DigestRecipient, subject: string, body: string): Promise<void>;
}

export interface DigestObserver {
  log?(message: string, fields?: Record<string, unknown>): void;
  metric?(name: string, value: number): void;
}

export function renderDigest(recipient: DigestRecipient, period: string): string {
  const lines = recipient.subscriptions.map(
    (s) => `- ${s.name}: ${s.amount.toFixed(2)}`
  );
  return [`Monthly digest — ${period}`, '', ...lines].join('\n');
}

export async function sendMonthlyDigest(
  recipients: readonly DigestRecipient[],
  sender: DigestSender,
  period: string,
  observer: DigestObserver = {}
): Promise<DigestResult[]> {
  const results: DigestResult[] = [];
  for (const recipient of recipients) {
    try {
      await sender.send(recipient, `Monthly digest — ${period}`, renderDigest(recipient, period));
      results.push({ recipientId: recipient.id, status: 'sent' });
      observer.metric?.('monthly_digest.sent', 1);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ recipientId: recipient.id, status: 'failed', error });
      observer.log?.('monthly_digest.recipient_failed', { recipientId: recipient.id, error });
      observer.metric?.('monthly_digest.failed', 1);
    }
  }
  return results;
}

export function summarize(results: readonly DigestResult[]) {
  return {
    total: results.length,
    sent: results.filter((r) => r.status === 'sent').length,
    failed: results.filter((r) => r.status === 'failed').length,
  };
}
