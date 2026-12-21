# Household member role + abuse-report intake

Validates that the caller is a household member with an allowed role before
abuse-report intake proceeds. The shared policy lives in
`backend/src/services/household_member_role.ts`; this middleware attaches the
verified role to the request.

## Allowed roles (default)

| Role | Abuse-report intake |
| ---- | ------------------- |
| owner | yes |
| admin | yes |
| member | yes |
| viewer | no |

## Usage

```ts
import {
  createHouseholdMemberRoleMiddleware,
  buildAbuseReportIntakeFromRequest,
  getHouseholdRoleContext,
} from './middleware/household_member_role';

const guard = createHouseholdMemberRoleMiddleware({
  source: { findMembership: db.findMembership },
  onEvent: (event) => logger.info('household role', event),
});

app.post('/households/:householdId/abuse-reports', guard, async (req, res) => {
  const intake = buildAbuseReportIntakeFromRequest(req);
  const result = await guard.getService().intakeAbuseReport(intake!);
  res.status(201).json(result);
});
```

Telemetry receives `allowed` / `denied` / `intake` events and counters only.

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/backend/src/middleware/household_member_role/__tests__/**/*.test.ts' --runInBand
npx jest --config jest.backend.config.js --testMatch '**/backend/src/services/__tests__/household_member_role.test.ts' --runInBand
```
