/**
 * Cancel reason web adapter (issue #2464).
 *
 * Web-facing controller that uses the schema-aware cancel reason codec.
 * It maps codec errors to form field errors and emits observability hooks,
 * keeping the transport encoding compact and consistent with mobile.
 */

import {
  CANCEL_REASON_CODES,
  CANCEL_REASON_SCHEMA_VERSION,
  decodeCancelReason,
  encodeCancelReason,
  validateCancelReasonPayload,
  type CancelReasonCodecOptions,
  type CancelReasonCode,
  type CancelReasonPayload,
  CancelReasonCodecError,
} from '../../mobile/src/screens/cancel_reason';

export {
  CANCEL_REASON_CODES,
  CANCEL_REASON_SCHEMA_VERSION,
  decodeCancelReason,
  encodeCancelReason,
  validateCancelReasonPayload,
  CancelReasonCodecError,
};
export type { CancelReasonCodecOptions, CancelReasonCode, CancelReasonPayload };

export interface CancelReasonFormValues {
  reason: string;
  planId?: string;
  comment?: string;
  rating?: number;
}

export interface CancelReasonFormSuccess<T> {
  ok: true;
  data: T;
}

export interface CancelReasonFormFailure {
  ok: false;
  fieldErrors: Record<string, string>;
  code: string;
}

export type CancelReasonFormResult<T> = CancelReasonFormSuccess<T> | CancelReasonFormFailure;

function fieldForCode(code: CancelReasonCodecError['code']): string {
  switch (code) {
    case 'INVALID_REASON':
      return 'reason';
    case 'INVALID_ENCODING':
      return 'encoded';
    case 'INVALID_PAYLOAD':
    default:
      return 'form';
  }
}

function toFieldError(error: unknown): CancelReasonFormFailure {
  if (error instanceof CancelReasonCodecError) {
    const field = fieldForCode(error.code);
    // Refine common payload messages to specific fields.
    const message = error.message;
    const fieldErrors: Record<string, string> = { [field]: message };
    if (error.code === 'INVALID_PAYLOAD') {
      if (/planId/.test(message)) fieldErrors.planId = message;
      if (/comment/.test(message)) fieldErrors.comment = message;
      if (/rating/.test(message)) fieldErrors.rating = message;
    }
    return { ok: false, fieldErrors, code: error.code };
  }
  return {
    ok: false,
    fieldErrors: { form: error instanceof Error ? error.message : String(error) },
    code: 'INTERNAL_ERROR',
  };
}

function normalizeFormValues(values: CancelReasonFormValues): CancelReasonPayload {
  return validateCancelReasonPayload({
    reason: values.reason,
    ...(values.planId ? { planId: values.planId } : {}),
    ...(values.comment ? { comment: values.comment } : {}),
    ...(values.rating !== undefined ? { rating: values.rating } : {}),
  });
}

/**
 * Create a web controller for the cancel reason form.
 * All operations return discriminated results so callers never need to catch.
 */
export function createCancelReasonController(options: CancelReasonCodecOptions = {}) {
  return {
    /** Validate and schema-encode a cancel reason form submission. */
    submit(values: CancelReasonFormValues): CancelReasonFormResult<{ encoded: string; payload: CancelReasonPayload }> {
      try {
        const payload = normalizeFormValues(values);
        const encoded = encodeCancelReason(payload, options);
        return { ok: true, data: { encoded, payload } };
      } catch (error) {
        return toFieldError(error);
      }
    },

    /** Decode an encoded cancel reason (e.g. from query/storage). */
    read(encoded: string): CancelReasonFormResult<CancelReasonPayload> {
      try {
        return { ok: true, data: decodeCancelReason(encoded, options) };
      } catch (error) {
        return toFieldError(error);
      }
    },

    options(): readonly CancelReasonCode[] {
      return CANCEL_REASON_CODES;
    },
  };
}
