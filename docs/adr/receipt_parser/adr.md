# 0004: Cache receipt parser with schema-aware encoding

- Status: Accepted
- Date: 2026-12-21
- Deciders: SubTrackr maintainers

## Context

Receipt parsing runs on user-provided payloads (uploads/imports). Equivalent
receipts often arrive with insignificant formatting differences (whitespace,
decimal-vs-minor amount forms, casing), causing repeated parse/normalization
work and avoidable tail latency on the hot path.

## Decision

- Add a schema-aware encoder that projects a receipt to a canonical,
  schema-relevant key (version, normalized merchant/currency/total/date/line items).
- Cache parsed receipts by that key using a bounded LRU in
  `apps/web/components/receipt_parser/index.ts`.
- Expose `parseReceipt`, a `createReceiptParser` factory, cache metrics
  (hits/misses/evictions/errors), and a small handler at
  `apps/web/app/receipt_parser.ts` that serves parsed results.
- Validate required fields and fail with clear errors; unsupported schema
  versions are rejected.

## Consequences

- Repeated/equivalent payloads are served from memory with no re-parse.
- Cache memory is bounded; metrics make hit rate observable.
- Canonicalization is limited to schema-relevant fields to avoid false cache hits.

## Alternatives considered

- Raw-string hashing: rejected because formatting differences would miss cache.
- Unbounded memoization: rejected due to memory risk.
- Client-only memoization: rejected because it does not protect the server/API path.
