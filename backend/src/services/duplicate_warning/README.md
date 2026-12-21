# Duplicate Warning Typed Boundary

Rebases subscription duplicate detection and warning suppression behind a strongly typed
service boundary in `backend/src/services/duplicate_warning` with a thin CLI entrypoint in
`scripts/duplicate_warning.ts`.

## Design

- **Canonical normalization**: Normalizes merchant names (`Inc`, `LLC`, etc. and known aliases)
  and converts weekly/quarterly/yearly billing amounts to monthly minor-unit equivalents.
- **Bounded confidence scoring**: Combines merchant similarity, normalized amount delta,
  billing-window overlap, and shared payment method last-4 signals into `none | low | medium | high`.
- **Suppression & audit**: Once a warning fingerprint is acknowledged or dismissed with actor
  identity and reason, repeated evaluations report `suppressed: true`.
- **Observability**: Emits structured `logger`, `metrics`, and `tracer` callbacks on every check
  and resolution.
