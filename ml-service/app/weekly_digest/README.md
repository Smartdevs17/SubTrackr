# Weekly digest content-length ceilings

`ml-service/app/weekly_digest/` audits and enforces UTF-8 byte ceilings on
weekly digest payloads before they are rendered or delivered.
`apps/mobile/src/features/weekly_digest.ts` is the client adapter so the app
and the digest worker apply identical limits.

## Ceilings

| Limit | Default |
| ----- | ------- |
| Full body | 48 KiB |
| Section body | 8 KiB |
| Section title | 256 B |
| Sections per digest | 12 |
| Items per section | 40 |

`auditWeeklyDigest` is pure and returns every applicable denial code.
`enforceDigestCeilings` can either reject (`mode: 'reject'`) or truncate
oversized content until the draft fits.

## Observability

`createWeeklyDigestAuditor` emits `allowed` / `denied` / `truncated` events and
counters. Telemetry never includes section body text.

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/ml-service/app/weekly_digest/__tests__/**/*.test.ts' --runInBand
npx jest --testMatch '**/apps/mobile/src/features/__tests__/weekly_digest.test.ts' --runInBand
```
