# Export-bundle step-up boundary (issue #2508)

`index.ts` mints and verifies short-lived step-up proofs and records an
append-only audit trail for every export job that passes. The HMAC primitives
are shared with the ledger hardening module; this file owns only the export
scope, subject binding and audit semantics.

## Contract

- `issueExportStepUpProof()` is called **only** after `PasskeyService` has
  verified a WebAuthn assertion (user presence and verification included).
  Never mint a proof from client-supplied fields alone.
- The signature covers version, user, credential id, scope, nonce, issue time
  and expiry. Editing any field invalidates it.
- Scope defaults to `export_bundle:read`; proofs for any other scope are
  rejected at the middleware boundary.
- TTL defaults to five minutes and never exceeds fifteen. Each nonce is
  single-use per user; replay returns `NONCE_REPLAYED`.
- `authorize()` verifies and burns the nonce in one call. `record()` then adds
  a hash-chained audit row; `verifyChain()` detects tampering.

## Integration

```ts
const audit = createExportBundleAuditStore({ secret });
const proof = audit.issue({ userId, credentialId }, { nonce });
// Middleware verifies the proof before the export handler runs.
audit.record(proof, { expectedUserId: userId });
```

Nonces are hashed in all events; raw proof tokens are never logged.
