# Team invitation validation

`backend/prisma/team_invitation.ts` validates team invites and records every
decision in a tamper-evident SHA-256 hash chain.
`apps/web/components/team_invitation/` is the form-level adapter used by the web
client so the browser and the API enforce the same rules.

## Validation rules

| Rule | Code |
| ---- | ---- |
| Well-formed address (max 254 chars) | `INVALID_EMAIL` |
| Role is `admin`, `manager`, `member` or `viewer` | `INVALID_ROLE` |
| Actor may invite that role | `INSUFFICIENT_PERMISSION` |
| No self-invites or existing members | `SELF_INVITE`, `DUPLICATE_MEMBER` |
| A free team seat | `SEAT_LIMIT_EXCEEDED` |
| Expiry in the future, at most 30 days out (default 7) | `INVALID_EXPIRY` |

`validateTeamInvitation` never throws; it returns normalised values plus a list
of structured issues. `createTeamInvitation` throws
`TeamInvitationValidationError` with those issues for callers that prefer
exceptions.

## Tamper-evident log

Every entry stores `prevHash` and `hash`, where the hash covers the full event
payload (type, team, actor, decision, reasons, timestamp and previous hash) as
canonical JSON. `verify()` recomputes the entire chain and returns the first
invalid index. Changing any field — including a reason code — breaks the chain.

```ts
import { TeamInvitationLog, recordInvitationDecision } from '../backend/prisma/team_invitation';

const log = new TeamInvitationLog();
const { invitation, entry, issues } = recordInvitationDecision(log, input);
console.log(log.verify(), entry.hash, invitation?.status, issues);
```

## Web form

```ts
import { createInvitationFormController } from './components/team_invitation';

const controller = createInvitationFormController(log);
const result = controller.submit(formValues);
const metrics = controller.getMetrics();
```

`validateTeamInvitationForm` maps issue codes to `email`, `role`, `team` and
`expiresInDays` fields. `onEvent` receives an `accepted`/`rejected` event with
reason codes only (no email addresses), and `getMetrics()` exposes accepted and
rejected counters for dashboards.

## Testing

```bash
npx jest --config jest.backend.config.js \
  --testMatch '**/backend/prisma/__tests__/**/*.test.ts' --runInBand
npx jest --testMatch '**/apps/web/components/team_invitation/__tests__/**/*.test.ts' --runInBand
```
