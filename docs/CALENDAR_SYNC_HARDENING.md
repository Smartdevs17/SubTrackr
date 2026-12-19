# Calendar Sync Hardening

Hardens calendar sync execution (worker + backend middleware) against confused-deputy
and cross-origin/token misuse.

## Controls

- **Origin allowlist**: browser requests must come from `CALENDAR_SYNC_ALLOWED_ORIGINS`.
  Server-to-server calls with no `Origin` are allowed.
- **Bearer token required**.
- **Audience (`aud`) validation**: must match `CALENDAR_SYNC_AUDIENCE` (default `subtrackr-calendar-sync`).
- **Issuer (`iss`) validation**: must be in `CALENDAR_SYNC_ISSUERS`.
- **Expiry/nbf validation** with small clock skew.
- **Scope enforcement**: requires `calendar:sync`.
- **Resource binding**: token `sub` must match the connection owner; optional tenant id
  must match (`x-tenant-id` / `tenant_id` claim).
- **ICS export ceiling**: calendar exports are limited to 1 MiB of UTF-8 content.
  Oversized exports stop during generation and return HTTP `413 Payload Too Large`.

Code:
- `backend/src/middleware/calendar_sync.ts` — claim/origin validation.
- `workers/src/jobs/calendar_sync/index.ts` — job entrypoint enforcing auth before sync.

## Config

```env
CALENDAR_SYNC_ALLOWED_ORIGINS=https://app.subtrackr.test
CALENDAR_SYNC_ISSUERS=https://auth.subtrackr.test
CALENDAR_SYNC_AUDIENCE=subtrackr-calendar-sync
```

## Tests

```bash
npx jest --config jest.backend.config.js --testPathPattern=backend/src/middleware/__tests__/calendar_sync.test.ts --runInBand
```
