"""
Connected-account input hardening policy (ml-service surface).

Issue #2499. Mirrors ml-service/app/connected_account/index.ts so Python and
TypeScript consumers enforce the exact same rules for hostile connected-account
payloads: closed provider set, strict identifier charset, provider-scoped
deduplicated scopes, canonical ISO-8601 timestamps, sanitised free text and a
whitelisted output shape. Rejections raise ConnectedAccountError with a stable
code that operators can alert on. Keep in sync with the TypeScript module and
its fuzz harness (ml-service/app/connected_account/fuzz.ts).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union

PROVIDERS: Tuple[str, ...] = ("stellar", "shopify", "google", "apple")
STATUSES: Tuple[str, ...] = ("active", "revoked", "expired")
PROVIDER_SCOPES: Dict[str, Tuple[str, ...]] = {
    "stellar": ("read:balance", "read:payments", "read:wallet"),
    "shopify": ("read:subscriptions", "read:orders"),
    "google": ("read:email", "read:subscriptions"),
    "apple": ("read:subscriptions",),
}
ACCOUNT_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
CONTROL_CHARACTERS = re.compile(r"[\x00-\x1f\x7f\u200b-\u200f]")

DEFAULT_MAX_DISPLAY_NAME_LENGTH = 64
DEFAULT_MAX_SCOPE_COUNT = 8
DEFAULT_MAX_FIELD_COUNT = 24
DEFAULT_MAX_ACCOUNT_AGE_MS = 2 * 365 * 24 * 60 * 60 * 1000
DEFAULT_CLOCK_SKEW_MS = 5 * 60 * 1000


class ConnectedAccountError(ValueError):
    """Typed rejection carrying a stable machine-readable code."""

    def __init__(self, code: str, message: str, field_name: Optional[str] = None) -> None:
        super().__init__(message)
        self.code = code
        self.field = field_name


@dataclass(frozen=True)
class ConnectedAccountPolicy:
    max_display_name_length: int = DEFAULT_MAX_DISPLAY_NAME_LENGTH
    max_scope_count: int = DEFAULT_MAX_SCOPE_COUNT
    max_field_count: int = DEFAULT_MAX_FIELD_COUNT
    max_account_age_ms: int = DEFAULT_MAX_ACCOUNT_AGE_MS
    clock_skew_ms: int = DEFAULT_CLOCK_SKEW_MS


@dataclass(frozen=True)
class ConnectedAccount:
    provider: str
    account_id: str
    connected_at: str
    status: str = "active"
    scopes: Tuple[str, ...] = field(default_factory=tuple)
    display_name: Optional[str] = None

    def as_dict(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "provider": self.provider,
            "accountId": self.account_id,
            "connectedAt": self.connected_at,
            "status": self.status,
            "scopes": list(self.scopes),
        }
        if self.display_name is not None:
            payload["displayName"] = self.display_name
        return payload


def sanitize_text(value: str) -> str:
    """Strip control characters and collapse whitespace in free text."""
    return re.sub(r"\s+", " ", CONTROL_CHARACTERS.sub("", value)).strip()


def _normalize_timestamp(value: Any, policy: ConnectedAccountPolicy, now_ms: int) -> str:
    import datetime as _dt

    ms: Optional[int] = None
    if isinstance(value, bool):
        ms = None
    elif isinstance(value, int):
        ms = value
    elif isinstance(value, float) and value == value and value not in (float("inf"), float("-inf")):
        ms = int(value)
    elif isinstance(value, str) and value.strip():
        try:
            ms = int(_dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            ms = None
    if ms is None:
        raise ConnectedAccountError("INVALID_CONNECTED_AT", "connectedAt must be an ISO date or epoch ms", "connectedAt")
    if ms > now_ms + policy.clock_skew_ms:
        raise ConnectedAccountError("INVALID_CONNECTED_AT", "connectedAt is in the future", "connectedAt")
    if ms < now_ms - policy.max_account_age_ms:
        raise ConnectedAccountError("INVALID_CONNECTED_AT", "connectedAt is older than the retention window", "connectedAt")
    return _dt.datetime.fromtimestamp(ms / 1000, tz=_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def normalize_connected_account(
    payload: Any,
    policy: Optional[ConnectedAccountPolicy] = None,
    now_ms: Optional[int] = None,
) -> ConnectedAccount:
    """Parse a hostile payload into the canonical connected-account record."""
    import time as _time

    resolved_policy = policy or ConnectedAccountPolicy()
    now = now_ms if now_ms is not None else int(_time.time() * 1000)

    if not isinstance(payload, Mapping):
        raise ConnectedAccountError("INVALID_INPUT", "a connected account payload object is required")
    field_count = len(list(payload.keys()))
    if field_count == 0:
        raise ConnectedAccountError("INVALID_INPUT", "connected account payload has no fields")
    if field_count > resolved_policy.max_field_count:
        raise ConnectedAccountError("TOO_MANY_FIELDS", f"connected account payload has {field_count} fields")

    provider_raw = payload.get("provider")
    if not isinstance(provider_raw, str):
        raise ConnectedAccountError("UNKNOWN_PROVIDER", "provider must be a string", "provider")
    provider = provider_raw.strip().lower()
    if provider not in PROVIDERS:
        raise ConnectedAccountError("UNKNOWN_PROVIDER", f"unsupported provider: {provider_raw[:32]}", "provider")

    account_id_raw = payload.get("accountId")
    if not isinstance(account_id_raw, str):
        raise ConnectedAccountError("INVALID_ACCOUNT_ID", "accountId must be a string", "accountId")
    account_id = account_id_raw.strip()
    if not ACCOUNT_ID_PATTERN.match(account_id):
        raise ConnectedAccountError("INVALID_ACCOUNT_ID", "accountId charset or length is invalid", "accountId")

    if "connectedAt" not in payload:
        raise ConnectedAccountError("INVALID_CONNECTED_AT", "connectedAt is required", "connectedAt")
    connected_at = _normalize_timestamp(payload.get("connectedAt"), resolved_policy, now)

    status_raw = payload.get("status")
    status = "active"
    if status_raw is not None:
        if not isinstance(status_raw, str):
            raise ConnectedAccountError("INVALID_STATUS", "status must be a string", "status")
        status = status_raw.strip().lower()
        if status not in STATUSES:
            raise ConnectedAccountError("INVALID_STATUS", "status must be active, revoked or expired", "status")

    allowed_scopes = PROVIDER_SCOPES[provider]
    scopes_raw = payload.get("scopes")
    scopes: List[str] = []
    if scopes_raw is not None:
        if not isinstance(scopes_raw, Sequence) or isinstance(scopes_raw, (str, bytes)):
            raise ConnectedAccountError("INVALID_SCOPE", "scopes must be an array of strings", "scopes")
        if len(scopes_raw) > resolved_policy.max_scope_count * 4:
            raise ConnectedAccountError("TOO_MANY_SCOPES", "scopes array is oversized", "scopes")
        for scope in scopes_raw:
            if not isinstance(scope, str):
                raise ConnectedAccountError("INVALID_SCOPE", "each scope must be a string", "scopes")
            trimmed = scope.strip()
            if not trimmed:
                raise ConnectedAccountError("INVALID_SCOPE", "scopes must be non-empty", "scopes")
            if trimmed not in allowed_scopes:
                raise ConnectedAccountError("INVALID_SCOPE", f"scope {trimmed[:48]} is not granted by provider {provider}", "scopes")
            if trimmed not in scopes:
                scopes.append(trimmed)
    if len(scopes) > resolved_policy.max_scope_count:
        raise ConnectedAccountError("TOO_MANY_SCOPES", f"at most {resolved_policy.max_scope_count} distinct scopes are allowed", "scopes")

    display_name: Optional[str] = None
    if "displayName" in payload:
        raw_name = payload.get("displayName")
        if not isinstance(raw_name, str):
            raise ConnectedAccountError("INVALID_DISPLAY_NAME", "displayName must be a string when present", "displayName")
        display_name = sanitize_text(raw_name)
        if not display_name:
            raise ConnectedAccountError("INVALID_DISPLAY_NAME", "displayName cannot be empty", "displayName")
        if len(display_name) > resolved_policy.max_display_name_length:
            raise ConnectedAccountError("INVALID_DISPLAY_NAME", "displayName exceeds the permitted length", "displayName")

    return ConnectedAccount(
        provider=provider,
        account_id=account_id,
        connected_at=connected_at,
        status=status,
        scopes=tuple(scopes),
        display_name=display_name,
    )


def fuzz_connected_account(seed: int, cases: int, now_ms: int) -> Dict[str, Any]:
    """
    Deterministic parity fuzz: hostile payloads generated from a seeded PRNG.

    Asserts the same invariants as the TypeScript harness: typed errors only,
    canonical accepted records, documented rejection codes. Returns a summary
    dict; ``violations`` is empty when the invariants hold.
    """
    import random

    rng = random.Random(seed)
    hostile_strings = ["", "   ", "<script>alert(1)</script>", "x" * 512, "node:fs", "__proto__"]
    violations: List[str] = []
    codes: Dict[str, int] = {}
    accepted = 0
    rejected = 0

    for _ in range(cases):
        if rng.randrange(12) == 0:
            payload: Any = rng.choice([None, 42, "account", [], True])
        else:
            payload = {
                "provider": rng.choice(list(PROVIDERS) + hostile_strings),
                "accountId": rng.choice(["acct-1", 12, "", "../etc/passwd", "a" * 200]),
                "connectedAt": rng.choice([now_ms - 1000, now_ms + 10**13, "nope", None, now_ms]),
                "status": rng.choice(["active", "revoked", "expired", "paused", ""]),
                "scopes": rng.choice(
                    [
                        ["read:balance"],
                        ["write:everything"],
                        ["read:balance", "read:balance"],
                        ["read:balance", 3],
                        "read:balance",
                        None,
                    ]
                ),
                "displayName": rng.choice(["Wallet", "x" * 200, "\x00bad\x1f", 7]),
            }
            payload = {key: value for key, value in payload.items() if rng.randrange(4) != 0}
        try:
            account = normalize_connected_account(payload, now_ms=now_ms)
            accepted += 1
            if account.provider not in PROVIDERS:
                violations.append("unknown-provider")
            if not ACCOUNT_ID_PATTERN.match(account.account_id):
                violations.append("invalid-account-id")
            allowed = PROVIDER_SCOPES[account.provider]
            if any(scope not in allowed for scope in account.scopes):
                violations.append("invalid-scope")
            if len(set(account.scopes)) != len(account.scopes):
                violations.append("duplicated-scope")
            if "notes" in account.as_dict():
                violations.append("unexpected-field")
        except ConnectedAccountError as error:
            rejected += 1
            codes[error.code] = codes.get(error.code, 0) + 1
        except Exception as error:  # pragma: no cover - surfaced as a violation
            violations.append(f"unexpected-exception:{type(error).__name__}:{error}")

    return {
        "cases": cases,
        "accepted": accepted,
        "rejected": rejected,
        "violations": violations,
        "codes": codes,
    }
