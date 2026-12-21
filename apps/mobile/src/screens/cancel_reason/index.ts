/**
 * Cancel reason schema-aware encoding (issue #2464).
 *
 * The schema is the single source of truth for reason codes. Encoding emits
 * compact, versioned tokens driven by the schema so transport payloads stay
 * small and forward-compatible. Decoding validates against the same schema and
 * never guesses unknown codes.
 */

export const CANCEL_REASON_SCHEMA_VERSION = 1 as const;

export const CANCEL_REASON_CODES = [
  'too_expensive',
  'not_using',
  'missing_features',
  'found_alternative',
  'poor_experience',
  'technical_issues',
  'payment_expired',
  'other',
] as const;

export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

/** Compact wire tokens. Schema-aware: derived from, not independent of, codes. */
export const CANCEL_REASON_TOKEN_BY_CODE: Record<CancelReasonCode, string> = {
  too_expensive: 'te',
  not_using: 'nu',
  missing_features: 'mf',
  found_alternative: 'fa',
  poor_experience: 'pe',
  technical_issues: 'ti',
  payment_expired: 'px',
  other: 'ot',
};

const CODE_BY_TOKEN: Record<string, CancelReasonCode> = Object.fromEntries(
  (Object.entries(CANCEL_REASON_TOKEN_BY_CODE) as [CancelReasonCode, string][]).map(
    ([code, token]) => [token, code],
  ),
) as Record<string, CancelReasonCode>;

export interface CancelReasonPayload {
  reason: CancelReasonCode;
  planId?: string;
  comment?: string;
  rating?: number; // 1-5
}

export interface CancelReasonLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface CancelReasonMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface CancelReasonCodecOptions {
  logger?: CancelReasonLogger;
  metrics?: CancelReasonMetrics;
}

export class CancelReasonCodecError extends Error {
  readonly code: 'INVALID_REASON' | 'INVALID_PAYLOAD' | 'INVALID_ENCODING';

  constructor(code: CancelReasonCodecError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'CancelReasonCodecError';
  }
}

function isCancelReasonCode(value: unknown): value is CancelReasonCode {
  return typeof value === 'string' && (CANCEL_REASON_CODES as readonly string[]).includes(value);
}

function assertPlanId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'planId must be a non-empty string');
  }
  if (!/^[a-zA-Z0-9_.:-]{1,64}$/.test(value)) {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'planId contains unsupported characters');
  }
  return value;
}

function assertComment(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'comment must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 280) {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'comment must be 280 characters or fewer');
  }
  return trimmed;
}

function assertRating(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'rating must be an integer between 1 and 5');
  }
  return value;
}

export function validateCancelReasonPayload(input: unknown): CancelReasonPayload {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new CancelReasonCodecError('INVALID_PAYLOAD', 'payload must be an object');
  }
  const record = input as Record<string, unknown>;
  if (!isCancelReasonCode(record.reason)) {
    throw new CancelReasonCodecError(
      'INVALID_REASON',
      `reason must be one of: ${CANCEL_REASON_CODES.join(', ')}`,
    );
  }
  const planId = assertPlanId(record.planId);
  const comment = assertComment(record.comment);
  const rating = assertRating(record.rating);
  return {
    reason: record.reason,
    ...(planId === undefined ? {} : { planId }),
    ...(comment === undefined ? {} : { comment }),
    ...(rating === undefined ? {} : { rating }),
  };
}

function encodeComment(comment: string): string {
  // base64url without padding; schema-aware field tag keeps it unambiguous.
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(comment, 'utf8').toString('base64url');
  }
  const bytes = encodeURIComponent(comment).replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  const b64 = btoa(bytes);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeComment(token: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(token, 'base64url').toString('utf8');
  }
  const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '==='.slice((b64.length + 3) % 4);
  const bytes = atob(padded);
  const pct = Array.from(bytes)
    .map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .join('');
  return decodeURIComponent(pct);
}

/**
 * Encode a cancel reason payload into a compact, schema-versioned string.
 * Format: `v1:<token>[;p=<planId>][;r=<rating>][;c=<comment>]`
 */
export function encodeCancelReason(
  input: unknown,
  options: CancelReasonCodecOptions = {},
): string {
  try {
    const payload = validateCancelReasonPayload(input);
    const parts = [`v${CANCEL_REASON_SCHEMA_VERSION}:${CANCEL_REASON_TOKEN_BY_CODE[payload.reason]}`];
    if (payload.planId) parts.push(`p=${payload.planId}`);
    if (payload.rating !== undefined) parts.push(`r=${payload.rating}`);
    if (payload.comment) parts.push(`c=${encodeComment(payload.comment)}`);
    const encoded = parts.join(';');
    options.metrics?.increment('cancel_reason.encode_total', 1, { reason: payload.reason });
    options.logger?.info('cancel_reason.encoded', {
      reason: payload.reason,
      version: CANCEL_REASON_SCHEMA_VERSION,
      hasComment: Boolean(payload.comment),
    });
    return encoded;
  } catch (error) {
    options.metrics?.increment('cancel_reason.encode_error_total', 1);
    options.logger?.warn('cancel_reason.encode_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** Decode a schema-versioned cancel reason string. */
export function decodeCancelReason(
  encoded: string,
  options: CancelReasonCodecOptions = {},
): CancelReasonPayload {
  try {
    if (typeof encoded !== 'string' || encoded.trim().length === 0) {
      throw new CancelReasonCodecError('INVALID_ENCODING', 'encoded reason must be a non-empty string');
    }
    const [head, ...rest] = encoded.split(';');
    const match = /^v(\d+):([a-z]{2})$/.exec(head ?? '');
    if (!match) {
      throw new CancelReasonCodecError('INVALID_ENCODING', 'encoded reason has an invalid header');
    }
    const version = Number(match[1]);
    if (version !== CANCEL_REASON_SCHEMA_VERSION) {
      throw new CancelReasonCodecError(
        'INVALID_ENCODING',
        `unsupported cancel reason schema version: ${version}`,
      );
    }
    const reason = CODE_BY_TOKEN[match[2]];
    if (!reason) {
      throw new CancelReasonCodecError('INVALID_ENCODING', `unknown cancel reason token: ${match[2]}`);
    }

    const fields: Record<string, string> = {};
    for (const part of rest) {
      const idx = part.indexOf('=');
      if (idx <= 0) {
        throw new CancelReasonCodecError('INVALID_ENCODING', `invalid encoded field: ${part}`);
      }
      const key = part.slice(0, idx);
      const value = part.slice(idx + 1);
      if (key in fields) {
        throw new CancelReasonCodecError('INVALID_ENCODING', `duplicate encoded field: ${key}`);
      }
      fields[key] = value;
    }

    const payload = validateCancelReasonPayload({
      reason,
      ...(fields.p ? { planId: fields.p } : {}),
      ...(fields.r ? { rating: Number(fields.r) } : {}),
      ...(fields.c ? { comment: decodeComment(fields.c) } : {}),
    });

    options.metrics?.increment('cancel_reason.decode_total', 1, { reason: payload.reason });
    options.logger?.info('cancel_reason.decoded', {
      reason: payload.reason,
      version,
      hasComment: Boolean(payload.comment),
    });
    return payload;
  } catch (error) {
    options.metrics?.increment('cancel_reason.decode_error_total', 1);
    options.logger?.warn('cancel_reason.decode_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// -----------------------------------------------------------------------------
// Mobile screen state (pure, no React Native imports)
// -----------------------------------------------------------------------------

export type CancelReasonScreenStatus = 'idle' | 'submitting' | 'success' | 'error';

export interface CancelReasonScreenState {
  status: CancelReasonScreenStatus;
  payload: CancelReasonPayload | null;
  encoded: string | null;
  error: string | null;
}

export type CancelReasonScreenAction =
  | { type: 'select'; payload: CancelReasonPayload }
  | { type: 'submit' }
  | { type: 'success'; encoded: string }
  | { type: 'failure'; error: string }
  | { type: 'clear' };

export function createInitialCancelReasonScreenState(): CancelReasonScreenState {
  return { status: 'idle', payload: null, encoded: null, error: null };
}

export function reduceCancelReasonScreenState(
  state: CancelReasonScreenState,
  action: CancelReasonScreenAction,
): CancelReasonScreenState {
  switch (action.type) {
    case 'select':
      return { status: 'idle', payload: action.payload, encoded: null, error: null };
    case 'submit':
      if (!state.payload) return { ...state, status: 'error', error: 'Select a reason before submitting.' };
      return { ...state, status: 'submitting', error: null };
    case 'success':
      return { ...state, status: 'success', encoded: action.encoded, error: null };
    case 'failure':
      return { ...state, status: 'error', error: action.error };
    case 'clear':
      return createInitialCancelReasonScreenState();
    default:
      return state;
  }
}

/** Format a reason code for display (schema-driven label fallback). */
export function formatCancelReasonLabel(reason: CancelReasonCode): string {
  return reason.replace(/_/g, ' ');
}
