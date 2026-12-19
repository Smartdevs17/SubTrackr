# Connected account hardening (issue #2499)

This module is the single parsing boundary for connected-account payloads
(wallet providers, storefronts, mobile OS integrations) that feed ML features
and web surfaces. Every inbound record is treated as hostile.

## What the parser enforces

| Guard | Behaviour |
| --- | --- |
| Closed provider set | `stellar`, `shopify`, `google`, `apple` only (`UNKNOWN_PROVIDER`). |
| Account id charset | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` after trimming (`INVALID_ACCOUNT_ID`). |
| Timestamp canonicalisation | Epoch ms or ISO-8601 in, ISO-8601 UTC out; future or stale values rejected (`INVALID_CONNECTED_AT`). |
| Provider-scoped scopes | Deduplicated, must be granted by the provider (`INVALID_SCOPE`, `TOO_MANY_SCOPES`). |
| Free-text sanitisation | Control characters stripped, whitespace collapsed, length capped (`INVALID_DISPLAY_NAME`). |
| Field whitelist | Unknown keys are dropped — never forwarded. Oversized objects rejected (`TOO_MANY_FIELDS`). |
| Frozen output | Canonical records are deeply frozen; serialisation is canonical JSON with a SHA-256 fingerprint. |

All rejections raise a `ConnectedAccountError` with a stable `code`; use
`tryParseConnectedAccount` for a result-object variant.

## Fuzz harness

`fuzz.ts` generates hostile payloads from a seeded xorshift PRNG (no external
fuzzing dependency) and asserts, per case:

1. only typed `ConnectedAccountError`s escape the parser;
2. accepted records are canonical, provider-scoped and idempotent
   (re-parsing the serialisation reproduces it byte-for-byte);
3. every rejection carries a documented error code.

Run it from the unit tests:

```bash
npx jest --config jest.backend.config.js \
  --testMatch '**/ml-service/app/connected_account/__tests__/**/*.test.ts' --runInBand
```

The Python parity layer (`policy.py`) mirrors the same rules for the ML
service; its tests live in `ml-service/tests/test_connected_account.py`.
Consumers must never accept connected-account payloads that have not passed
through this boundary.
