import {
  buildSpendTrendIntentToken,
  verifyAndApplySpendTrendIntent,
  type SpendTrendAlertScreenState,
} from './spend_trend_alert';

const NOW = 1_700_000_000_000;
const SECRET = 'screen-test-secret';

describe('spend trend alert screen helper', () => {
  it('builds an intent and applies verified actions', () => {
    const initial: SpendTrendAlertScreenState = {
      alertId: 'alert-1',
      enabled: false,
      muted: false,
    };
    const token = buildSpendTrendIntentToken(
      { alertId: 'alert-1', action: 'enable', thresholdBps: 1200 },
      'user-1',
      SECRET,
      NOW,
    );
    const enabled = verifyAndApplySpendTrendIntent(initial, token, SECRET, 'user-1', NOW + 1000);
    expect(enabled.ok).toBe(true);
    expect(enabled.state).toMatchObject({ enabled: true, muted: false, lastAction: 'enable' });
    expect(enabled.state.lastIntentHash).toMatch(/^[a-f0-9]{64}$/);

    const muteToken = buildSpendTrendIntentToken(
      { alertId: 'alert-1', action: 'mute' },
      'user-1',
      SECRET,
      NOW,
    );
    const muted = verifyAndApplySpendTrendIntent(enabled.state, muteToken, SECRET, 'user-1', NOW + 1000);
    expect(muted.state.muted).toBe(true);
  });

  it('rejects forged or mismatched intents', () => {
    const state: SpendTrendAlertScreenState = {
      alertId: 'alert-1',
      enabled: true,
      muted: false,
    };
    const token = buildSpendTrendIntentToken(
      { alertId: 'alert-2', action: 'disable' },
      'user-1',
      SECRET,
      NOW,
    );
    const result = verifyAndApplySpendTrendIntent(state, token, SECRET, 'user-1', NOW + 1000);
    expect(result.ok).toBe(false);
    expect(result.state).toEqual(state);
  });
});
