import {
  createDataExportService,
  DataExportError,
  tryVerifyDataExportToken as _unused_tryVerify,
  verifyDataExportToken as _unused_verify,
  type DataExportInput,
  type DataExportPayload,
  type DataExportScope,
} from './data_export_request';

const NOW = 1_700_000_000_000;
const SECRET = 'unit-test-export-secret';

function tokenFor(
  overrides: Partial<DataExportInput> = {},
  options: { now?: () => number; ttlSeconds?: number; nonce?: string } = {},
): { token: string; payload: any } {
  return createDataExportService({ secret: SECRET }).issue(
    { userId: 'user-1', jurisdiction: 'US', scope: 'data:export', ...overrides },
    options,
  );
}

describe('data export request signed audit trail', () => {
  describe('issue + verify round trip', () => {
    it('issues and verifies a scoped export token', () => {
      const { token, payload } = tokenFor({ scope: 'data:export:read' });
      const verified = createDataExportService({ secret: SECRET }).verify(token, { now: NOW + 1000 });
      expect(verified).toMatchObject({
        userId: 'user-1',
        jurisdiction: 'US',
        scope: 'data:export:read',
        version: 1,
      });
      expect(verified.expiresAt).toBe(verified.issuedAt + 900_000);
    });

    it('hashes token for audit trail', () => {
      const { token } = tokenFor();
      const hash = createDataExportService({ secret: SECRET }).hashToken(token);
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe('rejects tampering and expiry', () => {
    it('rejects tampered token', () => {
      const { token } = tokenFor();
      const service = createDataExportService({ secret: SECRET });
      expect(() => service.verify(`${token.slice(0, -2)}aa`, { now: NOW })).toThrow(DataExportError);
    });

    it('rejects wrong secret', () => {
      const { token } = tokenFor();
      const service = createDataExportService({ secret: 'other' });
      expect(() => service.verify(token, { now: NOW })).toThrow(
        expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
      );
    });

    it('rejects expired token', () => {
      const { token } = tokenFor({}, { ttlSeconds: 1 });
      const service = createDataExportService({ secret: SECRET });
      expect(() => service.verify(token, { now: NOW + 2_000_000 })).toThrow(
        expect.objectContaining({ code: 'EXPIRED' }),
      );
    });

    it('rejects scope mismatch', () => {
      const { token } = tokenFor({ scope: 'data:export:read' });
      const service = createDataExportService({ secret: SECRET });
      expect(() => service.verify(token, { now: NOW, expectedScope: 'data:export:full' })).toThrow(
        expect.objectContaining({ code: 'SCOPE_MISMATCH' }),
      );
    });

    it('rejects subject mismatch', () => {
      const { token } = tokenFor({ userId: 'user-1' });
      const service = createDataExportService({ secret: SECRET });
      expect(() => service.verify(token, { now: NOW, expectedUserId: 'user-2' })).toThrow(
        expect.objectContaining({ code: 'SUBJECT_MISMATCH' }),
      );
    });

    it('rejects jurisdiction mismatch', () => {
      const { token } = tokenFor({ jurisdiction: 'US' });
      const service = createDataExportService({ secret: SECRET });
      expect(() => service.verify(token, { now: NOW, expectedJurisdiction: 'EU' })).toThrow(
        expect.objectContaining({ code: 'JURISDICTION_MISMATCH' }),
      );
    });

    it('rejects already-used token (replay)', () => {
      const { token } = tokenFor();
      const service = createDataExportService({ secret: SECRET });
      service.verify(token, { now: NOW });
      expect(() => service.verify(token, { now: NOW })).toThrow(
        expect.objectContaining({ code: 'REVOKED' }),
      );
    });
  });

  describe('tryVerify', () => {
    it('returns ok false instead of throwing', () => {
      const { token } = tokenFor();
      const service = createDataExportService({ secret: 'other' });
      const result = service.tryVerify(token, { now: NOW });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('INVALID_SIGNATURE');
    });

    it('returns ok true for valid token', () => {
      const { token } = tokenFor();
      const service = createDataExportService({ secret: SECRET });
      const result = service.tryVerify(token, { now: NOW + 1000 });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.payload.userId).toBe('user-1');
    });
  });

  describe('jurisdictional category allowlists', () => {
    it('rejects marketing category for EU jurisdiction', () => {
      const service = createDataExportService({ secret: SECRET });
      expect(() =>
        service.issue({ userId: 'user-1', jurisdiction: 'EU', scope: 'data:export', dataCategories: ['profile', 'marketing'] }),
      ).toThrow(DataExportError);
    });

    it('allows marketing category for US jurisdiction', () => {
      const service = createDataExportService({ secret: SECRET });
      const { token } = service.issue({ userId: 'user-1', jurisdiction: 'US', scope: 'data:export', dataCategories: ['profile', 'marketing'] });
      expect(token).toBeDefined();
    });

    it('uses default categories when none provided', () => {
      const service = createDataExportService({ secret: SECRET });
      const { payload } = service.issue({ userId: 'user-1', jurisdiction: 'EU', scope: 'data:export' });
      expect(payload.dataCategories).not.toContain('marketing');
    });
  });

  describe('audit store integration', () => {
    it('records issued token hash in audit store', async () => {
      const records: any[] = [];
      const service = createDataExportService({
        secret: SECRET,
        auditStore: { record: (r) => { records.push(r); } },
      });
      const { token } = service.issue({ userId: 'user-1', jurisdiction: 'US', scope: 'data:export' });
      expect(records.length).toBe(1);
      expect(records[0].tokenHash).toBe(service.hashToken(token));
      expect(records[0].userId).toBe('user-1');
      expect(records[0].jurisdiction).toBe('US');
    });
  });
});
