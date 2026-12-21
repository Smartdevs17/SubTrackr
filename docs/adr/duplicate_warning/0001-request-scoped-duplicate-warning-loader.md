# 0001: Unify duplicate warning around a request-scoped loader

- Status: Accepted
- Date: 2026-04-06
- Deciders: SubTrackr subscriptions team

## Context

Duplicate-subscription detection was at risk of drifting across call sites: each
surface could fetch candidates and compare fingerprints differently, which causes
inconsistent warnings and redundant lookups within a single request.

We need one small, typed contract that:

- normalizes subscription identity the same way everywhere,
- dedupes and caches candidate lookups within a request, and
- emits observability signals where duplicate decisions are user-visible.

## Decision

We will use `packages/subscriptions/duplicate_warning.ts` as the single
request-scoped loader for duplicate warnings.

- `buildSubscriptionFingerprint` defines the canonical identity key.
- `createDuplicateWarningLoader` creates a per-request loader that dedupes
  in-flight loads and caches resolved candidate sets by fingerprint key.
- Surfaces call `loader.load(fingerprint)` instead of issuing ad-hoc duplicate
  queries.
- The loader accepts logger/metrics hooks so warnings and load failures are
  observable.

## Consequences

- Duplicate warning behavior is consistent across surfaces that adopt the loader.
- Repeated checks in the same request collapse to one lookup per fingerprint.
- The loader is request-scoped by construction; callers must not share instances
  across requests.
- Follow-up: wire existing subscription-create/edit surfaces to this loader when
  they are next touched.

## Alternatives considered

- **Ad-hoc checks per surface**: rejected because they drift and duplicate work.
- **Global cache**: rejected because duplicate decisions depend on request/user
  context and a global cache risks stale or cross-request leakage.
- **Database-only uniqueness constraint**: rejected as the sole mechanism because
  it cannot provide a user-visible warning before submission.
