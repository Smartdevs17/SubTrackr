/**
 * ml-service/app/connected_account
 *
 * Issue #2434: Rebase connected account into a trait-based adapter.
 *
 * Provides a trait-based adapter for connected account operations that can
 * be swapped between implementations (e.g. stub for tests, real OAuth adapter
 * for production). All methods are pure/synchronous where possible and follow
 * the same interface as the worker-side traits.
 */

// ---------------------------------------------------------------------------
// Trait interface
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

// ---------------------------------------------------------------------------
// Default stub traits (no I/O, records intent only)
// ---------------------------------------------------------------------------

/** Default no-op traits that record intent without external I/O. */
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
// Traits factory
// ---------------------------------------------------------------------------

/** Create a traits instance from an adapter config. */
export function createConnectedAccountTraits(
  adapter: {
    validateToken: (token: string) => Promise<{ ok: boolean; claims?: any; error?: string }>;
    refreshToken: (refreshToken: string) => Promise<{ ok: boolean; newAccessToken?: string; error?: string }>;
    revokeToken: (accessToken: string) => Promise<{ ok: boolean; error?: string }>;
    getScopes: (claims: any) => string[];
  },
): ConnectedAccountTraits {
  return {
    validateToken: adapter.validateToken,
    refreshToken: adapter.refreshToken,
    revokeToken: adapter.revokeToken,
    getScopes: adapter.getScopes,
  };
}
