/**
 * backend/src/middleware/category_rule.ts
 *
 * Issue #2432: Build category rule with staged rollout.
 *
 * Provides category-based rule middleware for the backend API. Supports
 * staged rollout of rules via a `rollout` flag that controls which percentage
 * of users get the rule applied. Each rule has a category, predicate, and
 * action, and can be gradually enabled via rollout percentages.
 *
 * Rule interface:
 *   - category: the domain category (e.g. 'subscription', 'billing', 'feature')
 *   - predicate: a boolean function(req) that determines if the rule matches
 *   - action: the action to take when the rule matches
 *   - rollout: percentage of users (0-100) to which the rule applies
 *   - id: stable rule identifier
 *
 * Staged rollout semantics:
 *   - rollout = 0: rule is disabled for all users
 *   - rollout = 100: rule is enabled for all users
 *   - 0 < rollout < 100: rule is enabled for a hashed subset of users
 *   - Multiple rules for the same category are evaluated in order; first match wins.
 */

// ---------------------------------------------------------------------------
// Rule types
// ---------------------------------------------------------------------------

/** A single category rule with staged rollout. */
export interface CategoryRule {
  /** Stable rule identifier. */
  readonly id: string;
  /** Category the rule belongs to (e.g. 'subscription', 'billing'). */
  readonly category: string;
  /** Predicate that determines if the rule matches a given request. */
  readonly predicate: (req: any) => boolean;
  /** Action to take when the rule matches. */
  readonly action: 'allow' | 'deny' | 'transform';
  /** Rollout percentage (0-100). Rules with rollout=0 are effectively disabled. */
  readonly rollout: number;
  /** Human-readable description. */
  readonly description?: string;
}

/** Ruleset is an ordered list of category rules. */
export type Ruleset = ReadonlyArray<CategoryRule>;

/** Default empty ruleset. */
export const EmptyRuleset: Ruleset = [];

// ---------------------------------------------------------------------------
// Hash-based rollout utility
//
// A user is assigned to a rollout percentage based on a deterministic hash
// of their user ID. This ensures consistent assignment across requests for the
// same user while allowing gradual rollout by adjusting the threshold.
// ---------------------------------------------------------------------------

/**
 * Determine if a user falls within the rollout percentage.
 *
 * @param userId the user's unique identifier (string or number)
 * @param rollout the rollout percentage (0-100)
 * @returns true if the user should have the rule applied
 */
export function userInRollout(userId: string | number | undefined, rollout: number): boolean {
  if (rollout <= 0) return false;
  if (rollout >= 100) return true;
  if (!userId) return false;

  // Deterministic hash based on userId.
  // We use a simple but effective hash: sum of char codes mod 100.
  const hash = String(userId)
    .split('')
    .reduce((acc, char) => acc + char.charCodeAt(0), 0);
  const bucket = hash % 100;
  return bucket < rollout;
}

// ---------------------------------------------------------------------------
// Middleware factory
// ---------------------------------------------------------------------------

/** Options for creating category rule middleware. */
export interface CategoryRuleMiddlewareOptions {
  /** Ordered list of category rules to evaluate. */
  ruleset: Ruleset;
  /** Optional header containing the user ID (when not on req.user). */
  userIdHeader?: string;
}

/**
 * Create category rule middleware that evaluates rules in order and stops
 * at the first match.
 *
 * Usage:
 * ```ts
 * import { createCategoryRuleMiddleware } from './middleware/category_rule';
 *
 * const ruleset: Ruleset = [
 *   {
 *     id: 'premium-subscription',
 *     category: 'subscription',
 *     predicate: (req) => req.user?.plan === 'premium',
 *     action: 'allow',
 *     rollout: 10, // 10% of users
 *   },
 * ];
 *
 * app.use(createCategoryRuleMiddleware({ ruleset }));
 * ```
 */
export function createCategoryRuleMiddleware(
  opts: CategoryRuleMiddlewareOptions,
) {
  const { ruleset, userIdHeader = 'x-user-id' } = opts;

  return async function categoryRuleMiddleware(
    req: any,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const userId =
      (req as any).user?.sub ||
      req.headers[userIdHeader] ||
      req.query?.userId;

    // Evaluate rules in order; first match wins.
    for (const rule of ruleset) {
      // Check rollout: if the user is not in the rollout bucket, skip.
      if (!userInRollout(userId, rule.rollout)) {
        continue;
      }

      // Evaluate predicate.
      try {
        if (rule.predicate(req)) {
          // Apply action.
          if (rule.action === 'allow') {
            // Rule matches – allow the request to proceed.
            // Attach rule info for downstream consumption.
            (req as any).categoryRule = rule;
            return next();
          } else if (rule.action === 'deny') {
            // Rule matches – deny the request.
            return res
              .status(403)
              .json({
                error: 'category_rule_denied',
                code: 'CATEGORY_RULE_DENIED',
                ruleId: rule.id,
                category: rule.category,
              });
          } else if (rule.action === 'transform') {
            // Rule matches – apply a transformation.
            (req as any).categoryRule = rule;
            return next();
          }
        }
      } catch (err) {
        // Predicate threw; continue to next rule rather than failing the request.
        console.error(
          `[category-rule] predicate error for rule ${rule.id}:`,
          err,
        );
        continue;
      }
    }

    // No rule matched – allow the request through (default-allow).
    (req as any).categoryRule = undefined;
    return next();
  };
}

/** Default options used when none are provided. */
export const CategoryRuleDefaults: CategoryRuleMiddlewareOptions = {
  ruleset: EmptyRuleset,
  userIdHeader: 'x-user-id',
};
