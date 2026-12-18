SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help lint typecheck typecheck-repo test test-backend snooze-token-test snooze-token-verify snooze-token-check ical-feed-test team-invitation-test pause-schedule-test issue-scope-check

help:
	@echo "Available targets:"
	@echo "  help                  List available targets"
	@echo "  lint                  Run ESLint"
	@echo "  typecheck             Run the app TypeScript check"
	@echo "  typecheck-repo        Type-check all issue scope paths"
	@echo "  test                  Run the sharded Jest suite"
	@echo "  test-backend          Run the backend Jest suite"
	@echo "  snooze-token-test     Run snooze token unit tests"
	@echo "  snooze-token-verify   Type-check the snooze token scope paths"
	@echo "  snooze-token-check    Run snooze token tests and type checks"
	@echo "  ical-feed-test        Run iCal feed unit tests"
	@echo "  team-invitation-test  Run team invitation unit tests"
	@echo "  pause-schedule-test   Run pause schedule unit tests"
	@echo "  issue-scope-check     Type-check and test all issue scope paths"

lint:
	npm run lint

typecheck:
	npm run typecheck

typecheck-repo:
	npm run typecheck:repo

test:
	npm run test

test-backend:
	npm run test:backend

snooze-token-test:
	npx jest --config jest.backend.config.js --testMatch '**/backend/src/middleware/snooze_token/__tests__/**/*.test.ts' --runInBand

snooze-token-verify:
	npx tsc --noEmit -p tsconfig.repo.json

snooze-token-check: snooze-token-verify snooze-token-test

ical-feed-test:
	npx jest --testMatch '**/workers/src/jobs/iCal_feed/__tests__/**/*.test.ts' --runInBand

team-invitation-test:
	npx jest --config jest.backend.config.js --testMatch '**/backend/prisma/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/web/components/team_invitation/__tests__/**/*.test.ts' --runInBand

pause-schedule-test:
	npx jest --testMatch '**/ml-service/app/pause_schedule/__tests__/**/*.test.ts' --runInBand
	npx jest --testMatch '**/apps/mobile/src/features/__tests__/**/*.test.ts' --runInBand

issue-scope-check: typecheck-repo snooze-token-test ical-feed-test team-invitation-test pause-schedule-test
