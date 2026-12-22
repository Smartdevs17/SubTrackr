import { describe, expect, it } from 'vitest';
import { categorizeCreditNote, isCreditNoteEnabled } from './index';

describe('credit note', () => {
  it('categorizes from reason', () => {
    expect(categorizeCreditNote({ amount: 10, reason: 'customer refund' })).toBe('refund');
    expect(categorizeCreditNote({ amount: -5 })).toBe('writeoff');
  });
  it('is off unless the flag is explicitly true', () => {
    expect(isCreditNoteEnabled({ creditNote: false })).toBe(false);
    expect(isCreditNoteEnabled({ creditNote: true })).toBe(true);
  });
});
