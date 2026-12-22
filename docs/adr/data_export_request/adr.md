# ADR: Data Export Request with Signed Audit Trail

## Status

Accepted

## Context

Users need to request exports of their personal data (GDPR Article 20 / CCPA
right to access), but there is no mechanism to:

- Issue a short-lived, scoped token authorising a single data export.
- Record an immutable audit trail (hash-retained) for every export request.
- Route exports through jurisdiction-specific rules (e.g. EU data residency,
  CA retention limits).

The `packages/categorization` package already provides signed capability tokens
for migration previews. The same pattern applies to data export requests.

## Decision

Introduce a data export request module under `packages/categorization/`:

1. **Signed export tokens** — HMAC-signed capability strings authorising a
   single export for a user, with scope, TTL, and nonce.
2. **Audit trail** — only the SHA-256 hash of each token is retained, creating
   an append-only, tamper-evident log.
3. **Jurisdictional routing** — export format and field allowlists vary by
   region (e.g. EU excludes certain marketing fields).
4. **Verification** — `tryVerifyDataExportToken` / `verifyDataExportToken`
   enforce signature, expiry, scope, subject, and jurisdiction.

## Consequences

### Positive

- Export requests are scoped, short-lived, and auditable.
- Jurisdictional field rules are centralized and testable.
- Reuses the proven signed-token pattern from migration previews.

### Negative

- Adds a token issuance/verification step before data export.
- Hash-only audit trail cannot recover original token values (by design).

## Links

- `packages/categorization/data_export_request.ts` — signed token module
- `packages/categorization/migration_preview.ts` — existing signed-token pattern
- `docs/adr/migration_preview/README.md` — analogous decision record
