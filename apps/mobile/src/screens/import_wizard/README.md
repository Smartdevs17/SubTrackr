# Import Wizard (mobile)

This screen owns the CSV/JSON import wizard UX.

Core validation/import logic lives in:
- `backend/src/routes/import_wizard.ts` (validation, dry-run, duplicate skip)
- `docs/IMPORT_WIZARD.md` (format + dev loop)

The screen should:
1. pick file
2. preview via `buildImportPreview`
3. confirm import (`runImportWizard`) with dry-run toggle
4. render per-row errors
