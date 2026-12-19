import {
  CalendarSyncService,
  type RemoteChange,
} from '../../../../backend/calendar/domain/CalendarSyncService';
import {
  authenticateCalendarSyncRequest,
  type AuthLikeRequest,
  type CalendarSyncAuthOptions,
} from '../../../../backend/src/middleware/calendar_sync';

export interface CalendarSyncJobPayload {
  connectionId: string;
  remoteChanges?: RemoteChange[];
  /**
   * Caller identity/claims context. The job MUST only run for an authenticated,
   * authorized caller (audience+issuer+scope validated) and a matching origin
   * when present.
   */
  request: AuthLikeRequest;
}

export interface CalendarSyncJobResult {
  ok: boolean;
  status: number;
  error?: string;
  synced?: { pushed: number; pulled: number; conflicts: number; errors: number };
}

/**
 * Calendar sync job with audience/origin/claims hardening.
 * - Rejects missing/invalid/expired tokens, wrong audience/issuer, missing scope.
 * - Rejects disallowed Origin (browser CSRF/confused-deputy protection).
 * - Enforces tenant/user binding: token subject must own the connection.
 */
export async function runCalendarSyncJob(
  payload: CalendarSyncJobPayload,
  deps: { syncService: CalendarSyncService; auth: CalendarSyncAuthOptions }
): Promise<CalendarSyncJobResult> {
  const auth = await authenticateCalendarSyncRequest(payload.request, deps.auth);
  if (!auth.ok || !auth.identity) {
    return { ok: false, status: auth.status, error: auth.error || 'unauthorized' };
  }

  const conn = deps.syncService.getConnection(payload.connectionId);
  if (!conn) return { ok: false, status: 404, error: 'connection_not_found' };

  // Bind token identity to the resource owner (prevents cross-tenant/user replay).
  if (conn.userId !== auth.identity.userId) {
    return { ok: false, status: 403, error: 'forbidden_owner_mismatch' };
  }
  // Optional tenant binding when both sides present.
  const requestedTenant = payload.request.headers?.['x-tenant-id'] as string | undefined;
  if (auth.identity.tenantId && requestedTenant && auth.identity.tenantId !== requestedTenant) {
    return { ok: false, status: 403, error: 'tenant_mismatch' };
  }

  const result = deps.syncService.fullSync(payload.connectionId, payload.remoteChanges ?? []);
  return {
    ok: true,
    status: 200,
    synced: {
      pushed: result.pushed,
      pulled: result.pulled,
      conflicts: result.conflicts.length,
      errors: result.errors.length,
    },
  };
}
