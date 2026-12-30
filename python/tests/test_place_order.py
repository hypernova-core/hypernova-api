import contextlib
import io
import os
import re
import unittest
import uuid
from unittest import mock

import place_order

from .fake_api import FakeApi

ORDER = ["a1", "BTC", "buy", "0.01", "65000"]
LINE = "ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 on account a1\n"
SEND = ["--client-order-id", "id-1", "--send"]
POSITION_HINT = "  a fill may already be booked: read the position with GetAccountSnapshot before you place anything\n"
OPEN = 200, {}, {"orderId": "o1", "status": "ORDER_STATUS_OPEN"}
THROTTLED = 429, {"Retry-After": "3"}, {"code": "resource_exhausted", "message": "rate limit exceeded"}
RECORDED = {"orderId": "id-1", "symbol": "BTC", "type": "ORDER_TYPE_LIMIT", "side": "ORDER_SIDE_BUY", "quantity": "0.01", "price": "65000", "postOnly": False, "status": "ORDER_STATUS_OPEN"}


class PlaceOrderTest(unittest.TestCase):
    def run_main(self, argv, answer=OPEN, key="test-key"):
        self.server = FakeApi(answer if callable(answer) else lambda procedure, request: answer)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        printed, self.complaint = io.StringIO(), io.StringIO()
        # Every run is given the fake, with or without a key, so no broken check can send an order elsewhere.
        env = {"HN_BASE_URL": self.server.url} | ({} if key is None else {"HN_API_KEY": key})
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(printed), contextlib.redirect_stderr(self.complaint):
            try:
                place_order.main(argv)
            except SystemExit as stopped:
                return printed.getvalue(), stopped.code
        return printed.getvalue(), None

    def test_a_first_run_sends_nothing_and_prints_the_line_that_places_the_order(self):
        plain, stopped = self.run_main(ORDER)
        nothing_sent = self.server.calls
        post_only, _ = self.run_main(ORDER + ["--post-only"])

        added = re.fullmatch(re.escape(LINE) + r"Not sent: add (--client-order-id (\S+) --send) to place this order\.\n", plain)
        self.assertIsNotNone(added, plain)
        self.assertEqual(str(uuid.UUID(added[2])), added[2])
        self.assertEqual((None, []), (stopped, nothing_sent + self.server.calls))
        self.assertTrue(post_only.startswith("ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\nNot sent: add --client-order-id "), post_only)

        self.run_main(ORDER + added[1].split())

        self.assertEqual([added[2]], [call["request"]["clientOrderId"] for call in self.server.calls], "the line it printed places the order under the id it printed")

    def test_send_places_the_order_once_under_the_id_given(self):
        printed, stopped = self.run_main(["a1", "ETH", "sell", "0.5", "3100"] + SEND)

        (call,) = self.server.calls
        self.assertEqual("/api/v1/PlaceOrder", call["path"])
        self.assertEqual({"accountId": "a1", "clientOrderId": "id-1", "symbol": "ETH", "type": "ORDER_TYPE_LIMIT", "side": "ORDER_SIDE_SELL", "quantity": "0.5", "price": "3100"}, call["request"])
        self.assertEqual(("ORDER_TYPE_LIMIT ORDER_SIDE_SELL 0.5 ETH at 3100 on account a1\norder o1 ORDER_STATUS_OPEN\n", None), (printed, stopped))

    def test_send_without_an_id_is_refused_with_the_reason_and_sends_nothing(self):
        printed, stopped = self.run_main(ORDER + ["--send"])

        self.assertEqual(("", 2, []), (printed, stopped, self.server.calls))
        self.assertIn("--send needs --client-order-id: run the command without --send first", self.complaint.getvalue())

    def test_a_fill_and_a_smaller_accepted_size_are_printed(self):
        filled = {"orderId": "o1", "status": "ORDER_STATUS_FILLED", "acceptedQuantity": "0.005", "filledQuantity": "0.005", "averageFillPrice": "64990", "fee": "0.12", "positionId": "p1"}

        printed, _ = self.run_main(ORDER + ["--post-only"] + SEND, answer=(200, {}, filled))

        self.assertEqual("ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\norder o1 ORDER_STATUS_FILLED\n  accepted 0.005 of 0.01\n  filled 0.005 at 64990 fee 0.12 position p1\n", printed)
        self.assertEqual(("id-1", True), (self.server.calls[0]["request"]["clientOrderId"], self.server.calls[0]["request"]["postOnly"]))

    def test_send_and_the_read_ask_for_a_key(self):
        for name, argv in {"send": ORDER + SEND, "read": ORDER + SEND[:2]}.items():
            with self.subTest(name):
                _, stopped = self.run_main(argv, key=None)

                self.assertIn("Set HN_API_KEY", stopped)
                self.assertEqual([], self.server.calls)

    def test_an_order_that_is_not_whole_an_empty_id_or_a_shortened_flag_sends_nothing(self):
        cases = {
            "a side that is no side": ["a1", "BTC", "hold", "0.01", "65000"] + SEND,
            "an empty id": ORDER + ["--client-order-id", "", "--send"],
            "a blank id": ORDER + ["--client-order-id", "  ", "--send"],
            "a shortened --send": ORDER + SEND[:2] + ["--s"],
            "a shortened --client-order-id": ORDER + ["--client", "id-1", "--send"],
        }
        for name, argv in cases.items():
            with self.subTest(name):
                _, stopped = self.run_main(argv)

                self.assertEqual((2, []), (stopped, self.server.calls))

    def test_a_key_no_header_can_carry_is_refused_unprinted(self):
        printed, stopped = self.run_main(ORDER + SEND, key="secret\r\nvalue")

        self.assertIn("The API key holds whitespace", stopped)
        self.assertNotIn("secret", printed + stopped)
        self.assertEqual([], self.server.calls)

    def test_any_failed_placement_says_to_read_the_order_and_is_not_retried(self):
        cases = {
            "the server's deadline": (504, {"X-Request-Id": "req-7"}, {"code": "deadline_exceeded", "message": "deadline exceeded"}),
            "an answer that is no JSON": (200, {}, b"<html>"),
            "a refusal": (400, {}, {"code": "invalid_argument", "message": "price is off the tick"}),
            "a throttle, which says nothing about an earlier attempt": THROTTLED,
            "a refusal for the key": (401, {}, {"code": "unauthenticated", "message": "user is unauthenticated"}),
        }
        for name, answer in cases.items():
            with self.subTest(name):
                _, stopped = self.run_main(ORDER + SEND, answer=answer)

                self.assertEqual(["id-1"], [call["request"]["clientOrderId"] for call in self.server.calls])
                first, hint = stopped.split("\n")
                self.assertIn("(order id id-1: GetOrder says whether it was placed)", first)
                self.assertEqual("Read the order before you send it again: the same command without --send.", hint)

    def test_an_id_on_another_account_says_nothing_was_placed_and_to_preview_a_new_one(self):
        _, stopped = self.run_main(ORDER + SEND, answer=(409, {}, {"code": "already_exists", "message": "client order id is taken"}))

        self.assertEqual(["id-1"], [call["request"]["clientOrderId"] for call in self.server.calls])
        first, hint = stopped.split("\n")
        self.assertTrue(first.startswith("already_exists: PlaceOrder: client order id is taken"), first)
        self.assertEqual("This id names an order on another account, so nothing was placed. Remove both --send and --client-order-id ID to preview a new id.", hint)

    def test_an_id_without_send_reads_that_order_as_the_preview_shows_one_and_sends_nothing(self):
        cases = {
            "open": ({}, LINE + "order id-1 ORDER_STATUS_OPEN\n"),
            "no reason recorded": ({"rejectionReason": "ORDER_REJECTION_REASON_UNSPECIFIED"}, LINE + "order id-1 ORDER_STATUS_OPEN\n"),
            "rejected": (
                {"postOnly": True, "status": "ORDER_STATUS_REJECTED", "rejectionReason": "ORDER_REJECTION_REASON_INSUFFICIENT_MARGIN"},
                "ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\norder id-1 ORDER_STATUS_REJECTED\n  rejected ORDER_REJECTION_REASON_INSUFFICIENT_MARGIN\n" + POSITION_HINT,
            ),
            "cancelled": ({"status": "ORDER_STATUS_CANCELLED"}, LINE + "order id-1 ORDER_STATUS_CANCELLED\n" + POSITION_HINT),
            "filled": ({"status": "ORDER_STATUS_FILLED", "averageFillPrice": "64990", "filledAt": "2026-10-14T05:12:08Z"}, LINE + "order id-1 ORDER_STATUS_FILLED\n  filled at 64990 2026-10-14T05:12:08Z\n"),
            "another order's id": ({"side": "ORDER_SIDE_SELL", "type": "ORDER_TYPE_MARKET", "price": None}, "ORDER_TYPE_MARKET ORDER_SIDE_SELL 0.01 BTC on account a1\norder id-1 ORDER_STATUS_OPEN\n"),
        }
        for name, (recorded, shown) in cases.items():
            with self.subTest(name):
                printed, stopped = self.run_main(ORDER + SEND[:2], answer=(200, {}, {"order": RECORDED | recorded}))

                self.assertEqual((shown, None), (printed, stopped))
                self.assertEqual([("/api/v1/GetOrder", {"accountId": "a1", "orderId": "id-1"})], [(call["path"], call["request"]) for call in self.server.calls])

    def test_a_second_send_that_answers_a_cancelled_order_says_to_read_the_position(self):
        printed, stopped = self.run_main(ORDER + SEND, answer=(200, {}, {"orderId": "id-1", "status": "ORDER_STATUS_CANCELLED"}))

        self.assertEqual((LINE + "order id-1 ORDER_STATUS_CANCELLED\n" + POSITION_HINT, None), (printed, stopped))

    def test_an_order_that_is_not_recorded_may_still_be_on_its_way(self):
        printed, stopped = self.run_main(ORDER + SEND[:2], answer=(404, {}, {"code": "not_found", "message": "order not found"}))
        _, throttled = self.run_main(ORDER + SEND[:2], answer=THROTTLED)

        self.assertEqual("", printed)
        self.assertEqual(
            "not_found: GetOrder: order not found\n"
            "No order id-1 is recorded. Well over ten seconds after the last send, that means nothing was placed. "
            "Before then the placement can still be in progress: read the order again later, or run the same command with --send, "
            "which answers the first order or places it.",
            stopped,
        )
        self.assertEqual("resource_exhausted: GetOrder: rate limit exceeded", throttled)


if __name__ == "__main__":
    unittest.main()
