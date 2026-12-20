/**
 * Short-lived scoped tokens for migration preview access.
 *
 * A preview token authorises a single actor to inspect a proposed categorisation
 * migration for a bounded window. Tokens are HMAC-signed capability strings;
 * only the SHA-256 hash is retained for audit.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const MIGRATION_PREVIEW_TOKEN_VERSION = 1;
export const MIGRATION_PREVIEW_HEADER = 'x-migration-preview-token';
export const DEFAULT_PREVIEW_TTL_SECONDS = 15 * 60;
export const DEFAULT_PREVIEW_MAX_AGE_SECONDS = 60 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export type MigrationPreviewScope =
  | 'migration:preview'
  | 'migration:preview:read'
  | 'migration:preview:apply';

export const ALLOWED_PREVIEW_SCOPES: readonly MigrationPreviewScope[] = [
  'migration:preview',
  'migration:preview:read',
  'migration:preview:apply',
];

export type MigrationPreviewErrorCode =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'MIGRATION_MISMATCH'
  | 'MISSING_SECRET'
  | 'REVOKED';

export class MigrationPreviewError extends Error {
  readonly code: MigrationPreviewErrorCode;

  constructor(code: MigrationPreviewErrorCode, message: string) {
    super(message);
    this.name = 'MigrationPreviewError';
    this.code = code;
  }
}

export interface MigrationPreviewInput {
  userId: string;
  migrationId: string;
  scope: MigrationPreviewScope;
  reason?: string;
}

export interface MigrationPreviewPayload extends MigrationPreviewInput {
  version: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

export interface CreateMigrationPreviewOptions {
  now?: () => number;
  ttlSeconds?: number;
  nonce?: string;
}

export interface VerifyMigrationPreviewOptions {
  now?: number | (() => number);
  maxAgeSeconds?: number;
  clockSkewSeconds?: number;
  expectedScope?: MigrationPreviewScope | MigrationPreviewScope[];
  expectedUserId?: string;
  expectedMigrationId?: string;
  revokedNonces?: ReadonlySet<string>;
}

export type MigrationPreviewVerification =
  | { ok: true; payload: MigrationPreviewPayload }
  | { ok: false; error: MigrationPreviewError };

export interface MigrationPreviewEvent {
  type: 'issued' | 'verified' | 'rejected';
  at: string;
  migrationId?: string;
  scope?: string;
  code?: string;
  tokenHash?: string;
}

export interface MigrationPreviewMetrics {
  issued: number;
  verified: number;
  rejected: number;
  byCode: Record<string, number>;
}

function toBase64Url(value: string | Uint8Array): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new MigrationPreviewError('MALFORMED', 'Preview token contains an invalid base64url segment');
  }
  const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const bytes = new Uint8Array(decoded);
  if (toBase64Url(bytes) !== value) {
    throw new MigrationPreviewError('MALFORMED', 'Preview token contains a non-canonical segment');
  }
  return bytes;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalizeValue(source[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function sign(segment: string, secret: string): string {
  return toBase64Url(createHmac('sha256', secret).update(segment).digest());
}

function toSeconds(now: number): number {
  if (!Number.isFinite(now)) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Invalid clock value');
  }
  return Math.floor(now / 1000);
}

function resolveNow(now: number | (() => number) | undefined): number {
  const value = typeof now === 'function' ? now() : now;
  return toSeconds(value === undefined ? Date.now() : value);
}

function requireSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new MigrationPreviewError('MISSING_SECRET', 'Migration preview secret is not configured');
  }
}

function assertScope(scope: unknown): MigrationPreviewScope {
  if (typeof scope !== 'string' || !(ALLOWED_PREVIEW_SCOPES as readonly string[]).includes(scope)) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'scope must be a supported migration preview scope');
  }
  return scope as MigrationPreviewScope;
}

export function hashMigrationPreviewToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createMigrationPreviewToken(
  input: MigrationPreviewInput,
  secret: string,
  options: CreateMigrationPreviewOptions = {},
): string {
  requireSecret(secret);
  if (!input || typeof input.userId !== 'string' || input.userId.length === 0) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'userId is required');
  }
  if (typeof input.migrationId !== 'string' || input.migrationId.length === 0) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'migrationId is required');
  }
  const scope = assertScope(input.scope);
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'reason must be a string');
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_PREVIEW_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > DEFAULT_PREVIEW_MAX_AGE_SECONDS) {
    throw new MigrationPreviewError(
      'INVALID_PAYLOAD',
      `ttlSeconds must be between 1 and ${DEFAULT_PREVIEW_MAX_AGE_SECONDS}`,
    );
  }

  const issuedAt = resolveNow(options.now);
  const payload: MigrationPreviewPayload = {
    version: MIGRATION_PREVIEW_TOKEN_VERSION,
    userId: input.userId,
    migrationId: input.migrationId,
    scope,
    issuedAt,
    expiresAt: issuedAt + Math.floor(ttlSeconds),
    nonce: options.nonce ?? toBase64Url(randomBytes(12)),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };

  const segment = toBase64Url(canonicalJson(payload));
  return `${segment}.${sign(segment, secret)}`;
}

export function verifyMigrationPreviewToken(
  token: string,
  secret: string,
  options: VerifyMigrationPreviewOptions = {},
): MigrationPreviewPayload {
  requireSecret(secret);
  if (typeof token !== 'string') {
    throw new MigrationPreviewError('MALFORMED', 'Preview token must be a string');
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new MigrationPreviewError('MALFORMED', 'Preview token must have two segments');
  }

  const [segment, signatureSegment] = parts;
  const expected = new Uint8Array(Buffer.from(sign(segment, secret), 'base64url'));
  let supplied: Uint8Array;
  try {
    supplied = fromBase64Url(signatureSegment);
  } catch (error) {
    if (error instanceof MigrationPreviewError && error.code === 'MALFORMED') {
      throw new MigrationPreviewError('INVALID_SIGNATURE', 'Preview token signature is malformed');
    }
    throw error;
  }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, new Uint8Array(supplied))) {
    throw new MigrationPreviewError('INVALID_SIGNATURE', 'Preview token signature does not match');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(fromBase64Url(segment)).toString('utf8'));
  } catch {
    throw new MigrationPreviewError('MALFORMED', 'Preview token payload is not valid JSON');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token payload must be an object');
  }

  const candidate = payload as Partial<MigrationPreviewPayload>;
  if (candidate.version !== MIGRATION_PREVIEW_TOKEN_VERSION) {
    throw new MigrationPreviewError('UNSUPPORTED_VERSION', 'Preview token version is not supported');
  }
  if (
    typeof candidate.userId !== 'string' ||
    candidate.userId.length === 0 ||
    typeof candidate.migrationId !== 'string' ||
    candidate.migrationId.length === 0 ||
    typeof candidate.nonce !== 'string' ||
    candidate.nonce.length === 0 ||
    !Number.isSafeInteger(candidate.issuedAt) ||
    !Number.isSafeInteger(candidate.expiresAt)
  ) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token is missing required claims');
  }
  const scope = assertScope(candidate.scope);
  if (candidate.reason !== undefined && typeof candidate.reason !== 'string') {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token reason must be a string');
  }

  const issuedAt = candidate.issuedAt as number;
  const expiresAt = candidate.expiresAt as number;
  if (expiresAt <= issuedAt) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token expiry must follow issuance');
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_PREVIEW_MAX_AGE_SECONDS;
  if (!Number.isFinite(maxAgeSeconds) || expiresAt - issuedAt > maxAgeSeconds) {
    throw new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token exceeds the permitted lifetime');
  }

  const skew = Math.max(0, options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS);
  const now = resolveNow(options.now);
  if (now >= expiresAt + skew) {
    throw new MigrationPreviewError('EXPIRED', 'Preview token has expired');
  }
  if (now + skew < issuedAt) {
    throw new MigrationPreviewError('NOT_YET_VALID', 'Preview token is not yet valid');
  }
  if (options.expectedUserId !== undefined && options.expectedUserId !== candidate.userId) {
    throw new MigrationPreviewError('SUBJECT_MISMATCH', 'Preview token subject does not match this user');
  }
  if (
    options.expectedMigrationId !== undefined &&
    options.expectedMigrationId !== candidate.migrationId
  ) {
    throw new MigrationPreviewError(
      'MIGRATION_MISMATCH',
      'Preview token migration does not match this request',
    );
  }
  if (options.expectedScope !== undefined) {
    const allowed = Array.isArray(options.expectedScope)
      ? options.expectedScope
      : [options.expectedScope];
    if (!allowed.includes(scope)) {
      throw new MigrationPreviewError('SCOPE_MISMATCH', 'Preview token scope does not match this route');
    }
  }
  if (options.revokedNonces?.has(candidate.nonce)) {
    throw new MigrationPreviewError('REVOKED', 'Preview token has been revoked');
  }

  return {
    version: MIGRATION_PREVIEW_TOKEN_VERSION,
    userId: candidate.userId,
    migrationId: candidate.migrationId,
    scope,
    issuedAt,
    expiresAt,
    nonce: candidate.nonce,
    ...(candidate.reason === undefined ? {} : { reason: candidate.reason }),
  };
}

export function tryVerifyMigrationPreviewToken(
  token: string,
  secret: string,
  options: VerifyMigrationPreviewOptions = {},
): MigrationPreviewVerification {
  try {
    return { ok: true, payload: verifyMigrationPreviewToken(token, secret, options) };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof MigrationPreviewError
          ? error
          : new MigrationPreviewError('INVALID_PAYLOAD', 'Preview token verification failed'),
    };
  }
}

export function createMigrationPreviewService(options: {
  secret: string;
  now?: () => number;
  onEvent?: (event: MigrationPreviewEvent) => void;
  onMetrics?: (metrics: MigrationPreviewMetrics) => void;
} = { secret: '' }) {
  let metrics: MigrationPreviewMetrics = { issued: 0, verified: 0, rejected: 0, byCode: {} };
  const revoked = new Set<string>();

  const snap = (): MigrationPreviewMetrics => ({
    ...metrics,
    byCode: { ...metrics.byCode },
  });

  const bump = (code: string): void => {
    metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
  };

  return {
    issue(input: MigrationPreviewInput, createOptions: CreateMigrationPreviewOptions = {}) {
      const token = createMigrationPreviewToken(input, options.secret, {
        ...createOptions,
        now: createOptions.now ?? options.now,
      });
      metrics.issued += 1;
      bump('ISSUED');
      const event: MigrationPreviewEvent = {
        type: 'issued',
        at: new Date((options.now?.() ?? Date.now())).toISOString(),
        migrationId: input.migrationId,
        scope: input.scope,
        tokenHash: hashMigrationPreviewToken(token),
      };
      options.onEvent?.(event);
      options.onMetrics?.(snap());
      return { token, tokenHash: event.tokenHash as string };
    },
    verify(token: string, verifyOptions: VerifyMigrationPreviewOptions = {}) {
      const result = tryVerifyMigrationPreviewToken(token, options.secret, {
        ...verifyOptions,
        now: verifyOptions.now ?? options.now,
        revokedNonces: revoked,
      });
      if (result.ok === false) {
        const { error } = result;
        metrics.rejected += 1;
        bump(error.code);
        options.onEvent?.({
          type: 'rejected',
          at: new Date((options.now?.() ?? Date.now())).toISOString(),
          code: error.code,
          tokenHash: hashMigrationPreviewToken(token),
        });
        options.onMetrics?.(snap());
        return result;
      }
      metrics.verified += 1;
      bump('VERIFIED');
      options.onEvent?.({
        type: 'verified',
        at: new Date((options.now?.() ?? Date.now())).toISOString(),
        migrationId: result.payload.migrationId,
        scope: result.payload.scope,
        tokenHash: hashMigrationPreviewToken(token),
      });
      options.onMetrics?.(snap());
      return result;
    },
    revoke(nonce: string) {
      revoked.add(nonce);
    },
    getMetrics: snap,
    resetMetrics() {
      metrics = { issued: 0, verified: 0, rejected: 0, byCode: {} };
    },
  };
}
