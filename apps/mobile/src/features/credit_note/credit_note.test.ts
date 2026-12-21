import {
  canApplyCreditNote,
  canTransitionCreditNote,
  CREDIT_NOTE_TRANSITIONS,
} from './index';

describe('credit note lifecycle', () => {
  it('permits the documented draft, issue, apply, void, and expiry transitions', () => {
    expect(canTransitionCreditNote('DRAFT', 'ISSUED')).toBe(true);
    expect(canTransitionCreditNote('ISSUED', 'PARTIALLY_APPLIED')).toBe(true);
    expect(canTransitionCreditNote('PARTIALLY_APPLIED', 'APPLIED')).toBe(true);
    expect(canTransitionCreditNote('ISSUED', 'VOID')).toBe(true);
    expect(canTransitionCreditNote('DRAFT', 'EXPIRED')).toBe(true);
  });

  it('rejects self transitions, unknown states, and transitions from terminal states', () => {
    expect(canTransitionCreditNote('DRAFT', 'DRAFT')).toBe(false);
    expect(canTransitionCreditNote('APPLIED', 'VOID')).toBe(false);
    expect(canTransitionCreditNote('VOID', 'ISSUED')).toBe(false);
    expect(canTransitionCreditNote('UNKNOWN', 'ISSUED')).toBe(false);
    expect(CREDIT_NOTE_TRANSITIONS.EXPIRED).toEqual([]);
  });

  it('allows application only for issued and partially applied notes', () => {
    expect(canApplyCreditNote('ISSUED')).toBe(true);
    expect(canApplyCreditNote('PARTIALLY_APPLIED')).toBe(true);
    expect(canApplyCreditNote('DRAFT')).toBe(false);
    expect(canApplyCreditNote('APPLIED')).toBe(false);
    expect(canApplyCreditNote('EXPIRED')).toBe(false);
  });
});
