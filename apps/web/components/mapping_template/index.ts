/**
 * Mapping template web view-model adapter (issue #2455).
 *
 * The strategy-pattern dispatch domain lives in
 * `backend/src/middleware/mapping_template.ts`. This module only turns the
 * registry descriptors and a dispatch result into immutable view state for the
 * template picker and preview table; it performs no I/O and imports no UI
 * framework.
 */

import {
  createDefaultMappingTemplateRegistry,
  MappingTemplateError,
  MAPPING_TEMPLATE_HEADER,
  type MappedSubscription,
  type MappingDispatchResult,
  type MappingIssue,
  type MappingRecordResult,
  type MappingTemplateDescriptor,
  type MappingTemplateRegistry,
} from '../../../../backend/src/middleware/mapping_template';

export {
  createDefaultMappingTemplateRegistry,
  createFieldMappingStrategy,
  getMappingTemplateContext,
  MappingTemplateError,
  MappingTemplateRegistry,
  MAPPING_TEMPLATE_HEADER,
  parseAmountToMinor,
  parseBillingCycle,
  parseCurrencyCode,
  parseIsoDate,
  type FieldMappingStrategyConfig,
  type MappedSubscription,
  type MappingDefaults,
  type MappingDispatchResult,
  type MappingFieldSpec,
  type MappingIssue,
  type MappingRecordResult,
  type MappingTemplateDescriptor,
  type MappingTemplateStrategy,
} from '../../../../backend/src/middleware/mapping_template';

/** Shared registry of the built-in templates; deterministic and I/O-free. */
export const defaultMappingTemplateRegistry: MappingTemplateRegistry =
  createDefaultMappingTemplateRegistry();

export type MappingTemplateStatus = 'idle' | 'editing' | 'previewing' | 'ready' | 'error';

export interface MappingTemplatePreviewRow {
  readonly index: number;
  readonly status: 'mapped' | 'rejected';
  readonly summary: string;
  readonly issues: readonly MappingIssue[];
  readonly record?: MappedSubscription;
}

export interface MappingTemplateViewState {
  readonly status: MappingTemplateStatus;
  readonly templates: readonly MappingTemplateDescriptor[];
  readonly selectedTemplateId: string | null;
  readonly result: MappingDispatchResult | null;
  readonly previewRows: readonly MappingTemplatePreviewRow[];
  readonly error: string | null;
}

export type MappingTemplateAction =
  | { readonly type: 'select-template'; readonly templateId: string }
  | { readonly type: 'preview-start' }
  | { readonly type: 'preview-success'; readonly result: MappingDispatchResult }
  | { readonly type: 'preview-failure'; readonly error: string }
  | { readonly type: 'clear' };

export function createInitialMappingTemplateState(
  registry: MappingTemplateRegistry = defaultMappingTemplateRegistry
): MappingTemplateViewState {
  return {
    status: 'idle',
    templates: registry.list(),
    selectedTemplateId: null,
    result: null,
    previewRows: [],
    error: null,
  };
}

/** Format an amount held in minor units, e.g. `formatMappedAmount(1299, 'usd')` → `USD 12.99`. */
export function formatMappedAmount(amountMinor: number, currency: string): string {
  const sign = amountMinor < 0 ? '-' : '';
  const whole = Math.floor(Math.abs(amountMinor) / 100);
  const cents = String(Math.abs(amountMinor) % 100).padStart(2, '0');
  return `${sign}${currency.toUpperCase()} ${whole}.${cents}`;
}

export function formatMappedSubscription(record: MappedSubscription): string {
  const status = record.status ? ` (${record.status})` : '';
  return `${record.name} — ${formatMappedAmount(record.amountMinor, record.currency)} / ${record.cycle}${status}`;
}

export function toPreviewRow(row: MappingRecordResult): MappingTemplatePreviewRow {
  if (row.status === 'mapped' && row.record) {
    return Object.freeze({
      index: row.index,
      status: 'mapped' as const,
      summary: formatMappedSubscription(row.record),
      issues: Object.freeze([]),
      record: row.record,
    });
  }
  const codes = row.issues.map((issue) => issue.code).join(', ') || 'UNKNOWN';
  return Object.freeze({
    index: row.index,
    status: 'rejected' as const,
    summary: `Row ${row.index + 1} rejected (${codes})`,
    issues: Object.freeze([...row.issues]),
  });
}

export function reduceMappingTemplateState(
  state: MappingTemplateViewState,
  action: MappingTemplateAction
): MappingTemplateViewState {
  switch (action.type) {
    case 'select-template':
      if (!state.templates.some((template) => template.id === action.templateId)) {
        return state;
      }
      return {
        ...state,
        status: 'editing',
        selectedTemplateId: action.templateId,
        result: null,
        previewRows: [],
        error: null,
      };
    case 'preview-start':
      if (!state.selectedTemplateId) return state;
      return { ...state, status: 'previewing', error: null };
    case 'preview-success':
      return {
        ...state,
        status: 'ready',
        selectedTemplateId: action.result.templateId,
        result: action.result,
        previewRows: action.result.rows.map(toPreviewRow),
        error: null,
      };
    case 'preview-failure':
      return {
        ...state,
        status: 'error',
        result: null,
        previewRows: [],
        error: action.error,
      };
    case 'clear':
      return {
        status: 'idle',
        templates: state.templates,
        selectedTemplateId: null,
        result: null,
        previewRows: [],
        error: null,
      };
    default:
      return state;
  }
}

/**
 * Dispatch sample records through the registry and return the matching state
 * action, so a component can do `dispatch(previewMappingTemplate(id, rows))`.
 */
export function previewMappingTemplate(
  templateId: string,
  records: readonly unknown[],
  options: { readonly registry?: MappingTemplateRegistry } = {}
): MappingTemplateAction {
  const registry = options.registry ?? defaultMappingTemplateRegistry;
  try {
    return { type: 'preview-success', result: registry.dispatch(templateId, records) };
  } catch (error) {
    const message =
      error instanceof MappingTemplateError || error instanceof Error
        ? error.message
        : String(error);
    return { type: 'preview-failure', error: message };
  }
}

/** Rows that mapped cleanly, in source order. */
export function mappedPreviewRows(state: MappingTemplateViewState): MappingTemplatePreviewRow[] {
  return state.previewRows.filter((row) => row.status === 'mapped');
}

/** Rows rejected with typed issues, in source order. */
export function rejectedPreviewRows(state: MappingTemplateViewState): MappingTemplatePreviewRow[] {
  return state.previewRows.filter((row) => row.status === 'rejected');
}

/** Header a client sends so the backend middleware resolves the same strategy. */
export const MAPPING_TEMPLATE_REQUEST_HEADER = MAPPING_TEMPLATE_HEADER;
