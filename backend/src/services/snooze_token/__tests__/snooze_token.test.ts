import { readSnoozeTokenFromUrl } from '../../../../../apps/web/app/snooze_token';
import { SNOOZE_TOKEN_HEADER } from '../../../../../ml-service/app/snooze_token';
import {
  registerSnoozeTokenRoutes,
  type SnoozeRouteRequest,
  type SnoozeRouteResponse,
  type SnoozeRouter,
} from '../../../routes/snooze_token';
import {
  createMemorySnoozeStateStore,
  createSnoozeTokenService,
  SnoozeServiceError,
} from '../index';

const SECRET = 'self-serve-snooze-test-secret-32b!';
const BASE_URL = 'https://app.subtrackr.io';

function makeObservabilityHarness() {
  const logs: { level: string; message: string; meta?: Record<string, unknown> }[] = [];
  const counters: { name: string; value: number; tags?: Record<string, string> }[] = [];
  const timings: { name: string; ms: number; tags?: Record<string, string> }[] = [];
  const gauges: { name: string; value: number }[] = [];
  const spans: {
    name: string;
    ended: boolean;
    attrs: Record<string, unknown>;
    errors: Error[];
  }[] = [];

  return {
    logs,
    counters,
    timings,
    gauges,
    spans,
    logger: {
      info: (message: string, meta?: Record<string, unknown>) =>
        logs.push({ level: 'info', message, meta }),
      warn: (message: string, meta?: Record<string, unknown>) =>
        logs.push({ level: 'warn', message, meta }),
      error: (message: string, meta?: Record<string, unknown>) =>
        logs.push({ level: 'error', message, meta }),
    },
    metrics: {
      increment: (name: string, value = 1, tags?: Record<string, string>) =>
        counters.push({ name, value, tags }),
      timing: (name: string, ms: number, tags?: Record<string, string>) =>
        timings.push({ name, ms, tags }),
      gauge: (name: string, value: number) => gauges.push({ name, value }),
    },
    tracer: {
      startSpan: (name: string, attributes: Record<string, unknown> = {}) => {
        const entry = { name, ended: false, attrs: { ...attributes }, errors: [] as Error[] };
        spans.push(entry);
        return {
          setAttribute: (k: string, v: unknown) => {
            entry.attrs[k] = v;
          },
          recordError: (err: Error) => {
            entry.errors.push(err);
          },
          end: () => {
            entry.ended = true;
          },
        };
      },
    },
  };
}

describe('SnoozeTokenService (self-serve flows)', () => {
  let clockMs = 1_760_000_000_000;

  beforeEach(() => {
    clockMs = 1_760_000_000_000;
  });

  it('validates service configuration on creation', () => {
    expect(() => createSnoozeTokenService({ secret: '', baseUrl: BASE_URL })).toThrow(
      SnoozeServiceError
    );
    expect(() => createSnoozeTokenService({ secret: SECRET, baseUrl: '   ' })).toThrow(
      /baseUrl/
    );
  });

  it('issues a fragment-safe self-serve link, redeems idempotently, cancels, and never logs raw tokens', async () => {
    const obs = makeObservabilityHarness();
    const service = createSnoozeTokenService({
      secret: SECRET,
      baseUrl: BASE_URL,
      now: () => clockMs,
      logger: obs.logger,
      metrics: obs.metrics,
      tracer: obs.tracer,
    });

    const issued = await service.issueSelfServeToken({
      userId: 'usr_self_serve_42',
      scope: 'renewal-reminders',
      tier: 'pro',
      durationSeconds: 7200,
      reason: 'traveling offline',
    });

    expect(issued.url).toContain('https://app.subtrackr.io/snooze?scope=renewal-reminders#token=');
    expect(readSnoozeTokenFromUrl(issued.url)).toBe(issued.token);
    expect(await service.isScopeSnoozed('usr_self_serve_42', 'renewal-reminders')).toBe(false);

    const firstRedeem = await service.redeemSelfServeToken({
      token: issued.token,
      scope: 'renewal-reminders',
      expectedUserId: 'usr_self_serve_42',
    });
    expect(firstRedeem.replayed).toBe(false);
    expect(firstRedeem.record.snoozeUntilSeconds).toBe(issued.expiresAtSeconds);
    expect(await service.isScopeSnoozed('usr_self_serve_42', 'renewal-reminders')).toBe(true);

    // Idempotent replay returns identical record without duplicating metrics
    const secondRedeem = await service.redeemSelfServeToken({
      token: issued.token,
      scope: 'renewal-reminders',
    });
    expect(secondRedeem.replayed).toBe(true);
    expect(secondRedeem.record).toEqual(firstRedeem.record);

    // Self-serve cancel clears active snooze immediately
    expect(await service.cancelSnooze('usr_self_serve_42', 'renewal-reminders')).toBe(true);
    expect(await service.cancelSnooze('usr_self_serve_42', 'renewal-reminders')).toBe(false);
    expect(await service.isScopeSnoozed('usr_self_serve_42', 'renewal-reminders')).toBe(false);

    // Verify observability emitted metrics/spans/logs and never leaked raw token or userId
    expect(obs.spans.every((s) => s.ended)).toBe(true);
    expect(obs.counters.some((c) => c.name === 'snooze_token.self_serve.issued_total')).toBe(true);
    expect(obs.counters.some((c) => c.name === 'snooze_token.self_serve.redeemed_total')).toBe(true);
    expect(obs.counters.some((c) => c.name === 'snooze_token.self_serve.replayed_total')).toBe(true);
    expect(obs.counters.some((c) => c.name === 'snooze_token.self_serve.cancelled_total')).toBe(true);
    const serializedLogs = JSON.stringify(obs.logs);
    expect(serializedLogs).not.toContain(issued.token);
    expect(serializedLogs).not.toContain('usr_self_serve_42');
  });

  it('enforces tier policy, cooldown, active quota, revocation, and intent bounds', async () => {
    const service = createSnoozeTokenService({
      secret: SECRET,
      baseUrl: BASE_URL,
      now: () => clockMs,
    });

    await expect(
      service.issueSelfServeToken({
        userId: 'usr_free',
        scope: 'billing-dunning',
        tier: 'free',
      })
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    const tok1 = await service.issueSelfServeToken({
      userId: 'usr_free',
      scope: 'renewal-reminders',
      tier: 'free',
    });

    // Immediate re-issue on same scope hits 12h free-tier cooldown
    await expect(
      service.issueSelfServeToken({
        userId: 'usr_free',
        scope: 'renewal-reminders',
        tier: 'free',
      })
    ).rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE' });

    // Revoking by hash blocks redemption
    expect(await service.revokeTokenByHash(tok1.tokenHash)).toBe(true);
    expect(await service.revokeTokenByHash(tok1.tokenHash)).toBe(false);
    await expect(
      service.redeemSelfServeToken({ token: tok1.token, scope: 'renewal-reminders' })
    ).rejects.toMatchObject({ code: 'TOKEN_REVOKED' });

    // Advance past cooldown and test intent mismatch + expired token
    clockMs += 13 * 3600 * 1000;
    const tok2 = await service.issueSelfServeToken({
      userId: 'usr_free',
      scope: 'weekly-digest',
      tier: 'free',
      durationSeconds: 3600,
    });

    await expect(
      service.redeemSelfServeToken({
        token: tok2.token,
        scope: 'weekly-digest',
        snoozeUntilSeconds: tok2.expiresAtSeconds + 60,
      })
    ).rejects.toMatchObject({ code: 'INTENT_MISMATCH' });

    await expect(
      service.redeemSelfServeToken({
        token: tok2.token,
        scope: 'renewal-reminders',
      })
    ).rejects.toMatchObject({ code: 'INTENT_MISMATCH' });

    clockMs += 4000 * 1000;
    await expect(
      service.redeemSelfServeToken({ token: tok2.token, scope: 'weekly-digest' })
    ).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  it('integrates cleanly with registerSnoozeTokenRoutes preview and redeem handlers', async () => {
    const handlers = new Map<string, (req: SnoozeRouteRequest, res: SnoozeRouteResponse) => Promise<void>>();
    const router: SnoozeRouter = {
      post: (path, handler) => {
        handlers.set(path, handler);
      },
    };
    const service = createSnoozeTokenService({
      secret: SECRET,
      baseUrl: BASE_URL,
      store: createMemorySnoozeStateStore(8),
      now: () => clockMs,
    });
    registerSnoozeTokenRoutes(router, {
      secret: SECRET,
      now: () => clockMs,
      applySnooze: (input) => service.applySnooze(input),
    });

    const issued = await service.issueSelfServeToken({
      userId: 'usr_route_1',
      scope: 'price-alerts',
      tier: 'pro',
      durationSeconds: 7200,
    });
    const tokenFromUrl = readSnoozeTokenFromUrl(issued.url)!;

    const invoke = async (path: string, body?: unknown) => {
      let statusCode = 200;
      let payload: unknown;
      const res: SnoozeRouteResponse = {
        status(c) {
          statusCode = c;
          return res;
        },
        json(b) {
          payload = b;
        },
        setHeader() {
          /* no-op */
        },
      };
      await handlers.get(path)!({
        ip: '203.0.113.10',
        headers: { [SNOOZE_TOKEN_HEADER]: tokenFromUrl },
        body,
      }, res);
      return { statusCode, payload };
    };

    const preview = await invoke('/snooze-tokens/preview');
    expect(preview.statusCode).toBe(200);
    expect(preview.payload).toMatchObject({
      data: { scope: 'price-alerts', redeemed: false },
    });

    const shortenedUntil = issued.issuedAtSeconds + 3600;
    const redeem = await invoke('/snooze-tokens/redeem', {
      scope: 'price-alerts',
      snoozeUntil: shortenedUntil,
    });
    expect(redeem.statusCode).toBe(200);
    expect(redeem.payload).toEqual({
      data: { scope: 'price-alerts', snoozedUntil: shortenedUntil, replayed: false },
    });

    const active = await service.listActiveSnoozes('usr_route_1');
    expect(active).toHaveLength(1);
    expect(active[0]?.snoozeUntilSeconds).toBe(shortenedUntil);

    // Advance past shortenedUntil and verify automatic expiry pruning
    clockMs += 3601 * 1000;
    expect(await service.isScopeSnoozed('usr_route_1', 'price-alerts')).toBe(false);
  });
});
