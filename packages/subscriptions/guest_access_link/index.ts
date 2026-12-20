/**
 * Guest access link token model.
 *
 * Tokens are random, url-safe, and stored only as a SHA-256 hash. The raw
 * token is returned once at creation time.
 */
import { createHash, randomBytes } from 'crypto';

export type GuestAccessScope = 'read:subscription' | 'read:invoices' | 'read:usage';

export interface GuestAccessLink {
  id: string;
  resourceType: 'subscription';
  resourceId: string;
  createdBy: string;
  scopes: GuestAccessScope[];
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
  useCount: number;
  maxUses?: number;
}

export interface CreateGuestAccessLinkInput {
  id: string;
  resourceType: 'subscription';
  resourceId: string;
  createdBy: string;
  scopes: GuestAccessScope[];
  ttlMinutes?: number;
  maxUses?: number;
  now?: Date;
}

export interface GuestAccessLinkCreateResult {
  link: Omit<GuestAccessLink, 'tokenHash'>;
  /** Returned once. Caller must deliver it to the guest. */
  token: string;
}

export interface GuestAccessLinkStore {
  save(link: GuestAccessLink): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<GuestAccessLink | null>;
  revoke(id: string, revokedAt: string): Promise<GuestAccessLink | null>;
}

export interface GuestAccessLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GuestAccessMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export class GuestAccessError extends Error {
  readonly code:
    | 'INVALID_INPUT'
    | 'NOT_FOUND'
    | 'EXPIRED'
    | 'REVOKED'
    | 'SCOPE_DENIED'
    | 'MAX_USES_EXCEEDED';

  constructor(code: GuestAccessError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'GuestAccessError';
  }
}

const ALLOWED_SCOPES: readonly GuestAccessScope[] = [
  'read:subscription',
  'read:invoices',
  'read:usage',
];
const DEFAULT_TTL_MINUTES = 60;
const MAX_TTL_MINUTES = 24 * 60;

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GuestAccessError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function hashGuestAccessToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateGuestAccessToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function normalizeScopes(scopes: unknown): GuestAccessScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new GuestAccessError('INVALID_INPUT', 'scopes must be a non-empty array');
  }
  const out = new Set<GuestAccessScope>();
  for (const scope of scopes) {
    if (!ALLOWED_SCOPES.includes(scope as GuestAccessScope)) {
      throw new GuestAccessError('INVALID_INPUT', `unsupported scope: ${String(scope)}`);
    }
    out.add(scope as GuestAccessScope);
  }
  return [...out];
}

export function createGuestAccessLink(
  input: CreateGuestAccessLinkInput
): GuestAccessLinkCreateResult {
  const id = assertNonEmpty(input.id, 'id');
  const resourceType = input.resourceType;
  if (resourceType !== 'subscription') {
    throw new GuestAccessError('INVALID_INPUT', 'resourceType must be subscription');
  }
  const resourceId = assertNonEmpty(input.resourceId, 'resourceId');
  const createdBy = assertNonEmpty(input.createdBy, 'createdBy');
  const scopes = normalizeScopes(input.scopes);
  const ttlMinutes = input.ttlMinutes ?? DEFAULT_TTL_MINUTES;
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > MAX_TTL_MINUTES) {
    throw new GuestAccessError(
      'INVALID_INPUT',
      `ttlMinutes must be between 1 and ${MAX_TTL_MINUTES}`
    );
  }
  const maxUses = input.maxUses;
  if (maxUses !== undefined && (!Number.isInteger(maxUses) || maxUses <= 0)) {
    throw new GuestAccessError('INVALID_INPUT', 'maxUses must be a positive integer');
  }
  const now = input.now ?? new Date();
  const token = generateGuestAccessToken();
  const link: GuestAccessLink = {
    id,
    resourceType,
    resourceId,
    createdBy,
    scopes,
    tokenHash: hashGuestAccessToken(token),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString(),
    useCount: 0,
    maxUses,
  };
  return { link, token };
}

export class GuestAccessLinkService {
  constructor(
    private readonly store: GuestAccessLinkStore,
    private readonly options: {
      logger?: GuestAccessLogger;
      metrics?: GuestAccessMetrics;
      now?: () => Date;
    } = {}
  ) {}

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  async create(input: CreateGuestAccessLinkInput): Promise<GuestAccessLinkCreateResult> {
    const result = createGuestAccessLink({ ...input, now: input.now ?? this.now() });
    await this.store.save(result.link);
    this.options.metrics?.increment('guest_access_link.created_total', 1, {
      resourceType: result.link.resourceType,
    });
    this.options.logger?.info('guest_access_link.created', {
      id: result.link.id,
      resourceType: result.link.resourceType,
      resourceId: result.link.resourceId,
      scopeCount: result.link.scopes.length,
      expiresAt: result.link.expiresAt,
    });
    return {
      link: { ...result.link, tokenHash: undefined as never },
      token: result.token,
    } as GuestAccessLinkCreateResult;
  }

  async resolve(
    token: string,
    requiredScope: GuestAccessScope,
    now = this.now()
  ): Promise<GuestAccessLink> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new GuestAccessError('INVALID_INPUT', 'token is required');
    }
    const hash = hashGuestAccessToken(token.trim());
    const link = await this.store.findByTokenHash(hash);
    if (!link) {
      this.options.metrics?.increment('guest_access_link.resolve_total', 1, {
        outcome: 'not_found',
      });
      throw new GuestAccessError('NOT_FOUND', 'guest access link not found');
    }
    if (link.revokedAt) {
      this.options.metrics?.increment('guest_access_link.resolve_total', 1, { outcome: 'revoked' });
      throw new GuestAccessError('REVOKED', 'guest access link revoked');
    }
    if (Date.parse(link.expiresAt) <= now.getTime()) {
      this.options.metrics?.increment('guest_access_link.resolve_total', 1, { outcome: 'expired' });
      throw new GuestAccessError('EXPIRED', 'guest access link expired');
    }
    if (link.maxUses !== undefined && link.useCount >= link.maxUses) {
      this.options.metrics?.increment('guest_access_link.resolve_total', 1, {
        outcome: 'max_uses',
      });
      throw new GuestAccessError('MAX_USES_EXCEEDED', 'guest access link usage limit reached');
    }
    if (!link.scopes.includes(requiredScope)) {
      this.options.metrics?.increment('guest_access_link.resolve_total', 1, {
        outcome: 'scope_denied',
      });
      this.options.logger?.warn('guest_access_link.scope_denied', {
        id: link.id,
        requiredScope,
      });
      throw new GuestAccessError('SCOPE_DENIED', `scope ${requiredScope} is not allowed`);
    }
    link.useCount += 1;
    link.lastUsedAt = now.toISOString();
    await this.store.save(link);
    this.options.metrics?.increment('guest_access_link.resolve_total', 1, { outcome: 'ok' });
    return link;
  }

  async revoke(id: string): Promise<GuestAccessLink | null> {
    const revokedAt = this.now().toISOString();
    const link = await this.store.revoke(assertNonEmpty(id, 'id'), revokedAt);
    if (link) {
      this.options.metrics?.increment('guest_access_link.revoked_total', 1);
      this.options.logger?.info('guest_access_link.revoked', { id: link.id });
    }
    return link;
  }
}

export function createInMemoryGuestAccessLinkStore(): GuestAccessLinkStore & {
  all(): GuestAccessLink[];
} {
  const byId = new Map<string, GuestAccessLink>();
  return {
    async save(link) {
      byId.set(link.id, { ...link });
    },
    async findByTokenHash(tokenHash) {
      for (const link of byId.values()) {
        if (link.tokenHash === tokenHash) return { ...link };
      }
      return null;
    },
    async revoke(id, revokedAt) {
      const link = byId.get(id);
      if (!link) return null;
      const next = { ...link, revokedAt: link.revokedAt ?? revokedAt };
      byId.set(id, next);
      return { ...next };
    },
    all() {
      return [...byId.values()].map((l) => ({ ...l }));
    },
  };
}

