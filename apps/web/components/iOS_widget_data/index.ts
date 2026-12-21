/**
 * iOS widget data component adapter.
 *
 * Thin web-component layer that wraps the pricing-package signing/verification
 * logic and maps errors to displayable form-field messages.
 */

import {
  createWidgetDataService,
  DEFAULT_TIMELOCK_POLICY,
  verifyWidgetData,
  WidgetDataError,
  type MultiSigError,
  type MultiSigResult,
  type SignWidgetDataOptions,
  type TimelockPolicy,
  type VerifyWidgetDataOptions,
  type WidgetDataBundle,
  type WidgetDataErrorCode,
  type WidgetDataMetrics,
  type WidgetDataScope,
} from '../../../../packages/pricing/iOS_widget_data';

export type {
  MultiSigError,
  MultiSigResult,
  TimelockPolicy,
  WidgetDataBundle,
  WidgetDataErrorCode,
  WidgetDataMetrics,
  WidgetDataScope,
};
export { DEFAULT_TIMELOCK_POLICY, WidgetDataError };

// ─── Field mapping ────────────────────────────────────────────────────────────

const FIELD_BY_CODE: Record<WidgetDataErrorCode, string> = {
  INVALID_INPUT: 'widgetId',
  POLICY_VIOLATION: 'ttlSeconds',
  EXPIRED: 'token',
  NOT_YET_VALID: 'token',
  SIGNATURE_MISMATCH: 'token',
  SCOPE_DENIED: 'scopes',
};

export interface WidgetDataFormValues {
  widgetId: string;
  userId: string;
  deviceId: string;
  scopes?: WidgetDataScope[];
  ttlSeconds?: number;
}

export interface WidgetDataFormResult {
  valid: boolean;
  fieldErrors: Record<string, string>;
  bundle?: WidgetDataBundle;
}

export interface WidgetDataVerifyResult {
  valid: boolean;
  fieldErrors: Record<string, string>;
  claims?: MultiSigResult['claims'];
}

export interface WidgetDataComponentEvent {
  type: 'signed' | 'verified' | 'rejected';
  widgetId: string;
  userId: string;
  code?: string;
  at: string;
}

export interface WidgetDataComponentOptions {
  operatorSecret: string;
  deviceSecretForId: (deviceId: string) => string;
  policy?: TimelockPolicy;
  now?: () => number;
  onEvent?: (event: WidgetDataComponentEvent) => void;
  onMetrics?: (metrics: WidgetDataMetrics) => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function mapError(code: WidgetDataErrorCode, message: string): Record<string, string> {
  const field = FIELD_BY_CODE[code] ?? 'widgetId';
  return { [field]: message };
}

// ─── Component ───────────────────────────────────────────────────────────────

/**
 * Creates a stateful iOS-widget-data component that holds a service instance
 * and exposes sign/verify helpers suitable for form submission handlers.
 */
export function createWidgetDataComponent(options: WidgetDataComponentOptions) {
  const service = createWidgetDataService({
    operatorSecret: options.operatorSecret,
    deviceSecretForId: options.deviceSecretForId,
    policy: options.policy ?? DEFAULT_TIMELOCK_POLICY,
    now: options.now,
    onMetrics: options.onMetrics,
  });

  const now = options.now ?? (() => Date.now());

  function emit(
    type: WidgetDataComponentEvent['type'],
    widgetId: string,
    userId: string,
    code?: string,
  ): void {
    options.onEvent?.({ type, widgetId, userId, code, at: new Date(now()).toISOString() });
  }

  return {
    /**
     * Sign a widget-data request and return a bundle or field-level errors.
     */
    sign(values: WidgetDataFormValues, signOptions: SignWidgetDataOptions = {}): WidgetDataFormResult {
      try {
        const bundle = service.sign(
          values.widgetId,
          values.userId,
          values.deviceId,
          {
            // signOptions (caller-supplied) takes precedence; values fields fill in if not provided
            scopes: signOptions.scopes ?? values.scopes,
            ttlSeconds: signOptions.ttlSeconds ?? values.ttlSeconds,
            ...signOptions,
          },
        );
        emit('signed', values.widgetId, values.userId);
        return { valid: true, bundle };
      } catch (error) {
        const code = error instanceof WidgetDataError ? error.code : 'INVALID_INPUT';
        const message = error instanceof Error ? error.message : String(error);
        emit('rejected', values.widgetId, values.userId, code);
        return { valid: false, fieldErrors: mapError(code as WidgetDataErrorCode, message) };
      }
    },

    /**
     * Verify a bundle and return claims or field-level errors.
     */
    verify(
      bundle: WidgetDataBundle,
      deviceId: string,
      verifyOptions: VerifyWidgetDataOptions = {},
    ): WidgetDataVerifyResult {
      const result = service.verify(bundle, deviceId, verifyOptions);
      if (result.ok) {
        emit('verified', bundle.widgetId, bundle.userId);
        return { valid: true, claims: result.claims };
      }
      emit('rejected', bundle.widgetId, bundle.userId, result.code);
      return { valid: false, fieldErrors: mapError(result.code, result.message) };
    },

    getMetrics(): WidgetDataMetrics {
      return service.getMetrics();
    },

    resetMetrics(): void {
      service.resetMetrics();
    },
  };
}
