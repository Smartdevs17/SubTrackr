/**
 * Add-on seat pricing & provisioning with resumable progress (#2412).
 *
 * Adding seats to a subscription spans multiple side-effecting steps:
 * quote validation, seat reservation, billing authorization, per-seat
 * provisioning, entitlement activation, and finalization.
 *
 * Design rules:
 *  - Every operation is backed by a versioned, serializable checkpoint
 *    (`AddOnSeatCheckpoint`) persisted after every step and after every
 *    provisioned seat, so transient failures or process restarts resume
 *    without duplicating work or double-charging.
 *  - Optimistic concurrency (`checkpointVersion`) prevents stale resumes
 *    from overwriting newer progress.
 *  - Idempotency keys ensure repeated `start()` calls return or resume the
 *    same operation instead of creating duplicate seat purchases.
 *  - All timestamps come from one injected `Clock`.
 *  - Optional structured observability hooks (`log`, `metric`, `trace`)
 *    instrument every lifecycle transition, step execution, and rejection.
 */

export const ADD_ON_SEAT_SCHEMA_VERSION = 1 as const;

export const DEFAULT_MAX_ATTEMPTS_PER_STEP = 3;
export const MAX_SEATS_PER_OPERATION = 10_000;

export const ADD_ON_SEAT_STATUSES = [
  'pending',
  'in_progress',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;
export type AddOnSeatStatus = (typeof ADD_ON_SEAT_STATUSES)[number];

export const ADD_ON_SEAT_STEPS = [
  'validate_quote',
  'reserve_seats',
  'authorize_billing',
  'provision_seats',
  'activate_entitlements',
  'finalize',
] as const;
export type AddOnSeatStep = (typeof ADD_ON_SEAT_STEPS)[number];

export const STEP_STATUSES = ['pending', 'completed', 'failed', 'skipped'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

// ---------------------------------------------------------------------------
// Clock abstraction
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = Object.freeze({
  now: () => new Date(),
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type AddOnSeatErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_CHECKPOINT'
  | 'INVALID_TRANSITION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'STEP_FAILED'
  | 'MAX_RETRIES_EXCEEDED';

export interface AddOnSeatErrorOptions {
  readonly retryable?: boolean;
  readonly step?: AddOnSeatStep;
  readonly operationId?: string;
  readonly cause?: unknown;
}

export class AddOnSeatError extends Error {
  readonly code: AddOnSeatErrorCode;
  readonly retryable: boolean;
  readonly step?: AddOnSeatStep;
  readonly operationId?: string;
  readonly cause?: unknown;

  constructor(code: AddOnSeatErrorCode, message: string, options: AddOnSeatErrorOptions = {}) {
    super(message);
    this.name = 'AddOnSeatError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.step = options.step;
    this.operationId = options.operationId;
    this.cause = options.cause;
  }
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export interface AddOnSeatLogEvent {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly operationId?: string;
  readonly subscriptionId?: string;
  readonly step?: AddOnSeatStep;
  readonly status?: AddOnSeatStatus;
  readonly attempt?: number;
  readonly progressPercent?: number;
  readonly errorCode?: AddOnSeatErrorCode;
  readonly message?: string;
  readonly asOf: string;
}

export interface AddOnSeatObservability {
  log?(event: AddOnSeatLogEvent): void;
  metric?(name: string, value: number, tags?: Readonly<Record<string, string>>): void;
  trace?<T>(
    spanName: string,
    attributes: Readonly<Record<string, string | number | boolean>>,
    fn: () => Promise<T>
  ): Promise<T>;
}

// ---------------------------------------------------------------------------
// Domain models
// ---------------------------------------------------------------------------

export interface AddOnSeatQuote {
  readonly unitPriceCents: number;
  readonly seatCount: number;
  readonly prorationFactor: number;
  readonly subtotalCents: number;
  readonly proratedTotalCents: number;
  readonly currency: string;
}

export interface AddOnSeatRequest {
  readonly operationId?: string;
  readonly subscriptionId: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly seatCount: number;
  readonly unitPriceCents: number;
  readonly currency: string;
  readonly prorationFactor?: number;
  readonly requestedBy?: string;
}

export interface StepRecord {
  readonly step: AddOnSeatStep;
  readonly status: StepStatus;
  readonly attempts: number;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly lastError?: string;
}

export interface AddOnSeatArtifacts {
  readonly quoteId?: string;
  readonly reservationId?: string;
  readonly billingIntentId?: string;
  readonly provisionedSeatIds: readonly string[];
  readonly entitlementVersion?: number;
  readonly finalizedAt?: string;
}

export interface AddOnSeatCheckpoint {
  readonly schemaVersion: typeof ADD_ON_SEAT_SCHEMA_VERSION;
  readonly operationId: string;
  readonly subscriptionId: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly requestedBy?: string;
  readonly status: AddOnSeatStatus;
  readonly checkpointVersion: number;
  readonly quote: AddOnSeatQuote;
  readonly currentStep: AddOnSeatStep | null;
  readonly steps: Readonly<Record<AddOnSeatStep, StepRecord>>;
  readonly artifacts: AddOnSeatArtifacts;
  readonly pauseReason?: string;
  readonly cancelReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AddOnSeatProgress {
  readonly operationId: string;
  readonly status: AddOnSeatStatus;
  readonly currentStep: AddOnSeatStep | null;
  readonly completedSteps: number;
  readonly totalSteps: number;
  readonly provisionedSeats: number;
  readonly totalSeats: number;
  readonly progressPercent: number;
  readonly resumable: boolean;
}

// ---------------------------------------------------------------------------
// Store & Handlers
// ---------------------------------------------------------------------------

export interface CheckpointStore {
  get(operationId: string): Promise<AddOnSeatCheckpoint | null>;
  getByIdempotencyKey(idempotencyKey: string): Promise<AddOnSeatCheckpoint | null>;
  save(checkpoint: AddOnSeatCheckpoint, expectedVersion: number): Promise<void>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly byId = new Map<string, AddOnSeatCheckpoint>();
  private readonly idByIdempotencyKey = new Map<string, string>();

  async get(operationId: string): Promise<AddOnSeatCheckpoint | null> {
    return this.byId.get(operationId) ?? null;
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<AddOnSeatCheckpoint | null> {
    const id = this.idByIdempotencyKey.get(idempotencyKey);
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  async save(checkpoint: AddOnSeatCheckpoint, expectedVersion: number): Promise<void> {
    const existing = this.byId.get(checkpoint.operationId);
    const currentVersion = existing ? existing.checkpointVersion : 0;
    if (currentVersion !== expectedVersion) {
      throw new AddOnSeatError(
        'CONFLICT',
        `Checkpoint version conflict for ${checkpoint.operationId}: expected ${expectedVersion}, found ${currentVersion}`,
        { operationId: checkpoint.operationId, retryable: true }
      );
    }
    this.byId.set(checkpoint.operationId, checkpoint);
    this.idByIdempotencyKey.set(checkpoint.idempotencyKey, checkpoint.operationId);
  }
}

export interface StepContext {
  readonly checkpoint: AddOnSeatCheckpoint;
  readonly attempt: number;
  readonly asOf: Date;
}

export interface AddOnSeatStepHandlers {
  validateQuote?(ctx: StepContext): Promise<{ readonly quoteId: string }>;
  reserveSeats?(ctx: StepContext): Promise<{ readonly reservationId: string }>;
  authorizeBilling?(ctx: StepContext): Promise<{ readonly billingIntentId: string }>;
  provisionSeat?(
    ctx: StepContext & { readonly seatIndex: number }
  ): Promise<{ readonly seatId: string }>;
  activateEntitlements?(ctx: StepContext): Promise<{ readonly entitlementVersion: number }>;
  finalize?(ctx: StepContext): Promise<void>;
  releaseReservation?(ctx: StepContext): Promise<void>;
}

export interface AddOnSeatProvisionerOptions {
  readonly store?: CheckpointStore;
  readonly handlers?: AddOnSeatStepHandlers;
  readonly clock?: Clock;
  readonly observability?: AddOnSeatObservability;
  readonly maxAttemptsPerStep?: number;
  readonly idGenerator?: () => string;
}

export interface ResumeOptions {
  readonly expectedVersion?: number;
}

// ---------------------------------------------------------------------------
// Pure pricing, progress, and serialization helpers
// ---------------------------------------------------------------------------

function readIso(clock: Clock): { date: Date; iso: string } {
  const date = clock.now();
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new AddOnSeatError('INVALID_INPUT', 'Clock returned an invalid Date');
  }
  return { date, iso: date.toISOString() };
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AddOnSeatError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function calculateAddOnSeatQuote(input: {
  readonly seatCount: number;
  readonly unitPriceCents: number;
  readonly currency: string;
  readonly prorationFactor?: number;
}): AddOnSeatQuote {
  if (
    !Number.isInteger(input.seatCount) ||
    input.seatCount < 1 ||
    input.seatCount > MAX_SEATS_PER_OPERATION
  ) {
    throw new AddOnSeatError(
      'INVALID_INPUT',
      `seatCount must be an integer between 1 and ${MAX_SEATS_PER_OPERATION}`
    );
  }
  if (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0) {
    throw new AddOnSeatError('INVALID_INPUT', 'unitPriceCents must be a non-negative integer');
  }
  const currency = assertNonEmptyString(input.currency, 'currency').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new AddOnSeatError('INVALID_INPUT', 'currency must be a 3-letter ISO-4217 code');
  }
  const prorationFactor = input.prorationFactor ?? 1;
  if (
    typeof prorationFactor !== 'number' ||
    !Number.isFinite(prorationFactor) ||
    prorationFactor < 0 ||
    prorationFactor > 1
  ) {
    throw new AddOnSeatError(
      'INVALID_INPUT',
      'prorationFactor must be a finite number between 0 and 1'
    );
  }

  const subtotalCents = input.seatCount * input.unitPriceCents;
  const proratedTotalCents = Math.round(subtotalCents * prorationFactor);

  return Object.freeze({
    unitPriceCents: input.unitPriceCents,
    seatCount: input.seatCount,
    prorationFactor,
    subtotalCents,
    proratedTotalCents,
    currency,
  });
}

export function getAddOnSeatProgress(checkpoint: AddOnSeatCheckpoint): AddOnSeatProgress {
  const totalSteps = ADD_ON_SEAT_STEPS.length;
  let completedSteps = 0;
  for (const step of ADD_ON_SEAT_STEPS) {
    if (
      checkpoint.steps[step].status === 'completed' ||
      checkpoint.steps[step].status === 'skipped'
    ) {
      completedSteps += 1;
    }
  }

  const totalSeats = checkpoint.quote.seatCount;
  const provisionedSeats = checkpoint.artifacts.provisionedSeatIds.length;

  // Give fine-grained credit for partial seat provisioning when provision_seats is not yet done.
  let fractionalProgress = completedSteps;
  if (
    checkpoint.steps.provision_seats.status !== 'completed' &&
    totalSeats > 0 &&
    provisionedSeats > 0
  ) {
    fractionalProgress += Math.min(provisionedSeats, totalSeats) / totalSeats;
  }

  const progressPercent =
    checkpoint.status === 'completed'
      ? 100
      : Math.min(99, Math.round((fractionalProgress / totalSteps) * 100));

  const resumable =
    checkpoint.status === 'pending' ||
    checkpoint.status === 'in_progress' ||
    checkpoint.status === 'paused' ||
    checkpoint.status === 'failed';

  return Object.freeze({
    operationId: checkpoint.operationId,
    status: checkpoint.status,
    currentStep: checkpoint.currentStep,
    completedSteps,
    totalSteps,
    provisionedSeats,
    totalSeats,
    progressPercent,
    resumable,
  });
}

export function serializeCheckpoint(checkpoint: AddOnSeatCheckpoint): string {
  return JSON.stringify(checkpoint);
}

export function deserializeCheckpoint(raw: string): AddOnSeatCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint payload is not valid JSON', {
      cause,
    });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint payload must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== ADD_ON_SEAT_SCHEMA_VERSION) {
    throw new AddOnSeatError(
      'INVALID_CHECKPOINT',
      `Unsupported checkpoint schemaVersion: ${String(obj.schemaVersion)}`
    );
  }
  if (typeof obj.operationId !== 'string' || obj.operationId.length === 0) {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint missing valid operationId');
  }
  if (typeof obj.subscriptionId !== 'string' || obj.subscriptionId.length === 0) {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint missing valid subscriptionId');
  }
  if (typeof obj.idempotencyKey !== 'string' || obj.idempotencyKey.length === 0) {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint missing valid idempotencyKey');
  }
  if (!ADD_ON_SEAT_STATUSES.includes(obj.status as AddOnSeatStatus)) {
    throw new AddOnSeatError(
      'INVALID_CHECKPOINT',
      `Invalid checkpoint status: ${String(obj.status)}`
    );
  }
  if (!Number.isInteger(obj.checkpointVersion) || (obj.checkpointVersion as number) < 1) {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'checkpointVersion must be a positive integer');
  }
  const steps = obj.steps as Record<string, unknown> | undefined;
  if (!steps || typeof steps !== 'object') {
    throw new AddOnSeatError('INVALID_CHECKPOINT', 'Checkpoint missing steps map');
  }
  for (const step of ADD_ON_SEAT_STEPS) {
    const rec = steps[step] as Record<string, unknown> | undefined;
    if (!rec || !STEP_STATUSES.includes(rec.status as StepStatus)) {
      throw new AddOnSeatError(
        'INVALID_CHECKPOINT',
        `Checkpoint missing valid step record for ${step}`
      );
    }
  }
  const artifacts = obj.artifacts as Record<string, unknown> | undefined;
  if (!artifacts || !Array.isArray(artifacts.provisionedSeatIds)) {
    throw new AddOnSeatError(
      'INVALID_CHECKPOINT',
      'Checkpoint missing valid artifacts.provisionedSeatIds'
    );
  }
  return obj as unknown as AddOnSeatCheckpoint;
}

// ---------------------------------------------------------------------------
// Provisioner
// ---------------------------------------------------------------------------

let fallbackCounter = 0;
function defaultIdGenerator(): string {
  fallbackCounter += 1;
  return `aos_${Date.now().toString(36)}_${fallbackCounter}`;
}

function createInitialSteps(nowIso: string): Readonly<Record<AddOnSeatStep, StepRecord>> {
  const map = {} as Record<AddOnSeatStep, StepRecord>;
  for (const step of ADD_ON_SEAT_STEPS) {
    map[step] = Object.freeze({
      step,
      status: 'pending' as StepStatus,
      attempts: 0,
      updatedAt: nowIso,
    });
  }
  return Object.freeze(map);
}

export class AddOnSeatProvisioner {
  private readonly store: CheckpointStore;
  private readonly handlers: AddOnSeatStepHandlers;
  private readonly clock: Clock;
  private readonly observability?: AddOnSeatObservability;
  private readonly maxAttemptsPerStep: number;
  private readonly idGenerator: () => string;

  constructor(options: AddOnSeatProvisionerOptions = {}) {
    this.store = options.store ?? new InMemoryCheckpointStore();
    this.handlers = options.handlers ?? {};
    this.clock = options.clock ?? systemClock;
    this.observability = options.observability;
    this.maxAttemptsPerStep = options.maxAttemptsPerStep ?? DEFAULT_MAX_ATTEMPTS_PER_STEP;
    if (!Number.isInteger(this.maxAttemptsPerStep) || this.maxAttemptsPerStep < 1) {
      throw new AddOnSeatError('INVALID_INPUT', 'maxAttemptsPerStep must be a positive integer');
    }
    this.idGenerator = options.idGenerator ?? defaultIdGenerator;
  }

  private emitLog(event: Omit<AddOnSeatLogEvent, 'asOf'>): void {
    this.observability?.log?.({
      ...event,
      asOf: readIso(this.clock).iso,
    });
  }

  private emitMetric(name: string, value: number, tags?: Readonly<Record<string, string>>): void {
    this.observability?.metric?.(name, value, tags);
  }

  private async runTraced<T>(
    spanName: string,
    attributes: Readonly<Record<string, string | number | boolean>>,
    fn: () => Promise<T>
  ): Promise<T> {
    if (this.observability?.trace) {
      return this.observability.trace(spanName, attributes, fn);
    }
    return fn();
  }

  async getCheckpoint(operationId: string): Promise<AddOnSeatCheckpoint | null> {
    return this.store.get(operationId);
  }

  async start(request: AddOnSeatRequest): Promise<AddOnSeatCheckpoint> {
    const subscriptionId = assertNonEmptyString(request.subscriptionId, 'subscriptionId');
    const tenantId = assertNonEmptyString(request.tenantId, 'tenantId');
    const idempotencyKey = assertNonEmptyString(request.idempotencyKey, 'idempotencyKey');
    const quote = calculateAddOnSeatQuote({
      seatCount: request.seatCount,
      unitPriceCents: request.unitPriceCents,
      currency: request.currency,
      prorationFactor: request.prorationFactor,
    });

    const existing = await this.store.getByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.status === 'completed' || existing.status === 'cancelled') {
        return existing;
      }
      return this.resume(existing.operationId);
    }

    const { iso } = readIso(this.clock);
    const operationId = request.operationId
      ? assertNonEmptyString(request.operationId, 'operationId')
      : this.idGenerator();

    const initial: AddOnSeatCheckpoint = Object.freeze({
      schemaVersion: ADD_ON_SEAT_SCHEMA_VERSION,
      operationId,
      subscriptionId,
      tenantId,
      idempotencyKey,
      requestedBy: request.requestedBy,
      status: 'pending',
      checkpointVersion: 1,
      quote,
      currentStep: ADD_ON_SEAT_STEPS[0],
      steps: createInitialSteps(iso),
      artifacts: Object.freeze({ provisionedSeatIds: Object.freeze([]) }),
      createdAt: iso,
      updatedAt: iso,
    });

    await this.store.save(initial, 0);
    this.emitMetric('add_on_seat.started', 1, { currency: quote.currency });
    this.emitLog({
      level: 'info',
      event: 'add_on_seat.started',
      operationId,
      subscriptionId,
      status: 'pending',
      progressPercent: 0,
    });

    return this.executeFromCheckpoint(initial);
  }

  async resume(operationId: string, options: ResumeOptions = {}): Promise<AddOnSeatCheckpoint> {
    const existing = await this.store.get(operationId);
    if (!existing) {
      this.emitMetric('add_on_seat.rejected', 1, { reason: 'not_found' });
      throw new AddOnSeatError('NOT_FOUND', `Add-on seat operation ${operationId} not found`, {
        operationId,
      });
    }

    if (
      options.expectedVersion !== undefined &&
      existing.checkpointVersion !== options.expectedVersion
    ) {
      this.emitMetric('add_on_seat.rejected', 1, { reason: 'version_conflict' });
      throw new AddOnSeatError(
        'CONFLICT',
        `Expected checkpointVersion ${options.expectedVersion} but found ${existing.checkpointVersion}`,
        { operationId, retryable: true }
      );
    }

    if (existing.status === 'completed' || existing.status === 'cancelled') {
      this.emitMetric('add_on_seat.rejected', 1, { reason: 'terminal_status' });
      throw new AddOnSeatError(
        'INVALID_TRANSITION',
        `Cannot resume operation ${operationId} in terminal status '${existing.status}'`,
        { operationId }
      );
    }

    this.emitMetric('add_on_seat.resumed', 1, { fromStatus: existing.status });
    this.emitLog({
      level: 'info',
      event: 'add_on_seat.resumed',
      operationId: existing.operationId,
      subscriptionId: existing.subscriptionId,
      status: existing.status,
      step: existing.currentStep ?? undefined,
      progressPercent: getAddOnSeatProgress(existing).progressPercent,
    });

    return this.executeFromCheckpoint(existing);
  }

  async pause(operationId: string, reason?: string): Promise<AddOnSeatCheckpoint> {
    const existing = await this.store.get(operationId);
    if (!existing) {
      throw new AddOnSeatError('NOT_FOUND', `Add-on seat operation ${operationId} not found`, {
        operationId,
      });
    }
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new AddOnSeatError(
        'INVALID_TRANSITION',
        `Cannot pause operation ${operationId} in terminal status '${existing.status}'`,
        { operationId }
      );
    }

    const { iso } = readIso(this.clock);
    const paused: AddOnSeatCheckpoint = Object.freeze({
      ...existing,
      status: 'paused',
      pauseReason: reason,
      checkpointVersion: existing.checkpointVersion + 1,
      updatedAt: iso,
    });
    await this.store.save(paused, existing.checkpointVersion);
    this.emitMetric('add_on_seat.paused', 1);
    this.emitLog({
      level: 'info',
      event: 'add_on_seat.paused',
      operationId,
      subscriptionId: existing.subscriptionId,
      status: 'paused',
      progressPercent: getAddOnSeatProgress(paused).progressPercent,
      message: reason,
    });
    return paused;
  }

  async cancel(operationId: string, reason?: string): Promise<AddOnSeatCheckpoint> {
    const existing = await this.store.get(operationId);
    if (!existing) {
      throw new AddOnSeatError('NOT_FOUND', `Add-on seat operation ${operationId} not found`, {
        operationId,
      });
    }
    if (existing.status === 'completed') {
      throw new AddOnSeatError(
        'INVALID_TRANSITION',
        `Cannot cancel already completed operation ${operationId}`,
        { operationId }
      );
    }
    if (existing.status === 'cancelled') {
      return existing;
    }

    if (existing.artifacts.reservationId && this.handlers.releaseReservation) {
      const { date } = readIso(this.clock);
      await this.handlers.releaseReservation({
        checkpoint: existing,
        attempt: 1,
        asOf: date,
      });
    }

    const { iso } = readIso(this.clock);
    const cancelled: AddOnSeatCheckpoint = Object.freeze({
      ...existing,
      status: 'cancelled',
      cancelReason: reason,
      currentStep: null,
      checkpointVersion: existing.checkpointVersion + 1,
      updatedAt: iso,
    });
    await this.store.save(cancelled, existing.checkpointVersion);
    this.emitMetric('add_on_seat.cancelled', 1);
    this.emitLog({
      level: 'warn',
      event: 'add_on_seat.cancelled',
      operationId,
      subscriptionId: existing.subscriptionId,
      status: 'cancelled',
      progressPercent: getAddOnSeatProgress(cancelled).progressPercent,
      message: reason,
    });
    return cancelled;
  }

  private async executeFromCheckpoint(
    startState: AddOnSeatCheckpoint
  ): Promise<AddOnSeatCheckpoint> {
    return this.runTraced(
      'add_on_seat.execute',
      {
        operationId: startState.operationId,
        subscriptionId: startState.subscriptionId,
        seatCount: startState.quote.seatCount,
      },
      async () => {
        let state = startState;

        if (state.status !== 'in_progress') {
          const { iso } = readIso(this.clock);
          const next: AddOnSeatCheckpoint = Object.freeze({
            ...state,
            status: 'in_progress',
            pauseReason: undefined,
            checkpointVersion: state.checkpointVersion + 1,
            updatedAt: iso,
          });
          await this.store.save(next, state.checkpointVersion);
          state = next;
        }

        for (const step of ADD_ON_SEAT_STEPS) {
          if (state.steps[step].status === 'completed' || state.steps[step].status === 'skipped') {
            continue;
          }

          // Re-check store before each step in case another caller paused or cancelled.
          const latest = await this.store.get(state.operationId);
          if (latest && (latest.status === 'paused' || latest.status === 'cancelled')) {
            return latest;
          }

          const previousRecord = state.steps[step];
          if (previousRecord.attempts >= this.maxAttemptsPerStep) {
            const err = new AddOnSeatError(
              'MAX_RETRIES_EXCEEDED',
              `Step '${step}' exceeded max attempts (${this.maxAttemptsPerStep})`,
              { operationId: state.operationId, step, retryable: false }
            );
            await this.persistFailure(state, step, previousRecord.attempts, err);
            throw err;
          }

          const attempt = previousRecord.attempts + 1;
          state = await this.runStep(state, step, attempt);
        }

        const { iso } = readIso(this.clock);
        const completed: AddOnSeatCheckpoint = Object.freeze({
          ...state,
          status: 'completed',
          currentStep: null,
          checkpointVersion: state.checkpointVersion + 1,
          updatedAt: iso,
        });
        await this.store.save(completed, state.checkpointVersion);
        this.emitMetric('add_on_seat.completed', 1, { currency: completed.quote.currency });
        this.emitLog({
          level: 'info',
          event: 'add_on_seat.completed',
          operationId: completed.operationId,
          subscriptionId: completed.subscriptionId,
          status: 'completed',
          progressPercent: 100,
        });
        return completed;
      }
    );
  }

  private async runStep(
    state: AddOnSeatCheckpoint,
    step: AddOnSeatStep,
    attempt: number
  ): Promise<AddOnSeatCheckpoint> {
    return this.runTraced(
      `add_on_seat.step.${step}`,
      { operationId: state.operationId, step, attempt },
      async () => {
        let current = state;
        const { date } = readIso(this.clock);
        const ctx: StepContext = { checkpoint: current, attempt, asOf: date };

        try {
          let nextArtifacts = current.artifacts;

          switch (step) {
            case 'validate_quote': {
              const res = this.handlers.validateQuote
                ? await this.handlers.validateQuote(ctx)
                : { quoteId: `quote_${current.operationId}` };
              nextArtifacts = Object.freeze({ ...nextArtifacts, quoteId: res.quoteId });
              break;
            }
            case 'reserve_seats': {
              const res = this.handlers.reserveSeats
                ? await this.handlers.reserveSeats(ctx)
                : { reservationId: `res_${current.operationId}` };
              nextArtifacts = Object.freeze({ ...nextArtifacts, reservationId: res.reservationId });
              break;
            }
            case 'authorize_billing': {
              const res = this.handlers.authorizeBilling
                ? await this.handlers.authorizeBilling(ctx)
                : { billingIntentId: `bi_${current.operationId}` };
              nextArtifacts = Object.freeze({
                ...nextArtifacts,
                billingIntentId: res.billingIntentId,
              });
              break;
            }
            case 'provision_seats': {
              const seatIds = [...nextArtifacts.provisionedSeatIds];
              for (let idx = seatIds.length; idx < current.quote.seatCount; idx += 1) {
                const { date: seatDate, iso: seatIso } = readIso(this.clock);
                const res = this.handlers.provisionSeat
                  ? await this.handlers.provisionSeat({
                      checkpoint: current,
                      attempt,
                      asOf: seatDate,
                      seatIndex: idx,
                    })
                  : { seatId: `${current.operationId}_seat_${idx + 1}` };
                seatIds.push(res.seatId);
                nextArtifacts = Object.freeze({
                  ...nextArtifacts,
                  provisionedSeatIds: Object.freeze([...seatIds]),
                });

                // Persist after each seat so a crash or failure mid-batch resumes from idx + 1.
                const interim: AddOnSeatCheckpoint = Object.freeze({
                  ...current,
                  currentStep: step,
                  artifacts: nextArtifacts,
                  checkpointVersion: current.checkpointVersion + 1,
                  updatedAt: seatIso,
                });
                await this.store.save(interim, current.checkpointVersion);
                current = interim;
              }
              break;
            }
            case 'activate_entitlements': {
              const res = this.handlers.activateEntitlements
                ? await this.handlers.activateEntitlements(ctx)
                : { entitlementVersion: 1 };
              nextArtifacts = Object.freeze({
                ...nextArtifacts,
                entitlementVersion: res.entitlementVersion,
              });
              break;
            }
            case 'finalize': {
              if (this.handlers.finalize) {
                await this.handlers.finalize(ctx);
              }
              nextArtifacts = Object.freeze({
                ...nextArtifacts,
                finalizedAt: readIso(this.clock).iso,
              });
              break;
            }
          }

          const { iso } = readIso(this.clock);
          const nextStepIndex = ADD_ON_SEAT_STEPS.indexOf(step) + 1;
          const nextStep =
            nextStepIndex < ADD_ON_SEAT_STEPS.length ? ADD_ON_SEAT_STEPS[nextStepIndex] : null;
          const updatedSteps = Object.freeze({
            ...current.steps,
            [step]: Object.freeze({
              step,
              status: 'completed' as StepStatus,
              attempts: attempt,
              updatedAt: iso,
              completedAt: iso,
            }),
          });

          const nextState: AddOnSeatCheckpoint = Object.freeze({
            ...current,
            currentStep: nextStep,
            steps: updatedSteps,
            artifacts: nextArtifacts,
            checkpointVersion: current.checkpointVersion + 1,
            updatedAt: iso,
          });
          await this.store.save(nextState, current.checkpointVersion);

          this.emitMetric('add_on_seat.step.completed', 1, { step });
          this.emitLog({
            level: 'info',
            event: 'add_on_seat.step.completed',
            operationId: nextState.operationId,
            subscriptionId: nextState.subscriptionId,
            step,
            attempt,
            status: nextState.status,
            progressPercent: getAddOnSeatProgress(nextState).progressPercent,
          });

          return nextState;
        } catch (err) {
          const wrapped =
            err instanceof AddOnSeatError
              ? err
              : new AddOnSeatError(
                  'STEP_FAILED',
                  err instanceof Error ? err.message : String(err),
                  { operationId: current.operationId, step, retryable: true, cause: err }
                );
          await this.persistFailure(current, step, attempt, wrapped);
          throw wrapped;
        }
      }
    );
  }

  private async persistFailure(
    state: AddOnSeatCheckpoint,
    step: AddOnSeatStep,
    attempts: number,
    error: AddOnSeatError
  ): Promise<void> {
    const { iso } = readIso(this.clock);
    const updatedSteps = Object.freeze({
      ...state.steps,
      [step]: Object.freeze({
        step,
        status: 'failed' as StepStatus,
        attempts,
        updatedAt: iso,
        lastError: error.message,
      }),
    });
    const failedState: AddOnSeatCheckpoint = Object.freeze({
      ...state,
      status: 'failed',
      currentStep: step,
      steps: updatedSteps,
      checkpointVersion: state.checkpointVersion + 1,
      updatedAt: iso,
    });
    await this.store.save(failedState, state.checkpointVersion);
    this.emitMetric('add_on_seat.step.failed', 1, { step, code: error.code });
    this.emitLog({
      level: 'error',
      event: 'add_on_seat.step.failed',
      operationId: state.operationId,
      subscriptionId: state.subscriptionId,
      step,
      attempt: attempts,
      status: 'failed',
      errorCode: error.code,
      message: error.message,
      progressPercent: getAddOnSeatProgress(failedState).progressPercent,
    });
  }
}
