# mapping_template

Strategy-pattern dispatch for mapping external records onto SubTrackr
subscription fields (issue #2455).

## Design

- `backend/src/middleware/mapping_template.ts` owns the domain:
  - Each template is a `MappingTemplateStrategy` registered in a
    `MappingTemplateRegistry`, keyed by template id. Dispatch is a single
    lookup — adding a template registers a strategy instead of extending an
    if/else chain. Built-ins: `generic`, `csv_subscriptions`, `provider_invoice`.
  - `createFieldMappingStrategy` builds declarative templates from field specs
    (`source` dot path → `target` field through a transform such as
    `amountMinor`, `currency`, `cycle`, `isoDate` or `status`), with optional
    defaults; custom templates can implement `mapRecord` directly.
  - `registry.dispatch(templateId, records)` maps each row in isolation —
    malformed rows are rejected with typed issues while valid rows still map.
    Unknown templates, non-array records, invalid options and rows beyond the
    ceiling throw a typed `MappingTemplateError`.
  - `createMappingTemplateMiddleware()` resolves the `x-mapping-template`
    header to a strategy, attaches a bound `map()` dispatcher to
    `req.mappingTemplate` (`getMappingTemplateContext(req)`) and answers
    unknown or missing templates with canonical error envelopes.
- `apps/web/components/mapping_template/index.ts` maps descriptors and dispatch
  results into immutable view state (`idle → editing → previewing → ready |
  error`) for the template picker and preview table.

## Usage

```ts
import { createMappingTemplateMiddleware } from './middleware/mapping_template';

app.use('/imports', createMappingTemplateMiddleware());
// in the handler:
const mapped = getMappingTemplateContext(req)?.map(req.body.records);
```

Send `x-mapping-template: csv_subscriptions` (or `generic`, `provider_invoice`)
with the request.

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  backend/src/middleware/__tests__/mapping_template.test.ts
```
