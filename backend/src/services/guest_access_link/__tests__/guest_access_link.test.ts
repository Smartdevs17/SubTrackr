import { hashGuestAccessToken } from '../../../../../packages/subscriptions/guest_access_link';
import {
  bootGuestAccessLinks,
  classifyGuestAccessLinkRecord,
  GuestAccessBootError,
  sourceFromPagedLoader,
  sourceFromRecords,
  type GuestAccessLinkPage,
  type GuestAccessLinkSource,
  type GuestAccessLinkSourceRecord,
} from '../index';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const LATER = '2026-06-02T00:00:00.000Z';
const EARLIER = '2026-05-01T00:00:00.000Z';

function tok(n: number): string {
  return `guest_token_${n}_`.padEnd(43, 'x');
}

function rec(n: number, overrides: Partial<GuestAccessLinkSourceRecord> = {}): GuestAccessLinkSourceRecord {
  return {
    id: `gal_${n}`,
    tokenHash: hashGuestAccessToken(tok(n)),
    resourceId: `sub_${n}`,
    expiresAt: LATER,
    scopes: ['read:subscription'],
    ...overrides,
  };
}

const fixedClock = () => NOW;

async function expectBootError(p: Promise<unknown>, code: string): Promise<GuestAccessBootError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(GuestAccessBootError);
    expect((err as GuestAccessBootError).code).toBe(code);
    return err as GuestAccessBootError;
  }
  throw new Error(`expected GuestAccessBootError ${code}`);
}

function failingAfterFirstPage(): GuestAccessLinkSource {
  return () => ({
    [Symbol.asyncIterator]: () => {
      let calls = 0;
      return {
        next: async (): Promise<IteratorResult<GuestAccessLinkPage>> => {
          calls += 1;
          if (calls === 1) return { done: false, value: [rec(1)] };
          throw new Error('db down');
        },
      };
    },
  });
}

describe('bootGuestAccessLinks (inline at worker boot)', () => {
  it('inlines active links across pages and resolves in-memory', async () => {
    const registry = await bootGuestAccessLinks({
      source: sourceFromRecords([rec(1), rec(2, { region: 'EU' }), rec(3)], 2),
      now: fixedClock,
    });
    const snap = registry.snapshot();
    expect(snap.version).toBe(1);
    expect(snap.degraded).toBe(false);
    expect(snap.size).toBe(3);
    expect(snap.stats).toMatchObject({ loaded: 3, inlined: 3, pages: 2, skippedInvalid: 0 });
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.stats)).toBe(true);

    const res = registry.resolve(tok(2));
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') throw new Error('unreachable');
    expect(res.link).toMatchObject({ id: 'gal_2', resourceId: 'sub_2', region: 'EU' });
    expect(Object.isFrozen(res.link)).toBe(true);
    expect(JSON.stringify(res.link)).not.toContain(tok(2));
    expect(snap.get(hashGuestAccessToken(tok(1)))?.id).toBe('gal_1');
  });

  it('does not touch the source on resolve', async () => {
    const source = jest.fn(sourceFromRecords([rec(1)]));
    const registry = await bootGuestAccessLinks({ source, now: fixedClock });
    for (let i = 0; i < 5; i += 1) registry.resolve(tok(1));
    expect(source).toHaveBeenCalledTimes(1);
  });

  it('skips invalid, expired, revoked and exhausted records', async () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const registry = await bootGuestAccessLinks({
      source: sourceFromRecords([
        rec(1),
        rec(2, { expiresAt: EARLIER }),
        rec(3, { revokedAt: EARLIER }),
        rec(4, { maxUses: 2, useCount: 2 }),
        rec(5, { tokenHash: 'not-a-hash' }),
        rec(6, { expiresAt: 'garbage' }),
        rec(7, { scopes: ['write:everything' as never] }),
        null as unknown as GuestAccessLinkSourceRecord,
      ]),
      now: fixedClock,
      logger,
    });
    expect(registry.snapshot().stats).toMatchObject({
      loaded: 8,
      inlined: 1,
      skippedExpired: 1,
      skippedRevoked: 1,
      skippedExhausted: 1,
      skippedInvalid: 4,
    });
    expect(registry.resolve(tok(1)).status).toBe('ok');
    expect(registry.resolve(tok(2))).toEqual({ status: 'unknown' });
    expect(registry.resolve(tok(3))).toEqual({ status: 'revoked', linkId: 'gal_3' });
    expect(registry.resolve(tok(4))).toEqual({ status: 'unknown' });
    expect(logger.warn).toHaveBeenCalledWith(
      'guest_access_link.inline_records_rejected',
      expect.objectContaining({ invalid: 4 })
    );
  });

  it('reports expiry against the request clock after boot', async () => {
    const registry = await bootGuestAccessLinks({ source: sourceFromRecords([rec(1)]), now: fixedClock });
    expect(registry.resolve(tok(1), new Date('2026-06-01T12:00:00.000Z')).status).toBe('ok');
    expect(registry.resolve(tok(1), new Date(LATER))).toEqual({ status: 'expired', linkId: 'gal_1' });
  });

  it('rejects malformed tokens and misses unknown tokens', async () => {
    const registry = await bootGuestAccessLinks({ source: sourceFromRecords([rec(1)]), now: fixedClock });
    expect(registry.resolve('short')).toEqual({ status: 'invalid', reason: 'malformed_token' });
    expect(registry.resolve(undefined as unknown as string)).toEqual({ status: 'invalid', reason: 'malformed_token' });
    expect(registry.resolve(tok(99))).toEqual({ status: 'unknown' });
    expect(registry.resolve(`  ${tok(1)} `).status).toBe('ok');
  });

  it('dedupes overlapping pages and fails closed on token hash conflicts', async () => {
    const shared = hashGuestAccessToken(tok(5));
    const registry = await bootGuestAccessLinks({
      source: sourceFromRecords([
        rec(1),
        rec(1),
        rec(5),
        rec(6, { tokenHash: shared }),
      ]),
      now: fixedClock,
    });
    const stats = registry.snapshot().stats;
    expect(stats.duplicates).toBe(1);
    expect(stats.conflicts).toBe(1);
    expect(stats.inlined).toBe(1);
    expect(registry.resolve(tok(1)).status).toBe('ok');
    expect(registry.resolve(tok(5))).toEqual({ status: 'invalid', reason: 'conflict' });
  });

  describe('failure modes', () => {
    it('strict: source failure mid-stream rejects with SOURCE_FAILED', async () => {
      const err = await expectBootError(
        bootGuestAccessLinks({ source: failingAfterFirstPage(), now: fixedClock }),
        'SOURCE_FAILED'
      );
      expect((err.cause as Error).message).toBe('db down');
    });

    it('strict: a source that throws synchronously rejects with SOURCE_FAILED', async () => {
      await expectBootError(
        bootGuestAccessLinks({
          source: () => {
            throw new Error('no connection');
          },
          now: fixedClock,
        }),
        'SOURCE_FAILED'
      );
    });

    it('strict: a non-iterable source or non-array page rejects', async () => {
      await expectBootError(
        bootGuestAccessLinks({ source: (() => 42) as unknown as GuestAccessLinkSource, now: fixedClock }),
        'SOURCE_FAILED'
      );
      await expectBootError(
        bootGuestAccessLinks({ source: (() => [{}]) as unknown as GuestAccessLinkSource, now: fixedClock }),
        'SOURCE_FAILED'
      );
    });

    it('degraded: boots an empty, flagged snapshot instead of failing', async () => {
      const metrics = { increment: jest.fn() };
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const registry = await bootGuestAccessLinks({
        source: failingAfterFirstPage(),
        failureMode: 'degraded',
        now: fixedClock,
        metrics,
        logger,
      });
      expect(registry.degraded).toBe(true);
      expect(registry.snapshot().size).toBe(0);
      expect(registry.resolve(tok(1))).toEqual({ status: 'unknown' });
      expect(metrics.increment).toHaveBeenCalledWith('guest_access_link.inline_boot_failures_total', 1, {
        phase: 'boot',
        code: 'SOURCE_FAILED',
        mode: 'degraded',
      });
      expect(logger.error).toHaveBeenCalledWith(
        'guest_access_link.inline_boot_failed',
        expect.objectContaining({ code: 'SOURCE_FAILED' })
      );
      expect(logger.warn).toHaveBeenCalledWith('guest_access_link.inline_boot_degraded', { reason: 'SOURCE_FAILED' });
    });

    it('enforces the max-links guard', async () => {
      await expectBootError(
        bootGuestAccessLinks({ source: sourceFromRecords([rec(1), rec(2), rec(3)], 2), maxLinks: 2, now: fixedClock }),
        'MAX_LINKS_EXCEEDED'
      );
    });

    it('times out a hung source', async () => {
      const hung: GuestAccessLinkSource = () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<GuestAccessLinkPage>>(() => undefined),
        }),
      });
      await expectBootError(bootGuestAccessLinks({ source: hung, bootBudgetMs: 20, now: fixedClock }), 'BOOT_TIMEOUT');
    });

    it('times out when the boot clock exceeds the budget between pages', async () => {
      let t = NOW.getTime();
      const advancing = () => {
        const d = new Date(t);
        t += 1_000;
        return d;
      };
      await expectBootError(
        bootGuestAccessLinks({
          source: sourceFromRecords([rec(1), rec(2), rec(3)], 1),
          bootBudgetMs: 1_500,
          now: advancing,
        }),
        'BOOT_TIMEOUT'
      );
    });

    it('rejects invalid options regardless of failure mode', async () => {
      await expectBootError(
        bootGuestAccessLinks({ source: sourceFromRecords([]), maxLinks: 0, failureMode: 'degraded' }),
        'INVALID_OPTIONS'
      );
      await expectBootError(bootGuestAccessLinks({ source: sourceFromRecords([]), bootBudgetMs: -1 }), 'INVALID_OPTIONS');
      await expectBootError(
        bootGuestAccessLinks({ source: undefined as unknown as GuestAccessLinkSource }),
        'INVALID_OPTIONS'
      );
    });
  });

  describe('refresh', () => {
    it('atomically swaps to a new snapshot', async () => {
      let records = [rec(1)];
      const registry = await bootGuestAccessLinks({ source: () => [records], now: fixedClock });
      const before = registry.snapshot();
      records = [rec(2)];

      const result = await registry.refresh();
      expect(result).toMatchObject({ swapped: true, degraded: false });
      const after = registry.snapshot();
      expect(after).not.toBe(before);
      expect(after.version).toBe(2);
      expect(registry.resolve(tok(1))).toEqual({ status: 'unknown' });
      expect(registry.resolve(tok(2)).status).toBe('ok');
      // A reader holding the old snapshot keeps a consistent view.
      expect(before.get(hashGuestAccessToken(tok(1)))?.id).toBe('gal_1');
      expect(before.get(hashGuestAccessToken(tok(2)))).toBeUndefined();
    });

    it('strict: a failed refresh rejects and keeps the previous snapshot', async () => {
      let fail = false;
      const registry = await bootGuestAccessLinks({
        source: () => {
          if (fail) throw new Error('db down');
          return [[rec(1)]];
        },
        now: fixedClock,
      });
      fail = true;
      await expectBootError(registry.refresh(), 'SOURCE_FAILED');
      expect(registry.snapshot().version).toBe(1);
      expect(registry.resolve(tok(1)).status).toBe('ok');
    });

    it('degraded: a failed refresh keeps previous links, flags degraded, then recovers', async () => {
      let fail = false;
      const registry = await bootGuestAccessLinks({
        source: () => {
          if (fail) throw new Error('db down');
          return [[rec(1)]];
        },
        failureMode: 'degraded',
        now: fixedClock,
      });
      fail = true;
      const failed = await registry.refresh();
      expect(failed.swapped).toBe(false);
      expect(failed.degraded).toBe(true);
      expect(failed.error).toBeInstanceOf(GuestAccessBootError);
      expect(registry.degraded).toBe(true);
      expect(registry.resolve(tok(1)).status).toBe('ok');

      fail = false;
      const ok = await registry.refresh();
      expect(ok.swapped).toBe(true);
      expect(registry.degraded).toBe(false);
    });

    it('coalesces concurrent refreshes', async () => {
      const source = jest.fn(sourceFromRecords([rec(1)]));
      const registry = await bootGuestAccessLinks({ source, now: fixedClock });
      const a = registry.refresh();
      const b = registry.refresh();
      expect(a).toBe(b);
      await a;
      expect(source).toHaveBeenCalledTimes(2);
      await registry.refresh();
      expect(source).toHaveBeenCalledTimes(3);
    });
  });

  it('sourceFromPagedLoader walks cursors until exhausted', async () => {
    const fetchPage = jest.fn(async (cursor: string | undefined) => {
      if (cursor === undefined) return { items: [rec(1)], nextCursor: 'c1' };
      if (cursor === 'c1') return { items: [rec(2)], nextCursor: null };
      throw new Error('unexpected cursor');
    });
    const registry = await bootGuestAccessLinks({ source: sourceFromPagedLoader(fetchPage), now: fixedClock });
    expect(registry.snapshot().stats).toMatchObject({ pages: 2, inlined: 2 });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([undefined, 'c1']);
  });

  it('emits metrics, logs and spans through injected hooks', async () => {
    const metrics = { increment: jest.fn(), timing: jest.fn(), gauge: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const span = { end: jest.fn(), setAttribute: jest.fn(), recordError: jest.fn() };
    const tracer = { startSpan: jest.fn(() => span) };
    let t = NOW.getTime();
    const now = () => new Date((t += 10));

    const registry = await bootGuestAccessLinks({
      source: sourceFromRecords([rec(1), rec(2, { expiresAt: EARLIER })]),
      now,
      metrics,
      logger,
      tracer,
    });
    expect(registry.snapshot().stats.durationMs).toBeGreaterThan(0);
    expect(tracer.startSpan).toHaveBeenCalledWith('guest_access_link.inline_load', { phase: 'boot', version: 1 });
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(metrics.timing).toHaveBeenCalledWith('guest_access_link.inline_boot_duration_ms', expect.any(Number), {
      phase: 'boot',
      outcome: 'ok',
    });
    expect(metrics.gauge).toHaveBeenCalledWith('guest_access_link.inline_links', 1);
    expect(metrics.increment).toHaveBeenCalledWith('guest_access_link.inline_skipped_total', 1, { reason: 'expired' });
    expect(logger.info).toHaveBeenCalledWith(
      'guest_access_link.inline_boot_completed',
      expect.objectContaining({ phase: 'boot', inlined: 1, skippedExpired: 1 })
    );

    metrics.increment.mockClear();
    registry.resolve(tok(1), NOW);
    registry.resolve(tok(1), new Date(LATER));
    registry.resolve(tok(42), NOW);
    registry.resolve('bad', NOW);
    const outcomes = metrics.increment.mock.calls
      .filter((c) => c[0] === 'guest_access_link.inline_resolve_total')
      .map((c) => (c[2] as { outcome: string }).outcome);
    expect(outcomes).toEqual(['hit', 'expired', 'miss', 'invalid']);
  });

  it('records span errors on failed loads', async () => {
    const span = { end: jest.fn(), recordError: jest.fn() };
    await expectBootError(
      bootGuestAccessLinks({ source: failingAfterFirstPage(), now: fixedClock, tracer: { startSpan: () => span } }),
      'SOURCE_FAILED'
    );
    expect(span.recordError).toHaveBeenCalledWith(expect.any(GuestAccessBootError));
    expect(span.end).toHaveBeenCalledTimes(1);
  });
});

describe('classifyGuestAccessLinkRecord', () => {
  const nowMs = NOW.getTime();

  it('accepts Date timestamps and defaults scopes', () => {
    const c = classifyGuestAccessLinkRecord(rec(1, { expiresAt: new Date(LATER), scopes: undefined }), nowMs);
    expect(c.kind).toBe('active');
    if (c.kind !== 'active') throw new Error('unreachable');
    expect(c.link.scopes).toEqual(['read:subscription']);
    expect(c.link.expiresAtMs).toBe(Date.parse(LATER));
  });

  it('dedupes scopes and treats revocation before expiry', () => {
    const c = classifyGuestAccessLinkRecord(
      rec(1, { scopes: ['read:usage', 'read:usage'], expiresAt: EARLIER, revokedAt: new Date(EARLIER) }),
      nowMs
    );
    expect(c).toEqual({ kind: 'revoked', id: 'gal_1', tokenHash: hashGuestAccessToken(tok(1)) });
    const active = classifyGuestAccessLinkRecord(rec(2, { scopes: ['read:usage', 'read:usage'] }), nowMs);
    expect(active.kind === 'active' && active.link.scopes).toEqual(['read:usage']);
  });

  it('explains why a record is invalid', () => {
    expect(classifyGuestAccessLinkRecord(rec(1, { resourceId: ' ' }), nowMs)).toEqual({
      kind: 'skip',
      reason: 'invalid',
      id: 'gal_1',
      detail: 'resourceId must be a non-empty string',
    });
    expect(classifyGuestAccessLinkRecord(rec(1, { revokedAt: 'nope' }), nowMs)).toMatchObject({ reason: 'invalid' });
    expect(classifyGuestAccessLinkRecord(rec(1, { scopes: [] }), nowMs)).toMatchObject({ reason: 'invalid' });
  });
});
