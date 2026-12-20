export const priceChangeRoutingDecision = Object.freeze({
  title: 'Per-region price change routing',
  status: 'Proposed',
  date: '2026-12-19',
  context:
    'Subscription price changes need a controlled rollout that can be enabled independently by billing region without trusting client-supplied geography.',
  decision:
    'Resolve region from a trusted server-side source, route enabled regions to the new price and disabled regions to their current price, and use an explicit baseline price for missing or unknown regions. Resolver failures are passed to Express error handling.',
  consequences: [
    'Regional rollout decisions are centralized, validated at startup, and observable through structured events and counters.',
    'Deployments must provide trusted region resolution and keep the baseline price valid.',
    'A resolver outage fails the request rather than silently applying a potentially incorrect price.',
  ],
  alternativesConsidered: [
    'Trust a client-provided region header: rejected because callers can spoof the routing geography.',
    'Apply the new price globally: rejected because it cannot stage changes by region.',
    'Fall back to the new price for unknown regions: rejected because it can apply a price increase without an explicit regional rollout.',
  ],
} as const);
