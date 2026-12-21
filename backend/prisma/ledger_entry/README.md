# Signed ledger entry boundary (issue #2510)

`index.ts` is the only supported way to append a ledger row. It verifies a
signed entry from `packages/subscriptions/ledger_entry`, burns its nonce and
inserts a hash-chained record in one operation.

## Contract

- The HMAC covers `version`, `id`, `accountId`, `actorId`, `amountMinor`,
  `currency`, `type`, `actorScopes`, `metadata`, `nonce`, `issuedAt` and
  `expiresAt`. Changing any of them invalidates the signature.
- `actorScopes` must contain `ledger:write` (or the caller-supplied
  `expectedScope`). Scopes are signed, so a viewer cannot escalate by editing
  the payload after issuance.
- Every nonce is single-use per account. A captured entry replays as
  `NONCE_REPLAYED`; an entry outside its TTL replays as `NONCE_EXPIRED`.
- `append()` may also be given `expectedAccountId` / `expectedActorId` to bind
  the entry to the authenticated caller.
- Duplicate entry ids are rejected with `STORE_CONFLICT`.

## Observability

`onEvent` receives `issued`, `accepted`, `rejected` and `replay_blocked` events
with an entry id, account id and a hash of the nonce (never the nonce itself).
`onMetrics` and `getMetrics()` expose counters plus `byCode`. The response to a
hostile caller stays generic while the code is recorded in telemetry.

## Persistence note

The in-process array is intentionally small. A Prisma transaction can replace
it without changing the guard: consume the nonce and insert the row in the same
transaction, then store `prevHash` and `hash` exactly as here.
