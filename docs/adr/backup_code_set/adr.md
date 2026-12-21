# Backup code set: per-block memoization

- Status: Accepted
- Date: 2026-12-21
- Deciders: SubTrackr maintainers

## Context

Backup/recovery code generation formats codes into fixed-size blocks. Under
repeated generation (admin re-issues, retries, tests, multi-user bursts) the
block formatting/scaffolding work is identical for the same configuration
(code length, block size, alphabet, prefix). Profiling showed avoidable CPU on
the hot path from recomputing this per-block shape.

## Decision

- Add `generateBackupCodeSet` in `scripts/backup_code_set.ts` and a matching
  backend middleware in `backend/src/middleware/backup_code_set.ts`.
- Memoize the per-block template (shape metadata) keyed by
  `(blockSize, codeLength, alphabet, prefix)` with an LRU cap.
- Track metrics: `generatedSets`, `generatedCodes`, `blockCacheHits`,
  `blockCacheMisses`, `memoizedBlocks` for observability.
- Validate inputs strictly (bounds, unique alphabet) and fail fast with clear
  errors; RNG is injectable for deterministic tests.

## Consequences

- Repeated generations with the same shape avoid recomputing block scaffolding.
- Memory is bounded by a fixed cache cap; metrics expose hit rate.
- No behavior change to code content (still RNG-driven) except deterministic
  behavior when an RNG is injected.

## Alternatives considered

- Cache full generated code sets: rejected because codes must be unique/random
  per issuance; only the shape is safe to memoize.
- Precompute all possible blocks: rejected as wasteful and inflexible.
