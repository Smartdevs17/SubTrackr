/**
 * Types for the boot-time inlined guest access link registry (issue #2470).
 */
import type { GuestAccessScope } from '../../../../packages/subscriptions/guest_access_link';

export type { GuestAccessScope };

/**
 * A guest access link row as yielded by the boot source. Structurally
 * compatible with `GuestAccessLink` from `packages/subscriptions/guest_access_link`
 * and with rows of the `guest_access_links` table (migration 005) once mapped.
 * Only the SHA-256 token hash is ever accepted; raw tokens never enter the index.
 */
export interface GuestAccessLinkSourceRecord {
  id: string;
  tokenHash: string;
  resourceId: string;
  expiresAt: string | Date;
  revokedAt?: string | Date | null;
  scopes?: GuestAccessScope[];
  region?: string;
  useCount?: number;
  maxUses?: number;
}

/** One page of records. A source yields pages (sync or async). */
export type GuestAccessLinkPage = ReadonlyArray<GuestAccessLinkSourceRecord>;

/** Called once per boot/refresh; returns a fresh (async) iterable of pages. */
export type GuestAccessLinkSource = () =>
  | AsyncIterable<GuestAccessLinkPage>
  | Iterable<GuestAccessLinkPage>;

/** Immutable, validated link as held in the in-memory index. */
export interface InlinedGuestAccessLink {
  readonly id: string;
  readonly tokenHash: string;
  readonly resourceId: string;
  readonly expiresAtMs: number;
  readonly scopes: ReadonlyArray<GuestAccessScope>;
  readonly region?: string;
}

export type GuestAccessSkipReason =
  | 'invalid'
  | 'expired'
  | 'revoked'
  | 'exhausted'
  | 'duplicate'
  | 'conflict';

export type GuestAccessResolution =
  | { status: 'ok'; link: InlinedGuestAccessLink }
  | { status: 'expired'; linkId: string }
  | { status: 'revoked'; linkId: string }
  | { status: 'unknown' }
  | { status: 'invalid'; reason: 'malformed_token' | 'conflict' };

export interface GuestAccessBootStats {
  /** Records yielded by the source (before filtering). */
  loaded: number;
  /** Links placed in the active index. */
  inlined: number;
  skippedInvalid: number;
  skippedExpired: number;
  skippedRevoked: number;
  skippedExhausted: number;
  /** Same id + same hash seen again (e.g. overlapping pages); ignored. */
  duplicates: number;
  /** Different ids sharing a token hash; fail closed. */
  conflicts: number;
  pages: number;
  durationMs: number;
}

export interface GuestAccessLinkSnapshot {
  readonly version: number;
  readonly bootedAt: string;
  readonly degraded: boolean;
  readonly size: number;
  readonly stats: Readonly<GuestAccessBootStats>;
  /** O(1) lookup by token hash. */
  get(tokenHash: string): InlinedGuestAccessLink | undefined;
}

export type GuestAccessBootErrorCode =
  | 'INVALID_OPTIONS'
  | 'SOURCE_FAILED'
  | 'BOOT_TIMEOUT'
  | 'MAX_LINKS_EXCEEDED';

export interface GuestAccessInlineLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface GuestAccessInlineMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  timing?(name: string, ms: number, tags?: Record<string, string>): void;
  gauge?(name: string, value: number, tags?: Record<string, string>): void;
}

export interface GuestAccessInlineSpan {
  setAttribute?(key: string, value: string | number | boolean): void;
  recordError?(error: Error): void;
  end(): void;
}

export interface GuestAccessInlineTracer {
  startSpan(name: string, attributes?: Record<string, string | number | boolean>): GuestAccessInlineSpan;
}

export type GuestAccessFailureMode = 'strict' | 'degraded';

export interface BootGuestAccessLinksOptions {
  source: GuestAccessLinkSource;
  /** Wall-clock budget for one boot/refresh. Default 5000ms. */
  bootBudgetMs?: number;
  /** Max records the source may yield. Default 100_000. */
  maxLinks?: number;
  /**
   * strict (default): source failure / timeout / max-links rejects boot.
   * degraded: boot resolves with an empty snapshot (refresh keeps the
   * previous one) flagged `degraded: true`.
   */
  failureMode?: GuestAccessFailureMode;
  now?: () => Date;
  logger?: GuestAccessInlineLogger;
  metrics?: GuestAccessInlineMetrics;
  tracer?: GuestAccessInlineTracer;
}

export interface GuestAccessRefreshResult {
  swapped: boolean;
  degraded: boolean;
  stats: Readonly<GuestAccessBootStats>;
  error?: Error;
}

export interface GuestAccessLinkRegistry {
  /** Hot path: hash + Map lookup; never touches the source. */
  resolve(token: string, now?: Date): GuestAccessResolution;
  /** Current immutable snapshot. */
  snapshot(): GuestAccessLinkSnapshot;
  readonly degraded: boolean;
  /** Reload from source and atomically swap. Concurrent calls coalesce. */
  refresh(): Promise<GuestAccessRefreshResult>;
}
