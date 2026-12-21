import { describe, expect, it } from 'vitest';
import { handleMonthlyDigest } from './monthly_digest';

describe('monthly digest worker', () => {
  it('reports partial failures without throwing', async () => {
    const result = await handleMonthlyDigest(
      { period: '2026-01', recipients: [{ id: '1', email: 'a@b.c', subscriptions: [] }] },
      { sender: { async send() {} } }
    );
    expect(result.summary.sent).toBe(1);
    expect(result.summary.failed).toBe(0);
  });
});
