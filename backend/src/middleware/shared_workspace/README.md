# Shared Workspace Folded Guards & Middleware

Folds workspace state transitions, membership roles, and operation authorization behind explicit
guards in `backend/src/middleware/shared_workspace`, shared directly by
`apps/mobile/src/features/shared_workspace.ts`.

## Lifecycle States

- `provisioning` -> `active` (`ACTIVATE`), `archived` (`ARCHIVE`)
- `active` -> `read_only` (`ENTER_READ_ONLY`), `suspended` (`SUSPEND`), `archived` (`ARCHIVE`),
  `active` (`ROTATE_OWNER`)
- `read_only` -> `active` (`RESUME_ACTIVE`), `suspended` (`SUSPEND`), `archived` (`ARCHIVE`),
  `read_only` (`ROTATE_OWNER`)
- `suspended` -> `active` (`RESUME_ACTIVE`), `read_only` (`ENTER_READ_ONLY`), `archived`
  (`ARCHIVE`), `suspended` (`ROTATE_OWNER`)
- `archived` -> terminal (no transitions, all operations blocked)

## Guard Invariants

- Activation requires an active `owner` seat and seat count within `seatLimit`.
- Resuming from `read_only` or `suspended` rejects delinquent workspaces unless cleared.
- Archiving rejects workspaces with pending settlements unless `forceArchive: true`.
- Owner rotation requires `newOwnerId` to be an active member and demotes previous owner to `admin`.
