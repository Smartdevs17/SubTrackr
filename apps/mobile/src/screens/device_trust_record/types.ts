export type DevicePlatform = 'ios' | 'android' | 'web' | 'unknown';

export type DeviceTrustState =
  | 'pending_verification'
  | 'trusted'
  | 'challenged'
  | 'suspended'
  | 'revoked'
  | 'expired';

export type DeviceTrustLevel = 'low' | 'standard' | 'high';

export type DeviceTrustAction =
  | 'VERIFY'
  | 'CHALLENGE'
  | 'RESOLVE_CHALLENGE'
  | 'SUSPEND'
  | 'REINSTATE'
  | 'REVOKE'
  | 'EXPIRE'
  | 'RE_ENROLL';

export type DeviceTrustActorRole = 'owner' | 'admin' | 'security_system';

export type DeviceRevocationReason = 'used' | 'device_mismatch' | 'explicit' | 'family_breach';

export interface LegacyMobileDeviceInput {
  id: string;
  userId?: string;
  deviceName?: string;
  platform?: string;
  fingerprintHash?: string;
  trustedAt?: number | string;
  lastSeenAt?: number | string;
  expiresAt?: number | string;
  state?: DeviceTrustState;
  revokedAt?: number | string;
  revokedReason?: DeviceRevocationReason;
  trustLevel?: DeviceTrustLevel;
  version?: number;
}

export interface LegacyBackendTrustInput {
  tokenHash?: string;
  familyId?: string;
  userId: string;
  fingerprint: {
    userAgentHash: string;
    ipHint?: string;
    deviceId?: string;
  };
  issuedAt: string | Date | number;
  expiresAt: string | Date | number;
  revokedAt?: string | Date | number;
  revokedReason?: DeviceRevocationReason;
}

export type RawDeviceTrustInput =
  | LegacyMobileDeviceInput
  | LegacyBackendTrustInput
  | DeviceTrustRecord;

export interface DeviceTrustTransitionAudit {
  action: DeviceTrustAction;
  fromState: DeviceTrustState;
  toState: DeviceTrustState;
  actorId: string;
  actorRole: DeviceTrustActorRole;
  reason?: string;
  at: string;
  version: number;
}

export interface DeviceTrustRecord {
  deviceId: string;
  userId: string;
  deviceName: string;
  platform: DevicePlatform;
  fingerprintHash: string;
  familyId?: string;
  state: DeviceTrustState;
  trustLevel: DeviceTrustLevel;
  enrolledAt: string;
  updatedAt: string;
  lastVerifiedAt?: string;
  lastSeenAt: string;
  expiresAt: string;
  challengeReason?: string;
  revokedReason?: DeviceRevocationReason;
  version: number;
  history: DeviceTrustTransitionAudit[];
}

export interface DeviceTrustTransitionContext {
  actorId: string;
  actorRole: DeviceTrustActorRole;
  reason?: string;
  fingerprintHash?: string;
  challengePassed?: boolean;
  revokedReason?: DeviceRevocationReason;
  trustLevel?: DeviceTrustLevel;
  expectedVersion?: number;
  nowMs?: number;
  ttlMs?: number;
}

export interface DeviceTrustLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface DeviceTrustMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface DeviceTrustObservability {
  logger?: DeviceTrustLogger;
  metrics?: DeviceTrustMetrics;
  onTransition?: (audit: DeviceTrustTransitionAudit, record: DeviceTrustRecord) => void;
}

export interface DeviceTrustTransitionEvaluation {
  allowed: boolean;
  fromState: DeviceTrustState;
  toState?: DeviceTrustState;
  errorCode?: DeviceTrustGuardErrorCode;
  message?: string;
}

export type DeviceTrustGuardErrorCode =
  | 'INVALID_RECORD'
  | 'ILLEGAL_TRANSITION'
  | 'STALE_VERSION'
  | 'FINGERPRINT_MISMATCH'
  | 'UNAUTHORIZED_ACTOR'
  | 'CHALLENGE_REQUIRED'
  | 'REASON_REQUIRED'
  | 'EXPIRED_RECORD';

export class DeviceTrustGuardError extends Error {
  readonly code: DeviceTrustGuardErrorCode;

  constructor(code: DeviceTrustGuardErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'DeviceTrustGuardError';
  }
}

export interface DeviceTrustScreenItem {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  state: DeviceTrustState;
  trustLevel: DeviceTrustLevel;
  lastSeenAt: string;
  expiresAt: string;
  isActive: boolean;
  isAttentionRequired: boolean;
  availableActions: DeviceTrustAction[];
}

export interface DeviceTrustScreenModel {
  total: number;
  trustedCount: number;
  challengedCount: number;
  suspendedCount: number;
  revokedCount: number;
  expiredCount: number;
  items: DeviceTrustScreenItem[];
}
