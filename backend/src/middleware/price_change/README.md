# Per-region price change routing

`createPriceChangeRoutingMiddleware` assigns a price ID to each request for a
configured rollout. Supply a trusted, server-side region resolver; the
middleware intentionally does not interpret client-controlled region headers.
The downstream billing route reads the selection with `getPriceChangeRoute`.

```ts
import type { Request } from 'express';
import {
  createPriceChangeRoutingMiddleware,
  getPriceChangeRoute,
} from './middleware/price_change';

type GeoRequest = Request & { geo?: { countryCode?: string } };

const routePriceChange = createPriceChangeRoutingMiddleware({
  rolloutId: 'annual-plan-2026',
  defaultPriceId: 'price_baseline',
  // `geo` must be populated by trusted server-side infrastructure.
  resolveRegion: (req) => (req as GeoRequest).geo?.countryCode,
  regions: {
    US: { currentPriceId: 'price_us_v1', newPriceId: 'price_us_v2', enabled: true },
    GB: { currentPriceId: 'price_gb_v1', newPriceId: 'price_gb_v2', enabled: false },
  },
});

app.post('/subscriptions', routePriceChange, async (req, res) => {
  const route = getPriceChangeRoute(req);
  if (!route) throw new Error('Price change routing middleware was not applied');
  await billing.createSubscription({ ...req.body, priceId: route.priceId });
  res.sendStatus(201);
});
```

Enabled regions receive `newPriceId`; disabled regions continue using
`currentPriceId`. Missing, malformed, and unconfigured regions use
`defaultPriceId`, which must remain a valid baseline price. A resolver exception
is reported to Express error middleware and does not assign a selection.

The middleware emits a structured `onEvent` for each routing decision and
resolver failure, optionally forwards counter snapshots through `onMetrics`,
and exposes `getMetrics()`/`resetMetrics()`. Events include the rollout, region,
price, variant, and reason; they never include user identifiers. Fallbacks are
warn-logged and resolver failures are error-logged.

Region keys are normalized to uppercase and accept country codes such as `US`
and subdivisions such as `US-CA`. Configuration is validated when the
middleware is created; every region must explicitly specify both price IDs and
whether the change is enabled.

## Testing

```bash
npx jest --config jest.backend.config.js --runInBand --runTestsByPath backend/src/middleware/price_change/__tests__/priceChangeRouting.test.ts
```
