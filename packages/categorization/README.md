# Categorization package

Shared categorisation helpers used by migration tooling and workers.

## Migration preview tokens

`migration_preview.ts` issues short-lived, HMAC-signed capability tokens that
scope a caller to a single migration preview. See
[`docs/adr/migration_preview/README.md`](../../docs/adr/migration_preview/README.md)
for the decision record.

```ts
import {
  createMigrationPreviewService,
  createMigrationPreviewToken,
  verifyMigrationPreviewToken,
} from '@subtrackr/categorization';

const { token } = createMigrationPreviewService({ secret: process.env.PREVIEW_SECRET! }).issue({
  userId: 'user-1',
  migrationId: 'mig-42',
  scope: 'migration:preview:read',
});
```

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/packages/categorization/__tests__/**/*.test.ts' --runInBand
```
