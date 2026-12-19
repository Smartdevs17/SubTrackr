import {
  createGuestAccessLink,
  createInMemoryGuestAccessLinkStore,
  GuestAccessError,
  GuestAccessLinkService,
  hashGuestAccessToken,
} from '../index';

describe('guest access link', () => {
  it('creates a link and returns a one-time raw token', async () => {
    const store = createInMemoryGuestAccessLinkStore();
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const svc = new GuestAccessLinkService(store, {
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      metrics,
      logger,
    });

    const result = await svc.create({
      id: 'gal_1',
      resourceType: 'subscription',
      resourceId: 'sub_1',
      createdBy: 'user_1',
      scopes: ['read:subscription', 'read:invoices'],
      ttlMinutes: 30,
    });

    expect(result.token).toEqual(expect.any(String));
    expect(result.link.id).toBe('gal_1');
    expect(result.link.tokenHash).toBeUndefined();
    expect(result.link.expiresAt).toBe('2026-01-01T00:30:00.000Z');
    expect(hashGuestAccessToken(result.token)).toHaveLength(64);
    expect(store.all()[0].tokenHash).toBe(hashGuestAccessToken(result.token));
    expect(metrics.increment).toHaveBeenCalledWith('guest_access_link.created_total', 1, {
      resourceType: 'subscription',
    });
  });

  it('resolves a valid token for an allowed scope and tracks use', async () => {
    const store = createInMemoryGuestAccessLinkStore();
    const svc = new GuestAccessLinkService(store, {
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    const created = await svc.create({
      id: 'gal_1',
      resourceType: 'subscription',
      resourceId: 'sub_1',
      createdBy: 'user_1',
      scopes: ['read:subscription'],
      ttlMinutes: 10,
    });

    const resolved = await svc.resolve(
      created.token,
      'read:subscription',
      new Date('2026-01-01T00:05:00.000Z')
    );
    expect(resolved.resourceId).toBe('sub_1');
    expect(resolved.useCount).toBe(1);
    expect(resolved.lastUsedAt).toBe('2026-01-01T00:05:00.000Z');
  });

  it('rejects scope violations, expiry, revocation, and overuse', async () => {
    const store = createInMemoryGuestAccessLinkStore();
    const svc = new GuestAccessLinkService(store, {
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    const created = await svc.create({
      id: 'gal_1',
      resourceType: 'subscription',
      resourceId: 'sub_1',
      createdBy: 'user_1',
      scopes: ['read:subscription'],
      ttlMinutes: 5,
      maxUses: 1,
    });

    await expect(
      svc.resolve(created.token, 'read:invoices', new Date('2026-01-01T00:01:00.000Z'))
    ).rejects.toMatchObject({
      code: 'SCOPE_DENIED',
    });
    await svc.resolve(created.token, 'read:subscription', new Date('2026-01-01T00:01:00.000Z'));
    await expect(
      svc.resolve(created.token, 'read:subscription', new Date('2026-01-01T00:01:30.000Z'))
    ).rejects.toMatchObject({
      code: 'MAX_USES_EXCEEDED',
    });

    const expired = await svc.create({
      id: 'gal_2',
      resourceType: 'subscription',
      resourceId: 'sub_1',
      createdBy: 'user_1',
      scopes: ['read:subscription'],
      ttlMinutes: 5,
    });
    await expect(
      svc.resolve(expired.token, 'read:subscription', new Date('2026-01-01T00:06:00.000Z'))
    ).rejects.toMatchObject({
      code: 'EXPIRED',
    });

    const revoked = await svc.create({
      id: 'gal_3',
      resourceType: 'subscription',
      resourceId: 'sub_1',
      createdBy: 'user_1',
      scopes: ['read:subscription'],
      ttlMinutes: 5,
    });
    await svc.revoke('gal_3');
    await expect(
      svc.resolve(revoked.token, 'read:subscription', new Date('2026-01-01T00:01:00.000Z'))
    ).rejects.toMatchObject({
      code: 'REVOKED',
    });
  });

  it('validates input', () => {
    expect(() =>
      createGuestAccessLink({
        id: '',
        resourceType: 'subscription',
        resourceId: 'sub_1',
        createdBy: 'u',
        scopes: ['read:subscription'],
      })
    ).toThrow(GuestAccessError);
    expect(() =>
      createGuestAccessLink({
        id: 'x',
        resourceType: 'subscription',
        resourceId: 'sub_1',
        createdBy: 'u',
        scopes: [],
      })
    ).toThrow('scopes must be a non-empty array');
  });
});
