import {
  applyOperatorOverride,
  buildSmsReminderEvent,
  buildSmsReminderMessage,
  decideSmsReminderDispatch,
  maskPhoneNumber,
  normalizePhoneNumber,
  planSmsReminder,
  SmsReminderError,
} from '../SMS_reminder';

const NOW = '2026-12-20T12:00:00.000Z';

function plan(overrides: Record<string, unknown> = {}) {
  return planSmsReminder(
    {
      id: 'rem_1',
      subscriptionId: 'sub_1',
      userId: 'user_1',
      phoneNumber: '+234 801 234 5678',
      serviceName: 'Netflix',
      amountLabel: 'NGN 5,000',
      renewalAt: '2026-12-25T12:00:00.000Z',
      consented: true,
      ...overrides,
    } as never,
    NOW
  );
}

describe('pricing SMS reminder', () => {
  it('plans a reminder leadDays before renewal with an opt-out line', () => {
    const reminder = plan();
    expect(reminder.status).toBe('scheduled');
    expect(reminder.phoneNumber).toBe('+2348012345678');
    expect(reminder.sendAt).toBe('2026-12-22T12:00:00.000Z');
    expect(reminder.message).toContain('Netflix renews on 2026-12-25 for NGN 5,000');
    expect(reminder.message).toContain('Reply STOP to opt out.');
    expect(reminder.overrides).toEqual([]);
  });

  it('sends immediately when the lead window has already started', () => {
    const reminder = plan({ renewalAt: '2026-12-21T12:00:00.000Z' });
    expect(reminder.sendAt).toBe(NOW);
    expect(decideSmsReminderDispatch(reminder, NOW, { optedOut: false })).toEqual({
      decision: 'send',
      reason: 'due',
    });
  });

  it('waits until the scheduled time', () => {
    expect(decideSmsReminderDispatch(plan(), NOW, { optedOut: false })).toEqual({
      decision: 'wait',
      reason: 'not_due',
    });
  });

  it('suppresses reminders without consent', () => {
    const reminder = plan({ consented: false });
    expect(reminder.status).toBe('suppressed');
    expect(decideSmsReminderDispatch(reminder, reminder.sendAt, { optedOut: false })).toEqual({
      decision: 'skip',
      reason: 'no_consent',
    });
  });

  it('rejects invalid phone numbers, past renewals and bad lead days', () => {
    expect(() => normalizePhoneNumber('08012345678')).toThrow(SmsReminderError);
    expect(() => plan({ renewalAt: '2026-12-19T12:00:00.000Z' })).toThrow(
      'renewalAt must be in the future'
    );
    expect(() => plan({ leadDays: -1 })).toThrow('leadDays must be a non-negative integer');
    expect(() => plan({ serviceName: ' ' })).toThrow('serviceName must be a non-empty string');
  });

  it('rejects messages over the policy length', () => {
    expect(() =>
      buildSmsReminderMessage({
        serviceName: 'A'.repeat(400),
        amountLabel: 'NGN 5,000',
        renewalAt: '2026-12-25T12:00:00.000Z',
      })
    ).toThrow('exceeds maxMessageLength');
  });

  it('operator send_now overrides schedule and consent, with an audit trail', () => {
    const suppressed = plan({ consented: false });
    const overridden = applyOperatorOverride(suppressed, {
      action: 'send_now',
      operatorId: 'op_7',
      reason: 'Customer asked for a reminder after a failed charge',
      appliedAt: NOW,
    });
    expect(overridden.status).toBe('scheduled');
    expect(overridden.sendAt).toBe(NOW);
    expect(overridden.overrides).toHaveLength(1);
    expect(overridden.overrides[0]).toMatchObject({ operatorId: 'op_7', action: 'send_now' });
    expect(decideSmsReminderDispatch(overridden, NOW, { optedOut: false })).toEqual({
      decision: 'send',
      reason: 'operator_override',
    });
    // The original reminder is not mutated.
    expect(suppressed.status).toBe('suppressed');
    expect(suppressed.overrides).toEqual([]);
  });

  it('operator override can never bypass an opt-out', () => {
    const overridden = applyOperatorOverride(plan(), {
      action: 'send_now',
      operatorId: 'op_7',
      reason: 'Support follow-up',
      appliedAt: NOW,
    });
    expect(decideSmsReminderDispatch(overridden, NOW, { optedOut: true })).toEqual({
      decision: 'skip',
      reason: 'opted_out',
    });
  });

  it('operator can reschedule and cancel', () => {
    const rescheduled = applyOperatorOverride(plan(), {
      action: 'reschedule',
      operatorId: 'op_7',
      reason: 'Billing incident, delaying reminders',
      rescheduleTo: '2026-12-24T09:00:00.000Z',
      appliedAt: NOW,
    });
    expect(rescheduled.sendAt).toBe('2026-12-24T09:00:00.000Z');

    const cancelled = applyOperatorOverride(rescheduled, {
      action: 'cancel',
      operatorId: 'op_7',
      reason: 'Subscription already cancelled',
      appliedAt: NOW,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.overrides).toHaveLength(2);
    expect(decideSmsReminderDispatch(cancelled, NOW, { optedOut: false })).toEqual({
      decision: 'skip',
      reason: 'cancelled',
    });
  });

  it('rejects overrides without operator/reason, into the past, or on finished reminders', () => {
    expect(() =>
      applyOperatorOverride(plan(), {
        action: 'send_now',
        operatorId: '',
        reason: 'x',
        appliedAt: NOW,
      })
    ).toThrow('operatorId must be a non-empty string');
    expect(() =>
      applyOperatorOverride(plan(), {
        action: 'reschedule',
        operatorId: 'op_7',
        reason: 'x',
        rescheduleTo: '2026-12-19T12:00:00.000Z',
        appliedAt: NOW,
      })
    ).toThrow('rescheduleTo must be in the future');

    const cancelled = applyOperatorOverride(plan(), {
      action: 'cancel',
      operatorId: 'op_7',
      reason: 'done',
      appliedAt: NOW,
    });
    expect(() =>
      applyOperatorOverride(cancelled, {
        action: 'send_now',
        operatorId: 'op_7',
        reason: 'again',
        appliedAt: NOW,
      })
    ).toThrow('already cancelled');
  });

  it('builds observability events with a masked phone number', () => {
    const event = buildSmsReminderEvent('sms_reminder.planned', plan());
    expect(event.phoneNumberMasked).toBe('+234***78');
    expect(event.phoneNumberMasked).not.toContain('8012345');
    expect(maskPhoneNumber('+14155552671')).toBe('+141***71');
  });
});
