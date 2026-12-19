import {
  createSnoozeTokenClient,
  readSnoozeTokenFromUrl,
  SNOOZE_ERROR_MESSAGES,
  stripSnoozeTokenFromUrl,
} from '..';

// Shape-only placeholder: the client never decodes tokens, so no real payload is needed.
const TOKEN = 'test-payload.test-signature';

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

describe('readSnoozeTokenFromUrl', () => {
  it('prefers the fragment and falls back to the query string', () => {
    expect(readSnoozeTokenFromUrl(`https://app.test/snooze#token=${TOKEN}`)).toBe(TOKEN);
    expect(readSnoozeTokenFromUrl(`https://app.test/snooze?token=${TOKEN}`)).toBe(TOKEN);
    expect(readSnoozeTokenFromUrl(new URL(`https://app.test/snooze?token=x.y#token=${TOKEN}`))).toBe(
      TOKEN
    );
  });

  it('returns null for missing, malformed or oversized tokens and bad URLs', () => {
    for (const url of [
      'https://app.test/snooze',
      'https://app.test/snooze#token=',
      'https://app.test/snooze#token=no-dot',
      'https://app.test/snooze#token=a.b.c',
      'https://app.test/snooze#token=a%20b.c',
      `https://app.test/snooze#token=${'a'.repeat(4096)}.b`,
      'not a url',
    ]) {
      expect(readSnoozeTokenFromUrl(url)).toBeNull();
    }
  });
});

describe('stripSnoozeTokenFromUrl', () => {
  it('removes the token and keeps everything else', () => {
    expect(stripSnoozeTokenFromUrl(`https://app.test/snooze?ref=sms#token=${TOKEN}&tab=2`)).toBe(
      'https://app.test/snooze?ref=sms#tab=2'
    );
    expect(stripSnoozeTokenFromUrl(`https://app.test/snooze?token=${TOKEN}`)).toBe(
      'https://app.test/snooze'
    );
  });
});

describe('createSnoozeTokenClient', () => {
  it('sends the token in the header and the intent in the body', async () => {
    const fetch = jest.fn(async () =>
      reply(200, { data: { scope: 'renewal-reminders', snoozedUntil: 1_800_000_000, replayed: false } })
    );
    const events: unknown[] = [];
    const client = createSnoozeTokenClient({
      baseUrl: 'https://api.test/snooze-tokens/',
      fetch,
      onEvent: (event) => events.push(event),
    });
    const result = await client.redeem(TOKEN, { scope: 'renewal-reminders', snoozeUntil: 1_800_000_000 });
    expect(result).toEqual({
      ok: true,
      data: { scope: 'renewal-reminders', snoozedUntil: 1_800_000_000, replayed: false },
    });
    expect(fetch).toHaveBeenCalledWith('https://api.test/snooze-tokens/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-snooze-token': TOKEN },
      body: JSON.stringify({ scope: 'renewal-reminders', snoozeUntil: 1_800_000_000 }),
      credentials: 'include',
    });
    expect(events).toEqual([{ type: 'redeem', ok: true, status: 200 }]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it('returns the preview', async () => {
    const client = createSnoozeTokenClient({
      baseUrl: 'https://api.test/snooze-tokens',
      fetch: async () =>
        reply(200, { data: { scope: 'renewal-reminders', expiresAt: 1_800_000_000, redeemed: false } }),
    });
    expect(await client.preview(TOKEN)).toEqual({
      ok: true,
      data: { scope: 'renewal-reminders', expiresAt: 1_800_000_000, redeemed: false },
    });
  });

  it('maps rate limiting with Retry-After', async () => {
    const client = createSnoozeTokenClient({
      baseUrl: 'https://api.test/snooze-tokens',
      fetch: async () =>
        reply(429, { error: { code: 'RATE_LIMIT_EXCEEDED' } }, { 'retry-after': '120' }),
    });
    expect(await client.preview(TOKEN)).toEqual({
      ok: false,
      code: 'RATE_LIMIT_EXCEEDED',
      message: SNOOZE_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
      status: 429,
      retryAfterSeconds: 120,
    });
  });

  it.each([
    [403, { error: { code: 'SNOOZE_INTENT_MISMATCH' } }, 'SNOOZE_INTENT_MISMATCH'],
    [401, { error: { code: 'SNOOZE_TOKEN_INVALID' } }, 'SNOOZE_TOKEN_INVALID'],
    [500, { error: { code: 'SOMETHING_NEW' } }, 'UNEXPECTED_RESPONSE'],
    [429, new Error('not json'), 'RATE_LIMIT_EXCEEDED'],
    [502, new Error('not json'), 'UNEXPECTED_RESPONSE'],
    [200, { data: { scope: 'x' } }, 'UNEXPECTED_RESPONSE'],
    [200, { error: { code: 'toString' } }, 'UNEXPECTED_RESPONSE'],
  ])('maps status %s to %s', async (status, body, code) => {
    const client = createSnoozeTokenClient({
      baseUrl: 'https://api.test/snooze-tokens',
      fetch: async () => reply(status, body),
    });
    const result = await client.redeem(TOKEN, { scope: 'renewal-reminders' });
    expect(result).toMatchObject({ ok: false, code, status });
  });

  it('reports network errors and never sends a malformed token', async () => {
    const failing = createSnoozeTokenClient({
      baseUrl: 'https://api.test/snooze-tokens',
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(await failing.preview(TOKEN)).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });

    const fetch = jest.fn();
    const client = createSnoozeTokenClient({ baseUrl: 'https://api.test/snooze-tokens', fetch });
    expect(await client.preview('')).toMatchObject({ ok: false, code: 'SNOOZE_TOKEN_INVALID' });
    expect(await client.preview('has spaces.x')).toMatchObject({ ok: false, code: 'SNOOZE_TOKEN_INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
