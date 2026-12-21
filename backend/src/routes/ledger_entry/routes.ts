import { LedgerError, type LedgerEntryService, type LedgerErrorCode } from './ledger';

export interface LedgerRouteRequest {
  body?: unknown;
  params?: Record<string, unknown>;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface LedgerRouteResponse {
  status(code: number): LedgerRouteResponse;
  json(body: unknown): void;
}

type Handler = (req: LedgerRouteRequest, res: LedgerRouteResponse) => Promise<void> | void;

export interface LedgerRouter {
  post(path: string, handler: Handler): void;
  get(path: string, handler: Handler): void;
}

export interface LedgerRouteOptions {
  service: LedgerEntryService;
  basePath?: string;
}

const STATUS_BY_CODE: Record<LedgerErrorCode, number> = {
  INVALID_ENTRY: 400,
  INVALID_EVIDENCE: 400,
  INVALID_WRITER: 400,
  INVALID_SIGNATURE: 401,
  UNKNOWN_WRITER: 403,
  WRITER_SLASHED: 403,
  EQUIVOCATION: 409,
  SEQUENCE_GAP: 409,
  DUPLICATE_REFERENCE: 409,
};

function sendError(req: LedgerRouteRequest, res: LedgerRouteResponse, error: unknown): void {
  if (error instanceof LedgerError) {
    res.status(STATUS_BY_CODE[error.code]).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.issues.length > 0 ? { issues: error.issues } : {}),
        ...(error.evidenceId ? { evidenceId: error.evidenceId } : {}),
      },
    });
    return;
  }
  req.log?.error('ledger_entry.route.failed', { error: String(error) });
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'internal error' } });
}

function param(req: LedgerRouteRequest, name: string): string | undefined {
  const value = req.params?.[name];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}

/**
 * Mounts:
 * - `POST /ledger/entries`                 post a signed entry
 * - `POST /ledger/evidence`                submit slashing evidence
 * - `GET  /ledger/writers/:writerId`       writer status (active / slashed)
 * - `GET  /ledger/evidence/:evidenceId`    stored slashing evidence
 * - `GET  /ledger/chain`                   sealed chain for offline audit
 *
 * Mount `GET /ledger/chain` behind admin authentication: it exposes every entry.
 */
export function registerLedgerEntryRoutes(router: LedgerRouter, options: LedgerRouteOptions): void {
  const { service } = options;
  const base = options.basePath ?? '/ledger';

  router.post(`${base}/entries`, (req, res) => {
    try {
      const result = service.post(req.body);
      req.log?.info('ledger_entry.route.posted', {
        writerId: result.writerId,
        seq: result.seq,
        replayed: result.replayed,
      });
      res.status(result.replayed ? 200 : 201).json({ data: result });
    } catch (error) {
      if (error instanceof LedgerError) {
        req.log?.warn('ledger_entry.route.rejected', {
          code: error.code,
          ...(error.evidenceId ? { evidenceId: error.evidenceId } : {}),
        });
      }
      sendError(req, res, error);
    }
  });

  router.post(`${base}/evidence`, (req, res) => {
    try {
      const { evidence, alreadySlashed } = service.submitEvidence(req.body);
      req.log?.warn('ledger_entry.route.evidence_accepted', {
        writerId: evidence.writerId,
        evidenceId: evidence.id,
        alreadySlashed,
      });
      res.status(alreadySlashed ? 200 : 201).json({
        data: {
          evidenceId: evidence.id,
          writerId: evidence.writerId,
          seq: evidence.seq,
          alreadySlashed,
        },
      });
    } catch (error) {
      sendError(req, res, error);
    }
  });

  router.get(`${base}/writers/:writerId`, (req, res) => {
    const writerId = param(req, 'writerId');
    const writer = writerId ? service.getWriter(writerId) : undefined;
    if (!writer) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Writer not found' } });
      return;
    }
    res.status(200).json({ data: writer });
  });

  router.get(`${base}/evidence/:evidenceId`, (req, res) => {
    const evidenceId = param(req, 'evidenceId');
    const evidence = evidenceId ? service.getEvidence(evidenceId) : undefined;
    if (!evidence) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Evidence not found' } });
      return;
    }
    res.status(200).json({ data: evidence });
  });

  router.get(`${base}/chain`, (_req, res) => {
    const report = service.verify();
    res.status(200).json({
      data: service.exportChain(),
      meta: { headHash: report.headHash, entries: report.entriesChecked, valid: report.valid },
    });
  });
}
