# 0004: Lazy-load iCal feed with coalesced server writes

- Status: Accepted
- Date: 2026-12-21
- Deciders: SubTrackr maintainers

## Context

The iCal feed endpoint serves per-feed calendar documents and also accepts abuse
reports. Under bursty traffic (calendar clients polling on reconnect, multiple
tabs, or calendar providers retrying) the feed was regenerated on every read and
every mutation wrote through immediately. This created avoidable CPU work on the
hot read path and redundant write pressure during report bursts, showing up as
tail-latency spikes for feed consumers.

## Decision

- Introduce a lazy iCal feed loader in `backend/src/middleware/iCal_feed.ts` that
  builds a feed document only on first request (or after invalidation) and caches
  the rendered payload.
- Coalesce concurrent cache-miss loads per `feedId` so a thundering herd shares a
  single in-flight render (singleflight).
- Coalesce server writes for abuse-report mutations behind a short, bounded
  flush window: mutations mark the feed state dirty and schedule one write; rapid
  follow-up mutations join the same pending write instead of issuing their own.
- Expose deterministic metrics (`hits`, `misses`, `coalescedLoads`,
  `writes`, `coalescedWrites`) and structured log hooks for observability.
- Keep the existing abuse-report handlers and `feedBlockGuard` behavior intact;
  blocked feeds still short-circuit before serving.

## Consequences

- Read latency drops to a cache lookup after the first render, and bursty reads
  no longer stampede the renderer.
- Write amplification during report bursts is bounded to one flush per window.
- The cache is in-memory and process-local; it is safe for the current single-node
  deployment and can be swapped for a shared store later without changing the
  handler contract.
- Correctness is preserved by invalidating the cached feed on any mutation that
  affects the feed and by never serving a blocked feed.

## Alternatives considered

- Eager pre-render on every mutation: rejected because it moves cost to the write
  path and still wastes work when no client reads the feed.
- External cache (Redis) in this change: rejected as unnecessary scope for the
  measured bottleneck; the in-memory coalescing layer solves the hot-path issue and
  keeps the change self-contained.
- Client-side caching only: rejected because it does not protect the server from
  multi-client reconnect storms.
