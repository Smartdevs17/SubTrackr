export interface CalendarSyncIdentity {
  userId: string;
  tenantId?: string;
  scopes: string[];
}

export interface CalendarSyncClaims {
  sub: string;
  tenant_id?: string;
  scope?: string | string[];
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
}

export interface VerifiedIdentity extends CalendarSyncIdentity {
  aud?: string[];
  iss?: string;
  exp?: number;
}

export interface AuthLikeRequest {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

export interface AuthResult {
  ok: boolean;
  status: number;
  error?: string;
  identity?: VerifiedIdentity;
}

export interface CalendarSyncAuthOptions {
  /** Expected audience (e.g. "subtrackr-calendar-sync"). */
  audience: string | string[];
  /** Allowed token issuers. */
  issuers: string[];
  /** Allowed Origin header values for browser-initiated calls. */
  allowedOrigins: string[];
  /** Required scope(s). Any one match is sufficient unless requireAllScopes is true. */
  requiredScopes?: string[];
  requireAllScopes?: boolean;
  /** Leeway for exp/nbf seconds. */
  clockSkewSec?: number;
  /** Optional hook for real signature verification / introspection. */
  verifyToken?: (token: string) => Promise<CalendarSyncClaims | null> | CalendarSyncClaims | null;
  now?: () => number;
}

function toArray(v: string | string[] | undefined): string[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function getHeader(req: AuthLikeRequest, name: string): string | undefined {
  const h = req.headers || {};
  const v = h[name.toLowerCase()] ?? h[name] ?? h[name.toUpperCase()];
  if (Array.isArray(v)) return v[0];
  return v as string | undefined;
}

export function extractBearerToken(req: AuthLikeRequest): string | null {
  const auth = getHeader(req, 'authorization');
  if (!auth) return null;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function parseScopes(scope: CalendarSyncClaims['scope']): string[] {
  if (!scope) return [];
  if (Array.isArray(scope)) return scope.flatMap((s) => s.split(/\s+/)).filter(Boolean);
  return scope.split(/\s+/).filter(Boolean);
}

export function originAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true; // non-browser / server-to-server
  const norm = origin.toLowerCase();
  return allowedOrigins.map((o) => o.toLowerCase()).includes(norm);
}

function decodeJwtPayload(token: string): CalendarSyncClaims | null {
  // Unverified decode helper (for dev/tests or when verifyToken not provided).
  // Production MUST supply verifyToken.
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function validateClaims(
  claims: CalendarSyncClaims,
  opts: CalendarSyncAuthOptions,
): { ok: true; identity: VerifiedIdentity } | { ok: false; status: number; error: string } {
  const nowSec = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
  const skew = opts.clockSkewSec ?? 30;

  const iss = claims.iss;
  if (!iss || !opts.issuers.includes(iss)) {
    return { ok: false, status: 401, error: 'invalid_issuer' };
  }

  const auds = toArray(claims.aud);
  const expectedAuds = toArray(opts.audience);
  if (expectedAuds.length > 0 && !auds.some((a) => expectedAuds.includes(a))) {
    return { ok: false, status: 401, error: 'invalid_audience' };
  }

  if (typeof claims.exp === 'number' && nowSec - skew >= claims.exp) {
    return { ok: false, status: 401, error: 'token_expired' };
  }
  if (typeof claims.nbf === 'number' && nowSec + skew < claims.nbf) {
    return { ok: false, status: 401, error: 'token_not_yet_valid' };
  }
  if (!claims.sub || typeof claims.sub !== 'string') {
    return { ok: false, status: 401, error: 'missing_subject' };
  }

  const scopes = parseScopes(claims.scope);
  const required = opts.requiredScopes ?? [];
  if (required.length > 0) {
    const match = opts.requireAllScopes ? required.every((s) => scopes.includes(s)) : required.some((s) => scopes.includes(s));
    if (!match) return { ok: false, status: 403, error: 'insufficient_scope' };
  }

  return {
    ok: true,
    identity: { userId: claims.sub, tenantId: claims.tenant_id, scopes, aud: auds, iss, exp: claims.exp },
  };
}

/**
 * Authenticate a calendar-sync request: Origin allowlist + Bearer token +
 * audience/issuer/expiry/scope validation.
 */
export async function authenticateCalendarSyncRequest(
  req: AuthLikeRequest,
  opts: CalendarSyncAuthOptions,
): Promise<AuthResult> {
  const origin = getHeader(req, 'origin');
  if (!originAllowed(origin, opts.allowedOrigins)) {
    return { ok: false, status: 403, error: 'origin_not_allowed' };
  }

  const token = extractBearerToken(req);
  if (!token) return { ok: false, status: 401, error: 'missing_token' };

  let claims: CalendarSyncClaims | null = null;
  if (opts.verifyToken) {
    claims = await opts.verifyToken(token);
  } else {
    // Safe default: reject unsigned/unverified tokens unless explicitly decoded
    // in non-prod by passing verifyToken that returns decoded claims.
    claims = null;
  }
  // Allow verifyToken to delegate to decode for tests by returning decoded claims;
  // if no verifyToken, attempt decode but REQUIRE signature verification in real use.
  if (!claims && !opts.verifyToken) {
    claims = decodeJwtPayload(token);
    // Without verification we cannot trust claims; mark as unverified.
    if (claims) return { ok: false, status: 401, error: 'unverified_token' };
  }

  if (!claims) return { ok: false, status: 401, error: 'invalid_token' };

  const validated = validateClaims(claims, opts);
  if (!validated.ok) return validated;
  return { ok: true, status: 200, identity: validated.identity };
}

/**
 * Helper to build a strict options object for calendar sync endpoints.
 */
export function calendarSyncAuthDefaults(env: Record<string, string | undefined>): CalendarSyncAuthOptions {
  const allowedOrigins = (env.CALENDAR_SYNC_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const issuers = (env.CALENDAR_SYNC_ISSUERS || env.JWT_ISSUER || '').split(',').map((s) => s.trim()).filter(Boolean);
  const audience = (env.CALENDAR_SYNC_AUDIENCE || 'subtrackr-calendar-sync').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    audience,
    issuers,
    allowedOrigins,
    requiredScopes: ['calendar:sync'],
  };
}
