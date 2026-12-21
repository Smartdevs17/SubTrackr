# savings_target worker

Processes savings-target jobs with the same audience/origin claim validation as the route.

- Validates payload shape and claims before persisting.
- Rejects missing/mismatched audience or origin.
- Emits `savings_target.job_accepted_total` / `savings_target.job_rejected_total` metrics.
