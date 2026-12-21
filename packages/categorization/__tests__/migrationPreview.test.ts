import {
  createMigrationPreviewService,
  createMigrationPreviewToken,
  hashMigrationPreviewToken,
  MigrationPreviewError,
  tryVerifyMigrationPreviewToken,
  verifyMigrationPreviewToken,
} from '../migration_preview';

const NOW = 1_700_000_000_000;
const SECRET = 'unit-test-preview-secret';

function tokenFor(
  overrides: Partial<{ userId: string; migrationId: string; scope: 'migration:preview:read' }> = {},
): string {
  return createMigrationPreviewToken(
    {
      userId: 'user-1',
      migrationId: 'mig-1',
      scope: 'migration:preview:read',
      ...overrides,
    },
    SECRET,
    { now: () => NOW, ttlSeconds: 900, nonce: 'fixed-nonce' },
  );
}

describe('migration preview tokens', () => {
  it('round-trips a short-lived scoped token', () => {
    const token = tokenFor({ scope: 'migration:preview:read' });
    const payload = verifyMigrationPreviewToken(token, SECRET, { now: NOW + 1000 });
    expect(payload).toMatchObject({
      userId: 'user-1',
      migrationId: 'mig-1',
      scope: 'migration:preview:read',
      version: 1,
    });
    expect(payload.expiresAt).toBe(payload.issuedAt + 900);
    expect(hashMigrationPreviewToken(token)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects tampering, expiry, scope and subject confusion', () => {
    const token = tokenFor();
    expect(() => verifyMigrationPreviewToken(`${token.slice(0, -2)}aa`, SECRET, { now: NOW })).toThrow(
      MigrationPreviewError,
    );
    expect(() => verifyMigrationPreviewToken(token, 'other', { now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() => verifyMigrationPreviewToken(token, SECRET, { now: NOW + 2_000_000 })).toThrow(
      expect.objectContaining({ code: 'EXPIRED' }),
    );
    expect(() =>
      verifyMigrationPreviewToken(token, SECRET, {
        now: NOW,
        expectedScope: 'migration:preview:apply',
      }),
    ).toThrow(expect.objectContaining({ code: 'SCOPE_MISMATCH' }));
    expect(() =>
      verifyMigrationPreviewToken(token, SECRET, { now: NOW, expectedUserId: 'user-2' }),
    ).toThrow(expect.objectContaining({ code: 'SUBJECT_MISMATCH' }));
    expect(() =>
      verifyMigrationPreviewToken(token, SECRET, { now: NOW, expectedMigrationId: 'mig-9' }),
    ).toThrow(expect.objectContaining({ code: 'MIGRATION_MISMATCH' }));
  });

  it('enforces lifetime limits and returns a discriminated result', () => {
    expect(() =>
      createMigrationPreviewToken(
        { userId: 'u', migrationId: 'm', scope: 'migration:preview' },
        SECRET,
        { now: () => NOW, ttlSeconds: 2 * 60 * 60 },
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }));
    expect(tryVerifyMigrationPreviewToken('not.a.token', SECRET)).toMatchObject({
      ok: false,
      error: { code: expect.any(String) },
    });
  });
});

describe('migration preview service', () => {
  it('issues, verifies, revokes and records metrics', () => {
    const events: Array<{ type: string }> = [];
    const service = createMigrationPreviewService({
      secret: SECRET,
      now: () => NOW,
      onEvent: (event) => events.push(event),
    });

    const { token } = service.issue({
      userId: 'user-1',
      migrationId: 'mig-1',
      scope: 'migration:preview:read',
    });
    expect(service.verify(token, { expectedScope: 'migration:preview:read' }).ok).toBe(true);

    const payload = verifyMigrationPreviewToken(token, SECRET, { now: NOW });
    service.revoke(payload.nonce);
    expect(service.verify(token).ok).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['issued', 'verified', 'rejected']);
    expect(service.getMetrics()).toMatchObject({ issued: 1, verified: 1, rejected: 1 });
  });
});
