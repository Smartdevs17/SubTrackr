# Credit note lifecycle

The mobile feature and credit store share the transition rules in
`ml-service/app/credit_note.ts`.

| Current status | Allowed next statuses |
| --- | --- |
| DRAFT | ISSUED, VOID, EXPIRED |
| ISSUED | PARTIALLY_APPLIED, APPLIED, VOID, EXPIRED |
| PARTIALLY_APPLIED | APPLIED, VOID, EXPIRED |
| APPLIED, VOID, EXPIRED | None |

Credit application is allowed only while a note is `ISSUED` or
`PARTIALLY_APPLIED`.
