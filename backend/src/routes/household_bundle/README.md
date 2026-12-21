# Household bundle route (issue #2507)

`index.ts` exposes `createHouseholdBundleRouter()`, a focused `POST /household-bundle`
handler. It mounts without changing the public product surface and returns the
canonical error envelope from `backend/src/middleware/errorEnvelope`.

## Ceilings

Three independent ceilings must agree before a bundle is accepted:

1. `Content-Length` must be one safe, non-negative integer and must not exceed
   `maxBytes` (default 256 KiB). Missing or duplicate values are rejected with
   `411 HOUSEHOLD_BUNDLE_LENGTH_REQUIRED`; an oversized declaration is rejected
   with `413 PAYLOAD_TOO_LARGE` before any byte is read.
2. The body stream is read with the same `maxBytes` ceiling. A lying or oversized
   stream is rejected with `413 PAYLOAD_TOO_LARGE`; a body whose length differs
   from the declaration is rejected with `400 HOUSEHOLD_BUNDLE_LENGTH_MISMATCH`.
3. The normalized bundle is checked with `validateHouseholdBundle()` from
   `packages/subscriptions/household_bundle.ts`. Its canonical UTF-8 size must
   also fit within `maxBytes`, so whitespace padding cannot smuggle a larger
   document past the header check.

## Bundle rules

- `householdId` and `ownerId` are required.
- `members` is a non-empty array with at most `maxMembers` entries (default 8).
- Exactly one member has the `owner` role and its `id` equals `ownerId`.
- Roles are `owner`, `admin`, `member` or `viewer`; ids and emails are unique,
  and subscription ids are non-empty strings.
- `currency`, when present, is a three-letter upper-case code.

Invalid bundles return `422 HOUSEHOLD_BUNDLE_INVALID` with the issue codes in the
envelope details. Malformed JSON returns `400 HOUSEHOLD_BUNDLE_INVALID_JSON`.
Consumer failures return a generic `500 HOUSEHOLD_BUNDLE_CONSUMER_FAILED`; the
underlying error is logged but never returned.

## Observability

`logger.warn/error`, `onEvent` and `onMetrics` report accepted and rejected
requests with status, code, byte count and member count. `getMetrics()` exposes
accept/reject counters, total bytes read and a `byCode` breakdown.
