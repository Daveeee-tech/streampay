"""Retry helper that consults the canonical error taxonomy (issue #819).

Only errors whose taxonomy entry is ``retryable`` (transport / rate-limit)
are retried; validation, auth, and state-conflict errors surface on the
first attempt. Backoff is exponential with full jitter.
"""
from __future__ import annotations

import random
import time
from typing import Callable, TypeVar

from .errors import is_retryable_error

T = TypeVar("T")


def with_retry(
    operation: Callable[[int], T],
    *,
    max_attempts: int = 3,
    initial_backoff_seconds: float = 0.5,
    max_backoff_seconds: float = 30.0,
    sleep: Callable[[float], None] = time.sleep,
    random_fn: Callable[[], float] = random.random,
) -> T:
    """Run ``operation(attempt)``, retrying only taxonomy-retryable errors."""
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")
    attempt = 1
    while True:
        try:
            return operation(attempt)
        except Exception as error:
            if attempt >= max_attempts or not is_retryable_error(error):
                raise
            ceiling = min(
                max_backoff_seconds,
                initial_backoff_seconds * (2 ** (attempt - 1)),
            )
            sleep(ceiling * random_fn())
            attempt += 1
