# Signed billing cadence

A billing cadence says how often a subscription is charged: every
`intervalCount` `interval`s, counted from `anchorAt`. Cadences arrive from
clients, so the billing scheduler only acts on cadences the server signed.

| File | Role |
| ---- | ---- |
| `ml-service/app/billing_cadence.ts` | Validation, signing, verification, telemetry. Server only: holds the keys. |
| `apps/mobile/src/features/billing_cadence/` | Mobile adapter: maps the app's billing cycles, form messages, reads stored tokens. Never signs. |

## Validation

`validateBillingCadence(input)` never throws. It returns every problem with its
field, so a form can show them together.

| Field | Rule | Codes |
| ----- | ---- | ----- |
| `subscriptionId` | `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` | `INVALID_TYPE`, `INVALID_FORMAT` |
| `interval` | `day`, `week`, `month` or `year` | `INVALID_TYPE`, `INVALID_FORMAT` |
| `intervalCount` | Safe integer from 1 to 365 days, 156 weeks, 36 months or 3 years | `INVALID_TYPE`, `INVALID_FORMAT`, `OUT_OF_RANGE` |
| `anchorAt` | Integer epoch milliseconds or ISO-8601 UTC (`Z`), in 2000-01-01 to 2099-12-31 | `INVALID_TYPE`, `INVALID_FORMAT`, `OUT_OF_RANGE` |

Input must be a plain object with exactly these fields: anything else is
`UNKNOWN_FIELD`, a missing field is `MISSING_FIELD`, and arrays, class instances
and inherited properties are `NOT_AN_OBJECT`. Impossible dates such as
`2026-02-31` and non-UTC offsets are rejected rather than rolled over.

## Token format

```
bc1.<keyId>.<base64url(canonical JSON claims)>.<base64url(HMAC-SHA256)>
```

The claims are `{ v: 1, c: <cadence>, iat, exp }` in epoch seconds. The HMAC
covers the version prefix, the key id and the claims. Verification:

1. rejects tokens over 2048 characters or with the wrong shape (`MALFORMED`,
   `UNSUPPORTED_VERSION`);
2. looks up the key id (`UNKNOWN_KEY`) and compares the signature in constant
   time (`INVALID_SIGNATURE`), **before** parsing the payload;
3. requires canonical base64url, exactly the four claims, and a valid cadence
   (`MALFORMED`);
4. checks lifetime (default max 90 days), expiry and issue time with 60 s of
   clock skew (`EXPIRED`, `NOT_YET_VALID`);
5. optionally checks the subscription (`SUBJECT_MISMATCH`).

Keys need an id matching `[A-Za-z0-9_-]{1,32}` and a secret of at least 32
characters (`INVALID_KEY`).

## Server usage

```ts
import { createBillingCadenceSigner } from './ml-service/app/billing_cadence';

const signer = createBillingCadenceSigner({
  keys: [
    { id: 'k2026', secret: process.env.BILLING_CADENCE_KEY_2026! }, // signs
    { id: 'k2025', secret: process.env.BILLING_CADENCE_KEY_2025! }, // verifies only
  ],
  onEvent: (event) => logger.info('billing cadence', event),
});

const token = signer.sign(requestBody); // throws BillingCadenceError (INVALID_CADENCE)
const result = signer.tryVerify(token, subscription.id);
if (!result.ok) return reply.code(400).send({ code: result.error.code });
schedule(result.claims.cadence);
```

**Key rotation:** put the new key first (it starts signing), keep the old key
in the list until its tokens expire (default TTL 30 days), then remove it.

## Observability

`onEvent` receives one event per call: `signed` and `verified` carry the key id
and subscription id; `rejected` carries the operation and error code. Events
never contain secrets, tokens or raw input. `getMetrics()` returns
`{ signed, verified, rejected, rejectedByCode }`, a copy each time, and
`resetMetrics()` clears it.

## Mobile usage

```ts
import { buildBillingCadenceRequest, readStoredCadence } from './billing_cadence';

const request = buildBillingCadenceRequest({
  subscriptionId,
  billingCycle: 'quarterly', // weekly | monthly | quarterly | yearly | annual | custom
  anchorAt: firstChargeDate,
});
if (!request.ok) showErrors(request.messages);
else api.post('/billing-cadence', request.cadence); // the server returns a token

const stored = readStoredCadence(token); // null if the cache entry is corrupted
if (!stored || stored.needsRefresh) refetchToken();
```

`readStoredCadence` does not check the signature (the app has no key), and its
result always has `verified: false`. Use it for display only.

## Testing

Unit and fuzz tests run under the Node Jest config:

```bash
npx jest --config jest.backend.config.js billing_cadence
FUZZ_RUNS=20000 npx jest --config jest.backend.config.js ml-service/app/__tests__/billing_cadence
```

The fuzz tests use a seeded generator. A failure prints its seed, and
`FUZZ_SEED=<seed>` replays it exactly. They check that validation never throws
and only accepts in-range cadences, that every valid cadence survives
sign/verify, that any one-character change to a token is rejected, and that
garbage only ever produces a `BillingCadenceError`.
