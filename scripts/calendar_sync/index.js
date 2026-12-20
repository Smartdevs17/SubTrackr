// Calendar sync transition guards script
// Addresses issue #2435: Collapse calendar sync with explicit transition guards

const { CalendarSyncAuthOptions, calendarSyncAuthDefaults, authenticateCalendarSyncRequest } = require('../../backend/dist/middleware/calendar_sync');
const { Pool } = require('pg');

/**
 * Build auth options from environment with explicit transition guards.
 */
function buildAuthOptions(env) {
  const allowedOrigins = (env.CALENDAR_SYNC_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const issuers = (env.CALENDAR_SYNC_ISSUERS || env.JWT_ISSUER || '').split(',').map(s => s.trim()).filter(Boolean);
  const audience = (env.CALENDAR_SYNC_AUDIENCE || 'subtrackr-calendar-sync').split(',').map(s => s.trim()).filter(Boolean);

  return {
    audience,
    issuers,
    allowedOrigins,
    requiredScopes: ['calendar:sync'],
    // Explicit transition guards - each guard is a named check with a clear error path
    transitionGuards: {
      origin: { allowedOrigins, message: 'origin_not_allowed' },
      bearerToken: { message: 'missing_token' },
      audienceIssuer: { message: 'invalid_audience' },
      expiry: { message: 'token_expired' },
      notBefore: { message: 'token_not_yet_valid' },
      issuer: { message: 'invalid_issuer' },
      scope: { message: 'insufficient_scope' },
    },
  };
}

/**
 * Run calendar sync with explicit transition guards.
 * Each guard checks a specific aspect and provides a distinct error code.
 */
async function runCalendarSync(token, env, requestOrigin) {
  const opts = buildAuthOptions(env);

  const req = {
    headers: {
      origin: requestOrigin,
      authorization: `Bearer ${token}`,
    },
    ip: '',
    socket: { remoteAddress: '' },
  };

  const result = await authenticateCalendarSyncRequest(req, opts);

  if (!result.ok) {
    const guardMap = opts.transitionGuards;
    // Map error to guard message
    const guardMessage = guardMap[result.error] || result.error;
    return { success: false, error: guardMessage, status: result.status };
  }

  return { success: true, identity: result.identity };
}

module.exports = { buildAuthOptions, runCalendarSync };
