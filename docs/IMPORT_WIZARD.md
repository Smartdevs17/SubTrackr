# Import Wizard

Validates and imports subscription CSV data with per-row errors, dry-run, and
duplicate skipping.

## Files

- `apps/mobile/src/screens/import_wizard/` — UI-facing wizard contract (screen
  should call preview/import handlers and render row-level errors).
- `backend/src/routes/import_wizard.ts` — pure validation/import handler (no web
  framework dependency) used by the API route.
- `backend/src/routes/__tests__/import_wizard.test.ts` — validation/behavior tests.

## CSV columns

`name,amount,currency,billingCycle,nextBillingDate,category,provider,externalId`

Required: `name, amount, currency, billingCycle, nextBillingDate`.

## Zero-config dev loop

```bash
# run tests (no DB/services needed)
npx jest --config jest.backend.config.js --testPathPattern=backend/src/routes/__tests__/import_wizard.test.ts --runInBand
```

## Makefile targets

See repo `Makefile`: `make import-wizard-test`, `make dev-import-wizard`.
