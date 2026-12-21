export * from './types';
export * from './guards';

import {
  DEVICE_TRUST_TRANSITION_MATRIX,
  evaluateDeviceTrustTransition,
  isActorAuthorizedForAction,
  normalizeDeviceTrustRecord,
} from './guards';
import type {
  DeviceTrustAction,
  DeviceTrustActorRole,
  DeviceTrustRecord,
  DeviceTrustScreenItem,
  DeviceTrustScreenModel,
  RawDeviceTrustInput,
} from './types';

export function getAvailableDeviceTrustActions(
  record: DeviceTrustRecord,
  actorRole: DeviceTrustActorRole = 'owner',
  nowMs: number = Date.now()
): DeviceTrustAction[] {
  const candidates = Object.keys(
    DEVICE_TRUST_TRANSITION_MATRIX[record.state]
  ) as DeviceTrustAction[];

  return candidates.filter((action) => {
    if (!isActorAuthorizedForAction(actorRole, action)) {
      return false;
    }
    const expiresMs = Date.parse(record.expiresAt);
    if (
      Number.isFinite(expiresMs) &&
      expiresMs <= nowMs &&
      action !== 'EXPIRE' &&
      action !== 'REVOKE' &&
      action !== 'RE_ENROLL'
    ) {
      return false;
    }
    return true;
  });
}

export function buildDeviceTrustScreenModel(
  inputs: ReadonlyArray<RawDeviceTrustInput>,
  actorRole: DeviceTrustActorRole = 'owner',
  nowMs: number = Date.now()
): DeviceTrustScreenModel {
  const normalized = inputs
    .map((item) => normalizeDeviceTrustRecord(item, nowMs))
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));

  let trustedCount = 0;
  let challengedCount = 0;
  let suspendedCount = 0;
  let revokedCount = 0;
  let expiredCount = 0;

  const items: DeviceTrustScreenItem[] = normalized.map((record) => {
    if (record.state === 'trusted') trustedCount += 1;
    if (record.state === 'challenged') challengedCount += 1;
    if (record.state === 'suspended') suspendedCount += 1;
    if (record.state === 'revoked') revokedCount += 1;
    if (record.state === 'expired') expiredCount += 1;

    return {
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      platform: record.platform,
      state: record.state,
      trustLevel: record.trustLevel,
      lastSeenAt: record.lastSeenAt,
      expiresAt: record.expiresAt,
      isActive: record.state === 'trusted',
      isAttentionRequired:
        record.state === 'pending_verification' ||
        record.state === 'challenged' ||
        record.state === 'suspended',
      availableActions: getAvailableDeviceTrustActions(record, actorRole, nowMs),
    };
  });

  return {
    total: items.length,
    trustedCount,
    challengedCount,
    suspendedCount,
    revokedCount,
    expiredCount,
    items,
  };
}

export { evaluateDeviceTrustTransition };
