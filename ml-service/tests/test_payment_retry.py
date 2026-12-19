import unittest
from app.payment_retry import normalize_failure_reason, decide_retry, compute_backoff_ms, DEFAULT_POLICIES


class TestPaymentRetry(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(normalize_failure_reason("Network timeout"), "transient_network")
        self.assertEqual(normalize_failure_reason("insufficient funds"), "insufficient_funds")
        self.assertEqual(normalize_failure_reason("card expired"), "expired_card")
        self.assertEqual(normalize_failure_reason("authentication_required"), "auth_required")
        self.assertEqual(normalize_failure_reason("fraud"), "hard_decline")
        self.assertEqual(normalize_failure_reason(None), "unknown")

    def test_hard_decline_terminal(self):
        d = decide_retry("hard_decline", 1)
        self.assertFalse(d.retryable)
        self.assertTrue(d.terminal)
        self.assertIsNone(d.next_delay_ms)

    def test_expired_not_retried(self):
        d = decide_retry("expired_card", 1)
        self.assertTrue(d.terminal)
        self.assertFalse(d.retryable)

    def test_jitter_bounded(self):
        p = DEFAULT_POLICIES["transient_network"]
        mid = compute_backoff_ms(p, 2, lambda: 0.5)
        low = compute_backoff_ms(p, 2, lambda: 0.0)
        high = compute_backoff_ms(p, 2, lambda: 1.0)
        self.assertEqual(mid, 60_000)
        self.assertLess(low, mid)
        self.assertGreater(high, mid)
        self.assertLessEqual(high, p.max_delay_ms)

    def test_max_attempts_terminal(self):
        d = decide_retry("transient_network", 5)
        self.assertTrue(d.terminal)
        self.assertFalse(d.retryable)

    def test_unknown_retries_limited(self):
        d = decide_retry("unknown", 1)
        self.assertTrue(d.retryable)
        self.assertIsNotNone(d.next_delay_ms)


if __name__ == "__main__":
    unittest.main()
