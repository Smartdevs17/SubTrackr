import unittest

from app.connected_account.policy import (
    ConnectedAccountError,
    ConnectedAccountPolicy,
    fuzz_connected_account,
    normalize_connected_account,
    sanitize_text,
)

NOW = 1_800_000_000_000


def base_payload() -> dict:
    return {
        "provider": "Stellar ",
        "accountId": " acct-42 ",
        "connectedAt": NOW - 1000,
        "scopes": ["read:balance", "read:payments", "read:balance"],
        "displayName": "  Savings   wallet ",
        "status": "ACTIVE",
        "notes": "dropped",
    }


class TestConnectedAccount(unittest.TestCase):
    def test_canonicalises_valid_payload(self):
        account = normalize_connected_account(base_payload(), now_ms=NOW)
        self.assertEqual(account.provider, "stellar")
        self.assertEqual(account.account_id, "acct-42")
        self.assertEqual(account.status, "active")
        self.assertEqual(account.scopes, ("read:balance", "read:payments"))
        self.assertEqual(account.display_name, "Savings wallet")
        self.assertNotIn("notes", account.as_dict())
        self.assertTrue(account.connected_at.endswith("Z"))

    def test_rejects_unknown_provider_and_bad_account_id(self):
        for payload, code in [
            ({"provider": "paypal", "accountId": "a", "connectedAt": NOW}, "UNKNOWN_PROVIDER"),
            ({"provider": "stellar", "accountId": "<script>", "connectedAt": NOW}, "INVALID_ACCOUNT_ID"),
            ({"provider": "stellar", "accountId": "a" * 200, "connectedAt": NOW}, "INVALID_ACCOUNT_ID"),
            ({"provider": "stellar", "accountId": "acct-1"}, "INVALID_CONNECTED_AT"),
            ({"provider": "stellar", "accountId": "acct-1", "connectedAt": "nope"}, "INVALID_CONNECTED_AT"),
            ({"provider": "stellar", "accountId": "acct-1", "connectedAt": NOW + 10**13}, "INVALID_CONNECTED_AT"),
            (
                {"provider": "stellar", "accountId": "acct-1", "connectedAt": NOW, "status": "paused"},
                "INVALID_STATUS",
            ),
            (
                {"provider": "stellar", "accountId": "acct-1", "connectedAt": NOW, "scopes": ["write:all"]},
                "INVALID_SCOPE",
            ),
            (
                {"provider": "stellar", "accountId": "acct-1", "connectedAt": NOW, "displayName": "y" * 65},
                "INVALID_DISPLAY_NAME",
            ),
            ("stellar", "INVALID_INPUT"),
            (None, "INVALID_INPUT"),
            ([], "INVALID_INPUT"),
        ]:
            with self.subTest(code=code):
                with self.assertRaises(ConnectedAccountError) as ctx:
                    normalize_connected_account(payload, now_ms=NOW)
                self.assertEqual(ctx.exception.code, code)

    def test_scope_caps_and_dedupe(self):
        payload = {
            "provider": "stellar",
            "accountId": "acct-1",
            "connectedAt": NOW,
            "scopes": ["read:balance", "read:wallet", "read:payments", "read:balance"],
        }
        account = normalize_connected_account(payload, now_ms=NOW)
        self.assertEqual(account.scopes, ("read:balance", "read:wallet", "read:payments"))
        strict = ConnectedAccountPolicy(max_scope_count=2)
        with self.assertRaises(ConnectedAccountError):
            normalize_connected_account(payload, policy=strict, now_ms=NOW)

    def test_oversized_payload_rejected(self):
        payload = {"provider": "stellar", "accountId": "acct-1", "connectedAt": NOW}
        for index in range(ConnectedAccountPolicy().max_field_count):
            payload[f"junk{index}"] = index
        with self.assertRaises(ConnectedAccountError) as ctx:
            normalize_connected_account(payload, now_ms=NOW)
        self.assertEqual(ctx.exception.code, "TOO_MANY_FIELDS")

    def test_sanitize_text(self):
        self.assertEqual(sanitize_text("a\x00b\x7f  c"), "ab c")

    def test_fuzz_invariants_hold(self):
        summary = fuzz_connected_account(0xC0FFEE, 500, NOW)
        self.assertEqual(summary["violations"], [])
        self.assertEqual(summary["cases"], 500)
        self.assertEqual(summary["accepted"] + summary["rejected"], 500)
        self.assertTrue(summary["codes"])
        repeat = fuzz_connected_account(0xC0FFEE, 500, NOW)
        self.assertEqual(summary, repeat)


if __name__ == "__main__":
    unittest.main()
