/**
 * Export-bundle step-up boundary (issue #2508).
 *
 * A WebAuthn ceremony is verified by `PasskeyService`; only that trusted
 * issuer may mint the short-lived proof verified here. The proof binds the
 * user, credential and export scope, and its nonce is burned before an export
 * job is recorded. A stolen session cookie alone cannot unlock a bundle, and
 * a captured proof cannot be replayed.
 */

import {
  canonicalPayload,
  createNonce,
  NonceReplayGuard,
  sha256Hex,
  signCanonical,
  verifyCanonicalSignature,
} from '../../../packages/subscriptions/ledger_entry';

export { sha256Hex };

export const EXPORT_STEP_UP_VERSION = 1;
export const EXPORT_BUNDLE_SCOPE = 'export_bundle:read';
export const EXPORT_STEP_UP_HEADER = 'x-export-step-up';
export const DEFAULT_EXPORT_STEP_UP_TTL_SECONDS = 300;
export const MAX_EXPORT_STEP_UP_TTL_SECONDS = 900;
export const DEFAULT_EXPORT_CLOCK_SKEW_SECONDS = 60;

export type ExportStepUpErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SIGNATURE'
  | 'UNSUPPORTED_VERSION'
  | 'NONCE_REQUIRED'
  | 'NONCE_REPLAYED'
  | 'NONCE_EXPIRED'
  | 'CLOCK_SKEW'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'MISSING_SECRET';

export class ExportStepUpError extends Error {
  readonly code: ExportStepUpErrorCode;

  constructor(code: ExportStepUpErrorCode, message: string) {
    super(message);
    this.name = 'ExportStepUpError';
    this.code = code;
  }
}

export interface ExportStepUpInput {
  userId: string;
  credentialId: string;
  scope?: string;
}

export interface SignedExportStepUpProof {
  version: number;
  userId: string;
  credentialId: string;
  scope: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface IssueExportStepUpOptions {
  now?: number | (() => number);
  nonce?: string;
  ttlSeconds?: number;
}

export interface VerifyExportStepUpOptions {
  now?: number | (() => number);
  clockSkewSeconds?: number;
  expectedUserId?: string;
  expectedScope?: string;
}

export type ExportStepUpVerification =
  | { ok: true; proof: SignedExportStepUpProof }
  | { ok: false; error: ExportStepUpError };

function failed(code: ExportStepUpErrorCode, message: string): ExportStepUpVerification {
  return { ok: false, error: new ExportStepUpError(code, message) };
}

function nowSeconds(value: number | (() => number) | undefined): number {
  const resolved = typeof value === 'function' ? value() : value;
  const millis = resolved === undefined ? Date.now() : resolved;
  if (!Number.isFinite(millis)) {
    throw new ExportStepUpError('INVALID_INPUT', 'Invalid clock value');
  }
  return Math.floor(millis / 1000);
}

function signedPayload(proof: SignedExportStepUpProof): Record<string, unknown> {
  return {
    version: proof.version,
    userId: proof.userId,
    credentialId: proof.credentialId,
    scope: proof.scope,
    nonce: proof.nonce,
    issuedAt: proof.issuedAt,
    expiresAt: proof.expiresAt,
  };
}

/** Minted only after `PasskeyService` has verified a WebAuthn assertion. */
export function issueExportStepUpProof(
  input: ExportStepUpInput,
  secret: string,
  options: IssueExportStepUpOptions = {},
): SignedExportStepUpProof {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new ExportStepUpError('MISSING_SECRET', 'Signing secret is not configured');
  }
  if (
    !input ||
    typeof input.userId !== 'string' ||
    input.userId.length === 0 ||
    typeof input.credentialId !== 'string' ||
    input.credentialId.length === 0
  ) {
    throw new ExportStepUpError('INVALID_INPUT', 'userId and credentialId are required');
  }
  const nonce = options.nonce ?? createNonce();
  if (typeof nonce !== 'string' || nonce.length < 16 || !/^[A-Za-z0-9_-]+$/.test(nonce)) {
    throw new ExportStepUpError('NONCE_REQUIRED', 'A valid nonce is required');
  }
  const ttl = options.ttlSeconds ?? DEFAULT_EXPORT_STEP_UP_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_EXPORT_STEP_UP_TTL_SECONDS) {
    throw new ExportStepUpError('INVALID_INPUT', 'ttlSeconds is outside the allowed range');
  }
  const issuedAt = nowSeconds(options.now);
  const proof: SignedExportStepUpProof = {
    version: EXPORT_STEP_UP_VERSION,
    userId: input.userId,
    credentialId: input.credentialId,
    scope: input.scope ?? EXPORT_BUNDLE_SCOPE,
    nonce,
    issuedAt,
    expiresAt: issuedAt + Math.floor(ttl),
    signature: '',
  };
  proof.signature = signCanonical(signedPayload(proof), secret);
  return proof;
}

export function verifyExportStepUpProof(
  proof: SignedExportStepUpProof,
  secret: string,
  options: VerifyExportStepUpOptions = {},
): ExportStepUpVerification {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    return failed('INVALID_INPUT', 'Step-up proof must be an object');
  }
  if (proof.version !== EXPORT_STEP_UP_VERSION) {
    return failed('UNSUPPORTED_VERSION', 'Unsupported step-up proof version');
  }
  if (!verifyCanonicalSignature(signedPayload(proof), secret, proof.signature)) {
    return failed('INVALID_SIGNATURE', 'Step-up proof signature is invalid');
  }
  const now = nowSeconds(options.now);
  const skew = options.clockSkewSeconds ?? DEFAULT_EXPORT_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(skew) || skew < 0) {
    return failed('INVALID_INPUT', 'clockSkewSeconds must be positive');
  }
  if (proof.issuedAt > now + skew) {
    return failed('CLOCK_SKEW', 'Step-up proof is issued in the future');
  }
  if (proof.expiresAt + skew < now) {
    return failed('NONCE_EXPIRED', 'Step-up proof has expired');
  }
  if (options.expectedUserId !== undefined && options.expectedUserId !== proof.userId) {
    return failed('SUBJECT_MISMATCH', 'Step-up proof belongs to another user');
  }
  const requiredScope = options.expectedScope ?? EXPORT_BUNDLE_SCOPE;
  if (proof.scope !== requiredScope) {
    return failed('SCOPE_MISMATCH', `Missing ${requiredScope} scope`);
  }
  return { ok: true, proof };
}

export interface ExportStepUpEvent {
  type: 'issued' | 'authorized' | 'rejected' | 'replay_blocked';
  at: string;
  userId: string;
  code?: ExportStepUpErrorCode;
  nonceHash?: string;
}

export interface ExportStepUpMetrics {
  issued: number;
  authorized: number;
  rejected: number;
  replayBlocked: number;
  byCode: Record<string, number>;
}

function freshMetrics(): ExportStepUpMetrics {
  return { issued: 0, authorized: 0, rejected: 0, replayBlocked: 0, byCode: {} };
}

export interface ExportStepUpGateOptions
  extends IssueExportStepUpOptions,
    VerifyExportStepUpOptions {
  secret: string;
  onEvent?: (event: ExportStepUpEvent) => void;
  onMetrics?: (metrics: ExportStepUpMetrics) => void;
}

/** Verifies a proof and burns its nonce in the same call. */
export class ExportStepUpGate {
  private readonly replay = new NonceReplayGuard();
  private metrics = freshMetrics();

  constructor(private readonly options: ExportStepUpGateOptions) {
    if (typeof options.secret !== 'string' || options.secret.length === 0) {
      throw new ExportStepUpError('MISSING_SECRET', 'Signing secret is not configured');
    }
  }

  issue(input: ExportStepUpInput): SignedExportStepUpProof {
    const proof = issueExportStepUpProof(input, this.options.secret, {
      now: this.options.now,
      nonce: this.options.nonce,
      ttlSeconds: this.options.ttlSeconds,
    });
    this.record('issued', proof, undefined);
    return proof;
  }

  authorize(
    proof: SignedExportStepUpProof,
    context: VerifyExportStepUpOptions = {},
  ): ExportStepUpVerification {
    const result = verifyExportStepUpProof(proof, this.options.secret, {
      now: this.options.now,
      clockSkewSeconds: this.options.clockSkewSeconds,
      expectedUserId: context.expectedUserId ?? this.options.expectedUserId,
      expectedScope: context.expectedScope ?? this.options.expectedScope,
    });
    if (!result.ok) {
      this.record(
        result.error.code === 'NONCE_REPLAYED' ? 'replay_blocked' : 'rejected',
        proof,
        result.error.code,
      );
      return result;
    }
    const replay = this.replay.consume(
      `export:${result.proof.userId}`,
      result.proof.nonce,
      result.proof.expiresAt,
      nowSeconds(this.options.now),
    );
    if (!replay.ok) {
      const code = replay.code ?? 'NONCE_REPLAYED';
      this.record('replay_blocked', result.proof, code);
      return failed(code, 'Step-up proof nonce was already used');
    }
    this.record('authorized', result.proof, undefined);
    return result;
  }

  getMetrics(): ExportStepUpMetrics {
    return { ...this.metrics, byCode: { ...this.metrics.byCode } };
  }

  resetMetrics(): void {
    this.metrics = freshMetrics();
  }

  get nonceCount(): number {
    return this.replay.size;
  }

  private record(
    type: ExportStepUpEvent['type'],
    proof: SignedExportStepUpProof,
    code: ExportStepUpErrorCode | undefined,
  ): void {
    if (type === 'issued') this.metrics.issued += 1;
    if (type === 'authorized') this.metrics.authorized += 1;
    if (type === 'rejected') this.metrics.rejected += 1;
    if (type === 'replay_blocked') this.metrics.replayBlocked += 1;
    if (code) this.metrics.byCode[code] = (this.metrics.byCode[code] ?? 0) + 1;
    this.options.onEvent?.({
      type,
      at: new Date().toISOString(),
      userId: proof?.userId ?? 'unknown',
      ...(code ? { code } : {}),
      ...(proof?.nonce ? { nonceHash: sha256Hex(proof.nonce) } : {}),
    });
    this.options.onMetrics?.(this.getMetrics());
  }
}

export const EXPORT_BUNDLE_CHAIN_GENESIS_HASH = '0'.repeat(64);

export interface ExportBundleAuditRecord {
  sequence: number;
  proof: SignedExportStepUpProof;
  prevHash: string;
  hash: string;
  authorizedAt: number;
  nonceHash: string;
}

/** Append-only audit trail for export jobs that passed step-up. */
export class ExportBundleAuditStore {
  private readonly gate: ExportStepUpGate;
  private readonly now: () => number;
  private readonly records: ExportBundleAuditRecord[] = [];

  constructor(options: ExportStepUpGateOptions) {
    this.gate = new ExportStepUpGate(options);
    this.now = typeof options.now === 'function' ? options.now : () => options.now ?? Date.now();
  }

  record(
    proof: SignedExportStepUpProof,
    context: VerifyExportStepUpOptions = {},
  ): ExportBundleAuditRecord {
    const verified = this.gate.authorize(proof, context);
    if (!verified.ok) {
      throw verified.error;
    }
    const last = this.records[this.records.length - 1];
    const prevHash = last?.hash ?? EXPORT_BUNDLE_CHAIN_GENESIS_HASH;
    const entry: ExportBundleAuditRecord = {
      sequence: this.records.length + 1,
      proof: { ...verified.proof },
      prevHash,
      hash: sha256Hex(`${prevHash}:${canonicalPayload(verified.proof)}`),
      authorizedAt: this.now(),
      nonceHash: sha256Hex(verified.proof.nonce),
    };
    this.records.push(entry);
    return entry;
  }

  list(userId?: string): ExportBundleAuditRecord[] {
    return userId === undefined
      ? [...this.records]
      : this.records.filter((entry) => entry.proof.userId === userId);
  }

  verifyChain(): { valid: boolean; firstInvalidIndex: number | null } {
    let expectedPrev = EXPORT_BUNDLE_CHAIN_GENESIS_HASH;
    for (let index = 0; index < this.records.length; index += 1) {
      const entry = this.records[index];
      const expectedHash = sha256Hex(`${expectedPrev}:${canonicalPayload(entry.proof)}`);
      if (entry.prevHash !== expectedPrev || entry.hash !== expectedHash) {
        return { valid: false, firstInvalidIndex: index };
      }
      expectedPrev = entry.hash;
    }
    return { valid: true, firstInvalidIndex: null };
  }

  getMetrics(): ExportStepUpMetrics {
    return this.gate.getMetrics();
  }

  resetMetrics(): void {
    this.gate.resetMetrics();
  }

  get size(): number {
    return this.records.length;
  }
}

export function createExportBundleAuditStore(
  options: ExportStepUpGateOptions,
): ExportBundleAuditStore {
  return new ExportBundleAuditStore(options);
}
