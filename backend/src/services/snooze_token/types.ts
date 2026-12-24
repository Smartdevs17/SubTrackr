/**
 * Types for the self-serve snooze token service (issue #2396).
 */
import type {
  SnoozeSelfServeScope,
  SnoozeSelfServeTier,
  SnoozeTierPolicy,
  SnoozeUrlDeliveryMode,
} from '../../../../packages/pricing/snooze_token';
import type { ApplySnoozeInput } from '../../routes/snooze_token';

export type {
  SnoozeSelfServeScope,
  SnoozeSelfServeTier,
  SnoozeTierPolicy,
  SnoozeUrlDeliveryMode,
  ApplySnoozeInput,
};

export interface IssuedSnoozeMetadata {
  readonly tokenHash: string;
  readonly userId: string;
  readonly scope: SnoozeSelfServeScope;
  readonly tier: SnoozeSelfServeTier;
  readonly issuedAtSeconds: number;
  readonly expiresAtSeconds: number;
  readonly reason?: string;
}

export interface ActiveSnoozeRecord {
  readonly userId: string;
  readonly scope: string;
  readonly snoozeUntilSeconds: number;
  readonly appliedAtSeconds: number;
  readonly tokenHash: string;
  readonly reason?: string;
}

export interface SnoozeServiceLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface SnoozeServiceMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  timing?(name: string, ms: number, tags?: Record<string, string>): void;
  gauge?(name: string, value: number, tags?: Record<string, string>): void;
}

export interface SnoozeServiceSpan {
  setAttribute?(key: string, value: string | number | boolean): void;
  recordError?(error: Error): void;
  end(): void;
}

export interface SnoozeServiceTracer {
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>
  ): SnoozeServiceSpan;
}

export type SnoozeServiceErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'POLICY_VIOLATION'
  | 'COOLDOWN_ACTIVE'
  | 'QUOTA_EXCEEDED'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'INTENT_MISMATCH'
  | 'STORE_UNAVAILABLE';

export interface SnoozeStateStore {
  recordIssued(meta: IssuedSnoozeMetadata): void | Promise<void>;
  getIssued(tokenHash: string): IssuedSnoozeMetadata | undefined | Promise<IssuedSnoozeMetadata | undefined>;
  revokeToken(tokenHash: string, revokedAtSeconds: number): boolean | Promise<boolean>;
  isRevoked(tokenHash: string): boolean | Promise<boolean>;
  getLastIssuedAt(userId: string, scope: string): number | undefined | Promise<number | undefined>;
  getAppliedByTokenHash(
    tokenHash: string
  ): ActiveSnoozeRecord | undefined | Promise<ActiveSnoozeRecord | undefined>;
  upsertActiveSnooze(record: ActiveSnoozeRecord): void | Promise<void>;
  listActiveSnoozes(
    userId: string,
    nowSeconds: number
  ): readonly ActiveSnoozeRecord[] | Promise<readonly ActiveSnoozeRecord[]>;
  cancelActiveSnooze(userId: string, scope: string): boolean | Promise<boolean>;
}

export interface IssueSelfServeSnoozeRequest {
  userId: string;
  scope: string;
  tier?: SnoozeSelfServeTier;
  durationSeconds?: number;
  reason?: string;
  delivery?: SnoozeUrlDeliveryMode;
  nonce?: string;
}

export interface IssuedSelfServeSnoozeResult {
  readonly token: string;
  readonly tokenHash: string;
  readonly url: string;
  readonly scope: SnoozeSelfServeScope;
  readonly tier: SnoozeSelfServeTier;
  readonly issuedAtSeconds: number;
  readonly expiresAtSeconds: number;
  readonly remainingActiveSlots: number;
}

export interface RedeemSelfServeSnoozeRequest {
  token: string;
  scope: string;
  snoozeUntilSeconds?: number;
  expectedUserId?: string;
}

export interface RedeemSelfServeSnoozeResult {
  readonly record: ActiveSnoozeRecord;
  readonly replayed: boolean;
}

export interface SnoozeTokenServiceOptions {
  secret: string;
  baseUrl: string;
  allowInsecureLocalhost?: boolean;
  maxAgeSeconds?: number;
  clockSkewSeconds?: number;
  store?: SnoozeStateStore;
  now?: () => number;
  logger?: SnoozeServiceLogger;
  metrics?: SnoozeServiceMetrics;
  tracer?: SnoozeServiceTracer;
}

export interface SnoozeTokenService {
  issueSelfServeToken(request: IssueSelfServeSnoozeRequest): Promise<IssuedSelfServeSnoozeResult>;
  redeemSelfServeToken(request: RedeemSelfServeSnoozeRequest): Promise<RedeemSelfServeSnoozeResult>;
  /** Direct adapter compatible with `registerSnoozeTokenRoutes({ applySnooze })`. */
  applySnooze(input: ApplySnoozeInput): Promise<void>;
  revokeTokenByHash(tokenHash: string): Promise<boolean>;
  cancelSnooze(userId: string, scope: string): Promise<boolean>;
  listActiveSnoozes(userId: string): Promise<readonly ActiveSnoozeRecord[]>;
  isScopeSnoozed(userId: string, scope: string): Promise<boolean>;
}
