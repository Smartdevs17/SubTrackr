/** Express middleware exposing credit notes behind a feature flag (issue #2410). */
import type { NextFunction, Request, Response } from 'express';
import { categorizeCreditNote, isCreditNoteEnabled, type CreditNoteFeatureFlags } from '../../../packages/categorization/credit_note/index.js';

export interface CreditNoteOptions {
  readonly flags: CreditNoteFeatureFlags | (() => CreditNoteFeatureFlags);
  log?(message: string, fields?: Record<string, unknown>): void;
}

export interface CreditNoteRequest extends Request {
  creditNote?: { readonly category: ReturnType<typeof categorizeCreditNote> };
}

export function creditNoteMiddleware(options: CreditNoteOptions) {
  return (req: CreditNoteRequest, res: Response, next: NextFunction): void => {
    const flags = typeof options.flags === 'function' ? options.flags() : options.flags;
    if (!isCreditNoteEnabled(flags)) {
      options.log?.('credit_note.disabled', { path: req.path });
      res.status(404).json({ error: 'credit_notes_disabled' });
      return;
    }
    const body = (req.body ?? {}) as { amount?: number; reason?: string; reference?: string };
    if (typeof body.amount === 'number') {
      req.creditNote = {
        category: categorizeCreditNote({
          amount: body.amount,
          reason: body.reason,
          reference: body.reference,
        }),
      };
    }
    options.log?.('credit_note.enabled', { path: req.path, category: req.creditNote?.category });
    next();
  };
}
