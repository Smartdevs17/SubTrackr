# Category Rule (Resumable Progress)

Domain model: [`ml-service/app/category_rule.ts`](../../../../ml-service/app/category_rule.ts)
Web controller adapter: [`apps/web/app/category_rule/index.ts`](./index.ts)

## Overview

Provides deterministic subscription categorization rules with checkpointed, resumable batch execution:

- **Rules:** Match items by `merchant`, `description`, `memo`, or `amount` using `equals`, `contains`, `starts_with`, or `regex` operators (validated eagerly on creation).
- **Resumable Runs:** Each run tracks `cursor`, `appliedIds`, `status` (`pending`, `running`, `paused`, `completed`, `failed`), `lastError`, and a SHA-256 `checkpointHash`.
- **Safe Recovery:** Interrupted or failed runs resume from the last committed cursor without re-applying already-processed items.
- **Observability:** Structured events (`rule_created`, `run_started`, `run_progressed`, `run_paused`, `run_resumed`, `run_completed`, `run_failed`), logger hooks, and live counters via `getMetrics()`.

## Usage

```ts
import { createCategoryRuleController } from './index';

const controller = createCategoryRuleController();
controller.createRule({
  id: 'rule-stream',
  workspaceId: 'ws-1',
  name: 'Streaming',
  targetCategory: 'entertainment',
  conditions: [{ field: 'description', operator: 'contains', value: 'streaming' }],
});

controller.startRun({ runId: 'run-1', ruleId: 'rule-stream', totalItems: items.length });
controller.advanceRun('run-1', items, { batchSize: 25 });
// On pause or failure:
controller.resumeRun('run-1');
controller.advanceRun('run-1', items);
```
