# Cancel Reason (mobile)

Schema-aware cancel-reason module used by the mobile cancel flow.

## What it does

- Defines `CANCEL_REASON_SCHEMA` (versioned) as the single source of truth for
  reason codes and their compact wire tokens.
- Encodes/decodes cancel reason payloads into a small versioned string
  (`v1:<token>;p=<planId>;r=<rating>;c=<comment>`) so transport/storage stays
  compact without guessing field meaning.
- Validates payloads (reason, plan id, rating range, comment length) before
  encoding.
- Exposes a pure screen-state reducer for the cancel-reason UI.
- Emits observability hooks (`cancel_reason.*` metrics + structured log events)
  on encode/decode success and failure.

## Usage

```ts
import {
  encodeCancelReason,
  decodeCancelReason,
  createInitialCancelReasonScreenState,
  reduceCancelReasonScreenState,
} from './index';

const encoded = encodeCancelReason({ reason: 'too_expensive', planId: 'pro', rating: 2 });
const payload = decodeCancelReason(encoded);
```

## Notes

- Unknown reason codes and unsupported schema versions are rejected.
- The codec is pure and has no React Native dependencies.
