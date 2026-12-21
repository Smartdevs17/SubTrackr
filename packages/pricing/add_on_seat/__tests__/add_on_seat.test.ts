import {
  ADD_ON_SEAT_SCHEMA_VERSION,
  ADD_ON_SEAT_STEPS,
  AddOnSeatError,
  AddOnSeatLogEvent,
  AddOnSeatObservability,
  AddOnSeatProvisioner,
  Clock,
  InMemoryCheckpointStore,
  calculateAddOnSeatQuote,
  deserializeCheckpoint,
  getAddOnSeatProgress,
  serializeCheckpoint,
} from '../index';
import {
  ADD_ON_SEAT_RESUMABLE_PROGRESS_ADR,
  renderAddOnSeatAdrMarkdown,
} from '../../../../docs/adr/add_on_seat';

function createSteppingClock(startIso = '2026-12-21T12:00:00.000Z'): Clock {
  let ms = Date.parse(startIso);
  return {
    now: () => {
      const current = new Date(ms);
      ms += 1000;
      return current;
    },
  };
}

describe('packages/pricing/add_on_seat', () => {
  describe('calculateAddOnSeatQuote', () => {
    it('computes integer-cents subtotal and prorated total', () => {
      const quote = calculateAddOnSeatQuote({
        seatCount: 5,
        unitPriceCents: 1500,
        currency: 'usd',
        prorationFactor: 0.5,
      });

      expect(quote).toEqual({
        unitPriceCents: 1500,
        seatCount: 5,
        prorationFactor: 0.5,
        subtotalCents: 7500,
        proratedTotalCents: 3750,
        currency: 'USD',
      });
    });

    it('rejects invalid seatCount, unitPriceCents, currency, and prorationFactor', () => {
      expect(() =>
        calculateAddOnSeatQuote({ seatCount: 0, unitPriceCents: 1000, currency: 'USD' })
      ).toThrow(AddOnSeatError);
      expect(() =>
        calculateAddOnSeatQuote({ seatCount: 1.5, unitPriceCents: 1000, currency: 'USD' })
      ).toThrow(AddOnSeatError);
      expect(() =>
        calculateAddOnSeatQuote({ seatCount: 2, unitPriceCents: -1, currency: 'USD' })
      ).toThrow(AddOnSeatError);
      expect(() =>
        calculateAddOnSeatQuote({ seatCount: 2, unitPriceCents: 1000, currency: 'US' })
      ).toThrow(AddOnSeatError);
      expect(() =>
        calculateAddOnSeatQuote({
          seatCount: 2,
          unitPriceCents: 1000,
          currency: 'USD',
          prorationFactor: 1.2,
        })
      ).toThrow(AddOnSeatError);
    });
  });

  describe('AddOnSeatProvisioner happy path', () => {
    it('runs all steps to completion and emits observability logs, metrics, and traces', async () => {
      const logs: AddOnSeatLogEvent[] = [];
      const metrics: Array<{
        name: string;
        value: number;
        tags?: Readonly<Record<string, string>>;
      }> = [];
      const spans: string[] = [];

      const observability: AddOnSeatObservability = {
        log: (event) => logs.push(event),
        metric: (name, value, tags) => metrics.push({ name, value, tags }),
        trace: async (spanName, _attrs, fn) => {
          spans.push(spanName);
          return fn();
        },
      };

      const provisioner = new AddOnSeatProvisioner({
        clock: createSteppingClock(),
        observability,
        idGenerator: () => 'aos_happy_1',
      });

      const checkpoint = await provisioner.start({
        subscriptionId: 'sub_100',
        tenantId: 'ten_100',
        idempotencyKey: 'idem_happy_1',
        seatCount: 3,
        unitPriceCents: 2000,
        currency: 'USD',
        requestedBy: 'user_1',
      });

      expect(checkpoint.operationId).toBe('aos_happy_1');
      expect(checkpoint.status).toBe('completed');
      expect(checkpoint.currentStep).toBeNull();
      expect(checkpoint.artifacts.quoteId).toBe('quote_aos_happy_1');
      expect(checkpoint.artifacts.reservationId).toBe('res_aos_happy_1');
      expect(checkpoint.artifacts.billingIntentId).toBe('bi_aos_happy_1');
      expect(checkpoint.artifacts.provisionedSeatIds).toEqual([
        'aos_happy_1_seat_1',
        'aos_happy_1_seat_2',
        'aos_happy_1_seat_3',
      ]);
      expect(checkpoint.artifacts.entitlementVersion).toBe(1);
      expect(checkpoint.artifacts.finalizedAt).toBeDefined();

      for (const step of ADD_ON_SEAT_STEPS) {
        expect(checkpoint.steps[step].status).toBe('completed');
        expect(checkpoint.steps[step].attempts).toBe(1);
      }

      const progress = getAddOnSeatProgress(checkpoint);
      expect(progress).toMatchObject({
        operationId: 'aos_happy_1',
        status: 'completed',
        completedSteps: 6,
        totalSteps: 6,
        provisionedSeats: 3,
        totalSeats: 3,
        progressPercent: 100,
        resumable: false,
      });

      expect(spans).toContain('add_on_seat.execute');
      expect(spans).toContain('add_on_seat.step.provision_seats');
      expect(metrics.some((m) => m.name === 'add_on_seat.started')).toBe(true);
      expect(metrics.some((m) => m.name === 'add_on_seat.completed')).toBe(true);
      expect(logs.some((l) => l.event === 'add_on_seat.completed')).toBe(true);
    });
  });

  describe('resumable progress & idempotency', () => {
    it('resumes mid-batch seat provisioning without re-running completed steps or seats', async () => {
      const store = new InMemoryCheckpointStore();
      const calls: string[] = [];
      let shouldFailThirdSeat = true;

      const provisioner = new AddOnSeatProvisioner({
        store,
        clock: createSteppingClock(),
        idGenerator: () => 'aos_resume_1',
        handlers: {
          validateQuote: async () => {
            calls.push('validate_quote');
            return { quoteId: 'q_1' };
          },
          reserveSeats: async () => {
            calls.push('reserve_seats');
            return { reservationId: 'r_1' };
          },
          authorizeBilling: async () => {
            calls.push('authorize_billing');
            return { billingIntentId: 'bi_1' };
          },
          provisionSeat: async ({ seatIndex }) => {
            calls.push(`provision_seat_${seatIndex}`);
            if (seatIndex === 2 && shouldFailThirdSeat) {
              shouldFailThirdSeat = false;
              throw new Error('Upstream seat provider timeout');
            }
            return { seatId: `seat_${seatIndex + 1}` };
          },
          activateEntitlements: async () => {
            calls.push('activate_entitlements');
            return { entitlementVersion: 7 };
          },
          finalize: async () => {
            calls.push('finalize');
          },
        },
      });

      await expect(
        provisioner.start({
          subscriptionId: 'sub_200',
          tenantId: 'ten_200',
          idempotencyKey: 'idem_resume_1',
          seatCount: 5,
          unitPriceCents: 1000,
          currency: 'EUR',
        })
      ).rejects.toMatchObject({
        code: 'STEP_FAILED',
        step: 'provision_seats',
        retryable: true,
      });

      const failedCheckpoint = await provisioner.getCheckpoint('aos_resume_1');
      expect(failedCheckpoint).not.toBeNull();
      expect(failedCheckpoint!.status).toBe('failed');
      expect(failedCheckpoint!.artifacts.provisionedSeatIds).toEqual(['seat_1', 'seat_2']);

      const midProgress = getAddOnSeatProgress(failedCheckpoint!);
      expect(midProgress.provisionedSeats).toBe(2);
      expect(midProgress.totalSeats).toBe(5);
      expect(midProgress.resumable).toBe(true);
      expect(midProgress.progressPercent).toBeGreaterThan(50);
      expect(midProgress.progressPercent).toBeLessThan(100);

      // Resume via explicit resume()
      const completed = await provisioner.resume('aos_resume_1');
      expect(completed.status).toBe('completed');
      expect(completed.artifacts.provisionedSeatIds).toEqual([
        'seat_1',
        'seat_2',
        'seat_3',
        'seat_4',
        'seat_5',
      ]);
      expect(completed.artifacts.entitlementVersion).toBe(7);

      // Completed steps and already-provisioned seats 0 and 1 were never re-executed.
      expect(calls).toEqual([
        'validate_quote',
        'reserve_seats',
        'authorize_billing',
        'provision_seat_0',
        'provision_seat_1',
        'provision_seat_2', // failed attempt
        'provision_seat_2', // resumed attempt
        'provision_seat_3',
        'provision_seat_4',
        'activate_entitlements',
        'finalize',
      ]);

      // Idempotent start() returns the completed checkpoint without re-running anything.
      const again = await provisioner.start({
        subscriptionId: 'sub_200',
        tenantId: 'ten_200',
        idempotencyKey: 'idem_resume_1',
        seatCount: 5,
        unitPriceCents: 1000,
        currency: 'EUR',
      });
      expect(again.operationId).toBe('aos_resume_1');
      expect(again.status).toBe('completed');
      expect(calls).toHaveLength(11);
    });

    it('enforces maxAttemptsPerStep and fails with MAX_RETRIES_EXCEEDED', async () => {
      const provisioner = new AddOnSeatProvisioner({
        clock: createSteppingClock(),
        maxAttemptsPerStep: 2,
        idGenerator: () => 'aos_retry_1',
        handlers: {
          authorizeBilling: async () => {
            throw new Error('Gateway 503');
          },
        },
      });

      await expect(
        provisioner.start({
          subscriptionId: 'sub_300',
          tenantId: 'ten_300',
          idempotencyKey: 'idem_retry_1',
          seatCount: 1,
          unitPriceCents: 500,
          currency: 'USD',
        })
      ).rejects.toMatchObject({ code: 'STEP_FAILED' });

      await expect(provisioner.resume('aos_retry_1')).rejects.toMatchObject({
        code: 'STEP_FAILED',
      });

      await expect(provisioner.resume('aos_retry_1')).rejects.toMatchObject({
        code: 'MAX_RETRIES_EXCEEDED',
        step: 'authorize_billing',
        retryable: false,
      });
    });
  });

  describe('pause, cancel, and concurrency control', () => {
    it('supports pause and resume, and cancel with reservation release', async () => {
      const released: string[] = [];
      let failOnce = true;

      const provisioner = new AddOnSeatProvisioner({
        clock: createSteppingClock(),
        idGenerator: () => 'aos_ctrl_1',
        handlers: {
          authorizeBilling: async () => {
            if (failOnce) {
              failOnce = false;
              throw new Error('Temporary hold');
            }
            return { billingIntentId: 'bi_ok' };
          },
          releaseReservation: async ({ checkpoint }) => {
            if (checkpoint.artifacts.reservationId) {
              released.push(checkpoint.artifacts.reservationId);
            }
          },
        },
      });

      await expect(
        provisioner.start({
          subscriptionId: 'sub_400',
          tenantId: 'ten_400',
          idempotencyKey: 'idem_ctrl_1',
          seatCount: 2,
          unitPriceCents: 1000,
          currency: 'USD',
        })
      ).rejects.toThrow(AddOnSeatError);

      const paused = await provisioner.pause('aos_ctrl_1', 'Awaiting finance approval');
      expect(paused.status).toBe('paused');
      expect(paused.pauseReason).toBe('Awaiting finance approval');

      // Stale expectedVersion is rejected with CONFLICT
      await expect(
        provisioner.resume('aos_ctrl_1', { expectedVersion: paused.checkpointVersion - 1 })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      const cancelled = await provisioner.cancel('aos_ctrl_1', 'Customer changed mind');
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelReason).toBe('Customer changed mind');
      expect(released).toEqual(['res_aos_ctrl_1']);

      // Cannot resume a cancelled operation
      await expect(provisioner.resume('aos_ctrl_1')).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
    });

    it('rejects resume for unknown operationId with NOT_FOUND', async () => {
      const provisioner = new AddOnSeatProvisioner({ clock: createSteppingClock() });
      await expect(provisioner.resume('aos_missing')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });

  describe('checkpoint serialization', () => {
    it('round-trips a valid checkpoint and rejects malformed payloads', async () => {
      const provisioner = new AddOnSeatProvisioner({
        clock: createSteppingClock(),
        idGenerator: () => 'aos_ser_1',
      });
      const completed = await provisioner.start({
        subscriptionId: 'sub_500',
        tenantId: 'ten_500',
        idempotencyKey: 'idem_ser_1',
        seatCount: 1,
        unitPriceCents: 1200,
        currency: 'USD',
      });

      const raw = serializeCheckpoint(completed);
      const restored = deserializeCheckpoint(raw);
      expect(restored.schemaVersion).toBe(ADD_ON_SEAT_SCHEMA_VERSION);
      expect(restored.operationId).toBe('aos_ser_1');

      expect(() => deserializeCheckpoint('{bad json')).toThrow(AddOnSeatError);
      expect(() => deserializeCheckpoint(JSON.stringify({ schemaVersion: 999 }))).toThrow(
        AddOnSeatError
      );
    });
  });

  describe('ADR module', () => {
    it('exports a valid typed ADR and renders markdown', () => {
      expect(ADD_ON_SEAT_RESUMABLE_PROGRESS_ADR.slug).toBe('add-on-seat-resumable-progress');
      const md = renderAddOnSeatAdrMarkdown();
      expect(md).toContain('# 0004: Resumable checkpointed provisioning for add-on seats');
      expect(md).toContain('packages/pricing/add_on_seat/index.ts');
    });
  });
});
