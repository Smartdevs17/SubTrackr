# Guest Access Link — inline at worker boot

Issue #2470. Removes the per-request database round-trip from guest link
resolution (`GET /guest-links/:token`) by loading active links once when a
worker boots and resolving them from an immutable in-memory index.

## Why

The request path previously hashed the token and ran
`SELECT ... FROM guest_access_links WHERE token_hash = $1` on every hit, so
guest view tail latency tracked database latency. With the index inlined at
boot, `resolve` is a SHA-256 hash plus a `Map` lookup.

## API

```ts
import { bootGuestAccessLinks, sourceFromPagedLoader } from './services/guest_access_link';

const registry = await bootGuestAccessLinks({
  source: sourceFromPagedLoader(async (cursor) => loadActiveLinksPage(cursor)),
  bootBudgetMs: 5_000,     // default 5000
  maxLinks: 100_000,       // default 100000
  failureMode: 'strict',   // or 'degraded'
  logger, metrics, tracer, // optional, default no-op
  now: () => new Date(),   // injectable clock
});

const result = registry.resolve(token); // ok | expired | revoked | unknown | invalid
await registry.refresh();               // reload + atomic swap (concurrent calls coalesce)
registry.snapshot();                    // frozen { version, bootedAt, degraded, size, stats, get(hash) }
```

- `source` is called once per boot/refresh and returns a sync or async
  iterable of pages (`GuestAccessLinkSourceRecord[]`). Helpers:
  `sourceFromRecords(records, pageSize)` and `sourceFromPagedLoader(fetchPage)`.
- Records carry only `tokenHash` (SHA-256 hex, same hashing as
  `packages/subscriptions/guest_access_link` and `accountRouter`). Raw tokens
  are never stored in the index.
- `classifyGuestAccessLinkRecord(record, nowMs)` is the pure validator used at
  boot; the `scripts/guest_access_link.ts --check` CLI reuses it.

## Boot rules

| Record                                   | Outcome                                     |
| ---------------------------------------- | ------------------------------------------- |
| valid, not expired                       | inlined                                     |
| malformed (id, hash, timestamps, scopes) | skipped (`skippedInvalid`), warn log        |
| `expiresAt <= boot time`                 | skipped (`skippedExpired`) → `unknown`      |
| `revokedAt` set                          | tombstoned (`skippedRevoked`) → `revoked`   |
| `useCount >= maxUses`                    | skipped (`skippedExhausted`)                |
| same id + hash seen again                | ignored (`duplicates`, first wins)          |
| different ids share a hash               | fail closed (`conflicts`) → `invalid`       |

Links that expire after boot resolve to `expired` against the request clock.
The snapshot is read-only, so `maxUses` is only enforced at boot; links that
need exact per-use counting must keep using `GuestAccessLinkService.resolve`.

## Failure modes

Typed `GuestAccessBootError` codes: `INVALID_OPTIONS`, `SOURCE_FAILED`,
`BOOT_TIMEOUT`, `MAX_LINKS_EXCEEDED`.

- `strict` (default): boot rejects; a failed `refresh` rejects and keeps the
  previous snapshot untouched.
- `degraded`: boot resolves with an empty snapshot flagged `degraded: true`;
  a failed `refresh` keeps the previous links and flags `degraded` until the
  next successful refresh. `INVALID_OPTIONS` always rejects.

The budget is enforced both against the injected clock between pages and with
a timer around each page fetch, so a hung source cannot block boot forever.
A refresh is built off to the side and swapped in a single assignment: readers
see the old snapshot or the new one, never a partial index.

## Observability

Metrics (`increment`, optional `timing` / `gauge`):

- `guest_access_link.inline_boot_duration_ms` `{phase, outcome}`
- `guest_access_link.inline_boot_total` `{phase, outcome}`
- `guest_access_link.inline_boot_failures_total` `{phase, code, mode}`
- `guest_access_link.inline_links` (gauge, links inlined)
- `guest_access_link.inline_skipped_total` `{reason}`
- `guest_access_link.inline_resolve_total` `{outcome: hit|miss|expired|revoked|invalid}`

Logs: `inline_boot_completed`, `inline_records_rejected`, `inline_boot_failed`,
`inline_boot_degraded`, `inline_refresh_degraded`.

Traces: one `guest_access_link.inline_load` span per boot/refresh. The resolve
hot path emits a counter only (no spans or logs).

## CLI

```sh
ts-node scripts/guest_access_link.ts --check --input links.json [--now ISO] [--max-links N] [--json]
```

Validates a snapshot (JSON array, or `{ "links": [...] }`) and prints boot
stats. Exit codes: `0` valid, `1` invalid records / conflicts / boot failure,
`2` usage or read/parse error.
