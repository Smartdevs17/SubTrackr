# Guest Access Link

Time-limited, scope-limited guest links for sharing subscription resources.

## Scope

- `packages/subscriptions/guest_access_link` — token generation, hashing, storage contract, validation.
- `packages/pricing/guest_access_link.ts` — pricing/share URL builder and policy guardrails.

## Security model

- Raw token is generated with `crypto.randomBytes` (base64url) and returned once.
- Only a SHA-256 `tokenHash` is persisted.
- Resolution enforces: exists, not revoked, not expired, under max uses, scope allowed.
- Metrics/logs record outcomes without logging raw tokens.

## Usage

```ts
const svc = new GuestAccessLinkService(store);
const { token, link } = await svc.create({
  id: 'gal_1',
  resourceType: 'subscription',
  resourceId: 'sub_123',
  createdBy: 'user_1',
  scopes: ['read:subscription'],
  ttlMinutes: 60,
});
const url = buildGuestAccessUrl({ baseUrl: 'https://app.subtrackr.com', token, resourceId: link.resourceId });
```

## CI validation

```bash
npx tsx --eval "import { createInMemoryGuestAccessLinkStore, GuestAccessLinkService } from './packages/subscriptions/guest_access_link/index.ts'; console.log('ok')"
```

Focused tests live under `packages/subscriptions/guest_access_link/__tests__` and `packages/pricing/__tests__`.
