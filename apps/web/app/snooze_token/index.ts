/**
 * Web client for snooze links.
 *
 * Email and SMS links carry the token in the URL fragment
 * (`/snooze#token=...`), which browsers never send to servers or in Referer
 * headers. This module reads it, removes it from the address bar, previews
 * what the token will do, and redeems it with an explicit intent that the
 * server checks against the signed claims (backend/src/routes/snooze_token.ts).
 */

export const SNOOZE_TOKEN_HEADER = 'x-snooze-token';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 4096;

export type SnoozeClientErrorCode =
  | 'SNOOZE_TOKEN_MISSING'
  | 'SNOOZE_TOKEN_INVALID'
  | 'SNOOZE_TOKEN_FORBIDDEN'
  | 'SNOOZE_INTENT_INVALID'
  | 'SNOOZE_INTENT_MISMATCH'
  | 'SNOOZE_IN_PROGRESS'
  | 'SNOOZE_UNAVAILABLE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'INTERNAL_ERROR'
  | 'NETWORK_ERROR'
  | 'UNEXPECTED_RESPONSE';

export const SNOOZE_ERROR_MESSAGES: Readonly<Record<SnoozeClientErrorCode, string>> = {
  SNOOZE_TOKEN_MISSING: 'This snooze link is incomplete. Open it again from your message.',
  SNOOZE_TOKEN_INVALID: 'This snooze link is not valid.',
  SNOOZE_TOKEN_FORBIDDEN: 'This snooze link has expired or cannot be used here.',
  SNOOZE_INTENT_INVALID: 'The snooze request was not understood.',
  SNOOZE_INTENT_MISMATCH: 'This snooze link was issued for something else.',
  SNOOZE_IN_PROGRESS: 'This snooze is already being applied. Refresh in a moment.',
  SNOOZE_UNAVAILABLE: 'Snoozing is temporarily unavailable. Try again later.',
  RATE_LIMIT_EXCEEDED: 'Too many attempts. Please wait before trying again.',
  INTERNAL_ERROR: 'Something went wrong on our side. Try again later.',
  NETWORK_ERROR: 'We could not reach SubTrackr. Check your connection and try again.',
  UNEXPECTED_RESPONSE: 'Something went wrong. Try again later.',
};

/** Read the token from `#token=` (preferred) or, for older links, `?token=`. */
export function readSnoozeTokenFromUrl(url: string | URL): string | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  const fromHash = new URLSearchParams(parsed.hash.replace(/^#/, '')).get('token');
  const token = fromHash ?? parsed.searchParams.get('token');
  if (!token || token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) return null;
  return token;
}

/** The same URL without the token, for `history.replaceState`. */
export function stripSnoozeTokenFromUrl(url: string | URL): string {
  const parsed = new URL(url.toString());
  parsed.searchParams.delete('token');
  const hash = new URLSearchParams(parsed.hash.replace(/^#/, ''));
  hash.delete('token');
  const rest = hash.toString();
  parsed.hash = rest ? `#${rest}` : '';
  return parsed.toString();
}

export interface SnoozePreview {
  scope: string;
  /** Unix seconds. */
  expiresAt: number;
  reason?: string;
  redeemed: boolean;
  snoozedUntil?: number;
}

export interface SnoozeRedemption {
  scope: string;
  /** Unix seconds. */
  snoozedUntil: number;
  replayed: boolean;
}

export type SnoozeResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: SnoozeClientErrorCode;
      message: string;
      status?: number;
      /** Seconds, from the Retry-After header on 429. */
      retryAfterSeconds?: number;
    };

type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string; credentials: 'include' }
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface SnoozeClientOptions {
  /** API origin plus prefix, e.g. `https://api.subtrackr.app/snooze-tokens`. */
  baseUrl: string;
  fetch?: FetchLike;
  onEvent?: (event: { type: 'preview' | 'redeem'; ok: boolean; code?: string; status?: number }) => void;
}

function failure<T>(
  code: SnoozeClientErrorCode,
  extra: { status?: number; retryAfterSeconds?: number } = {}
): SnoozeResult<T> {
  return { ok: false, code, message: SNOOZE_ERROR_MESSAGES[code], ...extra };
}

function isKnownCode(code: unknown): code is SnoozeClientErrorCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(SNOOZE_ERROR_MESSAGES, code);
}

export function createSnoozeTokenClient(options: SnoozeClientOptions) {
  const resolvedFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (!resolvedFetch) {
    throw new Error('createSnoozeTokenClient: no fetch implementation available');
  }
  const doFetch: FetchLike = resolvedFetch;
  const base = options.baseUrl.replace(/\/+$/, '');

  async function call<T>(
    type: 'preview' | 'redeem',
    token: string,
    body: Record<string, unknown>,
    isValid: (data: unknown) => data is T
  ): Promise<SnoozeResult<T>> {
    if (!token || token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) {
      const result = failure<T>('SNOOZE_TOKEN_INVALID');
      options.onEvent?.({ type, ok: false, code: 'SNOOZE_TOKEN_INVALID' });
      return result;
    }
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await doFetch(`${base}/${type}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SNOOZE_TOKEN_HEADER]: token },
        body: JSON.stringify(body),
        credentials: 'include',
      });
    } catch {
      options.onEvent?.({ type, ok: false, code: 'NETWORK_ERROR' });
      return failure<T>('NETWORK_ERROR');
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    const status = response.status;

    if (status >= 200 && status < 300) {
      const data = (payload as { data?: unknown } | undefined)?.data;
      if (isValid(data)) {
        options.onEvent?.({ type, ok: true, status });
        return { ok: true, data };
      }
      options.onEvent?.({ type, ok: false, code: 'UNEXPECTED_RESPONSE', status });
      return failure<T>('UNEXPECTED_RESPONSE', { status });
    }

    const serverCode = (payload as { error?: { code?: unknown } } | undefined)?.error?.code;
    const code: SnoozeClientErrorCode = isKnownCode(serverCode)
      ? serverCode
      : status === 429
        ? 'RATE_LIMIT_EXCEEDED'
        : 'UNEXPECTED_RESPONSE';
    const retryAfter = Number(response.headers.get('retry-after'));
    const extra =
      status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
        ? { status, retryAfterSeconds: Math.ceil(retryAfter) }
        : { status };
    options.onEvent?.({ type, ok: false, code, status });
    return failure<T>(code, extra);
  }

  const isPreview = (data: unknown): data is SnoozePreview =>
    data !== null &&
    typeof data === 'object' &&
    typeof (data as SnoozePreview).scope === 'string' &&
    Number.isSafeInteger((data as SnoozePreview).expiresAt) &&
    typeof (data as SnoozePreview).redeemed === 'boolean';

  const isRedemption = (data: unknown): data is SnoozeRedemption =>
    data !== null &&
    typeof data === 'object' &&
    typeof (data as SnoozeRedemption).scope === 'string' &&
    Number.isSafeInteger((data as SnoozeRedemption).snoozedUntil) &&
    typeof (data as SnoozeRedemption).replayed === 'boolean';

  return {
    preview(token: string): Promise<SnoozeResult<SnoozePreview>> {
      return call('preview', token, {}, isPreview);
    },
    /**
     * Redeem with the intent the user confirmed. Pass the scope from the
     * preview; `snoozeUntil` (unix seconds) may shorten the snooze, never extend it.
     */
    redeem(
      token: string,
      intent: { scope: string; snoozeUntil?: number }
    ): Promise<SnoozeResult<SnoozeRedemption>> {
      return call(
        'redeem',
        token,
        {
          scope: intent.scope,
          ...(intent.snoozeUntil === undefined ? {} : { snoozeUntil: intent.snoozeUntil }),
        },
        isRedemption
      );
    },
  };
}

export type SnoozeTokenClient = ReturnType<typeof createSnoozeTokenClient>;
