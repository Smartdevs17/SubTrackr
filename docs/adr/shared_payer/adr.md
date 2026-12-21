# 0004: Inline shared payer under Suspense boundaries

- Status: Accepted
- Date: 2026-12-21
- Deciders: SubTrackr maintainers

## Context

Resolving the shared payer for a household can require a slow authoritative
lookup. Doing that work on the critical request/render path added tail latency
and made the UI/routes block on data that can be safely approximated first.

## Decision

- Introduce a Suspense-style boundary in `workers/src/handlers/shared_payer/index.ts`:
  `readInline()` returns a cached record or a safe fallback immediately and
  triggers background hydration; `hydrate()` awaits the authoritative record.
- Coalesce concurrent resolves per household and cache resolved records with a TTL.
- Expose a route `backend/src/routes/shared_payer.ts` that serves the inline
  snapshot by default and supports `?hydrate=true` for authoritative reads.
- Emit structured logs/metrics (inline hits, fallbacks, resolves, coalesced, errors).

## Consequences

- Hot path is non-blocking: callers get an immediate snapshot instead of waiting.
- Authoritative data is still available via hydration; cache bounds staleness via TTL.
- Fallback values are explicit (`status: fallback`) so callers can distinguish.

## Alternatives considered

- Always block on authoritative lookup: rejected due to tail-latency cost.
- Client-only Suspense without server boundary: rejected because it does not
  protect backend/worker callers.
- No coalescing: rejected because it reintroduces stampedes on misses.
