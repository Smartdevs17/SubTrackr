# Category Rule Rollout with Deterministic Replay (`#2402`)

Provides deterministic staged rollout and replay verification for subscription categorization rules across `@subtrackr/categorization` and the mobile app (`apps/mobile/src/features/category_rule.ts`).

## Capabilities

- **Staged Rollout Bucketing**: `computeRolloutBucket(ruleId, subjectId, rolloutSalt)` maps every `(ruleId, subjectId, rolloutSalt)` tuple to an integer bucket `0..99` via FNV-1a 32-bit hashing (`disabled`, `canary`, `partial`, `full` stages).
- **Deterministic Tie-Breaking**: Active rules are sorted by `priority DESC`, `id ASC`, `version DESC` before evaluation so input array ordering never alters categorization outcomes.
- **Canonical Replay Snapshots**: `evaluateCategoryRules` produces an immutable `CategoryRuleReplaySnapshot` containing normalized rules, candidates, decisions, explicit `evaluatedAt` timestamp, `rolloutSalt`, and a canonical FNV-1a hex `digest`.
- **Wall-Clock-Free Replay**: `replayCategoryRules(snapshot)` re-evaluates recorded inputs without reading `Date.now()` and surfaces any decision or digest drift via structured `drifts` and observability hooks (`log`, `metric`, `trace`).

## Usage

```ts
import {
  evaluateCategoryRules,
  replayCategoryRules,
} from './index';

const snapshot = evaluateCategoryRules({
  rules,
  candidates,
  rolloutSalt: 'wave-2026-12',
  evaluatedAt: '2026-12-24T00:00:00.000Z',
});

const report = replayCategoryRules(snapshot);
// report.matched === true && report.drifts.length === 0
```
