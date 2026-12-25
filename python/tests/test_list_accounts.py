import contextlib
import io
import os
import unittest
from unittest import mock

import list_accounts

from .fake_api import FakeApi

ACCOUNT = {"accountId": "018f3c6a-0000-7000-8000-00000000000a", "type": "ACCOUNT_TYPE_FUNDED", "state": "ACCOUNT_STATE_ACTIVE", "startingBalance": "100000"}


class ListAccountsTest(unittest.TestCase):
    def serve(self, answer):
        server = FakeApi(lambda procedure, request: answer)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def run_main(self, base_url, api_key="test-key"):
        printed = io.StringIO()
        with mock.patch.dict(os.environ, {"HN_API_KEY": api_key, "HN_BASE_URL": base_url}), contextlib.redirect_stdout(printed):
            list_accounts.main()
        return printed.getvalue()

    def test_prints_one_line_per_account(self):
        server = self.serve((200, {}, {"accounts": [ACCOUNT]}))

        printed = self.run_main(server.url)

        self.assertEqual("018f3c6a-0000-7000-8000-00000000000a ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE 100000\n", printed)
        (request,) = server.calls
        self.assertEqual(("/api/v1/ListAccounts", "Bearer test-key", {}), (request["path"], request["authorization"], request["request"]))

    def test_a_refused_call_and_an_unreachable_host_each_end_in_one_line(self):
        refused = self.serve((401, {"X-Request-Id": "req-7"}, {"code": "unauthenticated", "message": "user is unauthenticated"}))
        cases = [
            ("refused", refused.url, "unauthenticated: ListAccounts: user is unauthenticated"),
            ("refused, with the id support asks for", refused.url, "(request id req-7)"),
            ("unreachable", "http://127.0.0.1:1/api/v1", "ListAccounts: could not reach"),
            ("in the clear", "http://example.test/api/v1", "must start with https://"),
        ]
        for name, base_url, expected in cases:
            with self.subTest(name):
                with self.assertRaises(SystemExit) as raised:
                    self.run_main(base_url)
                self.assertIn(expected, str(raised.exception.code))

    def test_a_key_loses_its_line_ending_and_one_no_header_can_carry_is_never_printed(self):
        server = self.serve((200, {}, {"accounts": []}))

        self.run_main(server.url, api_key="test-key\r\n")

        self.assertEqual("Bearer test-key", server.calls[0]["authorization"])
        bad_keys = {
            "a line break inside": "secret\r\nvalue",
            "a space inside": "secret value",
            "a control character": "secret\x7fvalue",
            "not ASCII": "secret\u2026value",
        }
        for name, key in bad_keys.items():
            with self.subTest(name):
                printed = io.StringIO()
                with (
                    self.assertRaises(SystemExit) as raised,
                    contextlib.redirect_stdout(printed),
                    mock.patch.dict(os.environ, {"HN_API_KEY": key, "HN_BASE_URL": server.url}),
                ):
                    list_accounts.main()
                self.assertNotIn("secret", printed.getvalue())
                self.assertIn("The API key holds whitespace", str(raised.exception.code))
                self.assertNotIn("secret", str(raised.exception.code))
        self.assertEqual(1, len(server.calls))

    def test_an_answer_that_is_not_a_json_object_ends_on_one_line(self):
        server = self.serve((200, {}, "<html>"))

        with self.assertRaises(SystemExit) as raised:
            self.run_main(server.url)

        self.assertIn("not a JSON object", str(raised.exception.code))


if __name__ == "__main__":
    unittest.main()
