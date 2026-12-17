"""Typed errors for the StreamPay Python SDK."""
from __future__ import annotations

import errno
import re
import socket
from enum import Enum

from ._error_taxonomy import ERROR_TAXONOMY, SYNTHETIC_ERROR_TAXONOMY
from ._generated import contract_error_name

_CONTRACT_ERROR = re.compile(r"Error\(Contract, #(\d+)\)")


class FailureKind(str, Enum):
    """Where a call failed. The split matters for canaries and operator alerts."""

    SIMULATION = "simulation"
    SUBMISSION = "submission"
    INCLUSION = "inclusion"
    DECODE = "decode"
    TRANSPORT = "transport"


class StreamPayError(Exception):
    """The single exception raised by the client."""

    def __init__(
        self,
        message: str,
        kind: FailureKind,
        *,
        code: int | None = None,
        name: str | None = None,
        rpc_message: str | None = None,
        transaction_xdr: str | None = None,
        synthetic: str | None = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.code = code
        self.contract_name = name
        self.rpc_message = rpc_message
        self.transaction_xdr = transaction_xdr
        if code is not None:
            self.taxonomy = classify_contract_error(code)
        elif synthetic is not None:
            self.taxonomy = dict(
                SYNTHETIC_ERROR_TAXONOMY.get(
                    synthetic, SYNTHETIC_ERROR_TAXONOMY["unknown"]
                )
            )
        elif kind is FailureKind.TRANSPORT:
            self.taxonomy = dict(SYNTHETIC_ERROR_TAXONOMY["transport.network"])
        else:
            self.taxonomy = dict(SYNTHETIC_ERROR_TAXONOMY["unknown"])
        self.category = self.taxonomy["category"]
        self.retryable = bool(self.taxonomy["retryable"])
        self.hint = self.taxonomy["hint"]
        self.machine_code = self.taxonomy["machine_code"]

    @classmethod
    def from_rpc(
        cls,
        kind: FailureKind,
        rpc_message: str,
        transaction_xdr: str | None = None,
    ) -> "StreamPayError":
        match = _CONTRACT_ERROR.search(rpc_message)
        code = int(match.group(1)) if match else None
        name = contract_error_name(code) if code is not None else None
        if name is None:
            label = f"{kind.value} failed"
        else:
            label = f"{kind.value} failed: {name} (#{code})"
        return cls(
            f"{label}: {rpc_message}",
            kind,
            code=code,
            name=name,
            rpc_message=rpc_message,
            transaction_xdr=transaction_xdr,
        )

    @classmethod
    def decode(cls, message: str) -> "StreamPayError":
        return cls(f"decode failed: {message}", FailureKind.DECODE, rpc_message=message)


def classify_contract_error(code: int) -> dict:
    """Canonical taxonomy entry for a contract code (issue #819).

    Unknown/future codes classify as unknown/non-retryable, never raise.
    """
    entry = ERROR_TAXONOMY.get(code)
    if entry is not None:
        return dict(entry)
    return {
        "code": code,
        "name": "UnknownContractError",
        "machine_code": "contract.unknown",
        "category": "unknown",
        "retryable": False,
        "hint": "Unknown contract error code; capture the code and report it. "
        "Do not retry automatically.",
    }


# Specific connection failures that are network/retryable, mirroring the
# TypeScript SDK's transient code list. Any other OSError (PermissionError,
# FileNotFoundError, ...) is unknown/non-retryable.
_NETWORK_ERRNOS = frozenset(
    {
        errno.ECONNRESET,
        errno.ECONNREFUSED,
        errno.ECONNABORTED,
        errno.ETIMEDOUT,
        errno.EPIPE,
        errno.ENETUNREACH,
        errno.EHOSTUNREACH,
        errno.EAI_AGAIN if hasattr(errno, "EAI_AGAIN") else -11,
    }
)
_NETWORK_TYPES = (
    ConnectionError,  # includes reset/refused/aborted subclasses
    ConnectionResetError,
    ConnectionRefusedError,
    ConnectionAbortedError,
    BrokenPipeError,
    socket.gaierror,  # DNS: EAI_AGAIN / ENOTFOUND
)
# HTTP statuses that are transient, mirroring the TypeScript retry policy.
_TIMEOUT_STATUS = 408
_RATE_LIMIT_STATUS = 429
_NETWORK_STATUSES = frozenset({500, 502, 503, 504})


def classify_error(error: BaseException) -> dict:
    """Classify any exception into the canonical taxonomy.

    One timeout rule everywhere: a request timeout before submission is
    network/retryable; a confirmation timeout after submission is
    ``transport.confirmation_timeout`` (unknown, non-retryable) and is only
    produced by the client's poll loop, never inferred here.
    """
    if isinstance(error, StreamPayError):
        return dict(error.taxonomy)
    status = getattr(error, "status", None) or getattr(
        getattr(error, "response", None), "status", None
    )
    if status == _RATE_LIMIT_STATUS:
        return dict(SYNTHETIC_ERROR_TAXONOMY["transport.rate_limited"])
    if status == _TIMEOUT_STATUS:
        return dict(SYNTHETIC_ERROR_TAXONOMY["transport.timeout"])
    match = _CONTRACT_ERROR.search(str(error))
    if match:
        return classify_contract_error(int(match.group(1)))
    if isinstance(error, TimeoutError):
        return dict(SYNTHETIC_ERROR_TAXONOMY["transport.timeout"])
    if (
        isinstance(error, _NETWORK_TYPES)
        or (isinstance(error, OSError) and error.errno in _NETWORK_ERRNOS)
        or (isinstance(status, int) and status in _NETWORK_STATUSES)
    ):
        return dict(SYNTHETIC_ERROR_TAXONOMY["transport.network"])
    # urllib wraps the socket failure as .reason; other wrappers chain the
    # original failure explicitly with ``raise ... from`` (__cause__).
    # __context__ is deliberately not followed: it is only the error that
    # happened to be handled when this one was raised, so following it would
    # classify e.g. a PermissionError raised while handling a connection
    # failure as a retryable network error.
    for cause in (getattr(error, "reason", None), error.__cause__):
        if isinstance(cause, BaseException) and cause is not error:
            classified = classify_error(cause)
            if classified["machine_code"] != "unknown":
                return classified
    return dict(SYNTHETIC_ERROR_TAXONOMY["unknown"])


def is_retryable_error(error: BaseException) -> bool:
    """True only when the taxonomy says the identical call may be retried."""
    return bool(classify_error(error)["retryable"])
