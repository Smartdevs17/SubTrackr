# Export Bundle

Deterministic, verifiable export bundle for subscription/accounting data.

## Format

`ExportBundle`:
- `manifest`: name/version/generatedAt/format/filters/recordCount/checksumSha256
- `data`: exported records (JSON)
- `csv`: optional CSV rendering when `format=csv`

Checksum is SHA-256 over a stable JSON serialization of `data` (sorted keys),
so integrity can be verified after transfer.

## Usage

```ts
import { buildExportBundle, verifyExportBundle } from './index';

const bundle = await buildExportBundle({
  data: rows,
  format: 'csv',
  appVersion: '1.0.0',
  filters: { from: '2026-01-01' },
});
const check = await verifyExportBundle(bundle); // { ok: true }
```

## Zero-config dev loop

From repo root (no extra services required):

```bash
# run the export bundle unit tests (Node + ts-jest, no Expo/native deps)
npx jest --config jest.backend.config.js --testPathPattern=apps/mobile/src/screens/export_bundle/exportBundle.test.ts --runInBand

# typecheck (optional; repo has pre-existing errors unrelated to this module)
npm run typecheck
```

The module is pure TypeScript with no native/runtime dependencies, so it runs in
CI and locally with just `npm install`.
