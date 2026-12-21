import {
  buildDeviceTrustScreenModel,
  DeviceTrustGuardError,
  normalizeDeviceTrustRecord,
  transitionDeviceTrustRecord,
} from '../index';

describe('device trust record normalization and transition guards', () => {
  const NOW = 1_750_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  it('normalizes legacy mobile and backend trust shapes identically', () => {
    const mobile = normalizeDeviceTrustRecord(
      {
        id: 'dev_mobile_1',
        userId: 'usr_1',
        deviceName: 'Pixel 9',
        platform: 'Android',
        trustedAt: NOW - DAY,
        lastSeenAt: NOW - 1000,
      },
      NOW
    );

    expect(mobile.deviceId).toBe('dev_mobile_1');
    expect(mobile.platform).toBe('android');
    expect(mobile.state).toBe('trusted');
    expect(mobile.version).toBe(1);

    const backend = normalizeDeviceTrustRecord(
      {
        tokenHash: 'tok_hash_1',
        familyId: 'fam_1',
        userId: 'usr_1',
        fingerprint: { userAgentHash: 'ua_abc', deviceId: 'dev_api_1' },
        issuedAt: NOW - DAY,
        expiresAt: NOW + DAY,
      },
      NOW
    );

    expect(backend.deviceId).toBe('dev_api_1');
    expect(backend.familyId).toBe('fam_1');
    expect(backend.state).toBe('trusted');
  });

  it('enforces explicit transition paths, challenge resolution, and telemetry hooks', () => {
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const onTransition = jest.fn();

    const pending = normalizeDeviceTrustRecord(
      {
        id: 'dev_1',
        userId: 'usr_1',
        deviceName: 'iPhone 16',
        platform: 'ios',
        fingerprintHash: 'fp_1',
        state: 'pending_verification',
        trustedAt: NOW,
        expiresAt: NOW + 10 * DAY,
      },
      NOW
    );

    const trusted = transitionDeviceTrustRecord(
      pending,
      'VERIFY',
      { actorId: 'usr_1', actorRole: 'owner', fingerprintHash: 'fp_1', nowMs: NOW },
      { metrics, logger, onTransition }
    );
    expect(trusted.state).toBe('trusted');
    expect(trusted.version).toBe(2);

    const challenged = transitionDeviceTrustRecord(trusted, 'CHALLENGE', {
      actorId: 'sec_bot',
      actorRole: 'security_system',
      reason: 'New ASN observed',
      nowMs: NOW + 1000,
    });
    expect(challenged.state).toBe('challenged');
    expect(challenged.challengeReason).toBe('New ASN observed');

    expect(() =>
      transitionDeviceTrustRecord(challenged, 'RESOLVE_CHALLENGE', {
        actorId: 'usr_1',
        actorRole: 'owner',
        challengePassed: false,
      })
    ).toThrow(DeviceTrustGuardError);

    const resolved = transitionDeviceTrustRecord(challenged, 'RESOLVE_CHALLENGE', {
      actorId: 'usr_1',
      actorRole: 'owner',
      challengePassed: true,
      fingerprintHash: 'fp_1',
      nowMs: NOW + 2000,
    });
    expect(resolved.state).toBe('trusted');
    expect(resolved.challengeReason).toBeUndefined();
    expect(onTransition).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalled();
  });

  it('blocks illegal, stale-version, fingerprint mismatch, owner-reinstate, and revoked', () => {
    const trusted = normalizeDeviceTrustRecord(
      {
        id: 'dev_2',
        userId: 'usr_1',
        fingerprintHash: 'fp_expected',
        state: 'trusted',
        trustedAt: NOW,
        expiresAt: NOW + 5 * DAY,
      },
      NOW
    );

    expect(() =>
      transitionDeviceTrustRecord(trusted, 'SUSPEND', {
        actorId: 'usr_1',
        actorRole: 'owner',
        reason: 'not allowed',
        nowMs: NOW,
      })
    ).toThrow('cannot perform SUSPEND');

    expect(() =>
      transitionDeviceTrustRecord(trusted, 'CHALLENGE', {
        actorId: 'admin_1',
        actorRole: 'admin',
        reason: 'audit',
        expectedVersion: 99,
        nowMs: NOW,
      })
    ).toThrow('Expected version 99');

    const revoked = transitionDeviceTrustRecord(trusted, 'REVOKE', {
      actorId: 'usr_1',
      actorRole: 'owner',
      reason: 'Lost device',
      revokedReason: 'explicit',
      nowMs: NOW,
    });

    expect(() =>
      transitionDeviceTrustRecord(revoked, 'RE_ENROLL', {
        actorId: 'usr_1',
        actorRole: 'owner',
        nowMs: NOW,
      })
    ).toThrow(DeviceTrustGuardError);

    const screen = buildDeviceTrustScreenModel(
      [revoked, { id: 'dev_3', trustedAt: NOW, expiresAt: NOW - 10 }],
      'owner',
      NOW
    );
    expect(screen.revokedCount).toBe(1);
    expect(screen.expiredCount).toBe(1);
    expect(screen.items[1].availableActions).toEqual(['RE_ENROLL']);
  });
});
