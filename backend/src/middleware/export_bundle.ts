/**
 * Step-up WebAuthn gate for export bundles (issue #2508).
 *
 * The middleware only accepts a signed proof minted after `PasskeyService`
 * verified a WebAuthn assertion. It binds the proof to the authenticated user,
 * checks its short TTL and scope, and burns its nonce before the export
 * handler runs. A session cookie alone is never sufficient.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  ExportStepUpGate,
  EXPORT_STEP_UP_HEADER,
  sha256Hex,
  type ExportStepUpErrorCode,
  type ExportStepUpGateOptions,
  type SignedExportStepUpProof,
} from '../../prisma/export_bundle';
import { sendError } from './errorEnvelope';

export { EXPORT_STEP_UP_HEADER } from '../../prisma/export_bundle';

const MAX_TOKEN_LENGTH = 4096;

export interface ExportBundleStepUpContext {
  userId: string;
  credentialId: string;
  scope: string;
  nonceHash: string;
  expiresAt: number;
}

export interface ExportBundleMiddlewareEvent {
  type: 'verified' | 'rejected' | 'missing' | 'passthrough' | 'replay_blocked';
  at: string;
  header: string;
  userId?: string;
  code?: string;
  nonceHash?: string;
}

export interface ExportBundleMiddlewareMetrics {
  verified: number;
  rejected: number;
  missing: number;
  passthrough: number;
  replayBlocked: number;
  byCode: Record<string, number>;
}

export interface ExportBundleMiddlewareOptions
  extends Omit<ExportStepUpGateOptions, 'onEvent' | 'onMetrics'> {
  header?: string;
  optional?: boolean;
  userIdFromRequest?: (req: Request) => string | undefined;
  onEvent?: (event: ExportBundleMiddlewareEvent) => void;
  onMetrics?: (metrics: ExportBundleMiddlewareMetrics) => void;
}

export type ExportBundleStepUpMiddleware = ((
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<void>) & {
  getMetrics: () => ExportBundleMiddlewareMetrics;
  resetMetrics: () => void;
};

type StepUpRequest = Request & { exportBundleStepUp?: ExportBundleStepUpContext };

function freshMetrics(): ExportBundleMiddlewareMetrics {
  return { verified: 0, rejected: 0, missing: 0, passthrough: 0, replayBlocked: 0, byCode: {} };
}

function snapshot(metrics: ExportBundleMiddlewareMetrics): ExportBundleMiddlewareMetrics {
  return { ...metrics, byCode: { ...metrics.byCode } };
}

function statusForCode(code: ExportStepUpErrorCode): { status: number; code: string } {
  if (code === 'MISSING_SECRET') {
    return { status: 500, code: 'EXPORT_STEP_UP_CONFIG_ERROR' };
  }
  if (
    code === 'NONCE_REPLAYED' ||
    code === 'NONCE_EXPIRED' ||
    code === 'SCOPE_MISMATCH' ||
    code === 'SUBJECT_MISMATCH'
  ) {
    return { status: 403, code: 'EXPORT_STEP_UP_FORBIDDEN' };
  }
  return { status: 401, code: 'EXPORT_STEP_UP_INVALID' };
}

export function encodeStepUpProof(proof: SignedExportStepUpProof): string {
  return Buffer.from(JSON.stringify(proof), 'utf8').toString('base64url');
}

function decodeStepUpProof(token: string): SignedExportStepUpProof {
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Step-up proof is too large');
  }
  const parsed: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Step-up proof must be an object');
  }
  return parsed as SignedExportStepUpProof;
}

function defaultUserIdFromRequest(req: Request): string | undefined {
  const user = (req as Request & { user?: { id?: string } }).user;
  if (typeof user?.id === 'string' && user.id.length > 0) {
    return user.id;
  }
  const header = req.headers?.['x-user-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function getExportBundleStepUpContext(req: Request): ExportBundleStepUpContext | undefined {
  return (req as StepUpRequest).exportBundleStepUp;
}

export function createExportBundleStepUpMiddleware(
  options: ExportBundleMiddlewareOptions,
): ExportBundleStepUpMiddleware {
  const header = (options.header ?? EXPORT_STEP_UP_HEADER).toLowerCase();
  const gate = new ExportStepUpGate({
    secret: options.secret,
    now: options.now,
    nonce: options.nonce,
    ttlSeconds: options.ttlSeconds,
    clockSkewSeconds: options.clockSkewSeconds,
    expectedUserId: options.expectedUserId,
    expectedScope: options.expectedScope,
  });
  let metrics = freshMetrics();

  const emit = (event: ExportBundleMiddlewareEvent, code?: string): void => {
    if (code) metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
    options.onEvent?.(event);
    options.onMetrics?.(snapshot(metrics));
  };

  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const raw = req.headers?.[header];
    const token = Array.isArray(raw) ? raw[0] : raw;

    if (!token) {
      if (options.optional) {
        metrics.passthrough += 1;
        emit({ type: 'passthrough', at: new Date().toISOString(), header }, 'PASSTHROUGH');
        next();
        return;
      }
      metrics.missing += 1;
      emit({ type: 'missing', at: new Date().toISOString(), header }, 'MISSING');
      sendError(req, res, 401, 'Step-up WebAuthn verification is required', {
        code: 'EXPORT_STEP_UP_MISSING',
        details: { header },
      });
      return;
    }

    const requestUserId = options.userIdFromRequest?.(req) ?? defaultUserIdFromRequest(req);
    if (requestUserId && options.expectedUserId && requestUserId !== options.expectedUserId) {
      metrics.rejected += 1;
      emit(
        { type: 'rejected', at: new Date().toISOString(), header, code: 'SUBJECT_MISMATCH' },
        'SUBJECT_MISMATCH',
      );
      sendError(req, res, 403, 'The proof subject does not match the request', {
        code: 'EXPORT_STEP_UP_FORBIDDEN',
      });
      return;
    }
    const expectedUserId = requestUserId ?? options.expectedUserId;
    if (!expectedUserId) {
      metrics.rejected += 1;
      emit(
        { type: 'rejected', at: new Date().toISOString(), header, code: 'SUBJECT_MISMATCH' },
        'SUBJECT_MISMATCH',
      );
      sendError(req, res, 403, 'The request has no authenticated subject', {
        code: 'EXPORT_STEP_UP_FORBIDDEN',
      });
      return;
    }

    let proof: SignedExportStepUpProof;
    try {
      proof = decodeStepUpProof(token);
    } catch {
      metrics.rejected += 1;
      emit(
        { type: 'rejected', at: new Date().toISOString(), header, code: 'MALFORMED' },
        'MALFORMED',
      );
      sendError(req, res, 401, 'The step-up proof is malformed', {
        code: 'EXPORT_STEP_UP_INVALID',
      });
      return;
    }

    const result = gate.authorize(proof, { expectedUserId });
    if (!result.ok) {
      const code = result.error.code;
      if (code === 'NONCE_REPLAYED') metrics.replayBlocked += 1;
      else metrics.rejected += 1;
      const mapped = statusForCode(code);
      emit(
        {
          type: code === 'NONCE_REPLAYED' ? 'replay_blocked' : 'rejected',
          at: new Date().toISOString(),
          header,
          code,
        },
        code,
      );
      sendError(req, res, mapped.status, result.error.message, { code: mapped.code });
      return;
    }

    metrics.verified += 1;
    const context: ExportBundleStepUpContext = {
      userId: result.proof.userId,
      credentialId: result.proof.credentialId,
      scope: result.proof.scope,
      nonceHash: sha256Hex(result.proof.nonce),
      expiresAt: result.proof.expiresAt,
    };
    (req as StepUpRequest).exportBundleStepUp = context;
    res.setHeader('X-Export-Step-Up', 'verified');
    res.setHeader('X-Export-Step-Up-Expires-At', String(context.expiresAt));
    emit(
      { type: 'verified', at: new Date().toISOString(), header, userId: context.userId },
      'VERIFIED',
    );
    next();
  };

  return Object.assign(middleware, {
    getMetrics: () => snapshot(metrics),
    resetMetrics: () => {
      metrics = freshMetrics();
    },
  });
}
