import type { Request, Response } from 'express';
import { createSharedPayerBoundary, type SharedPayerRecord } from '../../workers/src/handlers/shared_payer';

export interface SharedPayerRouteDeps {
  loadPayer: (householdId: string) => Promise<SharedPayerRecord | null>;
  now?: () => Date;
}

/**
 * GET /shared-payer/:householdId
 * Inline boundary: returns cached/fallback snapshot immediately and hydrates in background.
 * Add ?hydrate=true to await authoritative resolution.
 */
export function createSharedPayerRoute(deps: SharedPayerRouteDeps) {
  const boundary = createSharedPayerBoundary({
    resolver: { resolve: deps.loadPayer },
    now: deps.now,
  });

  return async function handleSharedPayer(req: Request, res: Response): Promise<void> {
    const householdId = String((req.params as any)?.householdId ?? '').trim();
    if (!householdId) {
      res.status(400).json({ ok: false, error: { code: 'INVALID_INPUT', message: 'householdId is required' } });
      return;
    }
    const hydrate = String((req.query as any)?.hydrate ?? '') === 'true';
    const snapshot = hydrate ? await boundary.hydrate(householdId) : boundary.readInline(householdId);
    res.status(200).json({ ok: true, ...snapshot, metrics: boundary.getMetrics() });
  };
}

export { createSharedPayerBoundary };
