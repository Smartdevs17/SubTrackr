# Drips Wave features

This document tracks the four wave capabilities landed together.

- **Metered events** (`backend/src/services/metered_event.ts`, `apps/web/app/metered_event`):
  event IDs are deterministic from tenant + name + payload + timestamp, so replay is idempotent
  and ordered. The web console previews the event ID before emitting.
- **Monthly digest** (`packages/pricing/monthly_digest`, `workers/src/handlers/monthly_digest.ts`):
  each recipient is processed independently; a failure is recorded in the result and logged, while
  the rest of the recipients still receive their digest.
- **Receipt parser** (`backend/prisma/receipt_parser.ts`, `apps/mobile/src/screens/receipt_parser`):
  a percentage/allowlist rollout gates parser exposure per cohort key.
- **Credit note** (`packages/categorization/credit_note`, `backend/src/middleware/credit_note.ts`):
  categorization and the HTTP surface are gated by the `creditNote` feature flag; disabled returns 404.
