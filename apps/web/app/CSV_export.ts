/**
 * Web CSV export entrypoint (issue #2420).
 *
 * Adapts the canonical CSV export worker into an immutable UI state machine
 * with form mapping, jurisdictional formatting, and display utilities. All
 * validation, formatting, and persistence stay behind the worker boundary.
 */

import {
  createCsvExportJob,
  resolveJurisdiction,
  CSV_EXPORT_FORMATS,
  type CsvExportJob,
  type CsvExportPayload,
  type CsvExportResult,
} from '../../../workers/src/jobs/CSV_export';

export type CsvExportScreenStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface CsvExportScreenState {
  readonly status: CsvExportScreenStatus;
  readonly csv: string | null;
  readonly byteLength: number | null;
  readonly jurisdiction: string | null;
  readonly error: string | null;
}

export type CsvExportScreenAction =
  | { readonly type: 'export'; readonly payload: CsvExportPayload }
  | { readonly type: 'success'; readonly csv: string; readonly byteLength: number; readonly jurisdiction: string }
  | { readonly type: 'failure'; readonly code: string; readonly retryable: boolean }
  | { readonly type: 'error'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialCsvExportScreenState(): CsvExportScreenState {
  return { status: 'idle', csv: null, byteLength: null, jurisdiction: null, error: null };
}

export function reduceCsvExportScreenState(
  state: CsvExportScreenState,
  action: CsvExportScreenAction,
): CsvExportScreenState {
  switch (action.type) {
    case 'export':
      return { ...state, status: 'loading', error: null };
    case 'success':
      return { ...state, status: 'ready', csv: action.csv, byteLength: action.byteLength, jurisdiction: action.jurisdiction, error: null };
    case 'failure':
      return { ...state, status: 'error', error: `${action.code} (retryable: ${action.retryable})` };
    case 'error':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialCsvExportScreenState();
    default:
      return state;
  }
}

export interface CsvExportFormValues {
  readonly userId: string;
  readonly origin?: string;
  readonly recordCount?: number;
}

export function buildCsvExportPayload(values: CsvExportFormValues, records: readonly Record<string, unknown>[]): CsvExportPayload {
  const origin = values.origin;
  const jurisdiction = resolveJurisdiction(origin);
  return {
    requestId: `csv-export-${Date.now()}`,
    userId: values.userId,
    jurisdiction,
    records,
    origin,
  };
}

export function csvExportErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatCsvSize(byteLength: number | null): string {
  if (byteLength === null || byteLength <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = byteLength;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  return `${Math.round(size)} ${units[unitIndex]}`;
}

export function getJurisdictionFormat(jurisdiction: string) {
  const j = jurisdiction as keyof typeof CSV_EXPORT_FORMATS;
  return CSV_EXPORT_FORMATS[j] ?? CSV_EXPORT_FORMATS.get('UNKNOWN')!;
}

export function createWebCsvExportJob(deps: { store?: NonNullable<Parameters<typeof createCsvExportJob>[0]>['store']; observability?: NonNullable<Parameters<typeof createCsvExportJob>[0]>['observability']; now?: NonNullable<Parameters<typeof createCsvExportJob>[0]>['now'] } = {}): CsvExportJob {
  return createCsvExportJob(deps);
}

export type { CsvExportResult, CsvExportPayload };
