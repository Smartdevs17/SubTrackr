import { runCalendarSyncJob } from '../../../../workers/src/jobs/calendar_sync/index';
import { CalendarSyncService } from '../../../calendar/domain/CalendarSyncService';

function makeToken(payload: Record<string, unknown>): string {
  const enc = (obj: any) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.sig`;
}

describe('calendar sync hardening', () => {
  const baseAuth = {
    audience: 'subtrackr-calendar-sync',
    issuers: ['https://auth.subtrackr.test'],
    allowedOrigins: ['https://app.subtrackr.test'],
    requiredScopes: ['calendar:sync'],
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    verifyToken: async (token: string) => {
      const part = token.split('.')[1];
      return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    },
  };

  const goodReq = (overrides: any = {}) => ({
    headers: {
      authorization: `Bearer ${makeToken({ sub: 'user_1', iss: 'https://auth.subtrackr.test', aud: 'subtrackr-calendar-sync', scope: 'calendar:sync', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) })}`,
      origin: 'https://app.subtrackr.test',
      ...(overrides.headers || {}),
    },
  });

  test('rejects missing token', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const res = await runCalendarSyncJob({ connectionId: conn.id, request: { headers: { origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth });
    expect(res).toEqual({ ok: false, status: 401, error: 'missing_token' });
  });

  test('rejects disallowed origin', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const res = await runCalendarSyncJob({ connectionId: conn.id, request: goodReq({ headers: { origin: 'https://evil.test' } }) as any }, { syncService, auth: baseAuth });
    expect(res.error).toBe('origin_not_allowed');
    expect(res.status).toBe(403);
  });

  test('rejects wrong audience', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const bad = makeToken({ sub: 'user_1', iss: 'https://auth.subtrackr.test', aud: 'other', scope: 'calendar:sync', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) });
    const res = await runCalendarSyncJob({ connectionId: conn.id, request: { headers: { authorization: `Bearer ${bad}`, origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth });
    expect(res.error).toBe('invalid_audience');
  });

  test('rejects wrong issuer / missing scope / expired', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const badIss = makeToken({ sub: 'user_1', iss: 'https://evil-iss.test', aud: 'subtrackr-calendar-sync', scope: 'calendar:sync', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) });
    const badScope = makeToken({ sub: 'user_1', iss: 'https://auth.subtrackr.test', aud: 'subtrackr-calendar-sync', scope: 'profile:read', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) });
    const expired = makeToken({ sub: 'user_1', iss: 'https://auth.subtrackr.test', aud: 'subtrackr-calendar-sync', scope: 'calendar:sync', exp: Math.floor(Date.parse('2025-12-31T23:00:00Z') / 1000) });
    await expect(runCalendarSyncJob({ connectionId: conn.id, request: { headers: { authorization: `Bearer ${badIss}`, origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth })).resolves.toMatchObject({ error: 'invalid_issuer' });
    await expect(runCalendarSyncJob({ connectionId: conn.id, request: { headers: { authorization: `Bearer ${badScope}`, origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth })).resolves.toMatchObject({ error: 'insufficient_scope', status: 403 });
    await expect(runCalendarSyncJob({ connectionId: conn.id, request: { headers: { authorization: `Bearer ${expired}`, origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth })).resolves.toMatchObject({ error: 'token_expired' });
  });

  test('rejects owner mismatch (confused deputy)', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const other = makeToken({ sub: 'user_OTHER', iss: 'https://auth.subtrackr.test', aud: 'subtrackr-calendar-sync', scope: 'calendar:sync', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) });
    const res = await runCalendarSyncJob({ connectionId: conn.id, request: { headers: { authorization: `Bearer ${other}`, origin: 'https://app.subtrackr.test' } } }, { syncService, auth: baseAuth });
    expect(res).toMatchObject({ ok: false, status: 403, error: 'forbidden_owner_mismatch' });
  });

  test('allows valid request and syncs', async () => {
    const syncService = new CalendarSyncService();
    const conn = syncService.createConnection('user_1', 'google', 'tok', 'rtok', 'u@example.com', 'cal_1');
    const good = { headers: { authorization: `Bearer ${makeToken({ sub: 'user_1', iss: 'https://auth.subtrackr.test', aud: 'subtrackr-calendar-sync', scope: 'calendar:sync', exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000) })}`, origin: 'https://app.subtrackr.test' } };
    const res = await runCalendarSyncJob({ connectionId: conn.id, request: good as any, remoteChanges: [] }, { syncService, auth: baseAuth });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.synced).toBeDefined();
  });
});
