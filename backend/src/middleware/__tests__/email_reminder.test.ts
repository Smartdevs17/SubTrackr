import type { Request, Response, NextFunction } from 'express';
import { EmailReminderCache } from '../../prisma/email_reminder';
import { createEmailReminderMiddleware, type ReminderPreference } from '../email_reminder';

// ── Express doubles ───────────────────────────────────────────────────────────

function makeReq(
  headers: Record<string, string> = {},
  extras: Record<string, unknown> = {},
): Request {
  return { headers, ...extras } as unknown as Request;
}

function makeRes() {
  const sentHeaders: Record<string, string> = {};
  const json = jest.fn().mockImplementation(() => res);
  const status = jest.fn().mockImplementation(() => res);
  const setHeader = jest.fn().mockImplementation((k: string, v: string) => {
    sentHeaders[k] = v;
  });
  const res = { json, status, setHeader, sentHeaders } as unknown as Response & {
    sentHeaders: Record<string, string>;
  };
  return { res, json, status, setHeader, sentHeaders };
}

// ── Cache unit tests ──────────────────────────────────────────────────────────

describe('EmailReminderCache', () => {
  it('returns undefined on miss', () => {
    const cache = new EmailReminderCache();
    expect(cache.get('nonexistent')).toBeUndefined();
    expect(cache.stats().misses).toBe(1);
  });

  it('returns cached value on hit', () => {
    const cache = new EmailReminderCache();
    cache.set('k', 'v');
    expect(cache.get('k')).toBe('v');
    expect(cache.stats().hits).toBe(1);
  });

  it('evicts stale entries based on TTL', () => {
    let now = 1000;
    const cache = new EmailReminderCache({ ttlMs: 100, now: () => now });
    cache.set('k', 'v');
    now = 1200; // 200ms later, past 100ms TTL
    expect(cache.get('k')).toBeUndefined();
    expect(cache.stats().evictions).toBe(1);
  });

  it('evicts LRU entry when at capacity', () => {
    const cache = new EmailReminderCache({ maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3); // should evict 'a'
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
    expect(cache.stats().evictions).toBe(1);
  });

  it('getOrLoad returns cached value without calling loader', async () => {
    const cache = new EmailReminderCache();
    cache.set('k', 42);
    const loader = jest.fn();
    const result = await cache.getOrLoad('k', loader);
    expect(result).toBe(42);
    expect(loader).not.toHaveBeenCalled();
  });

  it('getOrLoad calls loader on miss and caches the result', async () => {
    const cache = new EmailReminderCache();
    const loader = jest.fn().mockResolvedValue(99);
    const result = await cache.getOrLoad('k', loader);
    expect(result).toBe(99);
    expect(loader).toHaveBeenCalledTimes(1);
    // Second call should hit cache
    const result2 = await cache.getOrLoad('k', loader);
    expect(result2).toBe(99);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('getOrLoad deduplicates concurrent calls for the same key', async () => {
    const cache = new EmailReminderCache();
    let resolveLoader!: (v: number) => void;
    const loader = jest.fn().mockReturnValue(
      new Promise<number>((r) => { resolveLoader = r; }),
    );
    const p1 = cache.getOrLoad('k', loader);
    const p2 = cache.getOrLoad('k', loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resolveLoader(7);
    expect(await p1).toBe(7);
    expect(await p2).toBe(7);
  });

  it('getOrLoad propagates loader errors and allows retry', async () => {
    const cache = new EmailReminderCache();
    const loader = jest.fn()
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValueOnce(42);

    await expect(cache.getOrLoad('k', loader)).rejects.toThrow('fail');
    const result = await cache.getOrLoad('k', loader);
    expect(result).toBe(42);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('clear removes all entries', () => {
    const cache = new EmailReminderCache();
    cache.set('a', 1);
    cache.set('b', 2);
    cache.clear();
    expect(cache.stats().size).toBe(0);
  });

  it('delete removes a specific entry', () => {
    const cache = new EmailReminderCache();
    cache.set('a', 1);
    cache.delete('a');
    expect(cache.get('a')).toBeUndefined();
  });
});

// ── Middleware integration tests ──────────────────────────────────────────────

describe('createEmailReminderMiddleware with cache', () => {
  it('passes through when no X-Email-Reminder header', async () => {
    const next: NextFunction = jest.fn();
    const mw = createEmailReminderMiddleware({ enabledHeader: 'X-Email-Reminder' });
    await mw(makeReq(), makeRes().res, next);
    expect(next).toHaveBeenCalled();
  });

  it('passes through when no user context', async () => {
    const next: NextFunction = jest.fn();
    const mw = createEmailReminderMiddleware({ enabledHeader: 'X-Email-Reminder' });
    await mw(makeReq({ 'x-email-reminder': 'true' }), makeRes().res, next);
    expect(next).toHaveBeenCalled();
  });

  it('calls loadPreference on cache miss and caches the result', async () => {
    const pref: ReminderPreference = { userId: 'u1', template: 'custom', enabled: true };
    const loadPreference = jest.fn().mockResolvedValue(pref);
    const cache = new EmailReminderCache<ReminderPreference | null>();

    const mw = createEmailReminderMiddleware({
      enabledHeader: 'X-Email-Reminder',
      loadPreference,
      cache,
    });

    const { res, json } = makeRes();
    const next: NextFunction = jest.fn();
    const req = makeReq({ 'x-email-reminder': 'true', 'x-user-id': 'u1' });

    await mw(req, res, next);
    expect(loadPreference).toHaveBeenCalledWith('u1');
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, template: 'custom' }));

    // Second call — should hit cache
    loadPreference.mockClear();
    await mw(req, makeRes().res, jest.fn());
    expect(loadPreference).not.toHaveBeenCalled();
    expect(cache.stats().hits).toBeGreaterThanOrEqual(1);
  });

  it('skips reminder when preference is disabled', async () => {
    const pref: ReminderPreference = { userId: 'u1', template: 'custom', enabled: false };
    const cache = new EmailReminderCache<ReminderPreference | null>();
    const onReminder = jest.fn();

    const mw = createEmailReminderMiddleware({
      enabledHeader: 'X-Email-Reminder',
      loadPreference: async () => pref,
      cache,
      onReminder,
    });

    const next: NextFunction = jest.fn();
    await mw(makeReq({ 'x-email-reminder': 'true', 'x-user-id': 'u1' }), makeRes().res, next);
    expect(onReminder).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('falls through gracefully when loadPreference throws', async () => {
    const cache = new EmailReminderCache<ReminderPreference | null>();
    const mw = createEmailReminderMiddleware({
      enabledHeader: 'X-Email-Reminder',
      loadPreference: async () => { throw new Error('db down'); },
      cache,
    });

    const next: NextFunction = jest.fn();
    await mw(makeReq({ 'x-email-reminder': 'true', 'x-user-id': 'u1' }), makeRes().res, next);
    expect(next).toHaveBeenCalled();
  });

  it('calls onReminder when preference is null (default enabled)', async () => {
    const onReminder = jest.fn();
    const cache = new EmailReminderCache<ReminderPreference | null>();

    const mw = createEmailReminderMiddleware({
      enabledHeader: 'X-Email-Reminder',
      loadPreference: async () => null,
      cache,
      onReminder,
    });

    const { res } = makeRes();
    const next: NextFunction = jest.fn();
    await mw(
      makeReq({ 'x-email-reminder': 'true', 'x-user-id': 'u1' }),
      res,
      next,
    );
    expect(onReminder).toHaveBeenCalledWith('u1', 'reminder-subscription');
  });
});
