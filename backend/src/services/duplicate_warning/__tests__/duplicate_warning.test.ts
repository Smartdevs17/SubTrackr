import {
  createDuplicateWarningBoundary,
  DuplicateWarningError,
  normalizeMerchantName,
  normalizeMonthlyAmountMinor,
  type SubscriptionCandidate,
} from '../index';
import { runDuplicateWarningCli } from '../../../../scripts/duplicate_warning';

describe('TypedDuplicateWarningBoundary', () => {
  const now = () => new Date('2026-03-01T12:00:00.000Z');

  const existing: SubscriptionCandidate[] = [
    {
      id: 'sub_1',
      userId: 'usr_1',
      merchantName: 'NETFLIX.COM',
      amountMinor: 1599,
      currency: 'USD',
      billingCycle: 'monthly',
      nextBillingAt: '2026-03-10T00:00:00.000Z',
      status: 'active',
      paymentMethodLast4: '4242',
    },
    {
      id: 'sub_cancelled',
      userId: 'usr_1',
      merchantName: 'Spotify USA',
      amountMinor: 1199,
      currency: 'USD',
      billingCycle: 'monthly',
      status: 'cancelled',
    },
  ];

  it('detects alias + amount + billing overlap duplicates and emits telemetry', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const tracer = { onEvaluated: jest.fn(), onResolved: jest.fn() };

    const boundary = createDuplicateWarningBoundary({ now, logger, metrics, tracer });
    const decision = boundary.evaluate(
      {
        id: 'sub_new',
        userId: 'usr_1',
        merchantName: 'Netflix Inc',
        amountMinor: 19188,
        currency: 'USD',
        billingCycle: 'yearly',
        nextBillingAt: '2026-03-12T00:00:00.000Z',
        status: 'active',
        paymentMethodLast4: '4242',
      },
      existing
    );

    expect(decision.hasDuplicates).toBe(true);
    expect(decision.suppressed).toBe(false);
    expect(decision.severity).toBe('high');
    expect(decision.matches[0].signals).toContain('alias_match');
    expect(decision.matches[0].signals).toContain('exact_merchant_amount');
    expect(decision.warning?.status).toBe('open');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(metrics.increment).toHaveBeenCalled();
    expect(tracer.onEvaluated).toHaveBeenCalledTimes(1);
  });

  it('ignores cancelled subscriptions and different currencies by default', () => {
    const boundary = createDuplicateWarningBoundary({ now });
    const spotify = boundary.evaluate(
      {
        id: 'sub_new_2',
        userId: 'usr_1',
        merchantName: 'Spotify AB',
        amountMinor: 1199,
        currency: 'USD',
        billingCycle: 'monthly',
        status: 'active',
      },
      existing
    );
    expect(spotify.hasDuplicates).toBe(false);

    const eur = boundary.evaluate(
      {
        id: 'sub_new_3',
        userId: 'usr_1',
        merchantName: 'Netflix',
        amountMinor: 1599,
        currency: 'EUR',
        billingCycle: 'monthly',
        status: 'active',
      },
      existing
    );
    expect(eur.hasDuplicates).toBe(false);
  });

  it('suppresses repeated warnings after acknowledge or dismiss', () => {
    const boundary = createDuplicateWarningBoundary({ now });
    const candidate: SubscriptionCandidate = {
      id: 'sub_new_4',
      userId: 'usr_1',
      merchantName: 'Netflix',
      amountMinor: 1599,
      currency: 'USD',
      billingCycle: 'monthly',
      status: 'active',
    };

    const first = boundary.evaluate(candidate, existing);
    expect(first.warning).toBeDefined();
    const resolved = boundary.acknowledge(
      first.warning!.warningId,
      'usr_1',
      'Separate family household profile'
    );
    expect(resolved.status).toBe('acknowledged');

    const second = boundary.evaluate(candidate, existing);
    expect(second.suppressed).toBe(true);
    expect(boundary.listWarnings('usr_1', 'acknowledged')).toHaveLength(1);
  });

  it('validates invalid candidates, policies, and unknown warning resolution', () => {
    expect(() => createDuplicateWarningBoundary({ policy: { amountToleranceRatio: 2 } })).toThrow(
      DuplicateWarningError
    );

    const boundary = createDuplicateWarningBoundary({ now });
    expect(() =>
      boundary.evaluate(
        {
          id: '',
          userId: 'usr_1',
          merchantName: 'Netflix',
          amountMinor: 100,
          currency: 'USD',
          billingCycle: 'monthly',
          status: 'active',
        },
        []
      )
    ).toThrow(DuplicateWarningError);

    expect(() => boundary.acknowledge('missing_id', 'usr_1', 'test')).toThrow(
      DuplicateWarningError
    );
    expect(normalizeMerchantName('Netflix.com').canonical).toBe('netflix');
    expect(normalizeMonthlyAmountMinor(1200, 'yearly')).toBe(100);
  });

  it('executes script CLI wrapper through the typed boundary', () => {
    const payload = JSON.stringify({
      candidate: {
        id: 'sub_cli',
        userId: 'usr_1',
        merchantName: 'Netflix',
        amountMinor: 1599,
        currency: 'USD',
        billingCycle: 'monthly',
        nextBillingAt: '2026-03-11T00:00:00.000Z',
        status: 'active',
        paymentMethodLast4: '4242',
      },
      existing,
    });

    const result = runDuplicateWarningCli(
      ['--input', 'payload.json', '--format', 'text', '--fail-on-high'],
      () => payload
    );
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('severity=high');
  });
});
