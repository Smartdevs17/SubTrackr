# 0003: SMS reminders with operator override

- Status: Proposed
- Date: 2026-12-20
- Deciders: TBD

## Context

Users miss renewals they meant to cancel, and support has no safe way to
send, delay, or stop a single SMS reminder during billing incidents or
charge disputes. Reminder planning also needs to respect consent and
opt-outs consistently, without pricing/checkout surfaces depending on a
concrete SMS provider.

## Decision

We will plan SMS reminders in `packages/pricing/SMS_reminder.ts` as a pure
module: it validates the phone number, consent, schedule, and message
text, and decides whether a reminder may be dispatched. Delivery stays
with the notification providers package.

An identified operator may override a reminder (`send_now`, `reschedule`,
or `cancel`) only with a recorded reason, and every override is kept on
the reminder as an audit trail. An override may bypass the normal
schedule and the consent gate for a one-off support message, but it can
never bypass an opt-out (STOP).

## Consequences

Support gains a controlled, auditable lever for individual reminders, and
reminder rules become unit-testable without a provider. Callers must
persist the reminder and its overrides, check the opt-out store at
dispatch time, and emit the module's events with masked phone numbers.
Operator identity and authorisation remain the caller's responsibility.

## Alternatives considered

- Sending directly from pricing surfaces through the SMS provider:
  rejected because it couples checkout code to a provider and scatters
  consent/opt-out checks.
- Allowing overrides to bypass opt-outs for support cases: rejected
  because a STOP opt-out must always be honoured.
