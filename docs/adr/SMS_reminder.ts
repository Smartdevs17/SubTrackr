/**
 * Machine-readable pointer to ADR 0003 (SMS reminders with operator
 * override). The decision record itself lives in
 * `0003-sms-reminder-operator-override.md` next to this file; the
 * implementation is `packages/pricing/SMS_reminder.ts`.
 */
export const SMS_REMINDER_ADR = {
  number: '0003',
  title: 'SMS reminders with operator override',
  status: 'Proposed',
  date: '2026-12-20',
  record: 'docs/adr/0003-sms-reminder-operator-override.md',
  implementation: 'packages/pricing/SMS_reminder.ts',
  tests: 'packages/pricing/__tests__/SMS_reminder.test.ts',
} as const;
