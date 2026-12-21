# Snooze links: rate limiting and signed intent

A snooze link lets a user pause one kind of reminder from an email or SMS
without signing in. The link carries a signed snooze token
(`ml-service/app/snooze_token.ts`, format in
`backend/src/middleware/snooze_token/README.md`). Because the endpoints are
reachable without a session, they are rate limited and verify the user's intent
against the signed claims before anything changes.

| File | Role |
| ---- | ---- |
| `backend/src/routes/snooze_token.ts` | `POST /snooze-tokens/preview` and `POST /snooze-tokens/redeem` |
| `apps/web/app/snooze_token/` | Web client: reads the link, previews, redeems, maps errors to messages |

## Flow

1. The link is `https://app.subtrackr.app/snooze#token=<token>`. The token is in
   the fragment, so browsers never send it to a server or in a `Referer`.
2. The page reads it with `readSnoozeTokenFromUrl`, then removes it from the
   address bar with `history.replaceState(null, '', stripSnoozeTokenFromUrl(location.href))`.
3. `client.preview(token)` shows what will be snoozed and until when.
4. The user confirms; `client.redeem(token, { scope })` applies it.

```ts
import { createSnoozeTokenClient, readSnoozeTokenFromUrl } from './snooze_token';

const client = createSnoozeTokenClient({ baseUrl: `${API_URL}/snooze-tokens` });
const token = readSnoozeTokenFromUrl(window.location.href);
const preview = token ? await client.preview(token) : null;
if (preview?.ok && !preview.data.redeemed) {
  const result = await client.redeem(token!, { scope: preview.data.scope });
  if (!result.ok) showError(result.message, result.retryAfterSeconds);
}
```

## Endpoints

Both take the token in the `x-snooze-token` header and answer with
`Cache-Control: no-store`.

**`POST /snooze-tokens/preview`** returns
`{ data: { scope, expiresAt, reason?, redeemed, snoozedUntil? } }` and changes nothing.

**`POST /snooze-tokens/redeem`** takes the intent as the body:

```json
{ "scope": "renewal-reminders", "snoozeUntil": 1797768000 }
```

It returns `{ data: { scope, snoozedUntil, replayed } }` after calling the
injected `applySnooze({ userId, scope, snoozeUntil, reason?, tokenHash })`.

### Intent checks

| Check | Result on failure |
| ----- | ----------------- |
| Body is a plain object with only `scope` and optional `snoozeUntil` | `400 SNOOZE_INTENT_INVALID` |
| `scope` is 1–64 characters; `snoozeUntil` is whole seconds in the future | `400 SNOOZE_INTENT_INVALID` |
| `scope` equals the token's signed scope | `403 SNOOZE_INTENT_MISMATCH` |
| `snoozeUntil` is not later than the token's expiry (it may be earlier) | `403 SNOOZE_INTENT_MISMATCH` |
| If the caller is signed in (`req.user.id`), it is the token's user | `403 SNOOZE_INTENT_MISMATCH` |

### Single use

A redeemed token is remembered (by hash) until it expires. Redeeming it again
returns `200` with `replayed: true` and the original `snoozedUntil`, without
calling `applySnooze` again. A second request while the first is still running
gets `409 SNOOZE_IN_PROGRESS`. If `applySnooze` throws, the claim is released so
the user can retry. If the in-memory store is full of live entries it refuses
new redemptions (`503 SNOOZE_UNAVAILABLE`) rather than forgetting old ones,
which would allow replay.

### Rate limits

| Limit | Default | Counts |
| ----- | ------- | ------ |
| `perIp` | 60 per 10 min | Every request from the client IP |
| `failuresPerIp` | 5 per 15 min | Malformed, oversized or badly signed tokens. Once spent, the IP is refused even with a valid token. |
| `perToken` | 10 per hour | Preview and redeem attempts with one token, from any IP |
| `redeemsPerUser` | 20 per day | Successful redemptions for the token's user |

Over a limit the response is `429 RATE_LIMIT_EXCEEDED` with `Retry-After` in
seconds. Override any limit with `limits`. A request throttled by
`redeemsPerUser` does not use up the token.

The client IP is `req.ip`. Behind a proxy, set Express `trust proxy` so it is
the real client address rather than the proxy.

### Other failures

| Condition | HTTP | Code |
| --------- | ---- | ---- |
| No token | 401 | `SNOOZE_TOKEN_MISSING` |
| Malformed token or bad signature | 401 | `SNOOZE_TOKEN_INVALID` |
| Expired or not yet valid | 403 | `SNOOZE_TOKEN_FORBIDDEN` |
| `applySnooze` threw | 500 | `INTERNAL_ERROR` (the cause is logged, not returned) |

## Wiring

```ts
import { registerSnoozeTokenRoutes } from './routes/snooze_token';

const snoozeRoutes = registerSnoozeTokenRoutes(app, {
  secret: process.env.SNOOZE_TOKEN_SECRET!, // throws at startup if missing
  applySnooze: (input) => reminders.snooze(input), // must be idempotent per tokenHash
  onEvent: (event) => metrics.increment(`snooze.${event.type}`, { route: event.route }),
});
```

The default stores are in memory and bounded (50,000 rate-limit keys, 100,000
redemptions), which suits one instance. With several instances, pass
`rateLimitStore` (Redis `INCR` + `PEXPIRE`) and `redemptionStore`
(`SET NX` + `EXPIREAT`) so limits and single use hold across instances.

## Observability

- `onEvent` gets one event per request: `previewed`, `redeemed`, `replayed`,
  `rejected` (with `code`) or `throttled` (with `limit`), plus route, time and
  duration.
- `req.log` gets `snooze_token.route.*` entries: `info` for success, `warn` for
  rejections and throttling, `error` for failures.
- `getMetrics()` returns counters, `rejectedByCode` and `throttledByLimit`;
  `resetMetrics()` clears them.
- Logs and events carry the token's SHA-256 hash, never the raw token or the
  client IP.

The web client's `onEvent` reports `{ type, ok, code?, status? }` per call,
also without the token.

## Testing

```bash
npx jest --config jest.backend.config.js snooze
```

The route suite drives the real handlers, including an end-to-end test of the
web client against them.
