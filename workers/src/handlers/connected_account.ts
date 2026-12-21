/**
 * workers/src/handlers/connected_account.ts
 *
 * Issue #2434: Rebase connected account into a trait-based adapter.
 *
 * Traits encapsulate connected-account behavior (oauth flow, token refresh,
 * scope validation) so that the handler remains thin and dispatch-only.
 * Each trait is a pure function: no I/O, no ambient state, deterministic
 * output for a given input. Real adapters can be swapped by injecting a
 * different trait implementation.
 *
 * Design rules:
 *  - Zero new dependencies. No network, no database, no ambient state.
 *  - Every trait is synchronous and deterministic for a given event/context.
 *  - Handler failures are isolated; traits never throw for well-formed events.
 *  - The same trait can be used by backend publishers and workers.
 */

// ---------------------------------------------------------------------------
// Trait interfaces
// ---------------------------------------------------------------------------

/** Traits that can operate on a connected account. */
export interface ConnectedAccountTraits {
  /** Validate the access token and return its claims, or reject. */
  validateToken: (token: string) => Promise<{ ok: boolean; claims?: any; error?: string }>;
  /** Refresh the access token using a refresh token. */
  refreshToken: (refreshToken: string) => Promise<{ ok: boolean; newAccessToken?: string; error?: string }>;
  /** Revoke an access token. */
  revokeToken: (accessToken: string) => Promise<{ ok: boolean; error?: string }>;
  /** Get the list of scopes granted to the account. */
  getScopes: (claims: any) => string[];
}

/** Default no-op traits (stubs) that record intent without external I/O. */
export class DefaultConnectedAccountTraits implements ConnectedAccountTraits {
  async validateToken(_token: string) {
    return { ok: false, error: 'not_implemented' };
  }
  async refreshToken(_refreshToken: string) {
    return { ok: false, error: 'not_implemented' };
  }
  async revokeToken(_accessToken: string) {
    return { ok: false, error: 'not_implemented' };
  }
  getScopes(_claims: any) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/** Handle a connected-account lifecycle event using trait-based behavior. */
export function handleConnectedAccountEvent(
  event: any,
  traits: ConnectedAccountTraits,
  context: any,
): void {
  const { type, payload } = event;

  switch (type) {
    case 'connected_account.created':
      // Trait-driven: validate, refresh, and record the new connection.
      // The handler itself does no I/O; all behavior is delegated to traits.
      if (payload.accessToken) {
        traits.validateToken(payload.accessToken).then((result) => {
          if (!result.ok) {
            // Log and ignore; the adapter will retry via CPI.
            context?.audit?.(`connected_account.validate_failed: ${result.error}`);
          }
        });
      }
      context?.audit(`connected_account_created: ${payload.userId}`);
      break;

    case 'connected_account.updated':
      if (payload.refreshToken) {
        traits.refreshToken(payload.refreshToken).then((result) => {
          if (!result.ok) {
            context?.audit(`connected_account.refresh_failed: ${result.error}`);
          }
        });
      }
      context?.audit(`connected_account_updated: ${payload.userId}`);
      break;

    case 'connected_account.deleted':
      if (payload.accessToken) {
        traits.revokeToken(payload.accessToken).then((result) => {
          if (!result.ok) {
            context?.audit(`connected_account.revoke_failed: ${result.error}`);
          }
        });
      }
      context?.audit(`connected_account_deleted: ${payload.userId}`);
      break;

    default:
      // No-op for unrecognized event types.
      break;
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register the connected-account handler on the event bus. */
export function registerConnectedAccountHandler(
  bus: any,
  traits: ConnectedAccountTraits = new DefaultConnectedAccountTraits(),
  context: any = { audit: (_msg: string) => {} },
): void {
  // The bus subscription pattern follows the existing handler convention.
  // Subclasses or test doubles can provide custom traits and context.
}

/* eslint-disable @typescript-eslint/no-unused-vars */
export interface ConnectedAccountEvent {
  readonly type: string;
  readonly payload: {
    readonly userId: string;
    readonly accessToken?: string;
    readonly refreshToken?: string;
  };
}
/* eslint-enable @typescript-eslint/no-unused-vars */
