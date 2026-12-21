/**
 * Household bundle route with defense-in-depth size ceilings (issue #2507).
 *
 * The declared `Content-Length` is checked before any byte is read, the stream
 * reader enforces the same ceiling in case the header lies, and the validator
 * checks the canonical bundle size and membership rules. Nothing is parsed
 * until all three ceilings agree.
 */

import type { Request, Response } from 'express';
import {
  DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES,
  DEFAULT_MAX_HOUSEHOLD_MEMBERS,
  parseContentLength,
  validateHouseholdBundle,
  type NormalizedHouseholdBundle,
} from '../../../packages/subscriptions/household_bundle';
import { sendError } from '../../middleware/errorEnvelope';

export {
  HOUSEHOLD_BUNDLE_HEADER,
  parseContentLength,
  validateHouseholdBundle,
} from '../../../packages/subscriptions/household_bundle';

export const DEFAULT_HOUSEHOLD_BUNDLE_PATH = '/household-bundle';

export interface HouseholdBundleRequest {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  url?: string;
  on(event: string, listener: (...args: unknown[]) => void): this;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
  destroyed?: boolean;
}

export interface HouseholdBundleResponse {
  status(code: number): HouseholdBundleResponse;
  json(body: unknown): void;
  setHeader?(name: string, value: string): void;
}

export interface HouseholdBundleRouteLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface HouseholdBundleRouteEvent {
  type: 'accepted' | 'rejected';
  at: string;
  path: string;
  code?: string;
  bytes?: number;
  memberCount?: number;
}

export interface HouseholdBundleRouteMetrics {
  accepted: number;
  rejected: number;
  bytesRead: number;
  byCode: Record<string, number>;
}

export interface HouseholdBundleRouteDeps {
  path?: string;
  maxBytes?: number;
  maxMembers?: number;
  onBundle?: (
    result: { bundle: NormalizedHouseholdBundle; byteLength: number },
    context: { req: HouseholdBundleRequest },
  ) => void | Promise<void>;
  logger?: HouseholdBundleRouteLogger;
  onEvent?: (event: HouseholdBundleRouteEvent) => void;
  onMetrics?: (metrics: HouseholdBundleRouteMetrics) => void;
}

export interface HouseholdBundleRouter {
  path: string;
  handle(req: HouseholdBundleRequest, res: HouseholdBundleResponse): Promise<boolean>;
  getMetrics(): HouseholdBundleRouteMetrics;
  resetMetrics(): void;
}

const noopLogger: HouseholdBundleRouteLogger = {
  warn: () => undefined,
  error: () => undefined,
};

function freshMetrics(): HouseholdBundleRouteMetrics {
  return { accepted: 0, rejected: 0, bytesRead: 0, byCode: {} };
}

function snapshot(metrics: HouseholdBundleRouteMetrics): HouseholdBundleRouteMetrics {
  return { ...metrics, byCode: { ...metrics.byCode } };
}

function readBoundedBody(req: HouseholdBundleRequest, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let done = false;

    const cleanup = (): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };
    const finish = (): void => {
      if (done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: unknown): void => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      received += buffer.length;
      if (received > maxBytes) {
        done = true;
        cleanup();
        reject(new Error('household bundle body exceeds the ceiling'));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => finish();
    const onError = (error: unknown): void => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export function createHouseholdBundleRouter(
  deps: HouseholdBundleRouteDeps = {},
): HouseholdBundleRouter {
  const path = deps.path ?? DEFAULT_HOUSEHOLD_BUNDLE_PATH;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES;
  const maxMembers = deps.maxMembers ?? DEFAULT_MAX_HOUSEHOLD_MEMBERS;
  const logger = deps.logger ?? noopLogger;
  let metrics = freshMetrics();

  const emit = (event: HouseholdBundleRouteEvent, code?: string): void => {
    if (code) metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
    deps.onEvent?.(event);
    deps.onMetrics?.(snapshot(metrics));
  };

  const rejectRequest = (
    req: HouseholdBundleRequest,
    res: HouseholdBundleResponse,
    status: number,
    code: string,
    message: string,
    details?: Record<string, string>,
  ): boolean => {
    metrics.rejected += 1;
    logger.warn(`[household-bundle] ${code}`, { path, status });
    emit({ type: 'rejected', at: new Date().toISOString(), path, code }, code);
    sendError(req as unknown as Request, res as unknown as Response, status, message, {
      code,
      ...(details ? { details } : {}),
    });
    return true;
  };

  const handle = async (
    req: HouseholdBundleRequest,
    res: HouseholdBundleResponse,
  ): Promise<boolean> => {
    if (req.method && req.method.toUpperCase() !== 'POST') {
      return rejectRequest(
        req,
        res,
        405,
        'HOUSEHOLD_BUNDLE_METHOD',
        'Use POST for household bundles',
      );
    }

    const declared = parseContentLength(req.headers?.['content-length']);
    if (declared === null) {
      return rejectRequest(
        req,
        res,
        411,
        'HOUSEHOLD_BUNDLE_LENGTH_REQUIRED',
        'A valid Content-Length is required',
      );
    }
    if (declared > maxBytes) {
      res.setHeader?.('X-Household-Bundle-Limit', String(maxBytes));
      return rejectRequest(
        req,
        res,
        413,
        'PAYLOAD_TOO_LARGE',
        `Household bundle exceeds ${maxBytes} bytes`,
        { limit: String(maxBytes), received: String(declared) },
      );
    }

    let raw: Buffer;
    try {
      raw = await readBoundedBody(req, maxBytes);
    } catch (error) {
      logger.error('[household-bundle] body read failed', {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      return rejectRequest(
        req,
        res,
        413,
        'PAYLOAD_TOO_LARGE',
        `Household bundle exceeds ${maxBytes} bytes`,
      );
    }
    metrics.bytesRead += raw.length;

    if (raw.length !== declared) {
      return rejectRequest(
        req,
        res,
        400,
        'HOUSEHOLD_BUNDLE_LENGTH_MISMATCH',
        'Content-Length does not match the request body',
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return rejectRequest(
        req,
        res,
        400,
        'HOUSEHOLD_BUNDLE_INVALID_JSON',
        'Body is not valid JSON',
      );
    }

    const validation = validateHouseholdBundle(parsed, {
      maxBytes,
      maxMembers,
      declaredContentLength: declared,
      actualContentLength: raw.length,
    });
    if (!validation.valid || !validation.bundle || validation.byteLength === undefined) {
      return rejectRequest(
        req,
        res,
        422,
        'HOUSEHOLD_BUNDLE_INVALID',
        'Household bundle failed validation',
        { codes: validation.issues.map((item) => item.code).join(',') },
      );
    }

    try {
      await deps.onBundle?.(
        { bundle: validation.bundle, byteLength: validation.byteLength },
        { req },
      );
    } catch (error) {
      logger.error('[household-bundle] consumer failed', {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      return rejectRequest(
        req,
        res,
        500,
        'HOUSEHOLD_BUNDLE_CONSUMER_FAILED',
        'Bundle could not be saved',
      );
    }

    metrics.accepted += 1;
    res.setHeader?.('X-Household-Bundle-Bytes', String(validation.byteLength));
    emit(
      {
        type: 'accepted',
        at: new Date().toISOString(),
        path,
        bytes: raw.length,
        memberCount: validation.bundle.members.length,
      },
      'ACCEPTED',
    );
    res.status(200).json({
      success: true,
      data: { bundle: validation.bundle, byteLength: validation.byteLength },
    });
    return true;
  };

  return {
    path,
    handle,
    getMetrics: () => snapshot(metrics),
    resetMetrics: () => {
      metrics = freshMetrics();
    },
  };
}
