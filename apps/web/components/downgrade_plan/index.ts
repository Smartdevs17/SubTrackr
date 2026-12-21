import {
  validateDowngradePlan,
  type DowngradePlanInput,
  type DowngradePlanPolicy,
} from '../../../../backend/src/routes/downgrade_plan';

export interface DowngradePlanFormValues {
  subscriptionId: string;
  currentPlanId: string;
  targetPlanId: string;
  effectiveAt: string;
  reason?: string;
  prorationCreditCents?: number;
  featuresToLoseText?: string;
}

export interface DowngradePlanFormState {
  status: 'idle' | 'valid' | 'error';
  fieldErrors: Record<string, string>;
  plan?: DowngradePlanInput;
  message?: string;
}

export interface DowngradePlanControllerOptions {
  policy?: Partial<DowngradePlanPolicy>;
  onEvent?: (event: { type: 'validated' | 'rejected'; code?: string; bytes?: number }) => void;
}

function splitFeatures(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

export function createDowngradePlanController(options: DowngradePlanControllerOptions = {}) {
  let state: DowngradePlanFormState = { status: 'idle', fieldErrors: {} };

  return {
    getState(): DowngradePlanFormState {
      return state;
    },
    validate(values: DowngradePlanFormValues): DowngradePlanFormState {
      const body = {
        subscriptionId: values.subscriptionId,
        currentPlanId: values.currentPlanId,
        targetPlanId: values.targetPlanId,
        effectiveAt: values.effectiveAt,
        ...(values.reason ? { reason: values.reason } : {}),
        ...(values.prorationCreditCents !== undefined ? { prorationCreditCents: values.prorationCreditCents } : {}),
        ...(splitFeatures(values.featuresToLoseText) ? { featuresToLose: splitFeatures(values.featuresToLoseText) } : {}),
      };
      const raw = JSON.stringify(body);
      const bytes = Buffer.byteLength(raw, 'utf8');
      try {
        const plan = validateDowngradePlan(body, { 'content-length': String(bytes) }, { policy: options.policy });
        state = { status: 'valid', fieldErrors: {}, plan };
        options.onEvent?.({ type: 'validated', bytes });
        return state;
      } catch (error) {
        const err = error as { code?: string; message?: string; details?: { field?: string } };
        const field = typeof err.details?.field === 'string' ? err.details.field : 'form';
        state = {
          status: 'error',
          fieldErrors: { [field]: err.message ?? 'Invalid downgrade plan' },
          message: err.message ?? 'Invalid downgrade plan',
        };
        options.onEvent?.({ type: 'rejected', code: err.code, bytes });
        return state;
      }
    },
    reset(): void {
      state = { status: 'idle', fieldErrors: {} };
    },
  };
}
