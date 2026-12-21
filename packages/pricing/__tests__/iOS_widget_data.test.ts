import {
  createWidgetDataService,
  DEFAULT_TIMELOCK_POLICY,
  signWidgetData,
  verifyWidgetData,
  WidgetDataError,
} from '../iOS_widget_data';

const NOW = 1_700_000_000_000;
const OP = 'operator-secret';
const DEV = 'device-secret';

describe('pricing iOS_widget_data', () => {
  it('sign + verify round-trip succeeds', () => {
    const bundle = signWidgetData('w1', 'u1', 'd1', OP, DEV, { now: NOW });
    expect(bundle.sig).toMatch(/^[a-f0-9]{64}$/);
    const result = verifyWidgetData(bundle, OP, DEV, 'd1', { now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.userId).toBe('u1');
      expect(result.claims.deviceId).toBe('d1');
    }
  });

  it('rejects with EXPIRED when now is past expiresAt', () => {
    const bundle = signWidgetData('w2', 'u2', 'd2', OP, DEV, { now: NOW, ttlSeconds: 60 });
    const result = verifyWidgetData(bundle, OP, DEV, 'd2', { now: NOW + 120_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('EXPIRED');
  });

  it('rejects with NOT_YET_VALID when now is before validFrom', () => {
    const bundle = signWidgetData('w3', 'u3', 'd3', OP, DEV, { now: NOW });
    const result = verifyWidgetData(bundle, OP, DEV, 'd3', { now: NOW - 60_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_YET_VALID');
  });

  it('rejects with SIGNATURE_MISMATCH when bundle is tampered', () => {
    const bundle = signWidgetData('w4', 'u4', 'd4', OP, DEV, { now: NOW });
    const result = verifyWidgetData({ ...bundle, sig: 'bad' }, OP, DEV, 'd4', { now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('SIGNATURE_MISMATCH');
  });

  it('rejects with SCOPE_DENIED for missing required scope', () => {
    const bundle = signWidgetData('w5', 'u5', 'd5', OP, DEV, {
      now: NOW,
      scopes: ['read:summary'],
    });
    const result = verifyWidgetData(bundle, OP, DEV, 'd5', {
      now: NOW,
      requiredScopes: ['read:renewals'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('SCOPE_DENIED');
  });

  it('rejects INVALID_INPUT for malformed bundle', () => {
    const result = verifyWidgetData(null as any, OP, DEV, 'd6', { now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_INPUT');
  });

  it('throws POLICY_VIOLATION for ttl below minimum', () => {
    expect(() =>
      signWidgetData('w6', 'u6', 'd6', OP, DEV, { now: NOW, ttlSeconds: 1 })
    ).toThrow(WidgetDataError);
  });

  it('service tracks metrics across sign/verify', () => {
    const service = createWidgetDataService({
      operatorSecret: OP,
      deviceSecretForId: () => DEV,
      now: () => NOW,
    });
    service.sign('w7', 'u7', 'd7');
    const bundle = service.sign('w8', 'u8', 'd8');
    service.verify(bundle, 'd8');
    expect(service.getMetrics()).toMatchObject({ signed: 2, verified: 1 });
    service.resetMetrics();
    expect(service.getMetrics()).toEqual({ signed: 0, verified: 0, rejected: 0 });
  });
});
