/**
 * apps/mobile/src/screens/category_rule.ts
 *
 * Issue #2432: Build category rule with staged rollout.
 *
 * Provides a mobile screen for viewing and interacting with category rules
 * that use staged rollout. Users can see which rules apply to them, adjust
 * rollout percentages (admin view), and preview the effect of rules on their
 * account.
 *
 * API integration:
 * - GET /api/category-rules - list rules
 * - POST /api/category-rules - create/update a rule
 * - GET /api/category-rules/effects - preview rule effects for a user
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CategoryRule {
  /** Stable rule identifier. */
  id: string;
  /** Category the rule belongs to. */
  category: string;
  /** Predicate condition. */
  predicate: string;
  /** Action: allow, deny, or transform. */
  action: 'allow' | 'deny' | 'transform';
  /** Rollout percentage (0-100). */
  rollout: number;
  /** Description. */
  description?: string;
  /** Whether the rule is active. */
  active: boolean;
}

export interface RuleEffect {
  /** The rule that would apply. */
  rule: CategoryRule;
  /** Whether the rule would apply to this user. */
  applies: boolean;
  /** Reason if it does not apply. */
  reason?: string;
}

export interface CategoryRulesState {
  /** List of all rules. */
  rules: CategoryRule[];
  /** Loading state. */
  loading: boolean;
  /** Error state. */
  error?: string;
}

/** Hook to fetch and manage category rules. */
export function useCategoryRules(): CategoryRulesState {
  const [rules, setRules] = React.useState<CategoryRule[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | undefined>(undefined);

  React.useEffect(() => {
    async function fetchRules() {
      try {
        const response = await fetch('/api/category-rules', {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
        });

        if (!response.ok) {
          const err = await response.json();
          setError(err.error || 'Failed to fetch category rules');
          return;
        }

        const data = await response.json();
        setRules(data.rules ?? []);
      } catch (err) {
        setError('Network error while fetching category rules');
      } finally {
        setLoading(false);
      }
    }

    fetchRules();
  }, []);

  return { rules, loading, error };
}

/** Hook to preview rule effects for a specific user. */
export function useRuleEffects(userId: string): RuleEffect[] {
  const [effects, setEffects] = React.useState<RuleEffect[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | undefined>(undefined);

  React.useEffect(() => {
    async function fetchEffects() {
      try {
        const response = await fetch(
          `/api/category-rules/effects?userId=${encodeURIComponent(userId)}`,
          {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
            },
          },
        );

        if (!response.ok) {
          const err = await response.json();
          setError(err.error || 'Failed to fetch rule effects');
          return;
        }

        const data = await response.json();
        setEffects(data.effects ?? []);
      } catch (err) {
        setError('Network error while fetching rule effects');
      } finally {
        setLoading(false);
      }
    }

    fetchEffects();
  }, [userId]);

  return { effects, loading, error };
}

/** Screen component that displays category rules and their effects. */
export function CategoryRulesScreen({ userId }: { userId: string }): JSX.Element {
  const { rules, loading, error } = useCategoryRules();
  const { effects, loading: effectsLoading } = useRuleEffects(userId);

  if (loading) {
    return <div>Loading category rules...</div>;
  }

  if (error) {
    return (
      <div style={{ padding: '1rem', color: 'red' }}>
        Error: {error}
      </div>
    );
  }

  return (
    <div style={{ padding: '1rem', maxWidth: '400px', fontFamily: 'system-ui' }}>
      <h2 style={{ margin: '0 0 1rem 0' }}>Category Rules</h2>

      {/* Rules list */}
      <div style={{ marginBottom: '1rem' }}>
        <h3>Rules ({rules.length})</h3>
        <ul>
          {rules.map((rule) => (
            <li
              key={rule.id}
              style={{
                listStyle: 'none',
                margin: '0.5rem 0',
                padding: '0.5rem',
                border: '1px solid #e2e8f0',
                borderRadius: '0.3rem',
              }},
            >
              <strong>{rule.category}</strong> – {
                rule.action
              } ({rule.rollout}% rollout) –
              {rule.active ? 'active' : 'inactive'}
              {rule.description && (
                <div style={{ fontSize: '0.875rem', marginTop: '0.25rem', color: '#64748b' }}>
                  {rule.description}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>

      {/* Rule effects preview */}
      {userId && (
        <div>
          <h3>Rule Effects for User</h3>
          {effects.length > 0 ? (
            <ul>
              {effects.map((effect) => (
                <li
                  key={effect.rule.id}
                  style={{
                    listStyle: 'none',
                    margin: '0.5rem 0',
                    padding: '0.5rem',
                    border: '1px solid #e2e8f0',
                    borderRadius: '0.3rem',
                  }},
                >
                  <strong>{effect.rule.category} – {effect.rule.action}</strong>
                  {effect.applies ? (
                    ' Applies' : (
                      <span style={{ color: '#64748b', fontSize: '0.875rem' }}>
                        {effect.reason || 'Does not apply'}
                      </span>
                    )
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ color: '#64748b' }}>
              No rule effects found for this user.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
