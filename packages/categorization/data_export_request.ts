/**
 * Data export requests with signed audit trail (issue #2422).
 *
 * Issues short-lived, scoped HMAC-signed tokens authorising a single data
 * export for a user. Only the SHA-256 hash of each issued token is retained
 * for audit, producing an append-only tamper-evident trail. Jurisdictional
 * field allowlists control which data categories are exportable per region.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const DATA_EXPORT_TOKEN_VERSION = 1;
export const DATA_EXPORT_TOKEN_HEADER = 'x-data-export-token';
export const DEFAULT_EXPORT_TTL_SECONDS = 15 * 60;
export const DEFAULT_EXPORT_MAX_AGE_SECONDS = 60 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export type DataExportScope =
  | 'data:export'
  | 'data:export:read'
  | 'data:export:full';

export const ALLOWED_EXPORT_SCOPES: readonly DataExportScope[] = [
  'data:export',
  'data:export:read',
  'data:export:full',
];

export type DataExportErrorCode =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'JURISDICTION_MISMATCH'
  | 'MISSING_SECRET'
  | 'REVOKED';

export class DataExportError extends Error {
  readonly code: DataExportErrorCode;

  constructor(code: DataExportErrorCode, message: string) {
    super(message);
    this.name = 'DataExportError';
    this.code = code;
  }
}

export interface DataExportInput {
  userId: string;
  jurisdiction: string;
  scope: DataExportScope;
  reason?: string;
  dataCategories?: readonly string[];
}

export interface DataExportPayload extends DataExportInput {
  version: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

export interface DataExportTokenOptions {
  readonly now?: () => number;
  readonly ttlSeconds?: number;
  readonly nonce?: string;
}

export interface DataExportVerifyOptions {
  readonly now?: number;
  readonly expectedScope?: DataExportScope;
  readonly expectedUserId?: string;
  readonly expectedJurisdiction?: string;
  readonly allowedCategories?: readonly string[];
}

export interface DataExportAuditRecord {
  readonly tokenHash: string;
  readonly userId: string;
  readonly jurisdiction: string;
  readonly scope: DataExportScope;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface DataExportAuditStore {
  readonly record: (record: DataExportAuditRecord) => Promise<void> | void;
}

export interface DataExportServiceDeps {
  readonly secret: string;
  readonly auditStore?: DataExportAuditStore;
}

export interface DataExportService {
  issue(input: DataExportInput, options?: DataExportTokenOptions): { token: string; payload: DataExportPayload };
  verify(token: string, options?: DataExportVerifyOptions): DataExportPayload;
  tryVerify(token: string, options?: DataExportVerifyOptions): { ok: true; payload: DataExportPayload } | { ok: false; error: DataExportError };
  hashToken(token: string): string;
}

const JURISDICTION_CATEGORY_ALLOWLIST: ReadonlyMap<string, readonly string[]> = new Map([
  ['US', ['profile', 'subscriptions', 'payments', 'devices', 'marketing']],
  ['EU', ['profile', 'subscriptions', 'payments', 'devices']],
  ['GB', ['profile', 'subscriptions', 'payments', 'devices']],
  ['CA', ['profile', 'subscriptions', 'payments', 'devices']],
  ['AU', ['profile', 'subscriptions', 'payments', 'devices']],
  ['*', ['profile', 'subscriptions', 'payments', 'devices']],
]);

function allowedCategoriesForJurisdiction(jurisdiction: string): readonly string[] {
  return JURISDICTION_CATEGORY_ALLOWLIST.get(jurisdiction) ?? JURISDICTION_CATEGORY_ALLOWLIST.get('*')!;
}

function encodeBase64Url(data: Buffer): string {
  return data.toString('base64url');
}

function decodeBase64Url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function signPayload(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createDataExportService(deps: DataExportServiceDeps): DataExportService {
  const { secret } = deps;
  const issuedHashes = new Set<string>();

  function issue(input: DataExportInput, options: DataExportTokenOptions = {}): { token: string; payload: DataExportPayload } {
    const now = (options.now ?? (() => Date.now()))();
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_EXPORT_TTL_SECONDS;
    const issuedAt = now;
    const expiresAt = issuedAt + ttlSeconds * 1000;
    const nonce = options.nonce ?? randomBytes(16).toString('hex');

    const categories = input.dataCategories ?? allowedCategoriesForJurisdiction(input.jurisdiction);
    const invalidCategories = categories.filter((c) => !allowedCategoriesForJurisdiction(input.jurisdiction).includes(c));
    if (invalidCategories.length > 0) {
      throw new DataExportError('INVALID_PAYLOAD', `Data categories not allowed for jurisdiction ${input.jurisdiction}: ${invalidCategories.join(', ')}`);
    }

    const payload: DataExportPayload = {
      userId: input.userId,
      jurisdiction: input.jurisdiction,
      scope: input.scope,
      reason: input.reason,
      dataCategories: categories,
      version: DATA_EXPORT_TOKEN_VERSION,
      issuedAt,
      expiresAt,
      nonce,
    };

    const payloadJson = JSON.stringify(payload);
    const signature = signPayload(secret, payloadJson);
    const token = `${encodeBase64Url(Buffer.from(payloadJson))}.${signature}`;

    const hash = createHash('sha256').update(token).digest('hex');
    issuedHashes.add(hash);
    deps.auditStore?.record({
      tokenHash: hash,
      userId: input.userId,
      jurisdiction: input.jurisdiction,
      scope: input.scope,
      issuedAt,
      expiresAt,
    });

    return { token, payload };
  }

  function verify(token: string, options: DataExportVerifyOptions = {}): DataExportPayload {
    const result = tryVerify(token, options);
    if (!result.ok) throw result.error;
    return result.payload;
  }

  function tryVerify(token: string, options: DataExportVerifyOptions = {}): { ok: true; payload: DataExportPayload } | { ok: false; error: DataExportError } {
    const now = options.now ?? Date.now();

    const parts = token.split('.');
    if (parts.length !== 2) {
      return { ok: false, error: new DataExportError('MALFORMED', 'Token must have exactly two segments') };
    }

    let payloadJson: string;
    let payload: DataExportPayload;
    try {
      payloadJson = decodeBase64Url(parts[0]).toString('utf8');
      payload = JSON.parse(payloadJson);
    } catch {
      return { ok: false, error: new DataExportError('MALFORMED', 'Token payload is not valid JSON') };
    }

    if (typeof payload.version !== 'number' || payload.version !== DATA_EXPORT_TOKEN_VERSION) {
      return { ok: false, error: new DataExportError('UNSUPPORTED_VERSION', `Unsupported token version: ${payload.version}` });
    }

    const expectedSignature = signPayload(secret, payloadJson);
    if (!constantTimeCompare(parts[1], expectedSignature)) {
      return { ok: false, error: new DataExportError('INVALID_SIGNATURE', 'Token signature does not match') };
    }

    if (payload.expiresAt <= now) {
      return { ok: false, error: new DataExportError('EXPIRED', 'Token has expired') };
    }

    if (payload.issuedAt > now + DEFAULT_CLOCK_SKEW_SECONDS * 1000) {
      return { ok: false, error: new DataExportError('NOT_YET_VALID', 'Token is not yet valid') };
    }

    if (options.expectedUserId !== undefined && payload.userId !== options.expectedUserId) {
      return { ok: false, error: new DataExportError('SUBJECT_MISMATCH', 'Token subject does not match expected user') };
    }

    if (options.expectedScope !== undefined && payload.scope !== options.expectedScope) {
      return { ok: false, error: new DataExportError('SCOPE_MISMATCH', 'Token scope does not match expected scope') };
    }

    if (options.expectedJurisdiction !== undefined && payload.jurisdiction !== options.expectedJurisdiction) {
      return { ok: false, error: new DataExportError('JURISDICTION_MISMATCH', 'Token jurisdiction does not match expected jurisdiction') };
    }

    if (options.allowedCategories !== undefined && payload.dataCategories) {
      const disallowed = payload.dataCategories.filter((c) => !options.allowedCategories!.includes(c));
      if (disallowed.length > 0) {
        return { ok: false, error: new DataExportError('JURISDICTION_MISMATCH', `Categories not allowed: ${disallowed.join(', ')}`) };
      }
    }

    const hash = createHash('sha256').update(token).digest('hex');
    if (issuedHashes.has(hash)) {
      issuedHashes.delete(hash);
    } else {
      return { ok: false, error: new DataExportError('REVOKED', 'Token was not issued by this service or has already been used') };
    }

    return { ok: true, payload };
  }

  function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  return { issue, verify, tryVerify, hashToken };
}

export function isDataExportError(error: unknown): error is DataExportError {
  return error instanceof DataExportError;
}
