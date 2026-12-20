# Signed ledger entries with slashing evidence

Privileged writers (billing workers, payment gateways, reconciliation jobs)
post ledger entries. Being on the network is not enough to post: every entry
must be signed by the writer's registered Ed25519 key. A writer that signs two
different entries for the same position is caught with publicly verifiable
evidence, and its key is revoked ("slashed").

| File | Role |
| ---- | ---- |
| `ledger.ts` | Validation, signatures, equivocation detection, slashing, chain audit |
| `routes.ts` | HTTP routes (framework-agnostic, Express-compatible) |
| `scripts/ledger_entry.ts` | Operator CLI: key generation, signing, evidence check, offline audit |

Accepted entries and slashing decisions are sealed into the tamper-evident chain
from `backend/src/lib/tamperChain.ts`.

## Entry format

The writer signs `subtrackr.ledger-entry.v1\n` followed by the canonical JSON
(sorted keys) of:

| Field | Rule |
| ----- | ---- |
| `writerId` | `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`, registered |
| `seq` | Per-writer sequence: 1, 2, 3, … with no gaps |
| `accountId` | `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` |
| `amountMinor` | Non-zero safe integer in minor units, at most 10^13 in absolute value; credits positive, debits negative |
| `currency` | ISO 4217, e.g. `USD` |
| `reference` | Invoice or payment id, unique per writer |
| `occurredAt` | ISO-8601 UTC, real calendar date |

The request body is `{ "entry": { … }, "signature": "<base64url, 64 bytes>" }`.
Exactly these fields are accepted; anything else (including `__proto__`) is
`400 INVALID_ENTRY` with one issue per problem.

## What happens to a posted entry

1. **Validated** strictly (`400 INVALID_ENTRY`).
2. **Writer checked**: unknown → `403 UNKNOWN_WRITER`; slashed → `403
   WRITER_SLASHED` with the `evidenceId`.
3. **Signature verified** against the writer's key (`401 INVALID_SIGNATURE`).
   This happens before history is consulted, so nobody can forge a conflict to
   get an honest writer slashed.
4. **Compared with history** at `(writerId, seq)`:
   - identical entry already stored → `200`, `replayed: true` (safe retry);
   - **different entry already stored → equivocation**: the two signed entries
     become slashing evidence, the writer is slashed, and the request gets `409
     EQUIVOCATION` with the `evidenceId`.
5. **Ordering**: `seq` must be the writer's last sequence + 1 (`409
   SEQUENCE_GAP`) and `reference` must be new for the writer (`409
   DUPLICATE_REFERENCE`). These are refused but do not slash: they can be honest
   bugs.
6. **Sealed** into the chain → `201` with `chainSeq` and `hash`.

## Slashing evidence

```json
{
  "id": "<sha256 of the canonical pair>",
  "writerId": "billing-1",
  "seq": 7,
  "first": { "entry": { … }, "signature": "…" },
  "second": { "entry": { … }, "signature": "…" }
}
```

Evidence is self-contained: anyone with the writer's public key can confirm
that the writer signed both entries, that they share a writer and sequence, and
that they differ (`checkSlashingEvidence`, or the CLI's `verify-evidence`). The
pair is sorted, so the same conflict always has the same id.

Evidence gathered elsewhere (for example an entry a writer sent to another
replica) can be submitted to `POST /ledger/evidence`. It slashes the writer only
if it verifies against the registered key; anything else is `400
INVALID_EVIDENCE` and changes nothing. Submitting evidence against an already
slashed writer returns `200` with `alreadySlashed: true`.

A slashed writer stays slashed. Its entries already in the chain remain (the
chain is append-only); the slash record names the disputed sequence for
reconciliation. To bring the service back, generate a new key and register it
under a new writer id.

## Routes

```ts
import { createLedgerEntryService, registerLedgerEntryRoutes } from './routes/ledger_entry';

const ledger = createLedgerEntryService({
  metrics, // { increment(name, labels?) }
  logger, // { info, warn }
  onSlash: (evidence, writer) => pager.alert('ledger writer slashed', { writer, evidence }),
});
ledger.registerWriter('billing-1', fs.readFileSync('keys/billing-1.pub.pem', 'utf8'));
registerLedgerEntryRoutes(app, { service: ledger });
```

| Route | Purpose |
| ----- | ------- |
| `POST /ledger/entries` | Post a signed entry |
| `POST /ledger/evidence` | Submit slashing evidence |
| `GET /ledger/writers/:writerId` | `active` / `slashed`, last sequence, evidence id |
| `GET /ledger/evidence/:evidenceId` | Stored evidence |
| `GET /ledger/chain` | Sealed chain for offline audit. Mount behind admin auth. |

Unexpected errors return `500 INTERNAL_ERROR`; the cause is logged with
`req.log.error`, never returned.

## Observability

- Metrics: `ledger.entry.accepted{currency}`, `ledger.entry.replayed`,
  `ledger.entry.rejected{code}`, `ledger.writer.slashed`.
- Logs: `ledger.writer.registered`, `ledger.entry.accepted`,
  `ledger.entry.rejected` (code, writer), `ledger.writer.slashed` (writer,
  sequence, evidence id); routes add `ledger_entry.route.*`.
- `onSlash` fires once per slashing, for paging and upstream key revocation.

## Operator CLI

```bash
# Onboard a writer: the private key is written with mode 0600, never overwritten.
npx tsx scripts/ledger_entry.ts keygen --writer billing-1 --out-dir ./keys

# Sign an entry (validated with the same rules as the server).
npx tsx scripts/ledger_entry.ts sign --key ./keys/billing-1.key.pem --entry entry.json

# Check evidence independently of the server.
npx tsx scripts/ledger_entry.ts verify-evidence --evidence evidence.json --public-key ./keys/billing-1.pub.pem

# Audit an export of GET /ledger/chain. writers.json maps ids to PEM files or PEM strings.
npx tsx scripts/ledger_entry.ts audit --chain chain.json --writers ./keys/writers.json
```

`audit` checks the hash chain, every entry's signature, per-writer sequence
order, and that no slashed writer posted afterwards. An operator who edits an
entry and re-seals the chain still fails the audit, because they cannot forge
the writer's signature. Exit codes: `0` ok, `1` verification failed, `2` usage
or input error.

## Testing

```bash
npx jest --config jest.backend.config.js ledger
```
