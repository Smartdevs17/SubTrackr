import { describe, expect, it } from 'vitest';
import { sendMonthlyDigest, summarize, type DigestRecipient, type DigestSender } from './index';

const recipients: DigestRecipient[] = [
  { id: '1', email: 'a@example.com', subscriptions: [{ name: 'Pro', amount: 10 }] },
  { id: '2', email: 'b@example.com', subscriptions: [{ name: 'Team', amount: 20 }] },
];

describe('monthly digest', () => {
  it('continues after a recipient fails', async () => {
    const sent: string[] = [];
    const sender: DigestSender = {
      async send(recipient) {
        if (recipient.id === '1') throw new Error('mail down');
        sent.push(recipient.id);
      },
    };
    const results = await sendMonthlyDigest(recipients, sender, '2026-01');
    expect(sent).toEqual(['2']);
    expect(summarize(results)).toEqual({ total: 2, sent: 1, failed: 1 });
    expect(results[0]?.error).toBe('mail down');
  });
});
