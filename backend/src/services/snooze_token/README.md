# Self-Serve Snooze Token Service

Issue #2396. Provides tier-aware self-serve snooze token issuance, redemption,
revocation, and active-snooze state management across notification surfaces,
bridging `ml-service/app/snooze_token`, `packages/pricing/snooze_token.ts`, and
`backend/src/routes/snooze_token.ts`.

## Architecture

1. **Pricing & Entitlement Boundary (`packages/pricing/snooze_token.ts`)**
   - `SNOOZE_TIER_POLICIES` defines deterministic duration bounds, allowed
     notification scopes (`renewal-reminders`, `price-alerts`, `weekly-digest`,
     `trial-ending`, `billing-dunning`), per-scope cooldowns, and maximum
     concurrent active snoozes for `free`, `pro`, `team`, and `enterprise`.
   - `planSelfServeSnooze` validates scope, duration, quota, and cooldown with
     typed `SnoozePricingError` codes (`INVALID_INPUT`, `POLICY_VIOLATION`,
     `COOLDOWN_ACTIVE`, `QUOTA_EXCEEDED`).
   - `buildSelfServeSnoozeUrl` constructs fragment-first (`#token=<token>`)
     HTTPS links matching `apps/web/app/snooze_token` so tokens never leak via
     HTTP `Referer` headers or server access logs.

2. **Backend Self-Serve Service (`backend/src/services/snooze_token`)**
   - `createSnoozeTokenService(options)` wires HMAC-SHA256 signing/verification,
     an injectable `SnoozeStateStore` (`createMemorySnoozeStateStore`), and
     structured observability (`logger`, `metrics`, `tracer`).
   - Raw tokens are returned once at issuance and never stored or logged; only
     lowercase hex SHA-256 `tokenHash` digests enter persistence, logs, or spans.
   - `applySnooze(input)` plugs directly into `registerSnoozeTokenRoutes` as an
     idempotent persistence callback keyed by `tokenHash`.

## Usage

```ts
import { createSnoozeTokenService } from './services/snooze_token';
import { registerSnoozeTokenRoutes } from '../routes/snooze_token';

const snoozeService = createSnoozeTokenService({
  secret: process.env.SNOOZE_TOKEN_SECRET!,
  baseUrl: 'https://app.subtrackr.io',
  logger,
  metrics,
  tracer,
});

registerSnoozeTokenRoutes(router, {
  secret: process.env.SNOOZE_TOKEN_SECRET!,
  applySnooze: (input) => snoozeService.applySnooze(input),
});
```

## Observability

- **Metrics**: `snooze_token.self_serve.issued_total`,
  `snooze_token.self_serve.redeemed_total`,
  `snooze_token.self_serve.replayed_total`,
  `snooze_token.self_serve.revoked_total`,
  `snooze_token.self_serve.cancelled_total`,
  `snooze_token.self_serve.rejected_total`,
  `snooze_token.self_serve.active_snoozes`,
  `snooze_token.self_serve.duration_ms`
- **Logs**: `snooze_token.self_serve.issued`, `redeemed`, `replayed`,
  `revoked`, `cancelled`, `rejected`
- **Traces**: `snooze_token.self_serve.issue`, `redeem`, `apply`, `revoke`, `cancel`
