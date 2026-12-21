# Connected account jobs

`index.ts` is the single manifest for the supported accounting providers
(QuickBooks and FreshBooks) and their connect, sync, and disconnect jobs. The
mobile flow and `scripts/connected_account.ts` consume the same definitions, so
retry and timeout policy stays consistent.

Check the manifest from the repository root:

```sh
npm run connected-account:check
```

The check fails with a non-zero exit code for duplicate IDs, missing provider
actions, unsupported entries, or invalid retry and timeout values. Use
`--json` to emit a machine-readable summary.
