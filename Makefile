SHELL := /bin/bash
.DEFAULT_GOAL := help
PKG_MANAGER ?= $(shell command -v pnpm >/dev/null 2>&1 && echo pnpm || echo npm)

.PHONY: help dev test lint check typecheck typecheck-repo test-backend snooze-token-test snooze-token-verify snooze-token-check ical-feed-test team-invitation-test pause-schedule-test weekly-digest-test migration-preview-test household-member-role-test spend-trend-alert-test issue-scope-check payment-retry-test import-wizard-test export-bundle-test calendar-sync-test dev-import-wizard dev-export-bundle
.PHONY: help dev test lint check typecheck typecheck-repo test-backend snooze-token-test snooze-token-verify snooze-token-check ical-feed-test team-invitation-test pause-schedule-test issue-scope-check wave-issues-test payment-retry-test import-wizard-test export-bundle-test calendar-sync-test dev-import-wizard dev-export-bundle

help: ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | sort

dev: ## Install dependencies and start the development server
	./scripts/dev.sh

test: ## Run the test suite
	$(PKG_MANAGER) run test

lint: ## Run eslint across the repository
	$(PKG_MANAGER) run lint

check: ## Validate the developer scripts without running them
	bash -n scripts/dev.sh
	@$(MAKE) --no-print-directory help >/dev/null

typecheck: ## Run the app TypeScript check
	$(PKG_MANAGER) run typecheck

typecheck-repo: ## Type-check all issue scope paths
	$(PKG_MANAGER) run typecheck:repo

test-backend: ## Run the backend Jest suite
	$(PKG_MANAGER) run test:backend

snooze-token-test: ## Run snooze token unit tests
	npx jest --config jest.backend.config.js --testMatch '**/backend/src/middleware/snooze_token/__tests__/**/*.test.ts' --runInBand

snooze-token-verify: ## Type-check the snooze token scope paths
	npx tsc --noEmit -p tsconfig.repo.json

snooze-token-check: snooze-token-verify snooze-token-test ## Run snooze token tests and type checks

ical-feed-test: ## Run iCal feed unit tests
	npx jest --testMatch '**/workers/src/jobs/iCal_feed/__tests__/**/*.test.ts' --runInBand

team-invitation-test: ## Run team invitation unit tests
	npx jest --config jest.backend.config.js --testMatch '**/backend/prisma/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/web/components/team_invitation/__tests__/**/*.test.ts' --runInBand

pause-schedule-test: ## Run pause schedule unit tests
	npx jest --testMatch '**/ml-service/app/pause_schedule/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/mobile/src/features/__tests__/pause_schedule.test.ts' --runInBand

weekly-digest-test: ## Run weekly digest ceiling unit tests (#2495)
	npx jest --config jest.backend.config.js --testMatch '**/ml-service/app/weekly_digest/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/mobile/src/features/__tests__/weekly_digest.test.ts' --runInBand

migration-preview-test: ## Run migration preview scoped token tests (#2496)
	npx jest --config jest.backend.config.js --testMatch '**/packages/categorization/__tests__/**/*.test.ts' --runInBand

household-member-role-test: ## Run household member role + abuse intake tests (#2497)
	npx jest --config jest.backend.config.js --testMatch '**/backend/src/services/__tests__/household_member_role.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testMatch '**/backend/src/middleware/household_member_role/__tests__/**/*.test.ts' --runInBand

spend-trend-alert-test: ## Run spend-trend signed intent tests (#2501)
	npx jest --testMatch '**/apps/mobile/src/features/spend_trend_alert/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/mobile/src/screens/spend_trend_alert.test.ts' --runInBand

issue-scope-check: typecheck-repo snooze-token-test ical-feed-test team-invitation-test pause-schedule-test weekly-digest-test migration-preview-test household-member-role-test spend-trend-alert-test ## Type-check and test all issue scope paths

wave-issues-test: ## Type-check and test issues #2437, #2438, #2439 and #2441
	$(PKG_MANAGER) run typecheck:repo
	npx jest --config jest.backend.config.js --testMatch '**/weekly_digest.test.ts' --testMatch '**/weekly_digest/__tests__/**/*.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testMatch '**/iOS_widget_data/__tests__/**/*.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testMatch '**/trial_window.test.ts' --testMatch '**/trial_window/__tests__/**/*.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testMatch '**/metered_event_clock.test.ts' --testMatch '**/screens/metered_event.test.ts' --runInBand

payment-retry-test: ## Run payment retry unit tests
	npx jest --config jest.backend.config.js --testPathPattern=backend/src/services/payment_retry/__tests__/paymentRetry.test.ts --runInBand

import-wizard-test: ## Run import wizard unit tests
	npx jest --config jest.backend.config.js --testPathPattern=backend/src/routes/__tests__/import_wizard.test.ts --runInBand

export-bundle-test: ## Run export bundle unit tests
	npx jest --config jest.backend.config.js --testMatch "**/apps/mobile/src/screens/export_bundle/exportBundle.test.ts" --runInBand

calendar-sync-test: ## Run calendar sync hardening tests
	npx jest --config jest.backend.config.js --testPathPattern=backend/src/middleware/__tests__/calendar_sync.test.ts --runInBand

connected-account-test: ## Run connected account hardening tests (issue #2499)
	npx jest --config jest.backend.config.js --testMatch '**/ml-service/app/connected_account/__tests__/**/*.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testMatch '**/apps/web/components/connected_account/__tests__/**/*.test.ts' --runInBand
	cd ml-service && python3 -m unittest tests.test_connected_account

.PHONY: connected-account-test
ios-widget-data-test: ## Run iOS widget data precompute tests (issue #2487)
	npx jest --config jest.backend.config.js --testMatch '**/workers/src/**/__tests__/**/*iOS_widget_data*.test.ts' --runInBand

.PHONY: ios-widget-data-test
renewal-notice-test: ## Run renewal notice coalescing tests (issue #2488)
	npx jest --config jest.backend.config.js --testMatch '**/packages/categorization/**/__tests__/**/*.test.ts' --runInBand
	npx jest --config jest.backend.config.js --testPathPattern packages/pricing/__tests__/renewal_notice.test.ts --runInBand

.PHONY: renewal-notice-test

dev-import-wizard: import-wizard-test ## Zero-config local check for import wizard

dev-export-bundle: export-bundle-test ## Zero-config local check for export bundle