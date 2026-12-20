"""
Payment retry policy (ml-service surface).

Mirrors the backend/src/services/payment_retry policy so ML/worker components
share the same classification and backoff decisions. Keep in sync with
docs/adr/0002-payment-retry-policy.md.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Optional, Literal
import math
import random

FailureReason = Literal[
    "transient_network",
    "processor_unavailable",
    "insufficient_funds",
    "card_declined",
    "expired_card",
    "auth_required",
    "hard_decline",
    "unknown",
]
BackoffPolicy = Literal["fixed", "linear", "exponential", "exponential_jitter"]


@dataclass(frozen=True)
class RetryPolicy:
    reason: FailureReason
    retryable: bool
    max_attempts: int
    base_delay_ms: int
    max_delay_ms: int
    backoff: BackoffPolicy
    jitter_ratio: float = 0.0


DEFAULT_POLICIES: dict[FailureReason, RetryPolicy] = {
    "transient_network": RetryPolicy("transient_network", True, 5, 30_000, 30 * 60_000, "exponential_jitter", 0.3),
    "processor_unavailable": RetryPolicy("processor_unavailable", True, 5, 60_000, 60 * 60_000, "exponential_jitter", 0.2),
    "insufficient_funds": RetryPolicy("insufficient_funds", True, 5, 60 * 60_000, 48 * 60 * 60_000, "exponential_jitter", 0.2),
    "card_declined": RetryPolicy("card_declined", True, 3, 2 * 60 * 60_000, 72 * 60 * 60_000, "exponential", 0.0),
    "expired_card": RetryPolicy("expired_card", False, 1, 24 * 60 * 60_000, 24 * 60 * 60_000, "fixed", 0.0),
    "auth_required": RetryPolicy("auth_required", True, 2, 15 * 60_000, 60 * 60_000, "linear", 0.0),
    "hard_decline": RetryPolicy("hard_decline", False, 1, 0, 0, "fixed", 0.0),
    "unknown": RetryPolicy("unknown", True, 2, 60 * 60_000, 24 * 60 * 60_000, "exponential", 0.0),
}


def normalize_failure_reason(value: Optional[str]) -> FailureReason:
    v = (value or "").lower().strip()
    if not v:
        return "unknown"
    if any(x in v for x in ("timeout", "network", "econn", "fetch")):
        return "transient_network"
    if any(x in v for x in ("unavailable", "503", "502", "gateway")):
        return "processor_unavailable"
    if "insufficient" in v:
        return "insufficient_funds"
    if "expired" in v:
        return "expired_card"
    if any(x in v for x in ("auth", "3ds", "sca")):
        return "auth_required"
    if any(x in v for x in ("stolen", "fraud", "do_not_honor", "hard")):
        return "hard_decline"
    if "declin" in v:
        return "card_declined"
    return "unknown"


def compute_backoff_ms(policy: RetryPolicy, attempt: int, rng: Callable[[], float] = random.random) -> int:
    n = max(1, attempt)
    if policy.backoff == "fixed":
        delay = float(policy.base_delay_ms)
    elif policy.backoff == "linear":
        delay = float(policy.base_delay_ms * n)
    elif policy.backoff == "exponential":
        delay = float(policy.base_delay_ms * (2 ** (n - 1)))
    else:  # exponential_jitter
        exp = float(policy.base_delay_ms * (2 ** (n - 1)))
        spread = exp * policy.jitter_ratio
        delay = exp + (rng() * 2 - 1) * spread
    return int(max(0, min(policy.max_delay_ms, round(delay))))


@dataclass(frozen=True)
class RetryDecision:
    retryable: bool
    attempt: int
    max_attempts: int
    next_delay_ms: Optional[int]
    reason: FailureReason
    terminal: bool


def decide_retry(reason: FailureReason, attempt: int, rng: Callable[[], float] = random.random) -> RetryDecision:
    policy = DEFAULT_POLICIES[reason]
    attempt = max(1, attempt)
    terminal = (not policy.retryable) or attempt >= policy.max_attempts
    next_delay = None if terminal else compute_backoff_ms(policy, attempt, rng)
    return RetryDecision(
        retryable=policy.retryable and not terminal,
        attempt=attempt,
        max_attempts=policy.max_attempts,
        next_delay_ms=next_delay,
        reason=reason,
        terminal=terminal,
    )
