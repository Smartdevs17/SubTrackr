# Savings target route

`POST /savings-targets` validates savings-target payloads and enforces audience/origin claims.

## Security

- Requires `audience` claim to match configured `allowedAudiences`.
- Requires `origin` claim to match configured `allowedOrigins` (normalized).
- Rejects missing/invalid claims with 403; malformed payloads with 400.
- Emits structured logs/metrics (`savings_target.accepted_total`, `savings_target.rejected_total`).

Claims may be supplied in `body.claims` or request headers (`x-savings-audience`, `origin`).
