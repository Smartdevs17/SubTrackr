/**
 * CSV importer signed intent verification.
 *
 * Before processing a bulk-import job, the caller must present a signed
 * import-intent token that commits to the file hash and the requesting user.
 * This prevents hostile or replayed import requests from reaching the billing
 * surface.
 */

import { createHash, createHmac } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────────────

export type ImportIntentStatus = 'pending' | 'consumed' | 'expired' | 'revoked';

export interface ImportIntentClaims {
  intentId: string;
  userId: string;
  fileHash: string;
  rowCount: number;
  issuedAt: number;
  expiresAt: number;
}

export interface ImportIntentToken {
  claims: ImportIntentClaims;
  sig: string;
}

export interface IntentVerificationPolicy {
  /** Token lifetime in seconds (default: 300). */
  ttlSeconds: number;
  /** Max row count allowed per import (default: 10 000). */
  maxRowCount: number;
  /** Clock skew tolerance in seconds (default: 10). */
  clockSkewSeconds: number;
}

export const DEFAULT_INTENT_POLICY: IntentVerificationPolicy = {
  ttlSeconds: 300,
  maxRowCount: 10_000,
  clockSkewSeconds: 10,
};

export type IntentErrorCode =
  | 'INVALID_INPUT'
  | 'POLICY_VIOLATION'
  | 'SIGNATURE_MISMATCH'
  | 'EXPIRED'
  | 'ALREADY_CONSUMED'
  | 'HASH_MISMATCH'
  | 'NOT_FOUND';

export class ImportIntentError extends Error {
  readonly code: IntentErrorCode;

  constructor(code: IntentErrorCode, message: string) {
    super(message);
    this.name = 'ImportIntentError';
    this.code = code;
  }
}

export interface IntentEvent {
  type: 'issued' | 'verified' | 'consumed' | 'rejected';
  intentId: string;
  userId: string;
  at: string;
  code?: string;
}

export interface IntentMetrics {
  issued: number;
  verified: number;
  consumed: number;
  rejected: number;
}

export interface ImportIntentLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ImportIntentError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertPositiveInt(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new ImportIntentError('INVALID_INPUT', `${field} must be a positive integer`);
  }
  return value as number;
}

/** SHA-256 of the canonical payload. */
export function computeFileHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function computeIntentSig(claims: ImportIntentClaims, secret: string): string {
  const payload = [
    claims.intentId,
    claims.userId,
    claims.fileHash,
    String(claims.rowCount),
    String(claims.issuedAt),
    String(claims.expiresAt),
  ].join('|');
  return createHmac('sha256', secret).update(payload).digest('hex');
}

// ─── In-memory intent store (exportable for tests) ───────────────────────────

export class InMemoryIntentStore {
  private intents = new Map<string, { claims: ImportIntentClaims; status: ImportIntentStatus }>();

  add(claims: ImportIntentClaims): void {
    this.intents.set(claims.intentId, { claims, status: 'pending' });
  }

  get(intentId: string): { claims: ImportIntentClaims; status: ImportIntentStatus } | null {
    return this.intents.get(intentId) ?? null;
  }

  consume(intentId: string): void {
    const entry = this.intents.get(intentId);
    if (entry) {
      entry.status = 'consumed';
    }
  }

  revoke(intentId: string): void {
    const entry = this.intents.get(intentId);
    if (entry) {
      entry.status = 'revoked';
    }
  }

  size(): number {
    return this.intents.size;
  }

  clear(): void {
    this.intents.clear();
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface IssueIntentInput {
  intentId: string;
  userId: string;
  fileHash: string;
  rowCount: number;
}

export interface VerifyIntentInput {
  token: ImportIntentToken;
  /** Hash of the actual file bytes presented at import time. */
  actualFileHash: string;
  expectedUserId?: string;
}

export interface ImportIntentServiceOptions {
  store?: InMemoryIntentStore;
  secret: string;
  policy?: IntentVerificationPolicy;
  now?: () => number;
  onEvent?: (event: IntentEvent) => void;
  onMetrics?: (metrics: IntentMetrics) => void;
  logger?: ImportIntentLogger;
}

/**
 * Stateful import-intent service with signed verification and one-time consumption.
 */
export function createImportIntentService(options: ImportIntentServiceOptions) {
  const store = options.store ?? new InMemoryIntentStore();
  const policy = options.policy ?? DEFAULT_INTENT_POLICY;
  const now = options.now ?? (() => Date.now());
  let metrics: IntentMetrics = { issued: 0, verified: 0, consumed: 0, rejected: 0 };

  assertNonEmpty(options.secret, 'secret');

  function emitMetrics(): void {
    options.onMetrics?.({ ...metrics });
  }

  function emit(event: IntentEvent): void {
    options.onEvent?.(event);
    emitMetrics();
  }

  return {
    /**
     * Issue a signed import-intent token.
     */
    issue(input: IssueIntentInput): ImportIntentToken {
      const intentId = assertNonEmpty(input.intentId, 'intentId');
      const userId = assertNonEmpty(input.userId, 'userId');
      const fileHash = assertNonEmpty(input.fileHash, 'fileHash');
      const rowCount = assertPositiveInt(input.rowCount, 'rowCount');

      if (rowCount > policy.maxRowCount) {
        throw new ImportIntentError(
          'POLICY_VIOLATION',
          `rowCount cannot exceed ${policy.maxRowCount}`,
        );
      }

      const issuedAt = now();
      const expiresAt = issuedAt + policy.ttlSeconds * 1000;
      const claims: ImportIntentClaims = {
        intentId,
        userId,
        fileHash,
        rowCount,
        issuedAt,
        expiresAt,
      };

      store.add(claims);
      const token: ImportIntentToken = { claims, sig: computeIntentSig(claims, options.secret) };

      metrics = { ...metrics, issued: metrics.issued + 1 };
      options.logger?.info('csv_import_intent.issued', { intentId, userId });
      emit({ type: 'issued', intentId, userId, at: new Date(issuedAt).toISOString() });

      return token;
    },

    /**
     * Verify a token and optionally consume it (one-time use).
     * Returns the validated claims on success; throws on any failure.
     */
    verify(input: VerifyIntentInput, consume = false): ImportIntentClaims {
      const { token, actualFileHash } = input;

      if (
        !token ||
        !token.claims ||
        typeof token.sig !== 'string' ||
        typeof token.claims.intentId !== 'string'
      ) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        throw new ImportIntentError('INVALID_INPUT', 'token is malformed');
      }

      const { claims } = token;

      // Signature check first (cheapest path for hostile input)
      const expected = computeIntentSig(claims, options.secret);
      if (token.sig !== expected) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        emit({
          type: 'rejected',
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(now()).toISOString(),
          code: 'SIGNATURE_MISMATCH',
        });
        throw new ImportIntentError('SIGNATURE_MISMATCH', 'intent signature is invalid');
      }

      // Timelock
      const skew = policy.clockSkewSeconds * 1000;
      const currentTime = now();
      if (currentTime > claims.expiresAt + skew) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        emit({
          type: 'rejected',
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(currentTime).toISOString(),
          code: 'EXPIRED',
        });
        throw new ImportIntentError('EXPIRED', `intent ${claims.intentId} has expired`);
      }

      // User assertion
      if (input.expectedUserId && claims.userId !== input.expectedUserId) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        throw new ImportIntentError('INVALID_INPUT', 'intent userId does not match session user');
      }

      // File hash binding
      if (actualFileHash !== claims.fileHash) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        emit({
          type: 'rejected',
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(currentTime).toISOString(),
          code: 'HASH_MISMATCH',
        });
        throw new ImportIntentError(
          'HASH_MISMATCH',
          'file hash does not match the hash committed in the intent',
        );
      }

      // One-time-use check
      const stored = store.get(claims.intentId);
      if (!stored) {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        throw new ImportIntentError('NOT_FOUND', `intent ${claims.intentId} not found`);
      }
      if (stored.status === 'consumed') {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        emit({
          type: 'rejected',
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(currentTime).toISOString(),
          code: 'ALREADY_CONSUMED',
        });
        throw new ImportIntentError('ALREADY_CONSUMED', `intent ${claims.intentId} has already been consumed`);
      }
      if (stored.status === 'revoked') {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        throw new ImportIntentError('ALREADY_CONSUMED', `intent ${claims.intentId} has been revoked`);
      }

      if (consume) {
        store.consume(claims.intentId);
        metrics = { ...metrics, consumed: metrics.consumed + 1 };
        emit({
          type: 'consumed',
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(currentTime).toISOString(),
        });
      }

      metrics = { ...metrics, verified: metrics.verified + 1 };
      options.logger?.info('csv_import_intent.verified', { intentId: claims.intentId, userId: claims.userId });
      emit({
        type: 'verified',
        intentId: claims.intentId,
        userId: claims.userId,
        at: new Date(currentTime).toISOString(),
      });

      return { ...claims };
    },

    revoke(intentId: string): void {
      assertNonEmpty(intentId, 'intentId');
      const stored = store.get(intentId);
      if (!stored) throw new ImportIntentError('NOT_FOUND', `intent ${intentId} not found`);
      store.revoke(intentId);
    },

    getMetrics(): IntentMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { issued: 0, verified: 0, consumed: 0, rejected: 0 };
    },
  };
}
