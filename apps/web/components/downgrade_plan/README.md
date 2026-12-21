# downgrade_plan

Web form/controller helpers for downgrade-plan submission.

## Safety

- Enforces a content-length ceiling before accepting payloads.
- Caps reason length and feature-list size/count to prevent oversized requests.
- Rejects missing/invalid identifiers and invalid effective dates.
- Emits PII-free telemetry events (`validated`/`rejected` + code/bytes).
