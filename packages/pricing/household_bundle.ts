/**
 * Household bundle normalisation with a persistence boundary (issue #2457).
 *
 * `packages/subscriptions/household_bundle.ts` owns the validation rules and
 * content-length ceilings. This module sits on top of it and owns persistence:
 *
 *  - `normalizeHouseholdBundle` produces the canonical, deterministic bundle
 *    (sorted members and metadata, lowercased emails, deduplicated and sorted
 *    subscriptions) that is safe to store.
 *  - `createPersistedHouseholdBundle` wraps the canonical bundle in a versioned
 *    record with a monotonic `revision` and a SHA-256 `checksum` over every
 *    persisted field except the checksum itself.
 *  - `verifyPersistedHouseholdBundle` treats stored data as untrusted: it
 *    validates, re-normalises and re-computes the checksum, so tampered or
 *    stale records never reach callers.
 *  - `HouseholdBundleRepository` is the only code that touches the
 *    `HouseholdBundleStore` port. Reads surface missing/corrupt/store failures
 *    as typed results; writes use optimistic concurrency
 *    (`expectedRevision`) and throw typed errors on conflicts or store failure.
 */

import { canonicalPayload, sha256Hex } from '../subscriptions/ledger_entry';
import {
  validateHouseholdBundle,
  HouseholdBundleValidationError,
  type HouseholdBundleInput,
  type HouseholdBundleIssue,
  type HouseholdBundleValidationOptions,
  type HouseholdMember,
  type NormalizedHouseholdBundle,
} from '../subscriptions/household_bundle';

export const HOUSEHOLD_BUNDLE_RECORD_VERSION = 1 as const;

export type HouseholdBundlePersistenceErrorCode =
  | 'INVALID_HOUSEHOLD_ID'
  | 'UNSUPPORTED_RECORD_VERSION'
  | 'CORRUPT_RECORD'
  | 'CHECKSUM_MISMATCH'
  | 'REVISION_CONFLICT'
  | 'STORE_FAILED';

export class HouseholdBundlePersistenceError extends Error {
  readonly code: HouseholdBundlePersistenceErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: HouseholdBundlePersistenceErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'HouseholdBundlePersistenceError';
    this.code = code;
    this.details = details;
  }
}

export interface PersistedHouseholdBundle {
  readonly recordVersion: typeof HOUSEHOLD_BUNDLE_RECORD_VERSION;
  readonly householdId: string;
  readonly ownerId: string;
  readonly members: readonly HouseholdMember[];
  readonly currency?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Monotonic revision, starting at 1 for the first persisted write. */
  readonly revision: number;
  /** ISO timestamp of the write that produced this revision. */
  readonly persistedAt: string;
  /** SHA-256 hex over the canonical record without `checksum`. */
  readonly checksum: string;
}

export interface HouseholdBundleObservability {
  log?(entry: HouseholdBundleLogEntry): void;
  metric?(entry: HouseholdBundleMetric): void;
  trace?(entry: HouseholdBundleTrace): void;
}

export interface HouseholdBundleLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'household_bundle.loaded'
    | 'household_bundle.load_failed'
    | 'household_bundle.saved'
    | 'household_bundle.save_failed';
  readonly householdId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface HouseholdBundleMetric {
  readonly name: 'household_bundle.load' | 'household_bundle.save';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface HouseholdBundleTrace {
  readonly operation: 'household_bundle.load' | 'household_bundle.save';
  readonly householdId: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIso(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
  }
  return value;
}

function invalidBundle(field: string, message: string): never {
  throw new HouseholdBundleValidationError([
    { code: 'INVALID_INPUT', field, message } as HouseholdBundleIssue,
  ]);
}

// ---------------------------------------------------------------------------
// Canonical bundle
// ---------------------------------------------------------------------------

/**
 * Validate and normalise a bundle for storage. Throws
 * `HouseholdBundleValidationError` (from the subscriptions package) when the
 * bundle fails validation.
 */
export function normalizeHouseholdBundle(
  input: unknown,
  options: HouseholdBundleValidationOptions = {}
): NormalizedHouseholdBundle {
  const result = validateHouseholdBundle(input, options);
  if (!result.valid || !result.bundle) {
    throw new HouseholdBundleValidationError(result.issues);
  }
  const bundle = result.bundle;

  let metadata: Record<string, string> | undefined;
  if (bundle.metadata !== undefined) {
    const entries = Object.entries(bundle.metadata);
    for (const [key, value] of entries) {
      if (typeof value !== 'string') {
        invalidBundle(`metadata.${key}`, 'metadata values must be strings');
      }
    }
    metadata = Object.fromEntries(
      entries
        .map(([key, value]) => [key, value] as [string, string])
        .sort(([left], [right]) => left.localeCompare(right))
    );
  }

  return deepFreeze({
    version: bundle.version,
    householdId: bundle.householdId,
    ownerId: bundle.ownerId,
    members: bundle.members.map((member) => ({
      ...member,
      ...(member.email ? { email: member.email.toLowerCase() } : {}),
      subscriptions: [...(member.subscriptions ?? [])].sort(),
    })),
    ...(bundle.currency ? { currency: bundle.currency } : {}),
    ...(metadata ? { metadata } : {}),
  });
}

// ---------------------------------------------------------------------------
// Persisted record + integrity
// ---------------------------------------------------------------------------

type UnsealedRecord = Omit<PersistedHouseholdBundle, 'checksum'>;

/** SHA-256 hex over the canonical record (every persisted field except checksum). */
export function computeHouseholdBundleChecksum(record: UnsealedRecord): string {
  return sha256Hex(canonicalPayload(record));
}

export interface SealHouseholdBundleOptions {
  readonly revision: number;
  readonly persistedAt: Date | string | number;
}

/** Wrap a normalised bundle in a revisioned, checksummed persisted record. */
export function createPersistedHouseholdBundle(
  bundle: NormalizedHouseholdBundle,
  options: SealHouseholdBundleOptions
): PersistedHouseholdBundle {
  if (!Number.isSafeInteger(options.revision) || options.revision < 1) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'revision must be a positive integer'
    );
  }
  const persistedAtMs =
    options.persistedAt instanceof Date
      ? options.persistedAt.getTime()
      : typeof options.persistedAt === 'number'
        ? options.persistedAt
        : parseIso(options.persistedAt);
  if (persistedAtMs === null || !Number.isFinite(persistedAtMs)) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'persistedAt must be a valid Date, timestamp or ISO string'
    );
  }
  const unsealed: UnsealedRecord = {
    recordVersion: HOUSEHOLD_BUNDLE_RECORD_VERSION,
    householdId: bundle.householdId,
    ownerId: bundle.ownerId,
    members: bundle.members,
    ...(bundle.currency ? { currency: bundle.currency } : {}),
    ...(bundle.metadata ? { metadata: bundle.metadata } : {}),
    revision: options.revision,
    persistedAt: new Date(persistedAtMs).toISOString(),
  };
  const record: PersistedHouseholdBundle = {
    ...unsealed,
    checksum: computeHouseholdBundleChecksum(unsealed),
  };
  return deepFreeze(record);
}

/**
 * Validate an untrusted persisted record, re-normalise its bundle and verify
 * the checksum. Throws `HouseholdBundlePersistenceError` with a specific code.
 */
export function verifyPersistedHouseholdBundle(
  raw: unknown,
  validationOptions: HouseholdBundleValidationOptions = {}
): PersistedHouseholdBundle {
  if (!isRecord(raw)) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'Persisted household bundle must be an object'
    );
  }
  if (typeof raw.recordVersion !== 'number') {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'recordVersion is required on a persisted household bundle'
    );
  }
  if (raw.recordVersion !== HOUSEHOLD_BUNDLE_RECORD_VERSION) {
    throw new HouseholdBundlePersistenceError(
      'UNSUPPORTED_RECORD_VERSION',
      `Unsupported household bundle record version: ${raw.recordVersion}`
    );
  }
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'revision must be a positive integer'
    );
  }
  const persistedMs = parseIso(raw.persistedAt);
  if (persistedMs === null) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'persistedAt must be an ISO timestamp'
    );
  }
  if (typeof raw.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(raw.checksum)) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      'checksum must be a 64-character SHA-256 hex digest'
    );
  }

  const candidate: Record<string, unknown> = {
    householdId: raw.householdId,
    ownerId: raw.ownerId,
    members: raw.members,
  };
  if (raw.currency !== undefined) candidate.currency = raw.currency;
  if (raw.metadata !== undefined) candidate.metadata = raw.metadata;

  let bundle: NormalizedHouseholdBundle;
  try {
    bundle = normalizeHouseholdBundle(candidate, validationOptions);
  } catch (error) {
    throw new HouseholdBundlePersistenceError(
      'CORRUPT_RECORD',
      `Persisted household bundle is invalid: ${errorMessage(error)}`,
      error instanceof HouseholdBundleValidationError ? { issues: error.issues } : undefined
    );
  }

  const unsealed: UnsealedRecord = {
    recordVersion: HOUSEHOLD_BUNDLE_RECORD_VERSION,
    householdId: bundle.householdId,
    ownerId: bundle.ownerId,
    members: bundle.members,
    ...(bundle.currency ? { currency: bundle.currency } : {}),
    ...(bundle.metadata ? { metadata: bundle.metadata } : {}),
    revision: raw.revision as number,
    persistedAt: new Date(persistedMs).toISOString(),
  };
  const expectedChecksum = computeHouseholdBundleChecksum(unsealed);
  if (raw.checksum !== expectedChecksum) {
    throw new HouseholdBundlePersistenceError(
      'CHECKSUM_MISMATCH',
      'Persisted household bundle checksum does not match its content'
    );
  }
  return deepFreeze({ ...unsealed, checksum: expectedChecksum });
}

// ---------------------------------------------------------------------------
// Persistence boundary
// ---------------------------------------------------------------------------

/**
 * Storage port. `load` returns the raw untrusted record (or `null`); `save`
 * persists a sealed record keyed by `householdId`.
 */
export interface HouseholdBundleStore {
  load(householdId: string): Promise<unknown | null>;
  save(record: PersistedHouseholdBundle): Promise<void>;
}

/** In-memory store that round-trips through JSON so reads exercise verification. */
export class MemoryHouseholdBundleStore implements HouseholdBundleStore {
  private readonly records = new Map<string, string>();

  async load(householdId: string): Promise<unknown | null> {
    const raw = this.records.get(householdId);
    return raw === undefined ? null : (JSON.parse(raw) as unknown);
  }

  async save(record: PersistedHouseholdBundle): Promise<void> {
    this.records.set(record.householdId, JSON.stringify(record));
  }
}

export type HouseholdBundleLoadResult =
  | { readonly status: 'found'; readonly record: PersistedHouseholdBundle }
  | { readonly status: 'missing' }
  | {
      readonly status: 'unavailable';
      readonly reason:
        'store_failed' | 'corrupt_record' | 'checksum_mismatch' | 'unsupported_version';
      readonly message: string;
    };

export interface SaveHouseholdBundleOptions {
  /**
   * Optimistic concurrency guard: `0` requires that no record exists yet; `N`
   * requires the stored record to be at revision `N`.
   */
  readonly expectedRevision?: number;
}

export interface SaveHouseholdBundleResult {
  readonly record: PersistedHouseholdBundle;
  readonly revision: number;
  readonly created: boolean;
}

export interface HouseholdBundleRepositoryOptions {
  readonly store: HouseholdBundleStore;
  readonly observability?: HouseholdBundleObservability;
  /** Clock injection for `persistedAt`; defaults to the ambient clock. */
  readonly now?: () => Date;
  readonly validationOptions?: HouseholdBundleValidationOptions;
}

export class HouseholdBundleRepository {
  private readonly store: HouseholdBundleStore;
  private readonly observability?: HouseholdBundleObservability;
  private readonly now: () => Date;
  private readonly validationOptions: HouseholdBundleValidationOptions;

  constructor(options: HouseholdBundleRepositoryOptions) {
    if (!options || !options.store) {
      throw new HouseholdBundlePersistenceError(
        'STORE_FAILED',
        'A household bundle store is required'
      );
    }
    this.store = options.store;
    this.observability = options.observability;
    this.now = options.now ?? (() => new Date());
    this.validationOptions = options.validationOptions ?? {};
  }

  private assertHouseholdId(householdId: unknown): asserts householdId is string {
    if (!isNonEmptyString(householdId)) {
      throw new HouseholdBundlePersistenceError(
        'INVALID_HOUSEHOLD_ID',
        'householdId must be a non-empty string'
      );
    }
  }

  /** Load, verify and re-normalise a persisted bundle; never throws for store or data failures. */
  async load(householdId: string): Promise<HouseholdBundleLoadResult> {
    this.assertHouseholdId(householdId);
    const startedAt = Date.now();
    const finish = (
      result: HouseholdBundleLoadResult,
      status: 'ok' | 'error'
    ): HouseholdBundleLoadResult => {
      this.observability?.metric?.({
        name: 'household_bundle.load',
        value: 1,
        tags: { status: result.status },
      });
      this.observability?.trace?.({
        operation: 'household_bundle.load',
        householdId,
        durationMs: Date.now() - startedAt,
        status,
      });
      return result;
    };

    let raw: unknown;
    try {
      raw = await this.store.load(householdId);
    } catch (error) {
      const message = errorMessage(error);
      this.observability?.log?.({
        level: 'warn',
        event: 'household_bundle.load_failed',
        householdId,
        details: { reason: 'store_failed', message },
      });
      return finish({ status: 'unavailable', reason: 'store_failed', message }, 'error');
    }
    if (raw === null || raw === undefined) {
      return finish({ status: 'missing' }, 'ok');
    }
    try {
      const record = verifyPersistedHouseholdBundle(raw, this.validationOptions);
      if (record.householdId !== householdId) {
        throw new HouseholdBundlePersistenceError(
          'CORRUPT_RECORD',
          'Persisted household bundle does not match the requested householdId'
        );
      }
      this.observability?.log?.({
        level: 'info',
        event: 'household_bundle.loaded',
        householdId,
        details: { revision: record.revision, memberCount: record.members.length },
      });
      return finish({ status: 'found', record }, 'ok');
    } catch (error) {
      const code = error instanceof HouseholdBundlePersistenceError ? error.code : 'CORRUPT_RECORD';
      const reason =
        code === 'UNSUPPORTED_RECORD_VERSION'
          ? 'unsupported_version'
          : code === 'CHECKSUM_MISMATCH'
            ? 'checksum_mismatch'
            : 'corrupt_record';
      const message = errorMessage(error);
      this.observability?.log?.({
        level: 'warn',
        event: 'household_bundle.load_failed',
        householdId,
        details: { reason, message },
      });
      return finish({ status: 'unavailable', reason, message }, 'error');
    }
  }

  /**
   * Normalise and persist a bundle. Throws `HouseholdBundleValidationError` for
   * invalid input and `HouseholdBundlePersistenceError` for revision conflicts,
   * corrupt existing records and store failures.
   */
  async save(
    input: unknown,
    options: SaveHouseholdBundleOptions = {}
  ): Promise<SaveHouseholdBundleResult> {
    const startedAt = Date.now();
    const expectedRevision = options.expectedRevision;
    if (
      expectedRevision !== undefined &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    ) {
      throw new HouseholdBundlePersistenceError(
        'REVISION_CONFLICT',
        'expectedRevision must be a non-negative integer'
      );
    }

    const bundle = normalizeHouseholdBundle(input, this.validationOptions);
    const householdId = bundle.householdId;

    let currentRevision = 0;
    let rawExisting: unknown;
    try {
      rawExisting = await this.store.load(householdId);
    } catch (error) {
      this.observability?.log?.({
        level: 'error',
        event: 'household_bundle.save_failed',
        householdId,
        details: { reason: 'store_failed', message: errorMessage(error) },
      });
      this.observability?.metric?.({
        name: 'household_bundle.save',
        value: 1,
        tags: { status: 'store_failed' },
      });
      throw new HouseholdBundlePersistenceError(
        'STORE_FAILED',
        `Could not load existing household bundle: ${errorMessage(error)}`
      );
    }
    if (rawExisting !== null && rawExisting !== undefined) {
      try {
        const existing = verifyPersistedHouseholdBundle(rawExisting, this.validationOptions);
        if (existing.householdId !== householdId) {
          throw new HouseholdBundlePersistenceError(
            'CORRUPT_RECORD',
            'Stored record does not match the requested householdId'
          );
        }
        currentRevision = existing.revision;
      } catch (error) {
        const code =
          error instanceof HouseholdBundlePersistenceError ? error.code : 'CORRUPT_RECORD';
        this.observability?.log?.({
          level: 'error',
          event: 'household_bundle.save_failed',
          householdId,
          details: { reason: code, message: errorMessage(error) },
        });
        this.observability?.metric?.({
          name: 'household_bundle.save',
          value: 1,
          tags: { status: code.toLowerCase() },
        });
        this.observability?.trace?.({
          operation: 'household_bundle.save',
          householdId,
          durationMs: Date.now() - startedAt,
          status: 'error',
        });
        throw error;
      }
    }

    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      this.observability?.log?.({
        level: 'warn',
        event: 'household_bundle.save_failed',
        householdId,
        details: { reason: 'revision_conflict', expectedRevision, currentRevision },
      });
      this.observability?.metric?.({
        name: 'household_bundle.save',
        value: 1,
        tags: { status: 'revision_conflict' },
      });
      this.observability?.trace?.({
        operation: 'household_bundle.save',
        householdId,
        durationMs: Date.now() - startedAt,
        status: 'error',
      });
      throw new HouseholdBundlePersistenceError(
        'REVISION_CONFLICT',
        `Expected revision ${expectedRevision} but stored revision is ${currentRevision}`,
        { expectedRevision, currentRevision }
      );
    }

    const persistedAt = this.now();
    const record = createPersistedHouseholdBundle(bundle, {
      revision: currentRevision + 1,
      persistedAt,
    });

    try {
      await this.store.save(record);
    } catch (error) {
      const message = errorMessage(error);
      this.observability?.log?.({
        level: 'error',
        event: 'household_bundle.save_failed',
        householdId,
        details: { reason: 'store_failed', message },
      });
      this.observability?.metric?.({
        name: 'household_bundle.save',
        value: 1,
        tags: { status: 'store_failed' },
      });
      this.observability?.trace?.({
        operation: 'household_bundle.save',
        householdId,
        durationMs: Date.now() - startedAt,
        status: 'error',
      });
      throw new HouseholdBundlePersistenceError(
        'STORE_FAILED',
        `Could not persist household bundle: ${message}`
      );
    }

    const created = currentRevision === 0;
    this.observability?.log?.({
      level: 'info',
      event: 'household_bundle.saved',
      householdId,
      details: { revision: record.revision, created, checksum: record.checksum },
    });
    this.observability?.metric?.({
      name: 'household_bundle.save',
      value: 1,
      tags: { status: created ? 'created' : 'updated' },
    });
    this.observability?.trace?.({
      operation: 'household_bundle.save',
      householdId,
      durationMs: Date.now() - startedAt,
      status: 'ok',
    });
    return Object.freeze({ record, revision: record.revision, created });
  }
}

export type { HouseholdBundleInput, HouseholdBundleValidationOptions, NormalizedHouseholdBundle };
