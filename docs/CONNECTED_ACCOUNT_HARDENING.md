# Connected account hardening (issue #2499)

Connected-account payloads (wallet providers, storefronts, mobile OS
integrations) are hostile by default. This change closes the integrity gap by
forcing every payload through one hardened parsing boundary before it can
reach ML features or rendered web surfaces.

## Scope

| Path | Role |
| --- | --- |
| `ml-service/app/connected_account/index.ts` | Canonical parser: closed provider set, strict identifier charset, provider-scoped deduplicated scopes, ISO-8601 timestamp window, sanitised free text, whitelisted output fields, frozen records, SHA-256 fingerprints. Typed `ConnectedAccountError` codes (`UNKNOWN_PROVIDER`, `INVALID_ACCOUNT_ID`, `INVALID_SCOPE`, …) for alerting. |
| `ml-service/app/connected_account/fuzz.ts` | Deterministic seeded fuzz harness: hostile payloads generated from a xorshift PRNG; asserts typed-errors-only, canonical/idempotent outputs and documented rejection codes. |
| `ml-service/app/connected_account/policy.py` | Python parity layer for the ML service, mirroring the same rules and a seeded fuzz runner. |
| `apps/web/components/connected_account.ts` | Presentation adapter: masked account identifiers, sanitised display names, stable date labels, field-mapped rejection state and an intent controller with counters. |

## Guarantees

- Unknown payload fields are dropped, never forwarded downstream.
- Full account identifiers are masked before any value reaches view state.
- Timestamps outside the retention window (or in the future) are rejected.
- Scopes must be granted by the account's provider; duplicates collapse.
- Parsing is idempotent: the canonical serialisation re-parses byte-for-byte.

## Observability

- Rejections surface typed error codes (`fieldErrors` on the web card, error
  `code` on the service boundary) so dashboards can alert on hostile traffic.
- The web controller exposes `rendered`/`rejected` counters and emits
  `ConnectedAccountCardEvent`s through an injected hook (no-op by default).

## Tests

```bash
make connected-account-test
# or directly:
npx jest --config jest.backend.config.js \
  --testMatch '**/ml-service/app/connected_account/__tests__/**/*.test.ts' --runInBand
npx jest --config jest.backend.config.js \
  --testMatch '**/apps/web/components/connected_account/__tests__/**/*.test.ts' --runInBand
cd ml-service && python3 -m unittest tests.test_connected_account
```

The TypeScript and Python fuzz harnesses run inside those suites with fixed
seeds, so CI fails deterministically if any invariant regresses.
