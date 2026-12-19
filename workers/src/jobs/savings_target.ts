import { validateSavingsTargetClaims, validateSavingsTargetBody, type SavingsTargetPolicy } from '../../../backend/src/routes/savings_target';

export interface SavingsTargetJobPayload {
  requestId: string;
  body: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

export interface SavingsTargetJobLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SavingsTargetJobMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface SavingsTargetJobResult {
  ok: boolean;
  requestId: string;
  code?: string;
}

export interface SavingsTargetJobDeps {
  policy: SavingsTargetPolicy;
  logger?: SavingsTargetJobLogger;
  metrics?: SavingsTargetJobMetrics;
  persist?: (record: { targetId: string; userId: string; amountCents: number; currency: string; deadline?: string }) => Promise<void> | void;
}

export function createSavingsTargetJob(deps: SavingsTargetJobDeps) {
  return async function handleSavingsTargetJob(payload: SavingsTargetJobPayload): Promise<SavingsTargetJobResult> {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : 'unknown';
    try {
      const body = validateSavingsTargetBody(payload.body);
      const claims = validateSavingsTargetClaims({ claims: body.claims, headers: payload.headers }, deps.policy);
      await deps.persist?.({
        targetId: body.targetId,
        userId: body.userId,
        amountCents: body.amountCents,
        currency: body.currency,
        ...(body.deadline ? { deadline: body.deadline } : {}),
      });
      deps.metrics?.increment('savings_target.job_accepted_total', 1);
      deps.logger?.info('savings_target.job_accepted', { requestId, targetId: body.targetId, audience: claims.audience });
      return { ok: true, requestId };
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'INVALID_INPUT';
      deps.metrics?.increment('savings_target.job_rejected_total', 1, { reason: code.toLowerCase() });
      deps.logger?.warn('savings_target.job_rejected', { requestId, code });
      return { ok: false, requestId, code };
    }
  };
}
