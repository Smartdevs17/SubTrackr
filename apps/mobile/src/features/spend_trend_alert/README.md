# Spend-trend alert signed intents

Restricts spend-trend alert mutations to HMAC-signed, short-lived intents so a
stale push payload or hostile deep link cannot enable, mute, acknowledge or
disable an alert without a fresh capability.

## Token format

`<base64url(canonical-json-payload)>.<base64url(hmac-sha256)>`

| Claim | Meaning |
| ----- | ------- |
| `userId` | Subject the intent was issued for |
| `alertId` | Alert the intent may mutate |
| `action` | `enable`, `mute`, `acknowledge`, or `disable` |
| `thresholdBps` | Optional threshold override in basis points |
| `issuedAt` / `expiresAt` | Unix seconds lifetime window |
| `nonce` | Single-use value; verified intents are marked seen |

Default TTL is 10 minutes; absolute max age is 30 minutes. Only the SHA-256 hash
of the token is emitted in telemetry.

## Screen adapter

`apps/mobile/src/screens/spend_trend_alert.ts` builds and verifies intents for
the spend-trend alert screen.

## Testing

```bash
npx jest --testMatch '**/apps/mobile/src/features/spend_trend_alert/__tests__/**/*.test.ts' --runInBand
npx jest --testMatch '**/apps/mobile/src/screens/spend_trend_alert.test.ts' --runInBand
```
