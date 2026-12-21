# Upgrade prorate

Deterministic prorated upgrade quote calculator with staleness checks.

## Guards

- Requires a valid `issuedAt` timestamp (ISO-8601).
- Rejects stale quotes (`maxQuoteAgeMs`, default 5 minutes).
- Rejects invalid/mismatched plan/cycle inputs.
- Emits accept/reject metrics and structured logs via `UpgradeProrateService`.

## Usage

```ts
import { calculateUpgradeProration } from './index';

const result = calculateUpgradeProration(quote, { now: Date.now() });
```
