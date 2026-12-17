"""Parity: the Python taxonomy table must match the canonical fixture."""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from streampay import (  # noqa: E402
    FailureKind,
    StreamPayError,
    classify_contract_error,
    classify_error,
    is_retryable_error,
    with_retry,
)
from streampay._error_taxonomy import (  # noqa: E402
    CLI_EXIT_CODES,
    ERROR_TAXONOMY,
    SYNTHETIC_ERROR_TAXONOMY,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "spec" / "error-taxonomy.json").read_text()
)


class TaxonomyParityTest(unittest.TestCase):
    def test_table_matches_fixture(self):
        self.assertEqual(len(ERROR_TAXONOMY), len(FIXTURE["contractErrors"]))
        for entry in FIXTURE["contractErrors"]:
            got = ERROR_TAXONOMY[entry["code"]]
            self.assertEqual(got["name"], entry["name"])
            self.assertEqual(got["machine_code"], entry["machineCode"])
            self.assertEqual(got["category"], entry["category"])
            self.assertEqual(got["retryable"], entry["retryable"])
            self.assertEqual(got["hint"], entry["hint"])
            self.assertFalse(entry["retryable"], entry["name"])
            self.assertNotIn(entry["category"], ("network", "rate_limit"))
        self.assertEqual(len(SYNTHETIC_ERROR_TAXONOMY), len(FIXTURE["syntheticErrors"]))
        for entry in FIXTURE["syntheticErrors"]:
            got = SYNTHETIC_ERROR_TAXONOMY[entry["code"]]
            self.assertEqual(got["name"], entry["name"])
            self.assertEqual(got["machine_code"], entry["code"])
            self.assertEqual(got["category"], entry["category"])
            self.assertEqual(got["retryable"], entry["retryable"])
            self.assertEqual(got["hint"], entry["hint"])
        self.assertEqual(CLI_EXIT_CODES, FIXTURE["cliExitCodes"])
        # Transfer/hook/NFT failures and retired caps are not network/rate_limit.
        self.assertEqual(classify_contract_error(26)["category"], "insufficient_funds")
        self.assertEqual(classify_contract_error(27)["category"], "insufficient_funds")
        for code in (28, 29, 30, 124, 128, 129, 139):
            self.assertEqual(classify_contract_error(code)["category"], "state_conflict")

    def test_unknown_code_is_unknown_non_retryable(self):
        entry = classify_contract_error(9999)
        self.assertEqual(entry["category"], "unknown")
        self.assertFalse(entry["retryable"])

    def test_error_fields_and_retry(self):
        auth = StreamPayError.from_rpc(FailureKind.SIMULATION, "Error(Contract, #12)")
        self.assertEqual(auth.category, "auth")
        self.assertFalse(auth.retryable)
        self.assertEqual(auth.machine_code, "contract.not_authorized")
        transport = StreamPayError.from_rpc(FailureKind.TRANSPORT, "down")
        self.assertEqual(transport.category, "network")
        self.assertTrue(transport.retryable)
        self.assertEqual(classify_error(ConnectionError("x"))["category"], "network")
        self.assertFalse(is_retryable_error(ValueError("Error(Contract, #9)")))

        calls = []

        def flaky(attempt):
            calls.append(attempt)
            if attempt < 3:
                raise ConnectionError("down")
            return "ok"

        self.assertEqual(with_retry(flaky, sleep=lambda _: None), "ok")
        self.assertEqual(calls, [1, 2, 3])

        def auth_fail(attempt):
            calls.append(attempt)
            raise auth

        with self.assertRaises(StreamPayError):
            with_retry(auth_fail, sleep=lambda _: None)
        self.assertEqual(calls, [1, 2, 3, 1])  # no retry on auth


    def test_specific_oserror_list_and_timeout_rule(self):
        # Only specific connection failures are network/retryable.
        self.assertEqual(classify_error(ConnectionResetError("x"))["category"], "network")
        self.assertTrue(is_retryable_error(ConnectionRefusedError("x")))
        self.assertTrue(is_retryable_error(BrokenPipeError("x")))
        import socket
        import urllib.error

        self.assertTrue(is_retryable_error(socket.gaierror("dns")))
        self.assertTrue(
            is_retryable_error(urllib.error.URLError(ConnectionResetError("x")))
        )
        for error in (
            PermissionError("denied"),
            FileNotFoundError("missing"),
            OSError("generic"),
            ValueError("bad"),
        ):
            self.assertEqual(classify_error(error)["category"], "unknown", error)
            self.assertFalse(is_retryable_error(error), error)
        # One timeout rule: request timeout retryable, confirmation not.
        self.assertEqual(
            classify_error(TimeoutError("slow"))["machine_code"], "transport.timeout"
        )
        self.assertTrue(is_retryable_error(TimeoutError("slow")))
        confirmation = StreamPayError(
            "timed out waiting for abc",
            FailureKind.INCLUSION,
            synthetic="transport.confirmation_timeout",
        )
        self.assertEqual(confirmation.category, "unknown")
        self.assertFalse(confirmation.retryable)
        self.assertFalse(is_retryable_error(confirmation))
        # HTTP status alignment with TypeScript.
        for status, machine in ((408, "transport.timeout"), (429, "transport.rate_limited"), (503, "transport.network"), (501, "unknown")):
            error = Exception("http")
            error.status = status  # type: ignore[attr-defined]
            self.assertEqual(classify_error(error)["machine_code"], machine, status)

    def test_implicit_context_is_not_followed(self):
        # A PermissionError raised while handling a ConnectionError gets the
        # connection failure as __context__ only; that must not make it a
        # retryable network error.
        try:
            try:
                raise ConnectionError("down")
            except ConnectionError:
                raise PermissionError("denied")
        except PermissionError as error:
            self.assertIsInstance(error.__context__, ConnectionError)
            self.assertIsNone(error.__cause__)
            self.assertEqual(classify_error(error)["category"], "unknown")
            self.assertFalse(is_retryable_error(error))
        # An explicit cause (raise ... from) is still followed.
        try:
            try:
                raise ConnectionError("down")
            except ConnectionError as cause:
                raise PermissionError("denied") from cause
        except PermissionError as error:
            self.assertIsInstance(error.__cause__, ConnectionError)
            self.assertEqual(classify_error(error)["category"], "network")
            self.assertTrue(is_retryable_error(error))


if __name__ == "__main__":
    unittest.main()
