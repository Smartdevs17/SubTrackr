SHELL := /bin/bash
.DEFAULT_GOAL := help
PKG_MANAGER ?= $(shell command -v pnpm >/dev/null 2>&1 && echo pnpm || echo npm)

.PHONY: help dev test lint check typecheck typecheck-repo test-backend snooze-token-test snooze-token-verify snooze-token-check ical-feed-test team-invitation-test pause-schedule-test issue-scope-check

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
	npx jest --testMatch '**/apps/mobile/src/features/__tests__/**/*.test.ts' --runInBand

issue-scope-check: typecheck-repo snooze-token-test ical-feed-test team-invitation-test pause-schedule-test ## Type-check and test all issue scope paths
