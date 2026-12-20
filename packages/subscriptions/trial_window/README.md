# Trial-window trait adapter

## Layout

- `packages/categorization/trial_window/index.ts` — canonical vocabulary,
  transition matrix, pure `deriveTrialWindow` reducer, source trait and
  observability contracts.
- `packages/subscriptions/trial_window.ts` — `TrialWindowAdapter`, the only
  component allowed to call a source's `load`/`commit`.

## Trait

A `TrialWindowSource` supplies persistence only:

```ts
interface TrialWindowSource {
  name: string;
  load(subscriptionId): Promise<TrialWindowRecord | undefined>;
  commit(record): Promise<TrialWindowRecord>;
}
```

State decisions are never implemented in a source. The adapter validates
records, applies the transition matrix, blocks stale/replayed events, records
metrics (`trial_window.events`, `trial_window.transitions`,
`trial_window.rejections`), logs events and emits trace spans for derive and
commit.

## Behaviour

- Illegal transitions resolve with `applied: false` and no commit.
- `SOURCE_FAILED` is a retryable `TrialWindowError`; malformed input and
  unsupported schema versions are not retryable.
- `applyAll` isolates source failures per event and reports them in `failed`.
- `preview` runs the reducer without I/O, e.g. for dry runs.

## Tests

```bash
npx jest --config jest.backend.config.js --testMatch '**/packages/subscriptions/__tests__/trial_window.test.ts'
```
