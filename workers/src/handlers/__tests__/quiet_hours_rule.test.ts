import {
  createQuietHoursRuleCache,
  isWithinQuietHours,
  QUIET_HOURS_RULE_METRICS as M,
  QuietHoursRuleError,
  validateQuietHoursRule,
  type QuietHoursRule,
} from '../quiet_hours_rule';

const T0 = Date.UTC(2026, 11, 22, 12, 0); // 2026-12-22T12:00Z

function makeRule(overrides: Partial<QuietHoursRule> = {}): QuietHoursRule {
  return {
    tenantId: 'tenant-1',
    enabled: true,
    startTime: '22:00',
    endTime: '06:00',
    timezone: 'UTC',
    version: 1,
    ...overrides,
  };
}

function makeClock(start = T0) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function utc(iso: string): Date {
  return new Date(`${iso}Z`);
}

describe('isWithinQuietHours', () => {
  it('handles overnight windows crossing midnight (start inclusive, end exclusive)', () => {
    const rule = makeRule({ startTime: '22:00', endTime: '06:00' });
    expect(isWithinQuietHours(rule, utc('2026-12-22T21:59'))).toBe(false);
    expect(isWithinQuietHours(rule, utc('2026-12-22T22:00'))).toBe(true);
    expect(isWithinQuietHours(rule, utc('2026-12-22T23:30'))).toBe(true);
    expect(isWithinQuietHours(rule, utc('2026-12-23T00:30'))).toBe(true);
    expect(isWithinQuietHours(rule, utc('2026-12-23T05:59'))).toBe(true);
    expect(isWithinQuietHours(rule, utc('2026-12-23T06:00'))).toBe(false);
    expect(isWithinQuietHours(rule, utc('2026-12-23T12:00'))).toBe(false);
  });

  it('handles same-day windows, all-day windows and disabled rules', () => {
    const day = makeRule({ startTime: '09:00', endTime: '17:00' });
    expect(isWithinQuietHours(day, utc('2026-12-22T08:59'))).toBe(false);
    expect(isWithinQuietHours(day, utc('2026-12-22T09:00'))).toBe(true);
    expect(isWithinQuietHours(day, utc('2026-12-22T16:59'))).toBe(true);
    expect(isWithinQuietHours(day, utc('2026-12-22T17:00'))).toBe(false);
    expect(isWithinQuietHours(makeRule({ startTime: '08:00', endTime: '08:00' }), utc('2026-12-22T15:00'))).toBe(true);
    expect(isWithinQuietHours(makeRule({ enabled: false }), utc('2026-12-22T23:00'))).toBe(false);
  });

  it('evaluates in the rule timezone', () => {
    const ny = makeRule({ timezone: 'America/New_York' });
    expect(isWithinQuietHours(ny, utc('2026-01-15T04:00'))).toBe(true); // 23:00 EST
    expect(isWithinQuietHours(ny, utc('2026-01-15T12:00'))).toBe(false); // 07:00 EST
    const kolkata = makeRule({ timezone: 'Asia/Kolkata' });
    expect(isWithinQuietHours(kolkata, utc('2026-06-01T17:00'))).toBe(true); // 22:30 IST
    expect(isWithinQuietHours(kolkata, utc('2026-06-01T16:00'))).toBe(false); // 21:30 IST
  });

  it('rejects invalid rules and times with typed errors', () => {
    const at = utc('2026-12-22T12:00');
    for (const [patch, field] of [
      [{ startTime: '25:00' }, 'startTime'],
      [{ endTime: '7:00' }, 'endTime'],
      [{ timezone: 'Mars/Olympus_Mons' }, 'timezone'],
      [{ tenantId: '  ' }, 'tenantId'],
      [{ enabled: 'yes' as unknown as boolean }, 'enabled'],
    ] as const) {
      try {
        isWithinQuietHours(makeRule(patch as Partial<QuietHoursRule>), at);
        throw new Error('expected rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(QuietHoursRuleError);
        expect(err).toMatchObject({ code: 'INVALID_RULE', field });
      }
    }
    expect(() => isWithinQuietHours(makeRule(), new Date('nope'))).toThrow(
      expect.objectContaining({ code: 'INVALID_TIME' })
    );
    expect(() => validateQuietHoursRule(makeRule({ version: -1 }))).toThrow(
      expect.objectContaining({ code: 'INVALID_RULE', field: 'version' })
    );
  });
});

describe('createQuietHoursRuleCache', () => {
  it('is lazy: the loader is not called until first access', async () => {
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule());
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    expect(loader).not.toHaveBeenCalled();
    expect(cache.peek('user-1')).toBeUndefined();

    await expect(cache.get('user-1')).resolves.toMatchObject({ tenantId: 'tenant-1', version: 1 });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith('user-1');
  });

  it('serves repeat reads from cache', async () => {
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule());
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    const first = await cache.isQuiet('user-1', utc('2026-12-22T23:15'));
    const second = await cache.isQuiet('user-1', utc('2026-12-22T23:15'));

    expect(loader).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ source: 'loader', inQuietHours: true, localTime: '23:15', version: 1 });
    expect(second).toMatchObject({ source: 'cache', inQuietHours: true });
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, size: 1, inflight: 0 });
  });

  it('uses the injected clock when no time is given', async () => {
    const clock = makeClock(Date.UTC(2026, 11, 22, 3, 0)); // 03:00Z, inside 22:00-06:00
    const cache = createQuietHoursRuleCache({ loader: async () => makeRule(), now: clock.now });
    await expect(cache.isQuiet('user-1')).resolves.toMatchObject({ inQuietHours: true, localTime: '03:00' });
    clock.advance(4 * 3_600_000); // 07:00Z
    await expect(cache.isQuiet('user-1')).resolves.toMatchObject({ inQuietHours: false, reason: 'outside-window' });
  });

  it('expires entries after ttlMs and reloads lazily', async () => {
    const clock = makeClock();
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule());
    const cache = createQuietHoursRuleCache({ loader, now: clock.now, ttlMs: 1_000 });

    await cache.get('user-1');
    clock.advance(999);
    await cache.get('user-1');
    expect(loader).toHaveBeenCalledTimes(1);

    clock.advance(1);
    await cache.get('user-1');
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.stats().expirations).toBe(1);
  });

  it('negatively caches "no rule" for negativeTtlMs and reports no-rule', async () => {
    const clock = makeClock();
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => null);
    const cache = createQuietHoursRuleCache({ loader, now: clock.now, negativeTtlMs: 500 });

    await expect(cache.isQuiet('user-1')).resolves.toMatchObject({ inQuietHours: false, reason: 'no-rule', version: null });
    await expect(cache.get('user-1')).resolves.toBeNull();
    expect(loader).toHaveBeenCalledTimes(1);

    clock.advance(500);
    await cache.get('user-1');
    expect(loader).toHaveBeenCalledTimes(2);

    const uncached = createQuietHoursRuleCache({ loader, now: clock.now, negativeTtlMs: 0 });
    await uncached.get('user-1');
    await uncached.get('user-1');
    expect(loader).toHaveBeenCalledTimes(4);
  });

  it('coalesces concurrent misses into one loader call', async () => {
    const pending = deferred<QuietHoursRule | null>();
    const loader = jest.fn((_key: string) => pending.promise);
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    const reads = [cache.get('user-1'), cache.get('user-1'), cache.isQuiet('user-1', utc('2026-12-22T12:00'))];
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ inflight: 1, coalesced: 2 });

    pending.resolve(makeRule({ version: 7 }));
    const [a, b, check] = await Promise.all(reads);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ version: 7 });
    expect(check).toMatchObject({ version: 7, inQuietHours: false });
    expect(cache.stats()).toMatchObject({ inflight: 0, size: 1 });
  });

  it('evicts the least recently used key when full', async () => {
    const metrics = { increment: jest.fn(), histogram: jest.fn() };
    const loader = jest.fn(async (key: string): Promise<QuietHoursRule | null> => makeRule({ tenantId: key }));
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now, maxEntries: 2, metrics });

    await cache.get('a');
    await cache.get('b');
    await cache.get('a'); // touch a: b is now least recent
    await cache.get('c');

    expect(cache.peek('a')).toMatchObject({ tenantId: 'a' });
    expect(cache.peek('b')).toBeUndefined();
    expect(cache.peek('c')).toMatchObject({ tenantId: 'c' });
    expect(cache.stats()).toMatchObject({ size: 2, evictions: 1 });
    expect(metrics.increment).toHaveBeenCalledWith(M.eviction, 1, { reason: 'capacity' });
  });

  it('applies incremental deltas per key and ignores stale versions', async () => {
    const loader = jest.fn(async (key: string): Promise<QuietHoursRule | null> => makeRule({ tenantId: key }));
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });
    await cache.get('a');
    await cache.get('b');

    expect(cache.applyDelta({ kind: 'upsert', key: 'a', rule: makeRule({ tenantId: 'a', version: 2, startTime: '21:00' }) })).toBe(true);
    expect(cache.peek('a')).toMatchObject({ version: 2, startTime: '21:00' });
    expect(cache.peek('b')).toMatchObject({ version: 1 }); // untouched
    await expect(cache.isQuiet('a', utc('2026-12-22T21:30'))).resolves.toMatchObject({ inQuietHours: true, source: 'cache' });

    expect(cache.applyDelta({ kind: 'upsert', key: 'a', rule: makeRule({ tenantId: 'a', version: 1 }) })).toBe(false);
    expect(cache.peek('a')).toMatchObject({ version: 2 });

    expect(cache.applyDelta({ kind: 'delete', key: 'a', version: 3 })).toBe(true);
    await expect(cache.get('a')).resolves.toBeNull(); // tombstone, no reload
    expect(cache.applyDelta({ kind: 'upsert', key: 'a', rule: makeRule({ tenantId: 'a', version: 2 }) })).toBe(false);

    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ patches: 2, stalePatches: 2 });
  });

  it('never lets an in-flight load overwrite a newer delta', async () => {
    const pending = deferred<QuietHoursRule | null>();
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const cache = createQuietHoursRuleCache({ loader: () => pending.promise, now: makeClock().now, logger });

    const read = cache.get('a');
    cache.applyDelta({ kind: 'upsert', key: 'a', rule: makeRule({ version: 5 }) });
    pending.resolve(makeRule({ version: 4 }));

    await expect(read).resolves.toMatchObject({ version: 5 });
    expect(cache.peek('a')).toMatchObject({ version: 5 });
    expect(logger.info).toHaveBeenCalledWith('quiet_hours_rule.load_discarded', { key: 'a', version: 4 });
  });

  it('does not cache a load that was invalidated mid-flight', async () => {
    const pending = deferred<QuietHoursRule | null>();
    const loader = jest
      .fn((_key: string): Promise<QuietHoursRule | null> => Promise.resolve(makeRule({ version: 2 })))
      .mockImplementationOnce(() => pending.promise);
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    const read = cache.get('a');
    expect(cache.invalidate('a')).toBe(false);
    pending.resolve(makeRule({ version: 1 }));

    await expect(read).resolves.toMatchObject({ version: 1 });
    expect(cache.peek('a')).toBeUndefined();
    await expect(cache.get('a')).resolves.toMatchObject({ version: 2 });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.stats().invalidations).toBe(1);
  });

  it('starts a fresh load instead of joining one superseded by invalidation', async () => {
    const first = deferred<QuietHoursRule | null>();
    const second = deferred<QuietHoursRule | null>();
    const loader = jest
      .fn((_key: string): Promise<QuietHoursRule | null> => second.promise)
      .mockImplementationOnce(() => first.promise);
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    const stale = cache.get('a');
    cache.invalidate('a');
    const fresh = cache.get('a');
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.stats().coalesced).toBe(0);

    second.resolve(makeRule({ version: 2 }));
    first.resolve(makeRule({ version: 1 }));
    await expect(fresh).resolves.toMatchObject({ version: 2 });
    await expect(stale).resolves.toMatchObject({ version: 2 }); // superseded load defers to the cached value
    expect(cache.peek('a')).toMatchObject({ version: 2 });
    expect(cache.stats().inflight).toBe(0);
  });

  it('invalidate and clear drop entries so the next access reloads', async () => {
    const loader = jest.fn(async (key: string): Promise<QuietHoursRule | null> => makeRule({ tenantId: key }));
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });
    await cache.get('a');
    await cache.get('b');

    expect(cache.invalidate('a')).toBe(true);
    expect(cache.peek('b')).toBeDefined();
    await cache.get('a');
    expect(loader).toHaveBeenCalledTimes(3);

    cache.clear();
    expect(cache.stats().size).toBe(0);
    await cache.get('b');
    expect(loader).toHaveBeenCalledTimes(4);
  });

  it('propagates loader failures as LOAD_FAILED and does not cache them', async () => {
    const cause = new Error('db down');
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule());
    loader.mockRejectedValueOnce(cause);
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    const failed = cache.get('a');
    await expect(failed).rejects.toBeInstanceOf(QuietHoursRuleError);
    await expect(failed).rejects.toMatchObject({ code: 'LOAD_FAILED', key: 'a', underlying: cause });
    expect(cache.stats()).toMatchObject({ size: 0, inflight: 0, loadErrors: 1 });

    await expect(cache.get('a')).resolves.toMatchObject({ version: 1 });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('handles loaders that throw synchronously without leaking in-flight state', async () => {
    let calls = 0;
    const loader = (_key: string): Promise<QuietHoursRule | null> => {
      calls += 1;
      if (calls === 1) throw new Error('sync boom');
      return Promise.resolve(makeRule());
    };
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    await expect(cache.get('a')).rejects.toMatchObject({ code: 'LOAD_FAILED' });
    expect(cache.stats().inflight).toBe(0);
    await expect(cache.get('a')).resolves.toMatchObject({ version: 1 });
  });

  it('rejects invalid rules from the loader without caching them', async () => {
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule({ startTime: '99:99' }));
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    await expect(cache.get('a')).rejects.toMatchObject({ code: 'INVALID_RULE', field: 'startTime', key: 'a' });
    await expect(cache.get('a')).rejects.toMatchObject({ code: 'INVALID_RULE' });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid keys, times, deltas and options', async () => {
    const loader = jest.fn(async (_key: string): Promise<QuietHoursRule | null> => makeRule());
    const cache = createQuietHoursRuleCache({ loader, now: makeClock().now });

    await expect(cache.get('  ')).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(cache.isQuiet('a', new Date('invalid'))).rejects.toMatchObject({ code: 'INVALID_TIME' });
    expect(loader).not.toHaveBeenCalled();

    expect(() =>
      cache.applyDelta({ kind: 'upsert', key: 'a', rule: makeRule({ timezone: 'Not/AZone' }) })
    ).toThrow(expect.objectContaining({ code: 'INVALID_RULE', field: 'timezone' }));
    expect(() => cache.applyDelta({ kind: 'delete', key: 'a', version: 1.5 })).toThrow(
      expect.objectContaining({ code: 'INVALID_RULE', field: 'version' })
    );
    expect(() => cache.applyDelta({ kind: 'delete', key: '', version: 1 })).toThrow(
      expect.objectContaining({ code: 'INVALID_KEY' })
    );

    const bad = [
      { loader: undefined },
      { loader, ttlMs: 0 },
      { loader, negativeTtlMs: -1 },
      { loader, maxEntries: 0 },
      { loader, maxEntries: 1.5 },
    ];
    for (const options of bad) {
      expect(() => createQuietHoursRuleCache(options as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_OPTIONS' })
      );
    }
  });

  it('emits metrics, logs and trace spans for loads, hits and failures', async () => {
    const clock = makeClock();
    const metrics = { increment: jest.fn(), histogram: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const span = { end: jest.fn() };
    const tracer = { startSpan: jest.fn(() => span) };
    const loader = jest.fn(async (key: string): Promise<QuietHoursRule | null> => {
      clock.advance(25);
      if (key === 'broken') throw new Error('timeout');
      return makeRule({ version: 3 });
    });
    const cache = createQuietHoursRuleCache({ loader, now: clock.now, metrics, logger, tracer });

    await cache.get('a');
    await cache.get('a');
    await expect(cache.get('broken')).rejects.toMatchObject({ code: 'LOAD_FAILED' });

    expect(metrics.increment).toHaveBeenCalledWith(M.miss);
    expect(metrics.increment).toHaveBeenCalledWith(M.hit);
    expect(metrics.increment).toHaveBeenCalledWith(M.loadError, 1, { code: 'LOAD_FAILED' });
    expect(metrics.histogram).toHaveBeenCalledWith(M.loadLatency, 25, { outcome: 'found' });
    expect(metrics.histogram).toHaveBeenCalledWith(M.loadLatency, 25, { outcome: 'error' });

    expect(tracer.startSpan).toHaveBeenCalledTimes(2); // loads only, never on hits
    expect(tracer.startSpan).toHaveBeenCalledWith('quiet_hours_rule.load', { key: 'a' });
    expect(span.end).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'found', durationMs: 25, version: 3 }));
    expect(span.end).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', code: 'LOAD_FAILED' }));

    expect(logger.info).toHaveBeenCalledWith(
      'quiet_hours_rule.loaded',
      expect.objectContaining({ key: 'a', outcome: 'found', version: 3 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'quiet_hours_rule.load_failed',
      expect.objectContaining({ key: 'broken', code: 'LOAD_FAILED' })
    );
  });

  it('returns frozen copies so callers cannot mutate cached rules', async () => {
    const source = makeRule();
    const cache = createQuietHoursRuleCache({ loader: async () => source, now: makeClock().now });
    const cached = await cache.get('a');
    expect(Object.isFrozen(cached)).toBe(true);
    source.enabled = false;
    await expect(cache.isQuiet('a', utc('2026-12-22T23:00'))).resolves.toMatchObject({ inQuietHours: true });
  });
});
