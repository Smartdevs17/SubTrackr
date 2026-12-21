/**
 * apps/mobile/src/features/email_reminder
 *
 * Issue #2433: Implement email reminder across both API and portal.
 *
 * Provides the mobile-side email reminder feature. Exposes a React hook and
 * component for users to opt-in to email reminders, and integrates with the
 * backend `X-Email-Reminder` header middleware.
 *
 * API surface:
 * - `useEmailReminder()` - hook returning state and toggle function
 * - `<EmailReminder />` - toggle component
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailReminderState {
  /** Whether the reminder is currently enabled for the user. */
  enabled: boolean;
  /** Error state from the last toggle operation. */
  error?: string;
}

export interface EmailReminderToggleResult {
  /** Set email reminders to `enabled`. */
  setEnabled: (enabled: boolean) => Promise<void>;
  /** Refresh the enabled state from the server. */
  refresh: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Hook to manage email reminder preference for the user.
 *
 * Calls the backend API to toggle the reminder preference and caches the
 * result locally. Re-renders the UI when the preference changes.
 *
 * @param initialEnabled Initial enabled state (defaults to `false`).
 * @returns State and control functions.
 */
export function useEmailReminder(initialEnabled = false): [
  EmailReminderState,
  EmailReminderToggleResult,
] {
  // Placeholder implementation - in a real app this would use react-query
  // or a similar data-fetching library.
  const [enabled, setEnabled] = React.useState<boolean>(initialEnabled);
  const [error, setError] = React.useState<string | undefined>(undefined);

  const toggle = React.useCallback(
    async (enabled: boolean) => {
      try {
        const response = await fetch('/api/email-reminder/toggle', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Email-Reminder': enabled.toString(), // triggers backend middleware
          },
          body: JSON.stringify({ enabled }),
        });

        if (!response.ok) {
          const errData = await response.json();
          setError(errData.error || 'Failed to toggle email reminder');
          return;
        }

        const data = await response.json();
        setEnabled(data.ok ? data.enabled : initialEnabled);
      } catch (err) {
        setError('Network error while toggling email reminder');
      }
    },
    [],
  );

  const refresh = React.useCallback(async () => {
    try {
      const response = await fetch('/api/email-reminder/status', {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        setError('Failed to fetch email reminder status');
        return;
      }

      const data = await response.json();
      setEnabled(data.enabled ?? false);
      setError(undefined);
    } catch (err) {
      setError('Network error while fetching email reminder status');
    }
  }, []);

  return [
    { enabled, error },
    { setEnabled: toggle, refresh },
  ] as [EmailReminderState, EmailReminderToggleResult];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Toggle component for email reminder preference. */
export function EmailReminderToggle(): JSX.Element {
  const [{ enabled, error }, { setEnabled, refresh }] = useEmailReminder();

  return (
    <div style={{ padding: '1rem', border: '1px solid #e2e8f0', borderRadius: '0.5rem' }}>
      <h4 style={{ margin: '0 0 0.5rem 0' }}>Email Reminders</h4>
      <label style={{ display: 'block', marginBottom: '0.5rem' }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={({ target }: { target: HTMLInputElement }) =>
            setEnabled(target.checked),
        }
        />
        Enable email reminders
      </label>
      {error && (
        <p style={{ color: 'red', fontSize: '0.875rem', margin: '0.5rem 0 0 0' }}>
          {error}
        </p>
      )}
    </div>
  );
}

/** Status-only component for email reminder. */
export function EmailReminderStatus(): JSX.Element {
  const [{ enabled }] = useEmailReminder();

  return (
    <div style={{ padding: '1rem', border: '1px solid #e2e8f0', borderRadius: '0.5rem' }}>
      <p style={{ margin: '0 0 0.5rem 0' }}>
        {enabled ? 'Email reminders are enabled' : 'Email reminders are disabled'}
      </p>
    </div>
  );
}
