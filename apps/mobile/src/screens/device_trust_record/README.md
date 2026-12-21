# Device Trust Record State Machine & Normalization

Normalizes legacy mobile (`TrustedDevice`) and backend (`TrustRecord`) shapes into a unified
`DeviceTrustRecord` governed by an explicit finite-state transition matrix and runtime guards.

## State Machine

- `pending_verification` -> `trusted` (`VERIFY`), `challenged` (`CHALLENGE`), `revoked`
  (`REVOKE`), `expired` (`EXPIRE`)
- `trusted` -> `challenged` (`CHALLENGE`), `suspended` (`SUSPEND`), `revoked` (`REVOKE`),
  `expired` (`EXPIRE`)
- `challenged` -> `trusted` (`RESOLVE_CHALLENGE`), `suspended` (`SUSPEND`), `revoked`
  (`REVOKE`), `expired` (`EXPIRE`)
- `suspended` -> `trusted` (`REINSTATE`), `challenged` (`CHALLENGE`), `revoked` (`REVOKE`),
  `expired` (`EXPIRE`)
- `revoked` -> terminal (no outgoing transitions)
- `expired` -> `pending_verification` (`RE_ENROLL`)

## Guards

- **Expiry**: Expired records reject operational transitions unless expired or re-enrolled.
- **Optimistic version check**: Optional `expectedVersion` blocks stale concurrent mutations.
- **Fingerprint match**: Verification and reinstatement reject mismatched fingerprints.
- **Actor authorization**: Owners cannot lift administrative suspensions (`SUSPEND` / `REINSTATE`).
