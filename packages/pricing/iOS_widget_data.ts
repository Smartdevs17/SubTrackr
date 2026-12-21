/**
 * iOS widget data scoping with timelocked multi-sig.
 *
 * Prevents hostile or over-privileged callers from reading widget data outside
 * the token's validity window.  Two logical signers must agree (operator key +
 * device key) before the bundle is considered authorised.
 */

import { createHash, createHmac } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────────────

export type WidgetDataScope = 'read:summary' | 'read:renewals' | 'read:spending';

export interface WidgetDataTokenClaims {
  widgetId: string;
  userId: string;
  deviceId: string;
  scopes: WidgetDataScope[];
  issuedAt: number;
  expiresAt: number;
}

export interface WidgetDataBundle {
  widgetId: string;
  userId: string;
  scopes: WidgetDataScope[];
  validFrom: number;
  validUntil: number;
  sig: string;
}

export interface TimelockPolicy {
  /** Maximum lifetime in seconds (default: 300 — 5 minutes). */
  maxTtlSeconds: number;
  /** Minimum lifetime in seconds (default: 30). */
  minTtlSeconds: number;
  /** Clock skew tolerance in seconds (default: 10). */
  clockSkewSeconds: number;
  /** Allowed scopes. */
  allowedScopes: WidgetDataScope[];
}

export interface MultiSigResult {
  ok: true;
  claims: WidgetDataTokenClaims;
  bundle: WidgetDataBundle;
}

export interface MultiSigError {
  ok: false;
  code: WidgetDataErrorCode;
  message: string;
}

export type WidgetDataErrorCode =
  | 'INVALID_INPUT'
  | 'POLICY_VIOLATION'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'SIGNATURE_MISMATCH'
  | 'SCOPE_DENIED';

export interface SignWidgetDataOptions {
  ttlSeconds?: number;
  scopes?: WidgetDataScope[];
  policy?: TimelockPolicy;
  now?: number;
}

export interface VerifyWidgetDataOptions {
  expectedUserId?: string;
  expectedDeviceId?: string;
  requiredScopes?: WidgetDataScope[];
  policy?: TimelockPolicy;
  now?: number;
}

export interface WidgetDataMetrics {
  signed: number;
  verified: number;
  rejected: number;
}

export interface WidgetDataLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

export const DEFAULT_TIMELOCK_POLICY: TimelockPolicy = {
  maxTtlSeconds: 300,
  minTtlSeconds: 30,
  clockSkewSeconds: 10,
  allowedScopes: ['read:summary', 'read:renewals', 'read:spending'],
};

// ─── Error class ─────────────────────────────────────────────────────────────

export class WidgetDataError extends Error {
  readonly code: WidgetDataErrorCode;

  constructor(code: WidgetDataErrorCode, message: string) {
    super(message);
    this.name = 'WidgetDataError';
    this.code = code;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WidgetDataError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeScopes(
  scopes: WidgetDataScope[] | undefined,
  policy: TimelockPolicy,
): WidgetDataScope[] {
  const selected: WidgetDataScope[] = scopes && scopes.length > 0 ? scopes : ['read:summary'];
  const unique = [...new Set(selected)];
  for (const scope of unique) {
    if (!policy.allowedScopes.includes(scope)) {
      throw new WidgetDataError('SCOPE_DENIED', `scope ${scope} is not allowed by policy`);
    }
  }
  return unique;
}

/** HMAC-SHA256 over a stable canonical string of the claims. */
function computeSig(claims: WidgetDataTokenClaims, secret: string): string {
  const payload = [
    claims.widgetId,
    claims.userId,
    claims.deviceId,
    claims.scopes.slice().sort().join(','),
    String(claims.issuedAt),
    String(claims.expiresAt),
  ].join('|');
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/** Second signer's contribution: device key signs the operator-signed bundle. */
function computeDeviceSig(bundle: WidgetDataBundle, deviceSecret: string): string {
  const payload = [
    bundle.widgetId,
    bundle.userId,
    bundle.scopes.slice().sort().join(','),
    String(bundle.validFrom),
    String(bundle.validUntil),
    bundle.sig,
  ].join('|');
  return createHmac('sha256', deviceSecret).update(payload).digest('hex');
}

/** Combine both sigs into one deterministic composite. */
function compositeSignature(operatorSig: string, deviceSig: string): string {
  return createHash('sha256').update(`${operatorSig}:${deviceSig}`).digest('hex');
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Build a timelocked widget-data bundle signed by both operator and device keys.
 */
export function signWidgetData(
  widgetId: string,
  userId: string,
  deviceId: string,
  operatorSecret: string,
  deviceSecret: string,
  options: SignWidgetDataOptions = {},
): WidgetDataBundle {
  const policy = options.policy ?? DEFAULT_TIMELOCK_POLICY;
  const now = options.now ?? Date.now();
  const ttl = options.ttlSeconds ?? policy.maxTtlSeconds;

  assertNonEmpty(widgetId, 'widgetId');
  assertNonEmpty(userId, 'userId');
  assertNonEmpty(deviceId, 'deviceId');
  assertNonEmpty(operatorSecret, 'operatorSecret');
  assertNonEmpty(deviceSecret, 'deviceSecret');

  if (!Number.isFinite(ttl) || ttl < policy.minTtlSeconds) {
    throw new WidgetDataError(
      'POLICY_VIOLATION',
      `ttlSeconds must be at least ${policy.minTtlSeconds}`,
    );
  }
  if (ttl > policy.maxTtlSeconds) {
    throw new WidgetDataError(
      'POLICY_VIOLATION',
      `ttlSeconds cannot exceed ${policy.maxTtlSeconds}`,
    );
  }

  const scopes = normalizeScopes(options.scopes, policy);

  const claims: WidgetDataTokenClaims = {
    widgetId,
    userId,
    deviceId,
    scopes,
    issuedAt: now,
    expiresAt: now + ttl * 1000,
  };

  const operatorSig = computeSig(claims, operatorSecret);

  const bundle: WidgetDataBundle = {
    widgetId,
    userId,
    scopes,
    validFrom: claims.issuedAt,
    validUntil: claims.expiresAt,
    sig: operatorSig,
  };

  const deviceSig = computeDeviceSig(bundle, deviceSecret);
  bundle.sig = compositeSignature(operatorSig, deviceSig);

  return bundle;
}

/**
 * Verify a widget-data bundle against both operator and device secrets.
 * Returns `ok: true` with the reconstructed claims on success.
 */
export function verifyWidgetData(
  bundle: WidgetDataBundle,
  operatorSecret: string,
  deviceSecret: string,
  deviceId: string,
  options: VerifyWidgetDataOptions = {},
): MultiSigResult | MultiSigError {
  const policy = options.policy ?? DEFAULT_TIMELOCK_POLICY;
  const now = options.now ?? Date.now();

  if (
    !bundle ||
    typeof bundle.widgetId !== 'string' ||
    typeof bundle.userId !== 'string' ||
    typeof bundle.validFrom !== 'number' ||
    typeof bundle.validUntil !== 'number' ||
    !Array.isArray(bundle.scopes) ||
    typeof bundle.sig !== 'string'
  ) {
    return { ok: false, code: 'INVALID_INPUT', message: 'bundle is malformed' };
  }

  // Timelock checks
  const skew = (policy.clockSkewSeconds ?? 10) * 1000;
  if (now < bundle.validFrom - skew) {
    return {
      ok: false,
      code: 'NOT_YET_VALID',
      message: `bundle is not valid until ${new Date(bundle.validFrom).toISOString()}`,
    };
  }
  if (now > bundle.validUntil + skew) {
    return {
      ok: false,
      code: 'EXPIRED',
      message: `bundle expired at ${new Date(bundle.validUntil).toISOString()}`,
    };
  }

  // Scope checks
  if (options.requiredScopes) {
    for (const scope of options.requiredScopes) {
      if (!bundle.scopes.includes(scope)) {
        return { ok: false, code: 'SCOPE_DENIED', message: `required scope ${scope} is missing` };
      }
    }
  }

  if (options.expectedUserId && bundle.userId !== options.expectedUserId) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'bundle userId does not match expected userId',
    };
  }

  // Reconstruct claims for signature verification
  const claims: WidgetDataTokenClaims = {
    widgetId: bundle.widgetId,
    userId: bundle.userId,
    deviceId,
    scopes: bundle.scopes,
    issuedAt: bundle.validFrom,
    expiresAt: bundle.validUntil,
  };

  const operatorSig = computeSig(claims, operatorSecret);
  const tempBundle: WidgetDataBundle = { ...bundle, sig: operatorSig };
  const deviceSig = computeDeviceSig(tempBundle, deviceSecret);
  const expected = compositeSignature(operatorSig, deviceSig);

  if (bundle.sig !== expected) {
    return { ok: false, code: 'SIGNATURE_MISMATCH', message: 'multi-sig verification failed' };
  }

  if (options.expectedDeviceId && deviceId !== options.expectedDeviceId) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'deviceId does not match expected deviceId',
    };
  }

  return { ok: true, claims, bundle };
}

// ─── Service ─────────────────────────────────────────────────────────────────

export interface WidgetDataServiceOptions {
  operatorSecret: string;
  deviceSecretForId: (deviceId: string) => string;
  policy?: TimelockPolicy;
  now?: () => number;
  logger?: WidgetDataLogger;
  onMetrics?: (metrics: WidgetDataMetrics) => void;
}

/**
 * Stateful service wrapping sign + verify with observability.
 */
export function createWidgetDataService(options: WidgetDataServiceOptions) {
  const policy = options.policy ?? DEFAULT_TIMELOCK_POLICY;
  const now = options.now ?? (() => Date.now());
  let metrics: WidgetDataMetrics = { signed: 0, verified: 0, rejected: 0 };

  function emitMetrics(): void {
    options.onMetrics?.({ ...metrics });
  }

  return {
    sign(
      widgetId: string,
      userId: string,
      deviceId: string,
      signOptions: SignWidgetDataOptions = {},
    ): WidgetDataBundle {
      const bundle = signWidgetData(
        widgetId,
        userId,
        deviceId,
        options.operatorSecret,
        options.deviceSecretForId(deviceId),
        { ...signOptions, policy, now: now() },
      );
      metrics = { ...metrics, signed: metrics.signed + 1 };
      options.logger?.info('ios_widget_data.signed', { widgetId, userId, deviceId });
      emitMetrics();
      return bundle;
    },

    verify(
      bundle: WidgetDataBundle,
      deviceId: string,
      verifyOptions: VerifyWidgetDataOptions = {},
    ): MultiSigResult | MultiSigError {
      const result = verifyWidgetData(
        bundle,
        options.operatorSecret,
        options.deviceSecretForId(deviceId),
        deviceId,
        { ...verifyOptions, policy, now: now() },
      );
      if (result.ok) {
        metrics = { ...metrics, verified: metrics.verified + 1 };
        options.logger?.info('ios_widget_data.verified', {
          widgetId: bundle.widgetId,
          userId: bundle.userId,
        });
      } else {
        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        options.logger?.warn('ios_widget_data.rejected', { code: result.code, message: result.message });
      }
      emitMetrics();
      return result;
    },

    getMetrics(): WidgetDataMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { signed: 0, verified: 0, rejected: 0 };
    },
  };
}
