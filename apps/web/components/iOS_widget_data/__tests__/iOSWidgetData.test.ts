import {
  createWidgetDataComponent,
  DEFAULT_TIMELOCK_POLICY,
  WidgetDataError,
  type WidgetDataComponentEvent,
  type WidgetDataFormValues,
} from '../index';

const NOW = 1_700_000_000_000;
const OPERATOR_SECRET = 'operator-secret-key';
const DEVICE_SECRET_1 = 'device-secret-key-1';

const deviceSecretForId = (deviceId: string): string =>
  deviceId === 'device-1' ? DEVICE_SECRET_1 : 'device-secret-key-other';

const defaults: WidgetDataFormValues = {
  widgetId: 'widget-abc',
  userId: 'user-123',
  deviceId: 'device-1',
  scopes: ['read:summary'],
};

describe('iOS widget data component', () => {
  it('signs a valid request and verifies the resulting bundle', () => {
    const events: WidgetDataComponentEvent[] = [];
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
      onEvent: (event) => events.push(event),
    });

    const signResult = component.sign(defaults);
    expect(signResult.valid).toBe(true);
    expect(signResult.bundle?.widgetId).toBe('widget-abc');
    expect(signResult.bundle?.scopes).toContain('read:summary');
    expect(signResult.bundle?.validFrom).toBe(NOW);

    const verifyResult = component.verify(signResult.bundle!, 'device-1');
    expect(verifyResult.valid).toBe(true);
    expect(verifyResult.claims?.userId).toBe('user-123');
    expect(events.map((e) => e.type)).toEqual(['signed', 'verified']);
  });

  it('rejects an expired bundle', () => {
    // Sign at NOW with 60s ttl → validUntil = NOW + 60_000
    const signingComponent = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    const { bundle } = signingComponent.sign(defaults, { ttlSeconds: 60 });

    // Verify 200s later — well past validUntil + skew (60s + 10s skew)
    const verifyingComponent = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW + 200_000,
    });
    const result = verifyingComponent.verify(bundle!, 'device-1');
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.token).toContain('expired');
  });

  it('rejects a tampered bundle', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    const { bundle } = component.sign(defaults);
    const result = component.verify({ ...bundle!, sig: 'bad-sig' }, 'device-1');
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.token).toContain('multi-sig');
  });

  it('rejects disallowed scopes on sign', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    const result = component.sign({ ...defaults, scopes: ['write:all' as any] });
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.scopes).toContain('not allowed');
  });

  it('rejects a ttl that violates policy', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    // ttl below minimum
    const tooShort = component.sign(defaults, { ttlSeconds: 1 });
    expect(tooShort.valid).toBe(false);
    expect(Object.values(tooShort.fieldErrors ?? {}).join(' ')).toContain('least');

    // ttl above maximum (default max is 300s)
    const tooLong = component.sign(defaults, { ttlSeconds: 99_999 });
    expect(tooLong.valid).toBe(false);
    expect(Object.values(tooLong.fieldErrors ?? {}).join(' ')).toContain('exceed');
  });

  it('requires a matching scope when verifying', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    const { bundle } = component.sign(defaults, { scopes: ['read:summary'] });
    const result = component.verify(bundle!, 'device-1', { requiredScopes: ['read:renewals'] });
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.scopes).toContain('read:renewals');
  });

  it('tracks metrics and allows reset', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      now: () => NOW,
    });
    // Success → signed: 1
    component.sign(defaults);
    // Sign a bundle then verify with wrong device id to trigger rejection
    const { bundle } = component.sign({ ...defaults, widgetId: 'w2' });
    // Verifying with a device whose secret doesn't match → signature mismatch
    component.verify(bundle!, 'device-99'); // device-99 → different secret → sig mismatch → rejected

    expect(component.getMetrics()).toMatchObject({ signed: 2, rejected: 1 });
    component.resetMetrics();
    expect(component.getMetrics()).toEqual({ signed: 0, verified: 0, rejected: 0 });
  });

  it('applies a custom policy', () => {
    const component = createWidgetDataComponent({
      operatorSecret: OPERATOR_SECRET,
      deviceSecretForId,
      policy: { ...DEFAULT_TIMELOCK_POLICY, maxTtlSeconds: 60, minTtlSeconds: 10 },
      now: () => NOW,
    });
    // ttl above custom max
    const tooLong = component.sign(defaults, { ttlSeconds: 61 });
    expect(tooLong.valid).toBe(false);
    expect(Object.values(tooLong.fieldErrors ?? {}).join(' ')).toContain('exceed');

    // ttl within custom policy
    const ok = component.sign(defaults, { ttlSeconds: 50 });
    expect(ok.valid).toBe(true);
  });

  it('WidgetDataError carries the right code and name', () => {
    const error = new WidgetDataError('EXPIRED', 'it expired');
    expect(error.code).toBe('EXPIRED');
    expect(error.name).toBe('WidgetDataError');
    expect(error).toBeInstanceOf(Error);
  });
});
