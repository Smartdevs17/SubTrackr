# household_bundle

Normalises household bundles and persists them behind an explicit boundary
(issue #2457).

- `packages/pricing/household_bundle.ts` owns the domain:
  - `normalizeHouseholdBundle(input)` reuses the validation and content-length
    ceilings from `packages/subscriptions/household_bundle.ts` and returns the
    canonical bundle (sorted members and metadata, lowercased emails,
    deduplicated/sorted subscriptions).
  - `createPersistedHouseholdBundle(bundle, { revision, persistedAt })` seals
    the bundle in a versioned record with a monotonic `revision` and a SHA-256
    `checksum` over every persisted field except the checksum itself.
  - `verifyPersistedHouseholdBundle(raw)` treats stored data as untrusted:
    validates it, re-normalises it and verifies the checksum. Unsupported
    versions, corrupt records and checksum mismatches are rejected with typed
    `HouseholdBundlePersistenceError` codes.
  - `HouseholdBundleStore` is the persistence port; `HouseholdBundleRepository`
    is the only code that calls it. `load` returns `found | missing |
    unavailable` without throwing for data or store failures; `save` checks
    `expectedRevision` (optimistic concurrency, `0` means must-not-exist),
    increments the revision and throws typed errors on conflict, corrupt
    existing records or store failure. Logs, metrics and traces are emitted
    through the optional `observability` hooks.
- `scripts/household_bundle/index.ts` wires the repository to
  `FileHouseholdBundleStore` (atomic temp-file + rename writes).

## Usage

```bash
# Print the canonical bundle
npx tsx scripts/household_bundle/index.ts normalize --input bundle.json --json

# Persist (revision 1), then update only if still at revision 1
npx tsx scripts/household_bundle/index.ts save \
  --input bundle.json --state .cache/households.json --expected-revision 0 \
  --now 2026-12-21T10:00:00.000Z --json

# Load, verify the checksum and print the normalised record
npx tsx scripts/household_bundle/index.ts load \
  --household household-1 --state .cache/households.json --json
```

Use `--input -` to read the bundle from stdin. Exit codes: `0` success,
`1` validation/persistence/not-found failure, `2` usage error.

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  packages/pricing/__tests__/household_bundle.test.ts
```
