# CSV importer (hardened)

Parses CSV content with strict content-length ceilings.

## Guards

- Requires declared `contentLengthBytes` by default.
- Rejects declared or actual payloads above `maxContentLengthBytes`.
- Enforces `maxRows`, `maxColumns`, and `maxCellBytes`.
- Emits structured logs/metrics only (no raw row content).

## Usage

```ts
import { parseCsvWithCeilings } from './index';

const result = parseCsvWithCeilings({
  content: csvText,
  contentLengthBytes: Buffer.byteLength(csvText, 'utf8'),
  source: 'import',
});
```
