/**
 * iOS widget data (ml-service surface, issue #2426).
 *
 * Barrel re-exporting the canonical widget-data migration runner from the
 * workers job so the ml-service and any downstream component shares the same
 * typed domain model without duplicating logic.
 *
 * Canonical implementation: workers/src/jobs/iOS_widget_data/index.ts
 * Web adapter:              apps/web/app/iOS_widget_data/index.ts
 */
export * from '../../workers/src/jobs/iOS_widget_data/index';
