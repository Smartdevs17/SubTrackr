# Snooze token

A snooze token is a short-lived, HMAC-signed capability that lets a user pause
reminders for one scope (for example SMS churn outreach) without changing the
user's global notification preferences. The same token format is used by the
backend middleware and by ML-service tooling that schedules outreach.

## Token format

`<base64url(canonical-json-payload)>.<base64url(hmac-sha256)>`

| Claim       | Meaning                                            |
| ----------- | -------------------------------------------------- |
| `version`   | Token format version (currently `1`)               |
| `userId`    | Subject the token was issued for                   |
| `scope`     | Route or channel the token is valid for            |
| `issuedAt`  | Unix seconds when the token was issued             |
| `expiresAt` | Unix seconds when the snooze ends                  |
| `nonce`     | Random value that makes otherwise equal tokens unique |
| `reason`    | Optional origin of the snooze, such as `sms:PAUSE`  |

Keys are sorted before JSON serialisation, so the signature is stable. Signatures
are compared with `timingSafeEqual`, expiry and maximum lifetime are enforced,
and a configurable clock skew prevents false rejects from small clock drift.
Only the SHA-256 hash of an accepted token is stored on the request context and
emitted in telemetry; raw tokens are never logged.

## Backend middleware

```ts
import { createSnoozeTokenMiddleware, getSnoozeContext } from './middleware/snooze_token';

app.post(
  '/notifications/remind',
  createSnoozeTokenMiddleware({
    secret: process.env.SNOOZE_TOKEN_SECRET as string,
    expectedScope: 'notifications',
    optional: false,
    onEvent: (event) => logger.info('snooze token', event),
  }),
  (req, res) => {
    const { payload } = getSnoozeContext(req)!;
    res.json({ snoozedUntil: payload.expiresAt });
  },
);
```

Issuing a token from the SMS inbound handler or an admin route:

```ts
import { createSnoozeToken } from '../../../../ml-service/app/snooze_token';

const token = createSnoozeToken(
  { userId, scope: 'notifications', reason: 'sms:PAUSE' },
  secret,
  { ttlSeconds: 7 * 24 * 60 * 60 },
);
```

### Failure modes

| Condition                         | HTTP | Error code                    |
| --------------------------------- | ---- | ----------------------------- |
| Missing token                     | 401  | `SNOOZE_TOKEN_MISSING`        |
| Malformed or bad signature        | 401  | `SNOOZE_TOKEN_INVALID`        |
| Expired, early or wrong scope/user | 403  | `SNOOZE_TOKEN_FORBIDDEN`      |
| Secret not configured             | 500  | `SNOOZE_TOKEN_CONFIG_ERROR`   |

`optional: true` turns a missing token into a pass-through; invalid tokens are
still rejected. A secret can also be a function of the request for multi-tenant
deployments.

### Observability

`onEvent` receives a structured event for every verify, reject, missing or
pass-through decision. `getMetrics()` returns counters for each outcome plus a
breakdown by reason code; `resetMetrics()` clears them. Events never include the
raw token, only its hash.

## Makefile targets

| Target                       | What it does                                      |
| ---------------------------- | ------------------------------------------------- |
| `make snooze-token-test`     | Runs the snooze token unit suite                  |
| `make snooze-token-verify`   | Type-checks the scope paths with `tsconfig.repo.json` |
| `make snooze-token-check`    | Runs both of the above                            |
| `make help`                  | Lists all available targets                       |

## Testing

```bash
make snooze-token-check
```
