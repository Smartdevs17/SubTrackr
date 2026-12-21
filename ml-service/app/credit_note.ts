/** Status transitions shared by credit note creation, application, and expiry. */
export const CREDIT_NOTE_TRANSITIONS = {
  DRAFT: ['ISSUED', 'VOID', 'EXPIRED'],
  ISSUED: ['PARTIALLY_APPLIED', 'APPLIED', 'VOID', 'EXPIRED'],
  PARTIALLY_APPLIED: ['APPLIED', 'VOID', 'EXPIRED'],
  APPLIED: [],
  VOID: [],
  EXPIRED: [],
} as const;

export type CreditNoteLifecycleStatus = keyof typeof CREDIT_NOTE_TRANSITIONS;

/** Returns whether a credit note may move directly from one status to another. */
export function canTransitionCreditNote(
  from: string,
  to: string
): boolean {
  if (!Object.prototype.hasOwnProperty.call(CREDIT_NOTE_TRANSITIONS, from)) return false;
  return (CREDIT_NOTE_TRANSITIONS as Record<string, readonly string[]>)[from].includes(to);
}

/** Credit notes can be applied only while issued or partially applied. */
export function canApplyCreditNote(status: string): boolean {
  return (
    canTransitionCreditNote(status, 'PARTIALLY_APPLIED') ||
    canTransitionCreditNote(status, 'APPLIED')
  );
}
