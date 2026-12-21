import { describe, expect, it, vi } from 'vitest';
import { creditNoteMiddleware } from './credit_note';

function res() {
  const r: any = {};
  r.status = vi.fn(() => r);
  r.json = vi.fn(() => r);
  return r;
}

describe('credit note middleware', () => {
  it('returns 404 when the flag is off', () => {
    const response = res();
    const next = vi.fn();
    creditNoteMiddleware({ flags: { creditNote: false } })({ path: '/credit-notes', body: {} } as any, response, next);
    expect(response.status).toHaveBeenCalledWith(404);
    expect(next).not.toHaveBeenCalled();
  });

  it('annotates the request when enabled', () => {
    const response = res();
    const next = vi.fn();
    const req: any = { path: '/credit-notes', body: { amount: 10, reason: 'refund' } };
    creditNoteMiddleware({ flags: { creditNote: true } })(req, response, next);
    expect(next).toHaveBeenCalled();
    expect(req.creditNote.category).toBe('refund');
  });
});
