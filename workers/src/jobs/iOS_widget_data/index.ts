/**
 * iOS widget data migration runner (issue #2438).
 *
 * Widget payloads are persisted by the OS and outlive app releases. This
 * module folds every historical shape into one typed migration chain and a
 * single job entry point. All time reads use the injected clock; validation,
 * migration and persistence are separate concerns.
 */

export const CURRENT_WIDGET_SCHEMA_VERSION = 3;

export interface WidgetUpgradeV1 {
  id: string;
  name: string;
  amount: number;
  renewalDate: string;
}

export interface WidgetSnapshotV1 {
  schemaVersion: 1;
  userId: string;
  upgrades: WidgetUpgradeV1[];
}

export interface WidgetSubscriptionV2 {
  id: string;
  name: string;
  amountCents: number;
  currency: string;
  renewsAt: string;
}

export interface WidgetSnapshotV2 {
  schemaVersion: 2;
  userId: string;
  subscriptions: WidgetSubscriptionV2[];
}

export interface WidgetSubscriptionV3 extends WidgetSubscriptionV2 {
  status: 'active' | 'cancelled';
}

export interface WidgetSnapshotV3 {
  schemaVersion: 3;
  userId: string;
  subscriptions: WidgetSubscriptionV3[];
  generatedAt: string;
}

export type WidgetSnapshot = WidgetSnapshotV1 | WidgetSnapshotV2 | WidgetSnapshotV3;
export type WidgetSchemaVersion = WidgetSnapshot['schemaVersion'];

export type WidgetDataErrorCode =
  | 'INVALID_PAYLOAD'
  | 'UNSUPPORTED_VERSION'
  | 'MIGRATION_FAILED'
  | 'SOURCE_FAILED'
  | 'STORE_FAILED';

export class WidgetDataError extends Error {
  readonly code: WidgetDataErrorCode;

  constructor(code: WidgetDataErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'WidgetDataError';
  }
}

export interface WidgetMigrationContext {
  now: () => Date | string | number;
}

export interface WidgetMigration {
  readonly from: WidgetSchemaVersion;
  readonly to: WidgetSchemaVersion;
  /** Guards its input before reading fields so the chain fails closed. */
  migrate(data: WidgetSnapshot, context: WidgetMigrationContext): WidgetSnapshot;
}

export interface WidgetDataLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface WidgetDataMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface WidgetDataObservability {
  now?: () => Date | string | number;
  logger?: WidgetDataLogger;
  metrics?: WidgetDataMetrics;
}

export interface WidgetMigrationResult {
  data: WidgetSnapshotV3;
  from: WidgetSchemaVersion;
  to: WidgetSchemaVersion;
  steps: number;
  changed: boolean;
}

export interface WidgetDataMigrationRunner {
  inspect(raw: unknown): WidgetSchemaVersion | null;
  migrate(raw: unknown): WidgetMigrationResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WidgetDataError('INVALID_PAYLOAD', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function iso(value: unknown, field: string): string {
  const raw = text(value, field);
  const time = Date.parse(raw);
  if (Number.isNaN(time)) {
    throw new WidgetDataError('INVALID_PAYLOAD', `${field} must be an ISO-8601 date`);
  }
  return new Date(time).toISOString();
}

function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new WidgetDataError('INVALID_PAYLOAD', 'amount must be a non-negative number');
  }
  return value;
}

function nowIso(context: WidgetMigrationContext): string {
  const value = context.now();
  const date =
    value instanceof Date
      ? new Date(value.getTime())
      : new Date(typeof value === 'number' ? value : String(value));
  if (Number.isNaN(date.getTime())) {
    throw new WidgetDataError('MIGRATION_FAILED', 'clock returned an invalid date');
  }
  return date.toISOString();
}

export function isWidgetSnapshotV1(value: unknown): value is WidgetSnapshotV1 {
  if (!isRecord(value) || value.schemaVersion !== 1) return false;
  text(value.userId, 'userId');
  if (!Array.isArray(value.upgrades)) return false;
  for (const upgrade of value.upgrades) {
    if (!isRecord(upgrade)) return false;
    text(upgrade.id, 'id');
    text(upgrade.name, 'name');
    amount(upgrade.amount);
    iso(upgrade.renewalDate, 'renewalDate');
  }
  return true;
}

export function isWidgetSnapshotV2(value: unknown): value is WidgetSnapshotV2 {
  if (!isRecord(value) || value.schemaVersion !== 2) return false;
  text(value.userId, 'userId');
  if (!Array.isArray(value.subscriptions)) return false;
  for (const subscription of value.subscriptions) {
    if (!isRecord(subscription)) return false;
    text(subscription.id, 'id');
    text(subscription.name, 'name');
    amount(subscription.amountCents);
    text(subscription.currency, 'currency');
    iso(subscription.renewsAt, 'renewsAt');
  }
  return true;
}

export function isWidgetSnapshotV3(value: unknown): value is WidgetSnapshotV3 {
  if (!isWidgetSnapshotV2(value) || !isRecord(value)) return false;
  if (value.schemaVersion !== 3) return false;
  for (const subscription of value.subscriptions as unknown[]) {
    if (!isRecord(subscription) || (subscription.status !== 'active' && subscription.status !== 'cancelled')) {
      return false;
    }
  }
  return typeof value.generatedAt === 'string' && !Number.isNaN(Date.parse(value.generatedAt));
}

/** v1 stored dollars and `renewalDate`; v2 stores integer cents and `renewsAt`. */
export const v1ToV2: WidgetMigration = {
  from: 1,
  to: 2,
  migrate(data) {
    if (!isWidgetSnapshotV1(data)) {
      throw new WidgetDataError('INVALID_PAYLOAD', 'expected a v1 widget snapshot');
    }
    return {
      schemaVersion: 2,
      userId: data.userId,
      subscriptions: data.upgrades.map((upgrade) => ({
        id: upgrade.id,
        name: upgrade.name,
        amountCents: Math.round(upgrade.amount * 100),
        currency: 'USD',
        renewsAt: iso(upgrade.renewalDate, 'renewalDate'),
      })),
    };
  },
};

/** v2 lacked status and a generated timestamp; v3 adds both. */
export const v2ToV3: WidgetMigration = {
  from: 2,
  to: 3,
  migrate(data, context) {
    if (!isWidgetSnapshotV2(data)) {
      throw new WidgetDataError('INVALID_PAYLOAD', 'expected a v2 widget snapshot');
    }
    return {
      schemaVersion: 3,
      userId: data.userId,
      subscriptions: data.subscriptions.map((subscription) => ({
        ...subscription,
        status: 'active',
      })),
      generatedAt: nowIso(context),
    };
  },
};

export const DEFAULT_WIDGET_MIGRATIONS: readonly WidgetMigration[] = [v1ToV2, v2ToV3];

function detectVersion(raw: unknown): WidgetSchemaVersion | null {
  if (!isRecord(raw) || typeof raw.schemaVersion !== 'number') return null;
  if (isWidgetSnapshotV3(raw)) return 3;
  if (isWidgetSnapshotV2(raw)) return 2;
  if (isWidgetSnapshotV1(raw)) return 1;
  return null;
}

export function createWidgetDataMigrationRunner(
  options: WidgetDataObservability = {}
): WidgetDataMigrationRunner {
  const context: WidgetMigrationContext = { now: options.now ?? (() => new Date()) };
  const byFrom = new Map<WidgetSchemaVersion, WidgetMigration>();
  for (const migration of DEFAULT_WIDGET_MIGRATIONS) {
    byFrom.set(migration.from, migration);
  }

  const inspect = (raw: unknown): WidgetSchemaVersion | null => detectVersion(raw);

  const migrate = (raw: unknown): WidgetMigrationResult => {
    const from = inspect(raw);
    if (from === null) {
      const version = isRecord(raw) ? raw.schemaVersion : undefined;
      const code = typeof version === 'number' ? 'UNSUPPORTED_VERSION' : 'INVALID_PAYLOAD';
      const message =
        code === 'UNSUPPORTED_VERSION'
          ? `unsupported widget schema version: ${String(version)}`
          : 'widget payload must be an object with a schemaVersion';
      options.logger?.warn('ios_widget_data.migration_rejected', { code, version });
      options.metrics?.increment('ios_widget_data.migration_rejected_total', 1, { code });
      throw new WidgetDataError(code, message);
    }

    let current: WidgetSnapshot = raw as WidgetSnapshot;
    let steps = 0;
    while (current.schemaVersion < CURRENT_WIDGET_SCHEMA_VERSION) {
      const migration = byFrom.get(current.schemaVersion);
      if (!migration) {
        options.logger?.error('ios_widget_data.migration_missing', { from: current.schemaVersion });
        throw new WidgetDataError(
          'UNSUPPORTED_VERSION',
          `no migration from widget schema ${current.schemaVersion}`
        );
      }
      try {
        current = migration.migrate(current, context);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        options.logger?.error('ios_widget_data.migration_failed', { from: migration.from, to: migration.to, reason });
        options.metrics?.increment('ios_widget_data.migration_failed_total', 1, {
          from: String(migration.from),
          to: String(migration.to),
        });
        throw new WidgetDataError('MIGRATION_FAILED', reason);
      }
      steps += 1;
    }

    const result: WidgetMigrationResult = {
      data: current as WidgetSnapshotV3,
      from,
      to: CURRENT_WIDGET_SCHEMA_VERSION,
      steps,
      changed: steps > 0,
    };
    options.logger?.info('ios_widget_data.migrated', {
      from,
      to: result.to,
      steps,
      changed: result.changed,
    });
    options.metrics?.increment('ios_widget_data.migrated_total', 1, { from: String(from) });
    return result;
  };

  return Object.freeze({ inspect, migrate });
}

export interface WidgetDataSource {
  load(userId: string): Promise<unknown>;
}

export interface WidgetDataStore {
  save(userId: string, data: WidgetSnapshotV3): Promise<void>;
}

export interface WidgetDataJobPayload {
  userId: string;
}

export interface WidgetDataJobDeps extends WidgetDataObservability {
  source: WidgetDataSource;
  store: WidgetDataStore;
  runner?: WidgetDataMigrationRunner;
}

export interface WidgetDataJobResult {
  ok: boolean;
  status: 'up-to-date' | 'migrated' | 'failed';
  from?: WidgetSchemaVersion;
  to?: WidgetSchemaVersion;
  steps: number;
  error?: string;
  code?: WidgetDataErrorCode;
}

/** Single worker entry point. Load → migrate → persist only when changed. */
export async function runIOSWidgetDataJob(
  payload: WidgetDataJobPayload,
  deps: WidgetDataJobDeps
): Promise<WidgetDataJobResult> {
  let userId = 'unknown';
  const runner = deps.runner ?? createWidgetDataMigrationRunner(deps);
  try {
    userId = text(payload?.userId, 'userId');
    let raw: unknown;
    try {
      raw = await deps.source.load(userId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new WidgetDataError('SOURCE_FAILED', message);
    }
    const result = runner.migrate(raw);
    if (result.changed) {
      try {
        await deps.store.save(userId, result.data);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new WidgetDataError('STORE_FAILED', message);
      }
    }
    deps.logger?.info('ios_widget_data.job_completed', {
      userId,
      status: result.changed ? 'migrated' : 'up-to-date',
      steps: result.steps,
    });
    deps.metrics?.increment('ios_widget_data.job_completed_total', 1, {
      status: result.changed ? 'migrated' : 'up-to-date',
    });
    return {
      ok: true,
      status: result.changed ? 'migrated' : 'up-to-date',
      from: result.from,
      to: result.to,
      steps: result.steps,
    };
  } catch (error) {
    const code = error instanceof WidgetDataError ? error.code : 'MIGRATION_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    deps.logger?.error('ios_widget_data.job_failed', { userId, code, message });
    deps.metrics?.increment('ios_widget_data.job_failed_total', 1, { code });
    return { ok: false, status: 'failed', steps: 0, code, error: message };
  }
}

export class InMemoryWidgetDataStore implements WidgetDataStore {
  private readonly snapshots = new Map<string, WidgetSnapshotV3>();

  async save(userId: string, data: WidgetSnapshotV3): Promise<void> {
    this.snapshots.set(userId, data);
  }

  async load(userId: string): Promise<WidgetSnapshotV3 | undefined> {
    return this.snapshots.get(userId);
  }

  get size(): number {
    return this.snapshots.size;
  }
}
