# Account recovery kit

Issue #2450. `index.ts` owns the one job manifest for account recovery. The
subscription adapter (`packages/subscriptions/account_recovery_kit.ts`) reads it
to build typed job plans and never defines a second channel, step, timeout or
retry policy.

## Manifest

- Version: `ACCOUNT_RECOVERY_MANIFEST_VERSION` (1).
- Channels: `email`, `sms`, `backup_code`, `support`.
- Steps: `initiate`, `complete`.
- Eight jobs cover every channel/step pair with its timeout and retry policy.

Helpers: `listAccountRecoveryJobs`, `findAccountRecoveryJob`,
`validateAccountRecoveryManifest` and `assertValidAccountRecoveryManifest`.
Validation reports duplicate ids, unsupported channel/step values, invalid
timeouts/retries and missing channel/step coverage.

## Subscription adapter

`createAccountRecoveryPlan(request, options)` returns an
`AccountRecoveryJobPlan` with the manifest's job id, timeout and retry policy
plus a caller-supplied `requestedAt` (or `options.now()`). It emits
`account_recovery.plan.created` / `.rejected` logs, `account_recovery.plans` /
`.rejections` metrics and matching traces. Errors are typed
`AccountRecoveryPlanError` codes: `INVALID_INPUT`, `INVALID_MANIFEST`,
`UNSUPPORTED_CHANNEL`, `UNSUPPORTED_STEP`, `JOB_NOT_FOUND`.

## Tests

```bash
npx jest --config jest.backend.config.js \
  apps/web/components/account_recovery_kit/__tests__/index.test.ts \
  packages/subscriptions/__tests__/account_recovery_kit.test.ts --runInBand
```
