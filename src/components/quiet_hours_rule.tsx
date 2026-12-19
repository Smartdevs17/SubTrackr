/**
 * QuietHoursRule — UI for configuring and displaying a tenant's quiet-hours
 * window. High-volume tenants can enable a daily quiet-hours window during
 * which notifications are suppressed.
 *
 * <QuietHoursRule
 *   config={{ tenantId, enabled, startTime, endTime, timezone }}
 *   onChange={(next) => saveQuietHours(next)}
 * />
 */

import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Switch,
  TextInput,
  Pressable,
  Alert,
} from 'react-native';
import { colors, spacing, borderRadius, typography } from '../utils/constants';
import { evaluateQuietHours, type QuietHoursConfig } from '@/scripts/quiet_hours_rule/quiet-hours-rule';

interface Props {
  /** Current quiet-hours configuration for the tenant. */
  config: QuietHoursConfig;
  /** Called when the user updates the configuration. */
  onChange: (next: QuietHoursConfig) => void;
  /** Optional label override. */
  title?: string;
}

const QUIET_HOURS_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Asia/Tokyo',
  'Australia/Sydney',
] as const;

export const QuietHoursRule: React.FC<Props> = ({ config, onChange, title = 'Quiet Hours' }) => {
  const [localConfig, setLocalConfig] = useState<QuietHoursConfig>(config);
  const [evaluation, setEvaluation] = useState<ReturnType<typeof evaluateQuietHours> | null>(null);

  const handleChange = useCallback(
    (field: keyof QuietHoursConfig, value: string | boolean) => {
      const next = { ...localConfig, [field]: value };
      setLocalConfig(next);
      onChange(next as QuietHoursConfig);
    },
    [localConfig, onChange],
  );

  const evaluate = useCallback(() => {
    setEvaluation(evaluateQuietHours(localConfig));
  }, [localConfig]);

  React.useEffect(() => {
    evaluate();
  }, [evaluate]);

  return (
    <View style={styles.card} testID="quiet-hours-card">
      <View style={styles.header}>
        <Text style={styles.titleText}>{title}</Text>
        <Switch
          value={localConfig.enabled}
          onValueChange={() => handleChange('enabled', !localConfig.enabled)}
          testID="quiet-hours-toggle"
        />
      </View>

      <Text style={styles.subtitle}>
        Notifications are suppressed during your configured quiet-hours window.
      </Text>

      <View style={styles.row}>
        <TouchableOpacity
          style={styles.timeButton}
          onPress={() => {
            // Cycle through common start times
            const times = ['20:00', '21:00', '22:00', '23:00', '00:00', '01:00', '02:00'];
            const idx = times.indexOf(localConfig.startTime);
            const next = times[(idx + 1) % times.length];
            handleChange('startTime', next);
          }}
          testID="quiet-hours-start-time"
        >
          <Text style={styles.label}>Start</Text>
          <Text style={styles.timeText}>{localConfig.startTime}</Text>
        </TouchableOpacity>
        <Text style={styles.separator}>–</Text>
        <TouchableOpacity
          style={styles.timeButton}
          onPress={() => {
            const times = ['20:00', '21:00', '22:00', '23:00', '00:00', '01:00', '02:00'];
            const idx = times.indexOf(localConfig.endTime);
            const next = times[(idx + 1) % times.length];
            handleChange('endTime', next);
          }}
          testID="quiet-hours-end-time"
        >
          <Text style={styles.label}>End</Text>
          <Text style={styles.timeText}>{localConfig.endTime}</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.row}>
        <Text style={styles.label}>Timezone</Text>
        <Pressable
          style={styles.timezoneButton}
          onPress={() => {
            const idx = QUIET_HOURS_TIMEZONES.indexOf(localConfig.timezone);
            const next = QUIET_HOURS_TIMEZONES[(idx + 1) % QUIET_HOURS_TIMEZONES.length];
            handleChange('timezone', next);
          }}
          testID="quiet-hours-timezone"
        >
          <Text style={styles.timeText}>{localConfig.timezone}</Text>
        </Pressable>
      </View>

      {evaluation && (
        <View style={styles.status}>
          <Text style={styles.statusText}>
            {evaluation.inQuietHours
              ? `Currently in quiet hours (since ${evaluation.nowLocal})`
              : `Outside quiet hours (local time ${evaluation.nowLocal})`}
          </Text>
        </View>
      )}

      <Pressable
        style={styles.resetButton}
        onPress={() => {
          Alert.alert(
            'Reset quiet hours',
            'This will reset to the default 22:00–06:00 UTC window. Continue?',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Reset',
                onPress: () => {
                  const reset: QuietHoursConfig = {
                    ...localConfig,
                    enabled: true,
                    startTime: '22:00',
                    endTime: '06:00',
                    timezone: 'UTC',
                  };
                  setLocalConfig(reset);
                  onChange(reset);
                  evaluate();
                },
              },
            ]
          );
        }}
        testID="quiet-hours-reset"
      >
        <Text style={styles.resetText}>Reset to defaults</Text>
      </Pressable>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: borderRadius.xl,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  titleText: {
    ...typography.h3,
    color: colors.text,
  },
  subtitle: {
    ...typography.body2,
    color: colors.textSecondary,
    marginBottom: spacing.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  timeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surfaceVariant,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  separator: {
    color: colors.textSecondary,
    fontWeight: '600',
  },
  label: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  timeText: {
    ...typography.body,
    color: colors.text,
    fontWeight: '600',
  },
  timezoneButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surfaceVariant,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  status: {
    marginTop: spacing.md,
    padding: spacing.md,
    backgroundColor: colors.warningBackground,
    borderRadius: borderRadius.md,
  },
  statusText: {
    ...typography.body2,
    color: colors.warning,
  },
  resetButton: {
    alignItems: 'center',
    marginTop: spacing.lg,
  },
  resetText: {
    ...typography.caption,
    color: colors.accent,
  },
});

export default QuietHoursRule;
