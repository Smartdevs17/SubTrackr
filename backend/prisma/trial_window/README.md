# Hardened trial window activation (issue #2509)

`index.ts` activates trial grants only after signature, subject, scope, expiry
and single-use nonce checks. It reuses the security primitives from
`packages/subscriptions/ledger_entry`; the trial-specific rules live in
`packages/categorization/trial_window.ts`.

## Contract

- The HMAC covers version, subscription, plan, user, duration, scopes, nonce,
  issue/expiry time and window start/end. Editing any field breaks the
  signature.
- `actorScopes` must include `trial:activate`; callers may narrow the expected
  subscription, plan or user at activation time.
- Grant TTLs default to ten minutes and never exceed one hour. Duration is
  limited to 1–90 days; a longer grant is rejected before signing.
- Each nonce is single-use per subscription. Replay returns `NONCE_REPLAYED`;
  a grant outside its TTL returns `NONCE_EXPIRED`.
- Only one active window per subscription may exist. A second live grant is
  rejected with `WINDOW_CONFLICT`; expired records can be superseded.

## Observability

`onEvent` and `onMetrics` receive `issued`, `activated`, `rejected` and
`replay_blocked` outcomes keyed by subscription. Nonces are hashed in
telemetry, never logged verbatim. `verifyChain()` detects any mutation of a
stored grant or its chain link.
