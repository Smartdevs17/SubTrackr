/** Credit note categorization (issue #2410). */
export type CreditNoteCategory = 'refund' | 'adjustment' | 'writeoff' | 'other';

export interface CreditNoteInput {
  readonly amount: number;
  readonly reason?: string;
  readonly reference?: string;
}

export function categorizeCreditNote(note: CreditNoteInput): CreditNoteCategory {
  const reason = (note.reason ?? '').toLowerCase();
  if (reason.includes('refund')) return 'refund';
  if (reason.includes('adjust') || reason.includes('correction')) return 'adjustment';
  if (reason.includes('write') || note.amount < 0) return 'writeoff';
  return 'other';
}

export interface CreditNoteFeatureFlags {
  readonly creditNote: boolean;
}

export function isCreditNoteEnabled(flags: CreditNoteFeatureFlags): boolean {
  return flags.creditNote === true;
}
