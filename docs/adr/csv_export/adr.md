# ADR: CSV Export with Jurisdictional Routing

## Status

Accepted

## Context

Users need to export subscription data as CSV, but there is no mechanism to:

- Generate CSV exports from queued jobs with jurisdiction-specific formatting.
- Route exports through region-specific rules (e.g. EU decimal comma, GB date
  format, CA tax fields).
- Observe export success/failure with structured logs, metrics, and traces.

The backend already has worker job patterns (e.g. `workers/src/jobs/savings_target.ts`,
`workers/src/jobs/PDF_statement/index.ts`). What is missing is the CSV export
job and its web entrypoint.

## Decision

Introduce CSV export with jurisdictional routing:

1. **Worker job** — `workers/src/jobs/CSV_export/index.ts` validates the payload,
   builds CSV rows with jurisdiction-specific formatting, and emits observability
   events.
2. **Jurisdictional formatting** — per-region delimiters, decimal separators,
   date formats, and field allowlists.
3. **Web entrypoint** — `apps/web/app/CSV_export.ts` adapts the worker into an
   immutable UI state machine.
4. **Observability** — every export emits logs, metrics, and trace spans tagged
   with jurisdiction.

## Consequences

### Positive

- Users can export data as CSV with region-appropriate formatting.
- Jurisdictional rules are centralized and testable.
- Web entrypoint reuses the worker boundary without duplicating logic.

### Negative

- Adds a jurisdiction resolution step before CSV generation.
- Region-specific formats may produce different byte layouts for the same data.

## Links

- `workers/src/jobs/CSV_export/` — worker job implementation
- `apps/web/app/CSV_export.ts` — web entrypoint adapter
- `workers/src/jobs/savings_target.ts` — analogous worker pattern
