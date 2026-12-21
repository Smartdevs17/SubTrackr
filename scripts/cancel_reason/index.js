#!/usr/bin/env node
'use strict';

/**
 * Deterministic Replay CLI & Runner for Cancel Reason Event Logs
 * Issue #2407: Ship cancel reason with deterministic replay
 *
 * Reads a JSON array or newline-delimited JSON (NDJSON) cancel reason event log
 * and deterministically replays it, computing a canonical SHA-256 state hash.
 *
 * Zero external dependencies so it can run in any bare Node.js checkout or CI job.
 */

const fs = require('fs');
const crypto = require('crypto');

const CANCEL_REASON_CODES = [
  'too_expensive',
  'not_using',
  'found_alternative',
  'poor_service',
  'missing_features',
  'temporary_pause',
  'billing_issue',
  'other',
];

const VALID_REASONS = new Set(CANCEL_REASON_CODES);
const VALID_ACTIONS = new Set(['record', 'amend', 'reinstate']);
const MAX_NOTE_LENGTH = 500;

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function validateEvent(event, index) {
  if (!event || typeof event !== 'object') {
    return { index, code: 'INVALID_EVENT', message: 'Event must be a non-null object' };
  }
  const eventId = typeof event.eventId === 'string' ? event.eventId.trim() : '';
  if (!eventId) {
    return { index, code: 'MISSING_REQUIRED_FIELD', message: 'eventId is required' };
  }
  if (typeof event.subscriptionId !== 'string' || !event.subscriptionId.trim()) {
    return { eventId, index, code: 'MISSING_REQUIRED_FIELD', message: 'subscriptionId is required' };
  }
  if (typeof event.tenantId !== 'string' || !event.tenantId.trim()) {
    return { eventId, index, code: 'MISSING_REQUIRED_FIELD', message: 'tenantId is required' };
  }
  const action = event.action ?? 'record';
  if (typeof action !== 'string' || !VALID_ACTIONS.has(action)) {
    return { eventId, index, code: 'INVALID_ACTION', message: `Unsupported action: ${String(action)}` };
  }
  if (typeof event.reason !== 'string' || !VALID_REASONS.has(event.reason)) {
    return { eventId, index, code: 'UNKNOWN_REASON', message: `Unsupported cancel reason: ${String(event.reason)}` };
  }
  if (typeof event.recordedAt !== 'string' || Number.isNaN(Date.parse(event.recordedAt))) {
    return { eventId, index, code: 'INVALID_TIMESTAMP', message: `Invalid ISO-8601 recordedAt: ${String(event.recordedAt)}` };
  }
  if (typeof event.sequence !== 'number' || !Number.isInteger(event.sequence) || event.sequence < 0) {
    return { eventId, index, code: 'INVALID_SEQUENCE', message: `sequence must be a non-negative integer` };
  }
  if (
    event.monthlyAmountCents !== undefined &&
    (typeof event.monthlyAmountCents !== 'number' || !Number.isFinite(event.monthlyAmountCents) || event.monthlyAmountCents < 0)
  ) {
    return { eventId, index, code: 'INVALID_AMOUNT', message: `monthlyAmountCents must be a non-negative finite number` };
  }
  return null;
}

function compareEvents(a, b) {
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  const timeDiff = Date.parse(a.recordedAt) - Date.parse(b.recordedAt);
  if (timeDiff !== 0) return timeDiff;
  if (a.eventId < b.eventId) return -1;
  if (a.eventId > b.eventId) return 1;
  return 0;
}

function normalizeNote(note) {
  if (note === undefined) return undefined;
  const trimmed = String(note).trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_NOTE_LENGTH ? trimmed.slice(0, MAX_NOTE_LENGTH) : trimmed;
}

function replayEvents(events, options = {}) {
  const startMs = Date.now();
  const rejectedEvents = [];
  const validEvents = [];

  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i];
    const rejection = validateEvent(raw, i);
    if (rejection) {
      rejectedEvents.push(rejection);
      continue;
    }
    if (options.tenantId && raw.tenantId.trim() !== options.tenantId) {
      continue;
    }
    validEvents.push({
      ...raw,
      eventId: raw.eventId.trim(),
      subscriptionId: raw.subscriptionId.trim(),
      tenantId: raw.tenantId.trim(),
      action: raw.action ?? 'record',
      note: normalizeNote(raw.note),
      currency: (raw.currency ?? 'USD').trim().toUpperCase(),
      recordedAt: new Date(raw.recordedAt).toISOString(),
    });
  }

  validEvents.sort(compareEvents);

  const seenEventIds = new Set();
  const seenIdempotencyKeys = new Set();
  const activeMap = new Map();
  let appliedCount = 0;
  let duplicateCount = 0;
  let reinstatedCount = 0;

  for (const evt of validEvents) {
    if (
      seenEventIds.has(evt.eventId) ||
      (evt.idempotencyKey && seenIdempotencyKeys.has(evt.idempotencyKey))
    ) {
      duplicateCount += 1;
      continue;
    }
    seenEventIds.add(evt.eventId);
    if (evt.idempotencyKey) {
      seenIdempotencyKeys.add(evt.idempotencyKey);
    }

    const existing = activeMap.get(evt.subscriptionId);
    if (evt.action === 'reinstate') {
      if (existing) {
        activeMap.delete(evt.subscriptionId);
        reinstatedCount += 1;
      }
      appliedCount += 1;
      continue;
    }

    if (evt.action === 'amend' && existing) {
      activeMap.set(evt.subscriptionId, {
        ...existing,
        reason: evt.reason,
        note: evt.note !== undefined ? evt.note : existing.note,
        planId: evt.planId ?? existing.planId,
        monthlyAmountCents:
          evt.monthlyAmountCents !== undefined
            ? Math.round(evt.monthlyAmountCents)
            : existing.monthlyAmountCents,
        currency: evt.currency ?? existing.currency,
        recordedAt: evt.recordedAt,
        lastEventId: evt.eventId,
        lastSequence: evt.sequence,
        amendmentCount: existing.amendmentCount + 1,
      });
      appliedCount += 1;
      continue;
    }

    activeMap.set(evt.subscriptionId, {
      subscriptionId: evt.subscriptionId,
      tenantId: evt.tenantId,
      reason: evt.reason,
      note: evt.note,
      planId: evt.planId,
      monthlyAmountCents:
        evt.monthlyAmountCents !== undefined ? Math.round(evt.monthlyAmountCents) : 0,
      currency: evt.currency ?? 'USD',
      recordedAt: evt.recordedAt,
      lastEventId: evt.eventId,
      lastSequence: evt.sequence,
      amendmentCount: existing ? existing.amendmentCount + 1 : 0,
    });
    appliedCount += 1;
  }

  const sortedSubIds = Array.from(activeMap.keys()).sort();
  const activeCancellations = {};
  const byReason = {};
  for (const code of CANCEL_REASON_CODES) {
    byReason[code] = { reason: code, count: 0, totalMrrLostCents: 0, share: 0 };
  }

  let totalMrrLostCents = 0;
  for (const subId of sortedSubIds) {
    const entry = activeMap.get(subId);
    activeCancellations[subId] = entry;
    byReason[entry.reason].count += 1;
    byReason[entry.reason].totalMrrLostCents += entry.monthlyAmountCents;
    totalMrrLostCents += entry.monthlyAmountCents;
  }

  const activeTotal = sortedSubIds.length;
  for (const code of CANCEL_REASON_CODES) {
    byReason[code].share =
      activeTotal > 0 ? Number((byReason[code].count / activeTotal).toFixed(4)) : 0;
  }

  const stateHash = crypto
    .createHash('sha256')
    .update(canonicalJson({ activeCancellations, byReason, totalMrrLostCents }))
    .digest('hex');

  const status =
    validEvents.length === 0 && rejectedEvents.length === 0
      ? 'empty'
      : rejectedEvents.length > 0
        ? 'partial'
        : 'ok';

  return {
    status,
    stateHash,
    totalEvents: events.length,
    appliedCount,
    duplicateCount,
    reinstatedCount,
    rejectedEvents,
    activeCancellations,
    byReason,
    totalMrrLostCents,
    durationMs: Date.now() - startMs,
  };
}

function parseEventInput(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new Error('Expected a JSON array of cancel reason events');
    }
    return parsed;
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid NDJSON on line ${idx + 1}: ${err.message}`);
      }
    });
}

function parseArgs(argv) {
  const opts = {
    input: null,
    tenantId: undefined,
    expectedHash: undefined,
    verify: false,
    strict: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--input' || arg === '-i') {
      opts.input = argv[++i];
    } else if (arg === '--tenant') {
      opts.tenantId = argv[++i];
    } else if (arg === '--expected-hash') {
      opts.expectedHash = argv[++i];
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(
    [
      'Usage: node scripts/cancel_reason/index.js --input <file> [options]',
      '',
      'Options:',
      '  -i, --input <file>        Path to JSON array or NDJSON event log',
      '      --tenant <tenantId>   Filter replay to a single tenant',
      '      --verify              Assert forward and reversed replay produce identical stateHash',
      '      --expected-hash <sha> Assert resulting stateHash matches expected SHA-256 hex',
      '      --strict              Exit non-zero if any events are rejected',
      '      --json                Output full replay result as JSON',
      '  -h, --help                Show this help message',
    ].join('\n'),
  );
}

function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (!opts.input) {
    throw new Error('Missing required --input <file> argument (use --help for usage)');
  }

  const rawText = fs.readFileSync(opts.input, 'utf8');
  const events = parseEventInput(rawText);
  const result = replayEvents(events, { tenantId: opts.tenantId });

  let deterministic = true;
  if (opts.verify) {
    const reversed = replayEvents([...events].reverse(), { tenantId: opts.tenantId });
    deterministic = result.stateHash === reversed.stateHash;
  }

  const hashMatched = !opts.expectedHash || result.stateHash === opts.expectedHash;

  const output = {
    ...result,
    deterministic,
    expectedHashMatched: hashMatched,
  };

  if (opts.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(
      JSON.stringify({
        event: 'cancel_reason.cli.replay',
        status: result.status,
        stateHash: result.stateHash,
        appliedCount: result.appliedCount,
        duplicateCount: result.duplicateCount,
        rejectedCount: result.rejectedEvents.length,
        totalMrrLostCents: result.totalMrrLostCents,
        deterministic,
        expectedHashMatched: hashMatched,
        durationMs: result.durationMs,
      }),
    );
  }

  if (!deterministic || !hashMatched) {
    return 2;
  }
  if (opts.strict && result.rejectedEvents.length > 0) {
    return 1;
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'cancel_reason.cli.error', message: err.message }));
    process.exitCode = 1;
  }
}

module.exports = {
  CANCEL_REASON_CODES,
  canonicalJson,
  validateEvent,
  compareEvents,
  replayEvents,
  parseEventInput,
  parseArgs,
  runCli,
};
