/**
 * Pricing-facing guest access link helpers.
 *
 * Keeps pricing/share flows from depending on subscription internals.
 */
export type GuestAccessFeature = 'subscription' | 'invoices' | 'usage';

export interface GuestAccessLinkTokenClaims {
  linkId: string;
  resourceType: 'subscription';
  resourceId: string;
  scopes: Array<'read:subscription' | 'read:invoices' | 'read:usage'>;
  expiresAt: string;
}

export interface GuestAccessPricingPolicy {
  /** Max lifetime for links created from pricing/checkout surfaces. */
  maxTtlMinutes: number;
  /** Scopes allowed when sharing from pricing surfaces. */
  allowedScopes: Array<GuestAccessLinkTokenClaims['scopes'][number]>;
  /** Default scopes for a "view plan" share. */
  defaultScopes: Array<GuestAccessLinkTokenClaims['scopes'][number]>;
}

export const DEFAULT_GUEST_ACCESS_PRICING_POLICY: GuestAccessPricingPolicy = {
  maxTtlMinutes: 24 * 60,
  allowedScopes: ['read:subscription', 'read:invoices', 'read:usage'],
  defaultScopes: ['read:subscription'],
};

export interface BuildGuestAccessLinkInput {
  baseUrl: string;
  token: string;
  resourceId: string;
}

export interface GuestAccessShareOptions {
  ttlMinutes?: number;
  scopes?: Array<GuestAccessLinkTokenClaims['scopes'][number]>;
  policy?: GuestAccessPricingPolicy;
}

export class GuestAccessPricingError extends Error {
  readonly code: 'INVALID_INPUT' | 'POLICY_VIOLATION';

  constructor(code: GuestAccessPricingError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'GuestAccessPricingError';
  }
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GuestAccessPricingError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function normalizeGuestAccessScopes(
  scopes: Array<GuestAccessLinkTokenClaims['scopes'][number]> | undefined,
  policy: GuestAccessPricingPolicy = DEFAULT_GUEST_ACCESS_PRICING_POLICY
): Array<GuestAccessLinkTokenClaims['scopes'][number]> {
  const selected = scopes && scopes.length > 0 ? scopes : policy.defaultScopes;
  const unique = [...new Set(selected)];
  if (unique.length === 0) {
    throw new GuestAccessPricingError('INVALID_INPUT', 'at least one scope is required');
  }
  for (const scope of unique) {
    if (!policy.allowedScopes.includes(scope)) {
      throw new GuestAccessPricingError('POLICY_VIOLATION', `scope ${scope} is not allowed`);
    }
  }
  return unique;
}

export function clampGuestAccessTtlMinutes(
  ttlMinutes: number | undefined,
  policy: GuestAccessPricingPolicy = DEFAULT_GUEST_ACCESS_PRICING_POLICY
): number {
  const value = ttlMinutes ?? Math.min(60, policy.maxTtlMinutes);
  if (!Number.isFinite(value) || value <= 0) {
    throw new GuestAccessPricingError('INVALID_INPUT', 'ttlMinutes must be a positive number');
  }
  if (value > policy.maxTtlMinutes) {
    throw new GuestAccessPricingError(
      'POLICY_VIOLATION',
      `ttlMinutes cannot exceed ${policy.maxTtlMinutes}`
    );
  }
  return Math.floor(value);
}

export function buildGuestAccessUrl(input: BuildGuestAccessLinkInput): string {
  const baseUrl = assertNonEmpty(input.baseUrl, 'baseUrl').replace(/\/+$/, '');
  const token = assertNonEmpty(input.token, 'token');
  const resourceId = assertNonEmpty(input.resourceId, 'resourceId');
  const url = new globalThis.URL(`${baseUrl}/share/subscriptions/${encodeURIComponent(resourceId)}`);
  url.searchParams.set('token', token);
  return url.toString();
}

export function planGuestAccessShare(options: GuestAccessShareOptions = {}): {
  ttlMinutes: number;
  scopes: Array<GuestAccessLinkTokenClaims['scopes'][number]>;
} {
  const policy = options.policy ?? DEFAULT_GUEST_ACCESS_PRICING_POLICY;
  return {
    ttlMinutes: clampGuestAccessTtlMinutes(options.ttlMinutes, policy),
    scopes: normalizeGuestAccessScopes(options.scopes, policy),
  };
}

