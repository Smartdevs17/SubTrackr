import {
  parseCsvWithCeilings,
  type CsvImporterMetrics,
  type CsvImporterPolicy,
  type CsvImportResult,
} from '../../../packages/categorization/CSV_importer/index';

export type CsvImporterState =
  | { status: 'idle'; fileName?: string }
  | { status: 'ready'; fileName: string; bytes: number; contentLengthBytes: number }
  | { status: 'error'; fileName?: string; bytes?: number; message: string; code?: string }
  | { status: 'parsed'; fileName: string; result: CsvImportResult };

export interface CsvImporterFile {
  name: string;
  size: number;
  text(): Promise<string>;
}

export interface CsvImporterControllerOptions {
  policy?: Partial<CsvImporterPolicy>;
  metrics?: CsvImporterMetrics;
  onEvent?: (event: { type: 'accepted' | 'rejected'; fileName?: string; bytes?: number; code?: string }) => void;
}

export function createCsvImporterController(options: CsvImporterControllerOptions = {}) {
  let state: CsvImporterState = { status: 'idle' };

  return {
    getState(): CsvImporterState {
      return state;
    },
    async selectFile(file: CsvImporterFile | null | undefined): Promise<CsvImporterState> {
      if (!file) {
        state = { status: 'idle' };
        return state;
      }
      try {
        if (options.policy?.maxContentLengthBytes && file.size > options.policy.maxContentLengthBytes) {
          const err = {
            type: 'rejected' as const,
            fileName: file.name,
            bytes: file.size,
            code: 'CONTENT_LENGTH_EXCEEDED',
          };
          options.metrics?.increment('csv_import.ui_rejected_total', 1, { reason: 'declared_size' });
          options.onEvent?.(err);
          state = {
            status: 'error',
            fileName: file.name,
            bytes: file.size,
            code: 'CONTENT_LENGTH_EXCEEDED',
            message: 'Selected CSV exceeds the maximum allowed size.',
          };
          return state;
        }

        const content = await file.text();
        const result = parseCsvWithCeilings(
          { content, contentLengthBytes: file.size, source: 'web_csv_importer' },
          { policy: options.policy, metrics: options.metrics },
        );
        options.onEvent?.({ type: 'accepted', fileName: file.name, bytes: file.size });
        state = { status: 'parsed', fileName: file.name, result };
        return state;
      } catch (error) {
        const code = (error as { code?: string }).code;
        options.metrics?.increment('csv_import.ui_rejected_total', 1, { reason: code ?? 'unknown' });
        options.onEvent?.({ type: 'rejected', fileName: file.name, bytes: file.size, code });
        state = {
          status: 'error',
          fileName: file.name,
          bytes: file.size,
          code,
          message: error instanceof Error ? error.message : 'Unable to import CSV.',
        };
        return state;
      }
    },
    reset(): void {
      state = { status: 'idle' };
    },
  };
}
