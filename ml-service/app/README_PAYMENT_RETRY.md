# Payment Retry (ml-service)

Mirrors the backend retry policy for ML/worker-side decisions. See:

- [ADR 0002: Payment Retry Policy](../../docs/adr/0002-payment-retry-policy.md)
- [Dunning Retry Strategies](../../docs/DUNNING_RETRY_STRATEGIES.md)
- [Payment HTTP Retry](../../docs/PAYMENT_HTTP_RETRY.md)

Module: `app/payment_retry.py` (reason normalization, bounded backoff with
jitter, terminal vs retryable decisions).

Run tests:

```bash
python -m unittest discover -s ml-service/tests -p 'test_payment_retry.py' -v
```
