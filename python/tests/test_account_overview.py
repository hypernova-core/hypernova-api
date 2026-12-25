import contextlib
import io
import os
import unittest
from unittest import mock

import account_overview

from .fake_api import FakeApi

ANSWERS = {
    "ListAccounts": {
        "accounts": [
            {"accountId": "a1", "type": "ACCOUNT_TYPE_FUNDED", "state": "ACCOUNT_STATE_ACTIVE"},
            {"accountId": "a2", "type": "ACCOUNT_TYPE_EVALUATION", "state": "ACCOUNT_STATE_FAILED"},
            {"accountId": "a3", "type": "ACCOUNT_TYPE_DEMO", "state": "ACCOUNT_STATE_SUSPENDED"},
        ]
    },
    "GetAccountSnapshot": {
        "a1": {
            "balance": {"equity": "100500", "availableBalance": "98000"},
            "positions": [{"symbol": "BTC", "side": "POSITION_SIDE_LONG", "size": "0.25", "entryPrice": "98000", "unrealizedPnl": "500"}],
        },
        "a3": {"positions": []},
    },
    "ListOpenOrders": {
        "a1": {
            "orders": [
                {"orderId": "o1", "symbol": "BTC", "side": "ORDER_SIDE_SELL", "type": "ORDER_TYPE_LIMIT", "quantity": "0.25"},
                {"orderId": "o2", "symbol": "BTC", "side": "ORDER_SIDE_SELL", "type": "ORDER_TYPE_STOP_LOSS", "quantity": "1", "closePosition": True},
            ],
        },
        "a3": {"orders": []},
    },
    "ListTrades": {
        "a1": {"trades": [{"executedAt": "2026-10-14T05:12:08Z", "symbol": "BTC", "side": "ORDER_SIDE_BUY", "quantity": "0.25", "price": "98000"}], "hasMore": True},
        "a3": {"trades": [], "hasMore": False},
    },
}
PRINTED = """\
a1 ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE
  equity 100500 available 98000
  position BTC POSITION_SIDE_LONG 0.25 entry 98000 unrealized 500
  open order BTC ORDER_SIDE_SELL ORDER_TYPE_LIMIT 0.25 o1
  open order BTC ORDER_SIDE_SELL ORDER_TYPE_STOP_LOSS full position o2
  trade 2026-10-14T05:12:08Z BTC ORDER_SIDE_BUY 0.25 at 98000
a2 ACCOUNT_TYPE_EVALUATION ACCOUNT_STATE_FAILED
a3 ACCOUNT_TYPE_DEMO ACCOUNT_STATE_SUSPENDED
  balance unavailable: the positions below may be incomplete
"""


def answer(procedure, request):
    if procedure == "GetAccountSnapshot" and request["accountId"] == "refused":
        return 404, {"X-Request-Id": "req-7"}, {"code": "not_found", "message": "account not found"}
    answers = ANSWERS[procedure]
    return 200, {}, answers[request["accountId"]] if "accountId" in request else answers


class AccountOverviewTest(unittest.TestCase):
    def run_main(self, answer, key="test-key", printed=None):
        server = FakeApi(answer)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        printed = printed or io.StringIO()
        with mock.patch.dict(os.environ, {"HN_API_KEY": key, "HN_BASE_URL": server.url}), contextlib.redirect_stdout(printed):
            account_overview.main()
        return server, printed.getvalue()

    def test_prints_each_live_account_from_reads_on_one_connection(self):
        server, printed = self.run_main(answer)

        self.assertEqual(PRINTED, printed)
        self.assertEqual(1, server.connections)
        self.assertEqual({"accountId": "a1", "limit": 5}, next(call["request"] for call in server.calls if call["path"].endswith("/ListTrades")))

    def test_no_accounts_and_a_restricted_demo_before_a_funded_account(self):
        _, empty = self.run_main(lambda procedure, request: (200, {}, {"accounts": []}))
        self.assertEqual("This key reaches no accounts.", empty.strip())

        def mixed(procedure, request):
            if procedure == "ListAccounts":
                demo = {"accountId": "restricted", "type": "ACCOUNT_TYPE_DEMO", "state": "ACCOUNT_STATE_ACTIVE"}
                return 200, {}, {"accounts": [demo, ANSWERS["ListAccounts"]["accounts"][0]]}
            if request["accountId"] == "restricted":
                return 403, {"X-Hn-Error-Kind": "DEMO_VIA_API_KEY"}, {}
            return answer(procedure, request)

        _, printed = self.run_main(mixed)
        self.assertIn("demo account unavailable with this key", printed)
        self.assertIn("equity 100500", printed)

    def test_a_key_no_header_can_carry_is_refused_unprinted(self):
        printed = io.StringIO()
        with self.assertRaises(SystemExit) as raised:
            self.run_main(answer, key="secret value", printed=printed)

        self.assertIn("The API key holds whitespace", str(raised.exception.code))
        self.assertNotIn("secret", printed.getvalue() + str(raised.exception.code))

    def test_a_refused_call_ends_on_one_line(self):
        def refused(procedure, request):
            if procedure == "ListAccounts":
                return 200, {}, {"accounts": [{"accountId": "refused", "type": "ACCOUNT_TYPE_FUNDED", "state": "ACCOUNT_STATE_ACTIVE"}]}
            return answer(procedure, request)

        with self.assertRaises(SystemExit) as raised:
            self.run_main(refused)

        self.assertEqual("not_found: GetAccountSnapshot: account not found (request id req-7)", raised.exception.code)


if __name__ == "__main__":
    unittest.main()
