# Migration preview short-lived scoped tokens

- Status: Accepted
- Date: 2026-12-20
- Deciders: SubTrackr maintainers
- Related: Issue #2496

## Context

Categorisation migrations can expose merchant transaction labels and proposed
rule changes before they are applied. An unbounded or ambient admin session is
enough for a hostile or over-scoped caller to preview migrations that do not
belong to them, or to hold a preview capability indefinitely after a role
change.

The gap is reachable from a privileged but insufficiently-scoped caller. An
implicit "any authenticated staff user" check does not survive code review.

## Decision

We will gate migration preview behind short-lived, HMAC-signed scoped tokens
implemented in `packages/categorization/migration_preview.ts`.

1. **Capability, not ambient auth.** Preview routes require
   `x-migration-preview-token` in addition to the caller's session.
2. **Bound lifetime.** Default TTL is 15 minutes; absolute max age is 60 minutes.
3. **Scope claims.** Tokens carry `userId`, `migrationId`, and an explicit scope
   (`migration:preview`, `migration:preview:read`, or `migration:preview:apply`).
4. **Revocation by nonce.** Issuers may revoke a nonce so a leaked token stops
   working before expiry.
5. **Audit without secrets.** Only the SHA-256 hash of the token is logged or
   stored on the request context.

## Consequences

- Preview access is least-privilege and time-boxed.
- Role changes or admin offboarding can revoke outstanding preview tokens.
- Callers must obtain a fresh token per migration preview session.

## Alternatives considered

- Rely only on session RBAC: rejected because sessions outlive the preview and
  are broader than a single migration.
- Opaque DB-backed tickets without signatures: rejected because verification
  would require a network hop on every preview request and complicates offline
  tooling.
- Long-lived API keys: rejected because they recreate the original ambient
  privilege problem.

## Links

- `packages/categorization/migration_preview.ts`
- Issue #2496
