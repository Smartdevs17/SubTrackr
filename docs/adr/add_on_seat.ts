/**
 * Typed architecture decision record for `packages/pricing/add_on_seat` (#2412).
 * Kept as a TS module so the decision can be imported and checked by the
 * repository type checker, mirroring the ADR convention in docs/adr/.
 */

export interface AdrRecord {
  readonly number: number;
  readonly slug: string;
  readonly title: string;
  readonly status: 'Proposed' | 'Accepted' | 'Superseded';
  readonly date: string;
  readonly deciders: readonly string[];
  readonly context: readonly string[];
  readonly decision: readonly string[];
  readonly consequences: readonly string[];
  readonly alternatives: readonly string[];
  readonly links: readonly string[];
}

export const ADD_ON_SEAT_RESUMABLE_PROGRESS_ADR: AdrRecord = Object.freeze({
  number: 4,
  slug: 'add-on-seat-resumable-progress',
  title: 'Resumable checkpointed provisioning for add-on seats',
  status: 'Accepted',
  date: '2026-12-21',
  deciders: ['SubTrackr maintainers'],
  context: [
    'Adding add-on seats to a subscription spans multiple side-effecting steps: quote validation, seat reservation, billing authorization, per-seat provisioning, entitlement activation, and finalization.',
    'Transient downstream errors, rate limits, or process restarts mid-operation previously left callers with no safe way to resume without risking duplicate charges or orphaned seat allocations.',
  ],
  decision: [
    'Model add-on seat provisioning as a 6-step state machine backed by a versioned, serializable checkpoint (`AddOnSeatCheckpoint`).',
    'Persist the checkpoint after every step and after every individually provisioned seat so partial batches resume from the next unprovisioned seat index.',
    'Enforce idempotency via `idempotencyKey` and optimistic concurrency via `checkpointVersion` so concurrent or stale resumes fail closed with `CONFLICT`.',
    'Bound retries per step with `maxAttemptsPerStep` and support explicit `pause()` and `cancel()` (with optional reservation release) transitions.',
    'Wire structured logs, metric counters, and trace spans through an optional `AddOnSeatObservability` hook using one injected `Clock`.',
  ],
  consequences: [
    'Callers can safely retry or resume interrupted seat purchases without duplicating billing intents or already-provisioned seats.',
    'Progress percentage reflects both completed steps and per-seat batch completion for responsive user-facing progress indicators.',
    'Checkpoint stores must honor compare-and-swap semantics on `checkpointVersion` to prevent lost updates.',
  ],
  alternatives: [
    'Single monolithic transaction: rejected because external billing and seat provisioning calls cannot participate in one database transaction.',
    'Restart from scratch on failure: rejected because it risks double-charging or leaking partially provisioned seats.',
    'Unversioned overwrite checkpoints: rejected because concurrent retries could clobber newer progress.',
  ],
  links: [
    'packages/pricing/add_on_seat/index.ts',
    'packages/pricing/add_on_seat/__tests__/add_on_seat.test.ts',
    'packages/pricing/add_on_seat/README.md',
  ],
});

export function renderAddOnSeatAdrMarkdown(
  record: AdrRecord = ADD_ON_SEAT_RESUMABLE_PROGRESS_ADR,
): string {
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join('\n');
  return [
    `# ${String(record.number).padStart(4, '0')}: ${record.title}`,
    '',
    `- Status: ${record.status}`,
    `- Date: ${record.date}`,
    `- Deciders: ${record.deciders.join(', ')}`,
    '',
    '## Context',
    '',
    list(record.context),
    '',
    '## Decision',
    '',
    list(record.decision),
    '',
    '## Consequences',
    '',
    list(record.consequences),
    '',
    '## Alternatives considered',
    '',
    list(record.alternatives),
    '',
    '## Links',
    '',
    list(record.links),
    '',
  ].join('\n');
}
