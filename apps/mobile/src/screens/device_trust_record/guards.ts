import {
  DeviceTrustGuardError,
  type DevicePlatform,
  type DeviceTrustAction,
  type DeviceTrustActorRole,
  type DeviceTrustObservability,
  type DeviceTrustRecord,
  type DeviceTrustState,
  type DeviceTrustTransitionAudit,
  type DeviceTrustTransitionContext,
  type DeviceTrustTransitionEvaluation,
  type LegacyBackendTrustInput,
  type LegacyMobileDeviceInput,
  type RawDeviceTrustInput,
} from './types';

export const DEFAULT_DEVICE_TRUST_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const DEVICE_TRUST_TRANSITION_MATRIX: Record<
  DeviceTrustState,
  Partial<Record<DeviceTrustAction, DeviceTrustState>>
> = {
  pending_verification: {
    VERIFY: 'trusted',
    CHALLENGE: 'challenged',
    REVOKE: 'revoked',
    EXPIRE: 'expired',
  },
  trusted: {
    CHALLENGE: 'challenged',
    SUSPEND: 'suspended',
    REVOKE: 'revoked',
    EXPIRE: 'expired',
  },
  challenged: {
    RESOLVE_CHALLENGE: 'trusted',
    SUSPEND: 'suspended',
    REVOKE: 'revoked',
    EXPIRE: 'expired',
  },
  suspended: {
    REINSTATE: 'trusted',
    CHALLENGE: 'challenged',
    REVOKE: 'revoked',
    EXPIRE: 'expired',
  },
  revoked: {},
  expired: {
    RE_ENROLL: 'pending_verification',
  },
};

const VALID_STATES = new Set<DeviceTrustState>([
  'pending_verification',
  'trusted',
  'challenged',
  'suspended',
  'revoked',
  'expired',
]);

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DeviceTrustGuardError('INVALID_RECORD', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizePlatform(value: unknown): DevicePlatform {
  if (typeof value !== 'string') return 'unknown';
  const lower = value.toLowerCase().trim();
  if (lower === 'ios' || lower === 'android' || lower === 'web') {
    return lower;
  }
  return 'unknown';
}

function toTimestampMs(value: string | Date | number | undefined, fallbackMs: number): number {
  if (value === undefined) return fallbackMs;
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new DeviceTrustGuardError(
      'INVALID_RECORD',
      'Timestamp must be valid ISO, Date, or epoch'
    );
  }
  return ms;
}

function isNormalizedRecord(input: RawDeviceTrustInput): input is DeviceTrustRecord {
  return 'deviceId' in input && 'enrolledAt' in input && Array.isArray(input.history);
}

function isBackendTrustInput(input: RawDeviceTrustInput): input is LegacyBackendTrustInput {
  return (
    'fingerprint' in input &&
    typeof input.fingerprint === 'object' &&
    input.fingerprint !== null
  );
}

export function normalizeDeviceTrustRecord(
  raw: RawDeviceTrustInput,
  nowMs: number = Date.now(),
  defaultTtlMs: number = DEFAULT_DEVICE_TRUST_TTL_MS
): DeviceTrustRecord {
  if (!raw || typeof raw !== 'object') {
    throw new DeviceTrustGuardError('INVALID_RECORD', 'device trust input must be an object');
  }

  if (isNormalizedRecord(raw)) {
    const deviceId = assertNonEmpty(raw.deviceId, 'deviceId');
    const userId = assertNonEmpty(raw.userId, 'userId');
    const fingerprintHash = assertNonEmpty(raw.fingerprintHash, 'fingerprintHash');
    const state = VALID_STATES.has(raw.state) ? raw.state : 'pending_verification';
    const expiresMs = toTimestampMs(raw.expiresAt, nowMs + defaultTtlMs);
    const resolvedState: DeviceTrustState =
      state !== 'revoked' && expiresMs <= nowMs ? 'expired' : state;

    return {
      ...raw,
      deviceId,
      userId,
      deviceName: assertNonEmpty(raw.deviceName || 'Registered Device', 'deviceName'),
      platform: normalizePlatform(raw.platform),
      fingerprintHash,
      state: resolvedState,
      enrolledAt: new Date(toTimestampMs(raw.enrolledAt, nowMs)).toISOString(),
      updatedAt: new Date(toTimestampMs(raw.updatedAt, nowMs)).toISOString(),
      lastSeenAt: new Date(toTimestampMs(raw.lastSeenAt, nowMs)).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1,
      history: [...raw.history],
    };
  }

  if (isBackendTrustInput(raw)) {
    const userId = assertNonEmpty(raw.userId, 'userId');
    const fingerprintHash = assertNonEmpty(
      raw.fingerprint.userAgentHash,
      'fingerprint.userAgentHash'
    );
    const deviceId = assertNonEmpty(
      raw.fingerprint.deviceId ?? raw.tokenHash ?? `${userId}:${fingerprintHash.slice(0, 12)}`,
      'deviceId'
    );
    const issuedMs = toTimestampMs(raw.issuedAt, nowMs);
    const expiresMs = toTimestampMs(raw.expiresAt, issuedMs + defaultTtlMs);
    let state: DeviceTrustState = 'trusted';
    if (raw.revokedAt !== undefined) {
      state = 'revoked';
    } else if (expiresMs <= nowMs) {
      state = 'expired';
    }

    return {
      deviceId,
      userId,
      deviceName: raw.fingerprint.deviceId
        ? `Device ${raw.fingerprint.deviceId}`
        : 'Session Device',
      platform: 'unknown',
      fingerprintHash,
      familyId: raw.familyId,
      state,
      trustLevel: 'standard',
      enrolledAt: new Date(issuedMs).toISOString(),
      updatedAt: new Date(issuedMs).toISOString(),
      lastVerifiedAt: state === 'trusted' ? new Date(issuedMs).toISOString() : undefined,
      lastSeenAt: new Date(issuedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      revokedReason: raw.revokedReason,
      version: 1,
      history: [],
    };
  }

  const mobile = raw as LegacyMobileDeviceInput;
  const deviceId = assertNonEmpty(mobile.id, 'id');
  const userId = assertNonEmpty(mobile.userId ?? 'owner', 'userId');
  const fingerprintHash = assertNonEmpty(
    mobile.fingerprintHash ?? `legacy:${deviceId}`,
    'fingerprintHash'
  );
  const trustedMs = toTimestampMs(mobile.trustedAt, nowMs);
  const lastSeenMs = toTimestampMs(mobile.lastSeenAt, trustedMs);
  const expiresMs = toTimestampMs(mobile.expiresAt, trustedMs + defaultTtlMs);
  let state: DeviceTrustState =
    mobile.state && VALID_STATES.has(mobile.state) ? mobile.state : 'trusted';
  if (mobile.revokedAt !== undefined) {
    state = 'revoked';
  } else if (state !== 'revoked' && expiresMs <= nowMs) {
    state = 'expired';
  }

  return {
    deviceId,
    userId,
    deviceName: (mobile.deviceName ?? 'Mobile Device').trim() || 'Mobile Device',
    platform: normalizePlatform(mobile.platform),
    fingerprintHash,
    state,
    trustLevel: mobile.trustLevel ?? 'standard',
    enrolledAt: new Date(trustedMs).toISOString(),
    updatedAt: new Date(lastSeenMs).toISOString(),
    lastVerifiedAt: state === 'trusted' ? new Date(trustedMs).toISOString() : undefined,
    lastSeenAt: new Date(lastSeenMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    revokedReason: mobile.revokedReason,
    version: mobile.version && mobile.version >= 1 ? mobile.version : 1,
    history: [],
  };
}

export function canPerformDeviceTrustAction(
  state: DeviceTrustState,
  action: DeviceTrustAction
): boolean {
  return DEVICE_TRUST_TRANSITION_MATRIX[state][action] !== undefined;
}

export function evaluateDeviceTrustTransition(
  record: DeviceTrustRecord,
  action: DeviceTrustAction,
  ctx: DeviceTrustTransitionContext
): DeviceTrustTransitionEvaluation {
  const nowMs = ctx.nowMs ?? Date.now();
  const fromState = record.state;
  const toState = DEVICE_TRUST_TRANSITION_MATRIX[fromState][action];

  if (!toState) {
    return {
      allowed: false,
      fromState,
      errorCode: 'ILLEGAL_TRANSITION',
      message: `Action ${action} is not allowed from state ${fromState}`,
    };
  }

  if (!ctx.actorId || ctx.actorId.trim().length === 0) {
    return {
      allowed: false,
      fromState,
      errorCode: 'UNAUTHORIZED_ACTOR',
      message: 'actorId is required for state transition',
    };
  }

  if (ctx.expectedVersion !== undefined && ctx.expectedVersion !== record.version) {
    return {
      allowed: false,
      fromState,
      errorCode: 'STALE_VERSION',
      message: `Expected version ${ctx.expectedVersion}, found ${record.version}`,
    };
  }

  const expiresMs = Date.parse(record.expiresAt);
  if (
    Number.isFinite(expiresMs) &&
    expiresMs <= nowMs &&
    action !== 'EXPIRE' &&
    action !== 'REVOKE' &&
    action !== 'RE_ENROLL'
  ) {
    return {
      allowed: false,
      fromState,
      errorCode: 'EXPIRED_RECORD',
      message: 'Device trust record has expired and must be expired or re-enrolled',
    };
  }

  if (
    (action === 'SUSPEND' || action === 'REINSTATE') &&
    ctx.actorRole === 'owner'
  ) {
    return {
      allowed: false,
      fromState,
      errorCode: 'UNAUTHORIZED_ACTOR',
      message: `Actor role ${ctx.actorRole} cannot perform ${action}`,
    };
  }

  if (
    (action === 'CHALLENGE' || action === 'SUSPEND' || action === 'REVOKE') &&
    (!ctx.reason || ctx.reason.trim().length === 0)
  ) {
    return {
      allowed: false,
      fromState,
      errorCode: 'REASON_REQUIRED',
      message: `A non-empty reason is required for ${action}`,
    };
  }

  if (action === 'RESOLVE_CHALLENGE' && ctx.challengePassed !== true) {
    return {
      allowed: false,
      fromState,
      errorCode: 'CHALLENGE_REQUIRED',
      message: 'challengePassed must be true to resolve a challenge',
    };
  }

  if (
    (action === 'VERIFY' || action === 'RESOLVE_CHALLENGE' || action === 'REINSTATE') &&
    ctx.fingerprintHash !== undefined &&
    ctx.fingerprintHash !== record.fingerprintHash
  ) {
    return {
      allowed: false,
      fromState,
      errorCode: 'FINGERPRINT_MISMATCH',
      message: 'Provided fingerprintHash does not match enrolled device fingerprint',
    };
  }

  return {
    allowed: true,
    fromState,
    toState,
  };
}

export function transitionDeviceTrustRecord(
  record: DeviceTrustRecord,
  action: DeviceTrustAction,
  ctx: DeviceTrustTransitionContext,
  observability: DeviceTrustObservability = {}
): DeviceTrustRecord {
  const evaluation = evaluateDeviceTrustTransition(record, action, ctx);
  if (!evaluation.allowed || !evaluation.toState) {
    observability.metrics?.increment('device_trust.transition.denied_total', 1, {
      action,
      fromState: record.state,
      code: evaluation.errorCode ?? 'UNKNOWN',
    });
    observability.logger?.warn('device_trust.transition.denied', {
      deviceId: record.deviceId,
      action,
      fromState: record.state,
      errorCode: evaluation.errorCode,
      message: evaluation.message,
    });
    throw new DeviceTrustGuardError(
      evaluation.errorCode ?? 'ILLEGAL_TRANSITION',
      evaluation.message ?? 'Transition denied'
    );
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextVersion = record.version + 1;
  const toState = evaluation.toState;
  const nextExpiresAt =
    action === 'RE_ENROLL'
      ? new Date(nowMs + (ctx.ttlMs ?? DEFAULT_DEVICE_TRUST_TTL_MS)).toISOString()
      : record.expiresAt;

  const audit: DeviceTrustTransitionAudit = {
    action,
    fromState: record.state,
    toState,
    actorId: ctx.actorId.trim(),
    actorRole: ctx.actorRole,
    ...(ctx.reason ? { reason: ctx.reason.trim() } : {}),
    at: nowIso,
    version: nextVersion,
  };

  const next: DeviceTrustRecord = {
    ...record,
    state: toState,
    trustLevel: ctx.trustLevel ?? record.trustLevel,
    updatedAt: nowIso,
    lastSeenAt: nowIso,
    expiresAt: nextExpiresAt,
    version: nextVersion,
    lastVerifiedAt:
      action === 'VERIFY' || action === 'RESOLVE_CHALLENGE' || action === 'REINSTATE'
        ? nowIso
        : record.lastVerifiedAt,
    challengeReason:
      action === 'CHALLENGE'
        ? ctx.reason?.trim()
        : action === 'RESOLVE_CHALLENGE' || action === 'RE_ENROLL'
          ? undefined
          : record.challengeReason,
    revokedReason:
      action === 'REVOKE' ? (ctx.revokedReason ?? 'explicit') : record.revokedReason,
    history: [...record.history, audit],
  };

  observability.metrics?.increment('device_trust.transition.applied_total', 1, {
    action,
    fromState: record.state,
    toState,
  });
  observability.logger?.info('device_trust.transition.applied', {
    deviceId: next.deviceId,
    action,
    fromState: record.state,
    toState,
    version: nextVersion,
  });
  observability.onTransition?.(audit, next);
  return next;
}

export function isActorAuthorizedForAction(
  actorRole: DeviceTrustActorRole,
  action: DeviceTrustAction
): boolean {
  if (action === 'SUSPEND' || action === 'REINSTATE') {
    return actorRole === 'admin' || actorRole === 'security_system';
  }
  return true;
}
