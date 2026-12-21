# Trial-window categorisation

Framework-agnostic vocabulary and transition rules for subscription trials.

The canonical state machine is `TRIAL_WINDOW_TRANSITIONS`; `deriveTrialWindow`
is a pure reducer that returns the next `TrialWindowRecord` plus the transition
that was applied. It never performs I/O and never mutates its inputs.

`TrialWindowSource` is the trait consumed by
`packages/subscriptions/trial_window.ts`. Implementations provide only
`load` and `commit`; they must not duplicate transition logic.

States: `none`, `eligible`, `active`, `grace`, `converted`, `expired`,
`cancelled`. Amounts of trial time are carried as ISO timestamps (`endsAt`,
`updatedAt`) and all records are tagged with `schemaVersion`.
