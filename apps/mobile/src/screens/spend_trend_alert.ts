import {
  createSpendTrendIntent,
  createSpendTrendIntentService,
  DEFAULT_INTENT_TTL_SECONDS,
  hashSpendTrendIntent,
  tryVerifySpendTrendIntent,
  verifySpendTrendIntent,
  type SpendTrendIntentAction,
  type SpendTrendIntentPayload,
  type SpendTrendIntentVerification,
} from '../features/spend_trend_alert';

export {
  createSpendTrendIntent,
  createSpendTrendIntentService,
  DEFAULT_INTENT_TTL_SECONDS,
  hashSpendTrendIntent,
  tryVerifySpendTrendIntent,
  verifySpendTrendIntent,
  type SpendTrendIntentAction,
  type SpendTrendIntentPayload,
  type SpendTrendIntentVerification,
};

export interface SpendTrendAlertFormValues {
  alertId: string;
  action: SpendTrendIntentAction;
  thresholdBps?: number;
}

export interface SpendTrendAlertScreenState {
  alertId: string;
  enabled: boolean;
  muted: boolean;
  lastAction?: SpendTrendIntentAction;
  lastIntentHash?: string;
}

export function buildSpendTrendIntentToken(
  values: SpendTrendAlertFormValues,
  userId: string,
  secret: string,
  now: number = Date.now(),
): string {
  return createSpendTrendIntent(
    {
      userId,
      alertId: values.alertId,
      action: values.action,
      ...(values.thresholdBps === undefined ? {} : { thresholdBps: values.thresholdBps }),
    },
    secret,
    { now: () => now, ttlSeconds: DEFAULT_INTENT_TTL_SECONDS },
  );
}

export function applySpendTrendIntent(
  state: SpendTrendAlertScreenState,
  verification: SpendTrendIntentVerification,
  tokenHash?: string,
): { state: SpendTrendAlertScreenState; ok: boolean; message?: string } {
  if (verification.ok === false) {
    return {
      state,
      ok: false,
      message: verification.error.message,
    };
  }
  const payload = verification.payload;
  if (payload.alertId !== state.alertId) {
    return { state, ok: false, message: 'Intent alert does not match the open screen' };
  }

  let next: SpendTrendAlertScreenState = {
    ...state,
    lastAction: payload.action,
    ...(tokenHash === undefined ? {} : { lastIntentHash: tokenHash }),
  };

  switch (payload.action) {
    case 'enable':
      next = { ...next, enabled: true, muted: false };
      break;
    case 'disable':
      next = { ...next, enabled: false, muted: false };
      break;
    case 'mute':
      next = { ...next, muted: true };
      break;
    case 'acknowledge':
      next = { ...next, muted: false };
      break;
    default:
      return { state, ok: false, message: 'Unsupported spend-trend intent action' };
  }

  return { state: next, ok: true };
}

export function verifyAndApplySpendTrendIntent(
  state: SpendTrendAlertScreenState,
  token: string,
  secret: string,
  userId: string,
  now: number = Date.now(),
): { state: SpendTrendAlertScreenState; ok: boolean; message?: string; payload?: SpendTrendIntentPayload } {
  const verification = tryVerifySpendTrendIntent(token, secret, {
    now,
    expectedUserId: userId,
    expectedAlertId: state.alertId,
  });
  const applied = applySpendTrendIntent(state, verification, hashSpendTrendIntent(token));
  return {
    ...applied,
    ...(verification.ok ? { payload: verification.payload } : {}),
  };
}
