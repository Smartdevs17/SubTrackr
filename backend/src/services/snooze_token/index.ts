/**
 * Self-serve snooze token issuance, redemption, revocation, and state service (issue #2396).
 *
 * Bridges:
 * - `ml-service/app/snooze_token` (HMAC-SHA256 token signing, verification, SHA-256 hashing)
 * - `packages/pricing/snooze_token` (tier policies, duration bounds, quota/cooldown, fragment URLs)
 * - `backend/src/routes/snooze_token` (`applySnooze` idempotent persistence callback)
 *
 * Security invariant: raw tokens are returned once at issuance and never persisted or logged;
 * all state and observability records use only the lowercase hex SHA-256 `tokenHash`.
 */
import {
  createSnoozeToken,
  DEFAULT_CLOCK_SKEW_SECONDS,
  DEFAULT_SNOOZE_MAX_AGE_SECONDS,
  hashSnoozeToken,
  tryVerifySnoozeToken,
} from '../../../../ml-service/app/snooze_token';
import {
  buildSelfServeSnoozeUrl,
  planSelfServeSnooze,
  SnoozePricingError,
} from '../../../../packages/pricing/snooze_token';
import type {
  ActiveSnoozeRecord,
  ApplySnoozeInput,
  IssuedSelfServeSnoozeResult,
  IssuedSnoozeMetadata,
  IssueSelfServeSnoozeRequest,
  RedeemSelfServeSnoozeRequest,
  RedeemSelfServeSnoozeResult,
  SnoozeServiceErrorCode,
  SnoozeServiceLogger,
  SnoozeServiceMetrics,
  SnoozeServiceTracer,
  SnoozeStateStore,
  SnoozeTokenService,
  SnoozeTokenServiceOptions,
} from './types';

export * from './types';

const TOKEN_HASH_HEX = /^[0-9a-f]{64}$/;
const MAX_REASON_LEN = 256;

export class SnoozeServiceError extends Error {
  readonly code: SnoozeServiceErrorCode;
  cause?: unknown;

  constructor(code: SnoozeServiceErrorCode, message: string, cause?: unknown) {
    super(message);
    Object.setPrototypeOf(this, SnoozeServiceError.prototype);
    this.name = 'SnoozeServiceError';
    this.code = code;
    this.cause = cause;
  }
}

const NOOP_LOGGER: SnoozeServiceLogger = {
  info: () => undefined,
  warn: () => undefined,
};
const NOOP_METRICS: SnoozeServiceMetrics = {
  increment: () => undefined,
};
const NOOP_TRACER: SnoozeServiceTracer = {
  startSpan: () => ({ end: () => undefined }),
};

function mapPricingError(err: SnoozePricingError): SnoozeServiceError {
  return new SnoozeServiceError(err.code, err.message, err);
}

function assertNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SnoozeServiceError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function createMemorySnoozeStateStore(maxEntries = 100_000): SnoozeStateStore {
  const issuedByHash = new Map<string, IssuedSnoozeMetadata>();
  const revokedAtByHash = new Map<string, number>();
  const lastIssuedByUserScope = new Map<string, number>();
  const appliedByHash = new Map<string, ActiveSnoozeRecord>();
  const activeByUser = new Map<string, Map<string, ActiveSnoozeRecord>>();

  const userScopeKey = (userId: string, scope: string) => `${userId}::${scope}`;

  const pruneIssuedIfFull = (nowSeconds: number) => {
    if (issuedByHash.size < maxEntries) return;
    for (const [hash, meta] of issuedByHash) {
      if (meta.expiresAtSeconds <= nowSeconds) issuedByHash.delete(hash);
    }
    if (issuedByHash.size >= maxEntries) {
      throw new SnoozeServiceError('STORE_UNAVAILABLE', 'snooze state store capacity reached');
    }
  };

  return {
    recordIssued(meta) {
      pruneIssuedIfFull(meta.issuedAtSeconds);
      issuedByHash.set(meta.tokenHash, Object.freeze({ ...meta }));
      lastIssuedByUserScope.set(userScopeKey(meta.userId, meta.scope), meta.issuedAtSeconds);
    },
    getIssued(tokenHash) {
      return issuedByHash.get(tokenHash);
    },
    revokeToken(tokenHash, revokedAtSeconds) {
      if (revokedAtByHash.has(tokenHash)) return false;
      revokedAtByHash.set(tokenHash, revokedAtSeconds);
      return true;
    },
    isRevoked(tokenHash) {
      return revokedAtByHash.has(tokenHash);
    },
    getLastIssuedAt(userId, scope) {
      return lastIssuedByUserScope.get(userScopeKey(userId, scope));
    },
    getAppliedByTokenHash(tokenHash) {
      return appliedByHash.get(tokenHash);
    },
    upsertActiveSnooze(record) {
      const frozen = Object.freeze({ ...record });
      appliedByHash.set(frozen.tokenHash, frozen);
      let byScope = activeByUser.get(frozen.userId);
      if (!byScope) {
        byScope = new Map();
        activeByUser.set(frozen.userId, byScope);
      }
      byScope.set(frozen.scope, frozen);
    },
    listActiveSnoozes(userId, nowSeconds) {
      const byScope = activeByUser.get(userId);
      if (!byScope) return [];
      const active: ActiveSnoozeRecord[] = [];
      for (const [scope, rec] of byScope) {
        if (rec.snoozeUntilSeconds <= nowSeconds) {
          byScope.delete(scope);
        } else {
          active.push(rec);
        }
      }
      return Object.freeze(active);
    },
    cancelActiveSnooze(userId, scope) {
      const byScope = activeByUser.get(userId);
      if (!byScope || !byScope.has(scope)) return false;
      byScope.delete(scope);
      return true;
    },
  };
}

export function createSnoozeTokenService(
  options: SnoozeTokenServiceOptions
): SnoozeTokenService {
  if (!options || typeof options !== 'object') {
    throw new SnoozeServiceError('INVALID_CONFIG', 'service options are required');
  }
  if (typeof options.secret !== 'string' || options.secret.length === 0) {
    throw new SnoozeServiceError('INVALID_CONFIG', 'a non-empty snooze token secret is required');
  }
  if (typeof options.baseUrl !== 'string' || options.baseUrl.trim().length === 0) {
    throw new SnoozeServiceError('INVALID_CONFIG', 'a non-empty baseUrl is required');
  }

  const secret = options.secret;
  const baseUrl = options.baseUrl.trim();
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? true;
  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_SNOOZE_MAX_AGE_SECONDS;
  const clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const store = options.store ?? createMemorySnoozeStateStore();
  const nowMs = options.now ?? Date.now;
  const logger = options.logger ?? NOOP_LOGGER;
  const metrics = options.metrics ?? NOOP_METRICS;
  const tracer = options.tracer ?? NOOP_TRACER;

  const currentSeconds = () => Math.floor(nowMs() / 1000);

  function recordFailure(
    op: string,
    err: SnoozeServiceError,
    startedMs: number,
    meta: Record<string, unknown> = {}
  ): void {
    const durationMs = Math.max(0, nowMs() - startedMs);
    metrics.increment('snooze_token.self_serve.rejected_total', 1, { op, code: err.code });
    metrics.timing?.('snooze_token.self_serve.duration_ms', durationMs, { op, outcome: 'error' });
    logger.warn('snooze_token.self_serve.rejected', {
      op,
      code: err.code,
      message: err.message,
      durationMs,
      ...meta,
    });
  }

  async function issueSelfServeToken(
    request: IssueSelfServeSnoozeRequest
  ): Promise<IssuedSelfServeSnoozeResult> {
    const startedMs = nowMs();
    const span = tracer.startSpan('snooze_token.self_serve.issue');
    try {
      if (!request || typeof request !== 'object') {
        throw new SnoozeServiceError('INVALID_INPUT', 'issue request must be an object');
      }
      const userId = assertNonEmptyId(request.userId, 'userId');
      if (request.reason !== undefined) {
        if (typeof request.reason !== 'string' || request.reason.length > MAX_REASON_LEN) {
          throw new SnoozeServiceError(
            'INVALID_INPUT',
            `reason must be a string of at most ${MAX_REASON_LEN} characters`
          );
        }
      }
      const nowSeconds = currentSeconds();
      const active = await store.listActiveSnoozes(userId, nowSeconds);
      const existingSameScope = active.some((r) => r.scope === request.scope?.trim());
      const effectiveActiveCount = existingSameScope ? active.length - 1 : active.length;
      const lastSnoozedAtSeconds = await store.getLastIssuedAt(userId, request.scope?.trim() ?? '');

      const plan = (() => {
        try {
          return planSelfServeSnooze({
            tier: request.tier,
            scope: request.scope,
            durationSeconds: request.durationSeconds,
            activeSnoozeCount: effectiveActiveCount,
            lastSnoozedAtSeconds,
            nowSeconds,
          });
        } catch (err) {
          if (err instanceof SnoozePricingError) throw mapPricingError(err);
          throw err;
        }
      })();

      const token = createSnoozeToken(
        {
          userId,
          scope: plan.scope,
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
        },
        secret,
        {
          now: () => startedMs,
          ttlSeconds: plan.durationSeconds,
          ...(request.nonce !== undefined ? { nonce: request.nonce } : {}),
        }
      );
      const tokenHash = hashSnoozeToken(token);
      const url = (() => {
        try {
          return buildSelfServeSnoozeUrl({
            baseUrl,
            token,
            scope: plan.scope,
            delivery: request.delivery,
            allowInsecureLocalhost,
          });
        } catch (err) {
          if (err instanceof SnoozePricingError) throw mapPricingError(err);
          throw err;
        }
      })();

      await store.recordIssued({
        tokenHash,
        userId,
        scope: plan.scope,
        tier: plan.tier,
        issuedAtSeconds: nowSeconds,
        expiresAtSeconds: plan.expiresAtSeconds,
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
      });

      const durationMs = Math.max(0, nowMs() - startedMs);
      metrics.increment('snooze_token.self_serve.issued_total', 1, {
        scope: plan.scope,
        tier: plan.tier,
      });
      metrics.timing?.('snooze_token.self_serve.duration_ms', durationMs, {
        op: 'issue',
        outcome: 'ok',
      });
      logger.info('snooze_token.self_serve.issued', {
        scope: plan.scope,
        tier: plan.tier,
        tokenHash,
        expiresAtSeconds: plan.expiresAtSeconds,
      });
      span.setAttribute?.('scope', plan.scope);
      span.setAttribute?.('tier', plan.tier);
      return Object.freeze({
        token,
        tokenHash,
        url,
        scope: plan.scope,
        tier: plan.tier,
        issuedAtSeconds: nowSeconds,
        expiresAtSeconds: plan.expiresAtSeconds,
        remainingActiveSlots: plan.remainingActiveSlots,
      });
    } catch (err) {
      const svcErr =
        err instanceof SnoozeServiceError
          ? err
          : new SnoozeServiceError('STORE_UNAVAILABLE', 'failed to issue snooze token', err);
      span.recordError?.(svcErr);
      recordFailure('issue', svcErr, startedMs);
      throw svcErr;
    } finally {
      span.end();
    }
  }

  async function persistSnooze(
    input: ApplySnoozeInput,
    op: 'redeem' | 'apply',
    startedMs: number
  ): Promise<RedeemSelfServeSnoozeResult> {
    if (!TOKEN_HASH_HEX.test(input.tokenHash)) {
      throw new SnoozeServiceError('INVALID_INPUT', 'tokenHash must be a lowercase SHA-256 hex digest');
    }
    if (await store.isRevoked(input.tokenHash)) {
      throw new SnoozeServiceError('TOKEN_REVOKED', 'snooze token has been revoked');
    }
    const existing = await store.getAppliedByTokenHash(input.tokenHash);
    if (existing) {
      metrics.increment('snooze_token.self_serve.replayed_total', 1, { scope: existing.scope });
      logger.info('snooze_token.self_serve.replayed', {
        scope: existing.scope,
        tokenHash: input.tokenHash,
      });
      return Object.freeze({ record: existing, replayed: true });
    }
    const nowSeconds = Math.floor(startedMs / 1000);
    if (!Number.isSafeInteger(input.snoozeUntil) || input.snoozeUntil <= nowSeconds) {
      throw new SnoozeServiceError('INVALID_INPUT', 'snoozeUntil must be a future Unix timestamp');
    }
    const record: ActiveSnoozeRecord = Object.freeze({
      userId: assertNonEmptyId(input.userId, 'userId'),
      scope: assertNonEmptyId(input.scope, 'scope'),
      snoozeUntilSeconds: input.snoozeUntil,
      appliedAtSeconds: nowSeconds,
      tokenHash: input.tokenHash,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    await store.upsertActiveSnooze(record);
    const active = await store.listActiveSnoozes(record.userId, nowSeconds);
    metrics.increment('snooze_token.self_serve.redeemed_total', 1, { scope: record.scope, op });
    metrics.gauge?.('snooze_token.self_serve.active_snoozes', active.length);
    metrics.timing?.('snooze_token.self_serve.duration_ms', Math.max(0, nowMs() - startedMs), {
      op,
      outcome: 'ok',
    });
    logger.info('snooze_token.self_serve.redeemed', {
      scope: record.scope,
      tokenHash: record.tokenHash,
      snoozeUntilSeconds: record.snoozeUntilSeconds,
    });
    return Object.freeze({ record, replayed: false });
  }

  return Object.freeze({
    issueSelfServeToken,

    async redeemSelfServeToken(request: RedeemSelfServeSnoozeRequest): Promise<RedeemSelfServeSnoozeResult> {
      const startedMs = nowMs();
      const span = tracer.startSpan('snooze_token.self_serve.redeem');
      try {
        if (!request || typeof request !== 'object') {
          throw new SnoozeServiceError('INVALID_INPUT', 'redeem request must be an object');
        }
        const token = assertNonEmptyId(request.token, 'token');
        const scope = assertNonEmptyId(request.scope, 'scope');
        const verified = tryVerifySnoozeToken(token, secret, {
          now: startedMs,
          maxAgeSeconds,
          clockSkewSeconds,
          expectedScope: scope,
          expectedUserId: request.expectedUserId,
        });
        if (!verified.ok) {
          const code: SnoozeServiceErrorCode =
            verified.error.code === 'EXPIRED'
              ? 'TOKEN_EXPIRED'
              : verified.error.code === 'SCOPE_MISMATCH' || verified.error.code === 'SUBJECT_MISMATCH'
                ? 'INTENT_MISMATCH'
                : 'TOKEN_INVALID';
          throw new SnoozeServiceError(code, verified.error.message, verified.error);
        }
        const snoozeUntil = request.snoozeUntilSeconds ?? verified.payload.expiresAt;
        if (snoozeUntil > verified.payload.expiresAt) {
          throw new SnoozeServiceError('INTENT_MISMATCH', 'snoozeUntil cannot exceed signed token expiry');
        }
        return await persistSnooze(
          {
            userId: verified.payload.userId,
            scope: verified.payload.scope,
            snoozeUntil,
            tokenHash: hashSnoozeToken(token),
            ...(verified.payload.reason !== undefined ? { reason: verified.payload.reason } : {}),
          },
          'redeem',
          startedMs
        );
      } catch (err) {
        const svcErr =
          err instanceof SnoozeServiceError
            ? err
            : new SnoozeServiceError('STORE_UNAVAILABLE', 'failed to redeem snooze token', err);
        span.recordError?.(svcErr);
        recordFailure('redeem', svcErr, startedMs);
        throw svcErr;
      } finally {
        span.end();
      }
    },

    async applySnooze(input: ApplySnoozeInput): Promise<void> {
      const startedMs = nowMs();
      const span = tracer.startSpan('snooze_token.self_serve.apply');
      try {
        await persistSnooze(input, 'apply', startedMs);
      } catch (err) {
        const svcErr =
          err instanceof SnoozeServiceError
            ? err
            : new SnoozeServiceError('STORE_UNAVAILABLE', 'failed to apply snooze', err);
        span.recordError?.(svcErr);
        recordFailure('apply', svcErr, startedMs);
        throw svcErr;
      } finally {
        span.end();
      }
    },

    async revokeTokenByHash(tokenHash: string): Promise<boolean> {
      const span = tracer.startSpan('snooze_token.self_serve.revoke');
      try {
        if (typeof tokenHash !== 'string' || !TOKEN_HASH_HEX.test(tokenHash)) {
          throw new SnoozeServiceError('INVALID_INPUT', 'tokenHash must be a lowercase SHA-256 hex digest');
        }
        const changed = await store.revokeToken(tokenHash, currentSeconds());
        if (changed) {
          metrics.increment('snooze_token.self_serve.revoked_total', 1);
          logger.info('snooze_token.self_serve.revoked', { tokenHash });
        }
        return changed;
      } finally {
        span.end();
      }
    },

    async cancelSnooze(userId: string, scope: string): Promise<boolean> {
      const span = tracer.startSpan('snooze_token.self_serve.cancel');
      try {
        const uid = assertNonEmptyId(userId, 'userId');
        const sc = assertNonEmptyId(scope, 'scope');
        const cancelled = await store.cancelActiveSnooze(uid, sc);
        if (cancelled) {
          metrics.increment('snooze_token.self_serve.cancelled_total', 1, { scope: sc });
          logger.info('snooze_token.self_serve.cancelled', { scope: sc });
        }
        return cancelled;
      } finally {
        span.end();
      }
    },

    async listActiveSnoozes(userId: string): Promise<readonly ActiveSnoozeRecord[]> {
      return store.listActiveSnoozes(assertNonEmptyId(userId, 'userId'), currentSeconds());
    },

    async isScopeSnoozed(userId: string, scope: string): Promise<boolean> {
      const uid = assertNonEmptyId(userId, 'userId');
      const sc = assertNonEmptyId(scope, 'scope');
      const active = await store.listActiveSnoozes(uid, currentSeconds());
      return active.some((r) => r.scope === sc);
    },
  });
}
