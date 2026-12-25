import http.server
import json
import logging
import os
import queue
import stat
import struct
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import account_stream_reader
from hypernova_api import AccountStreamReader, CheckpointError, ConfigError, StreamError
from hypernova_api.stream import checkpoint_scope, save_checkpoint

from .fake_api import FakeProxy

BAD_KEYS = {
    "a line break inside": "secret\r\nvalue",
    "a space inside": "secret value",
    "a control character": "secret\x7fvalue",
    "not ASCII": "secret\u2026value",
    "only whitespace": " \n",
}

ACCOUNT = "018f3c6a-0000-7000-8000-00000000000a"
OTHER = "018f3c6a-0000-7000-8000-00000000000b"
DROP = object()
# A 429 with Retry-After always carries this code.
THROTTLED = (429, {"Retry-After": "7"}, {"code": "resource_exhausted", "message": "rate limit exceeded"})
EXAMPLE_URL = "https://api.example.test/api/v1"


class Done(Exception):
    """Raised from the injected sleep to end run()."""


logging.disable(logging.CRITICAL)


def raw(text, flags=0):
    payload = text.encode()
    return struct.pack(">BI", flags, len(payload)) + payload


def frame(message, flags=0):
    return raw(json.dumps(message), flags)


def event(member, payload, account_id=ACCOUNT):
    return frame({"accountId": account_id, member: payload})


def end(code=None, kind=None, **metadata):
    message = {}
    if code:
        message["error"] = {"code": code, "message": "refused"}
    if kind:
        metadata["X-Hn-Error-Kind"] = kind
    if metadata:
        message["metadata"] = {name.replace("_", "-"): [value] for name, value in metadata.items()}
    return frame(message, flags=0x02)


def ready(token="t1", complete=True):
    return frame({"ready": {"resumeToken": token, "tradesComplete": complete}})


def heartbeat(**fields):
    return frame({"heartbeat": fields})


def account(account_id=ACCOUNT, state="ACCOUNT_STATE_ACTIVE"):
    return {"accountId": account_id, "type": "ACCOUNT_TYPE_FUNDED", "state": state}


def balance(equity):
    return {"equity": equity, "cashBalance": equity}


def position(size, position_id="p1"):
    return {"positionId": position_id, "symbol": "BTC", "side": "POSITION_SIDE_LONG", "size": size}


def order(order_id, status="ORDER_STATUS_OPEN"):
    return {"orderId": order_id, "symbol": "BTC", "status": status, "quantity": "0.5"}


def trade(trade_id, order_id="o1"):
    return {"tradeId": trade_id, "orderId": order_id, "symbol": "BTC", "quantity": "0.5", "price": "100000"}


def snapshot(equity="1000", orders=("o1",)):
    return [
        event("account", account()),
        event("balance", balance(equity)),
        event("positions", {"positions": [position("0.5")]}),
        event("openOrders", {"orders": [order(o) for o in orders]}),
    ]


class FakeApi(http.server.ThreadingHTTPServer):
    """Serves one scripted stream per connection, in order, and answers ListTrades from a callable."""

    daemon_threads = True

    def __init__(self, streams, trade_pages=None):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.streams = list(streams)
        self.trade_pages = trade_pages or (lambda request: {"trades": [], "hasMore": False})
        self.stream_requests, self.trade_requests, self.trade_connections = [], [], set()
        # True from a held stream the test released, False from one that waited out its limit.
        self.waits = queue.Queue()
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    # A reader that fails an attempt hangs up mid-script, so a broken pipe here is the test working.
    def handle_error(self, request, client_address):
        pass

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}/api/v1"


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/api/v1/ListTrades":
            request = json.loads(body)
            self.server.trade_requests.append(request)
            self.server.trade_connections.add(self.client_address)
            answer = self.server.trade_pages(request)
            self._plain(*answer) if isinstance(answer, tuple) else self._plain(answer)
            return
        self.close_connection = True
        _, length = struct.unpack(">BI", body[:5])
        self.server.stream_requests.append({"path": self.path, "headers": dict(self.headers), "body": json.loads(body[5 : 5 + length])})
        script = self.server.streams.pop(0)
        if isinstance(script, tuple):
            self._plain(*script)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/connect+json")
        self.send_header("X-Request-Id", "req-9")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for step in script:
            if step is DROP:
                return
            if isinstance(step, threading.Event):
                self.server.waits.put(step.wait(10))
                return
            self.wfile.write(b"%x\r\n%s\r\n" % (len(step), step))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")

    def _plain(self, answer, headers=None, refusal=None):
        status, data = (answer, json.dumps(refusal).encode() if refusal else b"") if isinstance(answer, int) else (200, json.dumps(answer).encode())
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class ReaderTest(unittest.TestCase):
    def serve(self, streams, trade_pages=None):
        server = FakeApi(streams, trade_pages)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def reader(self, server, **options):
        options.setdefault("watchdog_seconds", 5)
        return AccountStreamReader(server.url, "test-key", **options)

    def went_on(self, delay):
        # Raised from the sleep, so a reader that fails to stop fails its test instead of reconnecting forever.
        self.fail("the reader waited to reconnect when it should have stopped")

    def view(self, reader, account_id=ACCOUNT):
        return reader.state.accounts[account_id]

    def test_snapshot_commits_on_ready_then_live_events_apply(self):
        stale_during_live = []
        server = self.serve([snapshot() + [ready("v1.hojvcu4pq2"), event("order", order("o2")), event("trade", trade("tr1")), event("balance", balance("990")), end()]])
        reader = self.reader(server, on_trade=lambda account_id, t: stale_during_live.append(reader.state.stale))

        self.assertTrue(reader.state.stale)
        reader.attempt()

        request = server.stream_requests[0]
        self.assertEqual("/api/v1/StreamAccountEvents", request["path"])
        self.assertEqual("Bearer test-key", request["headers"]["Authorization"])
        self.assertEqual("application/connect+json", request["headers"]["Content-Type"])
        self.assertEqual({}, request["body"])
        view = self.view(reader)
        self.assertEqual(account(), view["account"])
        self.assertEqual("990", view["balance"]["equity"])
        self.assertEqual([position("0.5")], view["positions"])
        self.assertEqual({"o1", "o2"}, set(view["openOrders"]))
        self.assertEqual({"tr1"}, set(reader.state.seen_trades))
        self.assertEqual("v1.hojvcu4pq2", reader.resume_token)
        self.assertEqual([False], stale_during_live)
        self.assertTrue(reader.state.stale, "a reader that is no longer connected holds stale state")
        self.assertEqual([], server.trade_requests, "a complete replay needs no ListTrades")

    def test_an_attempt_that_ends_before_ready_keeps_the_old_state_stale(self):
        partial = [event("account", account()), event("balance", balance("5")), event("positions", {"positions": []}), event("trade", trade("tr9"))]
        for name, ending, code in [("dropped", [DROP], "transport"), ("clean end", [end()], None), ("refused", [end("unavailable")], "unavailable")]:
            with self.subTest(name):
                server = self.serve([snapshot() + [ready(), end()], partial + ending])
                reader = self.reader(server)
                reader.attempt()

                if code is None:
                    reader.attempt()
                else:
                    with self.assertRaises(StreamError) as raised:
                        reader.attempt()
                    self.assertEqual(code, raised.exception.code)

                self.assertEqual("1000", self.view(reader)["balance"]["equity"])
                self.assertEqual([position("0.5")], self.view(reader)["positions"])
                self.assertNotIn("tr9", reader.state.seen_trades)
                self.assertTrue(reader.state.stale)

    def test_a_first_connect_backfills_once_and_a_reconnect_takes_its_fills_from_the_replay(self):
        seen = []
        closed = event("account", account(OTHER, "ACCOUNT_STATE_FAILED"), OTHER)
        server = self.serve(
            [
                [closed] + snapshot() + [ready("t1", complete=False), event("trade", trade("tr2")), end()],
                [closed] + snapshot("900") + [event("trade", trade("tr2")), event("trade", trade("tr3")), ready("t2"), end()],
            ],
            lambda request: {"trades": [trade("tr1")] if request["accountId"] == ACCOUNT else [], "hasMore": False},
        )
        reader = self.reader(server, on_trade=lambda account_id, t: seen.append(t["tradeId"]))

        reader.attempt()
        reader.attempt()

        self.assertEqual([{}, {"resumeToken": "t1"}], [r["body"] for r in server.stream_requests])
        self.assertEqual([OTHER, ACCOUNT], [r["accountId"] for r in server.trade_requests], "only the first connect pages ListTrades")
        self.assertEqual(["tr1", "tr2", "tr3"], seen)
        self.assertEqual("900", self.view(reader)["balance"]["equity"])
        self.assertEqual({"account": account(OTHER, "ACCOUNT_STATE_FAILED"), "balance": None, "positions": [], "openOrders": {}, "unresolved": set()}, self.view(reader, OTHER))
        self.assertEqual("t2", reader.resume_token)

    def test_reconnect_sends_the_token_of_the_last_ready_even_after_a_restart(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        server = self.serve([
            snapshot() + [ready("t1"), end()],
            snapshot() + [heartbeat(resumeToken="early"), ready("t2"), heartbeat(), heartbeat(resumeToken="t3"), heartbeat(resumeToken=7), end()],
            [end()],
        ])
        reader = self.reader(server, state_path=state_path)
        reader.attempt()
        reader.attempt()
        self.assertEqual("t2", reader.resume_token, "a heartbeat carries no token, so a field of that name on one is unknown")

        self.reader(server, state_path=state_path).attempt()

        self.assertEqual([{}, {"resumeToken": "t1"}, {"resumeToken": "t2"}], [r["body"] for r in server.stream_requests])

    def test_unknown_members_and_new_metadata_are_ignored(self):
        unknown = [frame({"accountId": ACCOUNT, "fundingPayment": {"paymentId": "f1"}}), frame({"maintenance": {"at": "2026-11-27T00:00:00Z"}})]
        metadata_first = raw('{"eventId":"7","accountId":"%s","balance":{"equity":"990","cashBalance":"990","bonus":"1"},"sentAt":"x"}' % ACCOUNT)
        metadata_last = raw('{"order":{"orderId":"o2","symbol":"BTC","status":"ORDER_STATUS_OPEN"},"sequence":3,"accountId":"%s"}' % ACCOUNT)
        new_ready = frame({"ready": {"resumeToken": "t1", "tradesComplete": True, "serverTime": "x"}, "eventId": "8"})
        server = self.serve([unknown + snapshot() + unknown + [new_ready] + unknown + [metadata_first, metadata_last] + unknown + [end()]])
        reader = self.reader(server)

        reader.attempt()

        self.assertEqual([ACCOUNT], list(reader.state.accounts))
        self.assertEqual("990", self.view(reader)["balance"]["equity"])
        self.assertEqual({"o1", "o2"}, set(self.view(reader)["openOrders"]))
        self.assertEqual("t1", reader.resume_token)

    def test_malformed_known_data_fails_the_attempt(self):
        cases = {
            "trade without an id": event("trade", {"orderId": "o1", "symbol": "BTC", "quantity": "1", "price": "1"}),
            "positions not a list": event("positions", {"positions": {"p1": position("1")}}),
            "open orders missing": event("openOrders", {}),
            "no account id": frame({"order": order("o2")}),
            "payload not an object": event("order", "o2"),
            "end error not an object": frame({"error": "x"}, 0x02),
            "not json": raw("{not json"),
            "not an object": raw("[1]"),
        }
        for name, bad in cases.items():
            for when, script in [("after ready", snapshot() + [ready(), bad, event("balance", balance("1")), end()]), ("before ready", snapshot() + [bad, ready(), end()])]:
                with self.subTest(name=name, when=when):
                    reader = self.reader(self.serve([script]))

                    with self.assertRaises(StreamError) as raised:
                        reader.attempt()

                    self.assertEqual(("malformed", "req-9"), (raised.exception.code, raised.exception.request_id))
                    if when == "after ready":
                        self.assertEqual("1000", self.view(reader)["balance"]["equity"])
                    else:
                        self.assertEqual({}, reader.state.accounts)

    def test_a_truncated_stream_fails_the_attempt(self):
        cut = event("balance", balance("1"))
        cases = {
            "payload cut short": ([cut[:-4]], "truncated"),
            "prefix cut short": ([cut[:3]], "truncated"),
            "no end-of-stream frame": ([], "truncated"),
            "connection dropped mid-frame": ([cut[:-4], DROP], "transport"),
        }
        for name, (tail, code) in cases.items():
            with self.subTest(name):
                reader = self.reader(self.serve([snapshot() + [ready()] + tail]))

                with self.assertRaises(StreamError) as raised:
                    reader.attempt()

                self.assertEqual((code, "req-9"), (raised.exception.code, raised.exception.request_id))
                self.assertEqual("1000", self.view(reader)["balance"]["equity"])
                self.assertTrue(reader.state.stale)

    def test_the_stream_goes_through_the_configured_proxy_as_the_calls_do(self):
        proxy = FakeProxy()
        self.addCleanup(proxy.close)

        with mock.patch.dict(os.environ, {"HTTPS_PROXY": f"http://{proxy.address}"}, clear=True):
            with self.assertRaises(StreamError) as raised:
                AccountStreamReader("https://127.0.0.1:1/api/v1", "test-key", watchdog_seconds=5).attempt()

        self.assertEqual("transport", raised.exception.code)
        (asked,), (tunnelled,) = proxy.asked, proxy.tunnelled
        self.assertTrue(asked.startswith(b"CONNECT 127.0.0.1:1 HTTP/1."), asked)
        self.assertEqual(0x16, tunnelled[0], "what goes through the tunnel opens with a TLS handshake")
        self.assertNotIn(b"test-key", asked + tunnelled)

    def test_a_silent_stream_trips_the_watchdog(self):
        release = threading.Event()
        self.addCleanup(release.set)
        server = self.serve([snapshot() + [ready(), heartbeat(), release]])
        reader = self.reader(server, watchdog_seconds=0.2)

        with self.assertRaises(StreamError) as raised:
            reader.attempt()
        release.set()

        self.assertEqual("transport", raised.exception.code)
        self.assertTrue(reader.state.stale)
        self.assertTrue(server.waits.get(timeout=5), "the reader gave up while the server still held the stream open")

    def test_an_incomplete_replay_pages_list_trades_before_saving_the_token(self):
        tokens_while_paging, seen = [], []

        def trade_pages(request):
            tokens_while_paging.append(reader.resume_token)
            if request["accountId"] == OTHER:
                return {"trades": [], "hasMore": False}
            if request["offset"] == 0:
                return {"trades": [trade("tr2"), trade("tr1")], "hasMore": True}
            return {"trades": [trade("tr0")], "hasMore": False}

        both = snapshot() + [event("account", account(OTHER), OTHER), event("trade", trade("tr1"))]
        server = self.serve([both + [ready("t1", complete=False), end()], both + [ready("t2", complete=False), end()]], trade_pages)
        reader = self.reader(server, on_trade=lambda account_id, t: seen.append(t["tradeId"]))

        reader.attempt()

        first = server.trade_requests
        self.assertEqual([(ACCOUNT, 0), (ACCOUNT, 2), (OTHER, 0)], [(r["accountId"], r["offset"]) for r in first])
        self.assertEqual([200, 200, 200], [r["limit"] for r in first])
        self.assertEqual(1, len({json.dumps(r["window"]) for r in first}), "the window is pinned across pages and accounts")
        self.assertEqual(timedelta(hours=24), _time(first[0]["window"]["to"]) - _time(first[0]["window"]["from"]))
        self.assertEqual(["tr1", "tr2", "tr0"], seen)
        self.assertEqual(["", "", ""], tokens_while_paging)
        self.assertEqual("t1", reader.resume_token)

        reader.attempt()

        second = server.trade_requests[3]
        self.assertEqual(_time(first[0]["window"]["to"]) - timedelta(minutes=2), _time(second["window"]["from"]))
        self.assertEqual(["tr1", "tr2", "tr0"], seen)

    def test_orders_close_by_either_cancel_shape_and_never_reopen(self):
        live = [
            event("orderCancelled", {"orderId": "o1", "reason": "ORDER_CANCEL_REASON_USER"}),
            event("order", order("o2", "ORDER_STATUS_CANCELLED")),
            event("order", order("o1")),
            event("order", order("o2")),
            event("order", order("o5", "ORDER_STATUS_FILLED")),
            event("order", order("o6", "ORDER_STATUS_FROM_A_LATER_VERSION")),
        ]
        server = self.serve([
            snapshot(orders=("o1", "o2", "o3")) + [ready()] + live + [end()],
            snapshot(orders=("o1", "o4")) + [ready(), event("openOrders", {"orders": [order("o2"), order("o7")]}), end()],
        ])
        reader = self.reader(server)

        reader.attempt()

        self.assertEqual({"o3", "o6"}, set(self.view(reader)["openOrders"]))
        self.assertEqual({"o1", "o2", "o5"}, reader.state.closed_orders)

        reader.attempt()

        self.assertEqual({"o7"}, set(self.view(reader)["openOrders"]), "each list replaces the last whole, minus closed orders")

    def test_the_end_of_stream_error_carries_its_code_kind_and_metadata(self):
        cases = {
            "the account that could not be read": (end("unavailable", "ACCOUNT_SNAPSHOT_UNAVAILABLE", X_Hn_Account_Id=ACCOUNT), ("unavailable", "ACCOUNT_SNAPSHOT_UNAVAILABLE", ACCOUNT, 0)),
            "how long to wait": (end("resource_exhausted", Retry_After="12"), ("resource_exhausted", "", "", 12)),
            "lower-case names": (frame({"error": {"code": "resource_exhausted"}, "metadata": {"x-hn-error-kind": ["TOO_MANY_STREAMS"], "retry-after": ["3"]}}, 0x02), ("resource_exhausted", "TOO_MANY_STREAMS", "", 3)),
            "no metadata": (end("internal"), ("internal", "", "", 0)),
        }
        for name, (ending, expected) in cases.items():
            with self.subTest(name):
                reader = self.reader(self.serve([[ending]]))

                with self.assertRaises(StreamError) as raised:
                    reader.attempt()

                error = raised.exception
                self.assertEqual(expected, (error.code, error.kind, error.account_id, error.retry_after))
                self.assertEqual(200, error.status, "the stream answered 200 and refused in its last frame")

    def test_run_reconnects_on_every_end_with_backoff(self):
        delays = []
        server = self.serve([
            [end()],
            [end("unavailable")],
            (429, {"Retry-After": "7"}),
            [DROP],
            snapshot() + [ready(), end("unavailable")],
            [end("unavailable")],
            [end("resource_exhausted", "TOO_MANY_STREAMS", Retry_After="20")],
            # A deploy cuts the stream with no last frame.
            snapshot() + [ready()],
        ])

        def sleep(delay):
            delays.append(delay)
            if len(delays) == 8:
                raise Done

        reader = self.reader(server, sleep=sleep, rand=lambda low, high: high)
        with self.assertRaises(Done):
            reader.run()

        self.assertEqual([2, 2, 7, 8, 2, 4, 20, 2], delays)
        self.assertEqual(8, len(server.stream_requests))

    def test_run_stops_on_a_refusal_a_reconnect_cannot_change(self):
        cases = {
            "the key is not valid": ([end("unauthenticated")], "unauthenticated"),
            "the key was revoked while streaming": (snapshot() + [ready(), end("unauthenticated")], "unauthenticated"),
            "the stream is not enabled for the user": ([end("permission_denied", "EVENT_STREAM_DISABLED")], "permission_denied"),
            "the user has no account to stream": ([end("failed_precondition")], "failed_precondition"),
            "any other 4xx": ((400, {}), "http_400"),
            "a wrong url": ((404, {}), "http_404"),
            "a restricted location": ((403, {}), "http_403"),
            "a redirect": ((307, {"Location": "/elsewhere"}), "http_307"),
        }
        for name, (refusal, code) in cases.items():
            with self.subTest(name):
                server = self.serve([refusal, [end()]])
                reader = self.reader(server, sleep=self.went_on)

                with self.assertRaises(StreamError) as raised:
                    reader.run()

                self.assertEqual(code, raised.exception.code)
                self.assertEqual(1, len(server.stream_requests))

    def test_run_reconnects_after_a_408(self):
        reader = self.reader(self.serve([(408, {})]), sleep=mock.Mock(side_effect=Done))

        with self.assertRaises(Done):
            reader.run()

    def test_backoff_is_capped(self):
        delays = []

        def sleep(delay):
            delays.append(delay)
            raise Done

        reader = self.reader(self.serve([[end("unavailable")]]), sleep=sleep, rand=lambda low, high: high)
        reader.failures = 10

        with self.assertRaises(Done):
            reader.run()

        self.assertEqual([30], delays)

    def test_on_ready_sees_the_committed_snapshot_and_on_event_only_what_follows(self):
        seen = []
        server = self.serve([snapshot() + [ready(), event("order", order("o2")), event("trade", trade("tr1")), end()]])
        reader = self.reader(
            server,
            on_ready=lambda state: seen.append(("ready", sorted(state.accounts[ACCOUNT]["openOrders"]), state.stale)),
            on_event=lambda account_id, member, payload: seen.append((member, account_id, payload.get("orderId"))),
        )

        reader.attempt()

        self.assertEqual([("ready", ["o1"], False), ("order", ACCOUNT, "o2"), ("trade", ACCOUNT, "o1")], seen)

    def test_the_base_url_carries_the_api_path(self):
        server = self.serve([[end()]])
        AccountStreamReader(server.url + "/", "test-key", watchdog_seconds=5).attempt()

        self.assertEqual("/api/v1/StreamAccountEvents", server.stream_requests[0]["path"])

    def test_a_fill_the_callback_failed_on_is_delivered_again(self):
        calls = []

        def on_trade(account_id, fill):
            calls.append(fill["tradeId"])
            if len(calls) == 1:
                raise RuntimeError("database is locked")

        server = self.serve([
            snapshot() + [ready("t1"), event("trade", trade("tr1")), end()],
            snapshot() + [event("trade", trade("tr1")), ready("t2"), end()],
        ])
        reader = self.reader(server, on_trade=on_trade)

        with self.assertRaises(StreamError) as raised:
            reader.attempt()
        self.assertEqual("callback", raised.exception.code, "a store failure takes the reconnect path")
        self.assertEqual(set(), set(reader.state.seen_trades))
        reader.attempt()

        self.assertEqual(["tr1", "tr1"], calls)
        self.assertEqual({"tr1"}, set(reader.state.seen_trades))

    def test_a_failed_first_backfill_retries_from_the_same_boundary(self):
        incomplete = snapshot() + [ready("t1", complete=False), end()]
        server = self.serve([incomplete, incomplete], lambda request: {"trades": [trade("tr1")]})
        on_trade = mock.Mock(side_effect=[RuntimeError("store unavailable"), None])
        reader = self.reader(server, on_trade=on_trade)
        now = datetime.now(timezone.utc)
        with mock.patch("hypernova_api.stream.datetime", wraps=datetime) as clock:
            clock.now.return_value = now
            with self.assertRaises(StreamError) as raised:
                reader.attempt()
            self.assertEqual("callback", raised.exception.code)
            clock.now.return_value = now + timedelta(seconds=7)
            reader.attempt()

        first, retry = (r["window"] for r in server.trade_requests)
        self.assertEqual(first["from"], retry["from"])
        self.assertNotEqual(first["to"], retry["to"])
        self.assertEqual(2, on_trade.call_count)

    def test_a_restart_retries_every_account_from_the_first_backfill_even_if_the_first_page_failed(self):
        path = os.path.join(tempfile.mkdtemp(), "state.json")
        now = datetime.now(timezone.utc)
        at = now - timedelta(days=1) + timedelta(seconds=1)
        both = snapshot() + [event("account", account(OTHER), OTHER), ready("t1", complete=False), end()]

        def page(request):
            return {"trades": [trade(request["accountId"])] if _time(request["window"]["from"]) <= at else []}

        server = self.serve([both, both], page)
        on_trade = mock.Mock(side_effect=[RuntimeError("store unavailable"), None, None])
        with mock.patch("hypernova_api.stream.datetime", wraps=datetime) as clock:
            clock.now.return_value = now
            with self.assertRaises(StreamError) as raised:
                self.reader(server, state_path=path, on_trade=on_trade).attempt()
            self.assertEqual("callback", raised.exception.code)
            clock.now.return_value = now + timedelta(seconds=7)
            self.reader(server, state_path=path, on_trade=on_trade).attempt()

        self.assertEqual([ACCOUNT, ACCOUNT, OTHER], [call.args[0] for call in on_trade.call_args_list])
        self.assertEqual([{}, {}], [r["body"] for r in server.stream_requests])
        self.assertEqual("t1", self.reader(server, state_path=path).resume_token)

    def test_a_complete_replay_cannot_discard_a_pending_list_trades_window(self):
        path = os.path.join(tempfile.mkdtemp(), "state.json")
        complete = snapshot() + [ready("new"), end()]
        pages = iter([{"trades": [trade("late")]}, (503, {}), {"trades": [trade("late")]}])
        server = self.serve([snapshot() + [ready("early", complete=False), end()], complete, complete, complete], lambda request: next(pages))
        last = datetime.now(timezone.utc).replace(microsecond=0)
        save_checkpoint(path, checkpoint_scope(server.url, "test-key"), "old", {ACCOUNT: last})
        on_trade = mock.Mock(side_effect=[RuntimeError("store unavailable"), None])
        reader = self.reader(server, state_path=path, on_trade=on_trade)
        with self.assertRaises(StreamError) as raised:
            reader.attempt()
        self.assertEqual("callback", raised.exception.code)
        with self.assertRaises(StreamError) as raised:
            reader.attempt()
        self.assertEqual(503, raised.exception.status)
        restarted = self.reader(server, state_path=path, on_trade=on_trade)
        self.assertEqual(("old", {ACCOUNT: last}), (restarted.resume_token, restarted.reconciled_to))
        restarted.attempt()
        self.reader(server, state_path=path, on_trade=on_trade).attempt()

        self.assertEqual(2, on_trade.call_count)
        self.assertEqual([last - timedelta(minutes=2)] * 3, [_time(r["window"]["from"]) for r in server.trade_requests])
        self.assertEqual(["old", "old", "old", "new"], [r["body"]["resumeToken"] for r in server.stream_requests])

    def test_a_throttled_page_is_asked_again_at_the_same_offset(self):
        waits, seen, answers = [], [], iter([THROTTLED, (429, {}, THROTTLED[2]), {"trades": [trade("tr0")], "hasMore": False}])

        def trade_pages(request):
            if request["offset"] == 0:
                return {"trades": [trade("tr2"), trade("tr1")], "hasMore": True}
            return next(answers)

        server = self.serve([snapshot() + [ready("t1", complete=False), end()]], trade_pages)
        reader = self.reader(server, sleep=waits.append, on_trade=lambda account_id, fill: seen.append(fill["tradeId"]))

        reader.attempt()

        self.assertEqual([0, 2, 2, 2], [r["offset"] for r in server.trade_requests])
        self.assertEqual(1, len({json.dumps(r["window"]) for r in server.trade_requests}), "the retry keeps the window")
        self.assertEqual([7, 1], waits, "a refusal with no Retry-After still waits a second")
        self.assertEqual(["tr2", "tr1", "tr0"], seen)
        self.assertEqual("t1", reader.resume_token)

    def test_a_backfill_that_stays_throttled_fails_the_attempt_and_backs_off(self):
        delays = []
        server = self.serve([snapshot() + [ready("t1", complete=False), end()]] * 3, lambda request: THROTTLED)

        def sleep(delay):
            delays.append(delay)
            if len(delays) == 15:
                raise Done

        reader = self.reader(server, sleep=sleep, rand=lambda low, high: high)
        with self.assertRaises(Done):
            reader.run()

        self.assertEqual([[7, 7, 7, 7]] * 3, [delays[n : n + 4] for n in (0, 5, 10)], "four waits for the one page, then the attempt fails")
        self.assertEqual([7, 7, 8], delays[4::5], "Retry-After is the floor between attempts, and the backoff still doubles under it")
        self.assertEqual({0}, {r["offset"] for r in server.trade_requests})
        self.assertEqual("", reader.resume_token)

    def test_a_refused_page_stops_the_reader_under_the_servers_code(self):
        cases = {
            "unauthenticated": (401, {}, {"code": "unauthenticated", "message": "the key was revoked"}),
            "invalid_argument": (400, {}, {"code": "invalid_argument", "message": "limit is out of range"}),
        }
        for code, refusal in cases.items():
            with self.subTest(code):
                server = self.serve([snapshot() + [ready("t1", complete=False), end()]], lambda request: refusal)
                reader = self.reader(server, sleep=self.went_on)

                with self.assertRaises(StreamError) as raised:
                    reader.run()

                self.assertEqual((code, refusal[0]), (raised.exception.code, raised.exception.status))

    def test_a_backfill_pages_over_one_connection_and_closes_it(self):
        def trade_pages(request):
            if request["offset"] == 0:
                return {"trades": [trade("tr2"), trade("tr1")], "hasMore": True}
            return {"trades": [trade("tr0")], "hasMore": False}

        both = snapshot() + [event("account", account(OTHER), OTHER)]
        server = self.serve([both + [ready("t1", complete=False), end()]] * 2, trade_pages)
        reader = self.reader(server)

        reader.attempt()

        self.assertEqual((4, 1), (len(server.trade_requests), len(server.trade_connections)))

        reader.attempt()

        self.assertEqual(2, len(server.trade_connections), "no connection is left open between backfills")

    def test_a_full_page_is_followed_by_the_next_offset_even_when_it_says_no_more(self):
        seen = []

        def trade_pages(request):
            if request["offset"] == 0:
                return {"trades": [trade(f"tr{n}") for n in range(200)], "hasMore": False}
            return {"trades": [trade("oldest")] if request["offset"] == 200 else [], "hasMore": False}

        server = self.serve([snapshot() + [ready("t1", complete=False), end()]], trade_pages)
        reader = self.reader(server, on_trade=lambda account_id, fill: seen.append(fill["tradeId"]))

        reader.attempt()

        self.assertEqual([0, 200], [r["offset"] for r in server.trade_requests])
        self.assertEqual("oldest", seen[-1])

    def test_a_backfill_delivers_each_page_before_asking_for_the_next(self):
        order_of = []

        def trade_pages(request):
            order_of.append(("page", request["offset"]))
            return {"trades": [trade("tr1")], "hasMore": True} if request["offset"] == 0 else {"trades": [trade("tr0")], "hasMore": False}

        server = self.serve([snapshot() + [ready("t1", complete=False), end()]], trade_pages)
        reader = self.reader(server, on_trade=lambda account_id, fill: order_of.append(fill["tradeId"]))

        reader.attempt()

        self.assertEqual([("page", 0), "tr1", ("page", 1), "tr0"], order_of)

    def test_conflicting_open_updates_are_flagged_until_a_list_or_a_final_update_settles_them(self):
        resized = dict(order("o1"), quantity="1")
        cases = {
            "a second open update that differs": ([event("order", resized)], "0.5", {"o1"}),
            "a repeat of what is held conflicts with nothing": ([event("order", order("o1"))], "0.5", set()),
            "a final update settles it": ([event("order", resized), event("order", order("o1", "ORDER_STATUS_FILLED"))], None, set()),
            "the next list settles it": ([event("order", resized), event("openOrders", {"orders": [resized]})], "1", set()),
            "a list that omits it settles it": ([event("order", resized), event("openOrders", {"orders": []})], None, set()),
        }
        for name, (live, quantity, unresolved) in cases.items():
            with self.subTest(name):
                server = self.serve([snapshot() + [ready()] + live + [end()]])
                reader = self.reader(server)

                reader.attempt()

                view = self.view(reader)
                self.assertEqual(quantity, view["openOrders"].get("o1", {}).get("quantity"))
                self.assertEqual(unresolved, view["unresolved"])

    def test_a_checkpoint_that_cannot_be_written_stops_the_reader_with_the_token_unadvanced(self):
        state_path = os.path.join(tempfile.mkdtemp(), "missing", "state.json")
        server = self.serve([snapshot() + [ready("t1"), end()], [end()]])
        reader = self.reader(server, state_path=state_path, sleep=lambda delay: None)

        with self.assertRaises(CheckpointError) as raised:
            reader.run()

        self.assertIn(state_path, str(raised.exception))
        self.assertEqual("", reader.resume_token)
        self.assertEqual(1, len(server.stream_requests))

    def test_the_key_is_only_sent_over_https_or_to_this_machine(self):
        for url in ("http://example.test/api/v1", "ftp://example.test/api/v1", "example.test/api/v1"):
            with self.subTest(url), self.assertRaises(ValueError):
                AccountStreamReader(url, "test-key")
        for url in ("https://example.test/api/v1", "http://localhost:8080/api/v1", "http://127.0.0.1:1/api/v1", "http://[::1]:1/api/v1"):
            with self.subTest(url):
                AccountStreamReader(url, "test-key")

    def test_a_refusal_names_what_to_fix_and_the_request_id(self):
        cases = {
            "a wrong url": ((404, {"X-Request-Id": "req-7"}), ("the base URL ends in /api/v1", "req-7")),
            "a base url outside the api path": ((403, {"X-Request-Id": "req-8"}), ("the base URL ends in /api/v1", "req-8")),
        }
        for name, (script, expected) in cases.items():
            with self.subTest(name):
                with self.assertRaises(StreamError) as raised:
                    self.reader(self.serve([script])).attempt()
                for part in expected:
                    self.assertIn(part, str(raised.exception))

    def test_an_event_callback_that_raises_takes_the_reconnect_path(self):
        def on_event(account_id, member, payload):
            raise KeyError("no such row")

        reader = self.reader(self.serve([snapshot() + [ready(), event("balance", balance("990")), end()]]), on_event=on_event)

        with self.assertRaises(StreamError) as raised:
            reader.attempt()

        self.assertEqual("callback", raised.exception.code)

    def test_a_saved_checkpoint_resumes_in_its_own_scope_alone(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        reconciled = {ACCOUNT: datetime(2026, 11, 30, 10, 0, 0, 123456, tzinfo=timezone.utc)}
        save_checkpoint(state_path, checkpoint_scope(EXAMPLE_URL, "test-key"), "t9", reconciled)
        cases = {
            "the url and key it was saved under": (EXAMPLE_URL + "/", "test-key", ("t9", reconciled)),
            "padded url": ("  " + EXAMPLE_URL + "/ \n", "test-key", ("t9", reconciled)),
            "another key": (EXAMPLE_URL, "other-key", ("", {})),
            "another url": ("https://dev.example.test/api/v1", "test-key", ("", {})),
        }
        for name, (url, key, expected) in cases.items():
            with self.subTest(name):
                reader = AccountStreamReader(url, key, state_path=state_path)

                self.assertEqual(expected, (reader.resume_token, reader.reconciled_to))
        with open(state_path, encoding="utf-8") as saved:
            self.assertNotIn("test-key", saved.read())

    def test_a_checkpoint_saved_under_an_untrimmed_url_still_resumes(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        url = EXAMPLE_URL + " "
        # Written by the reader at 641f640 with the trailing space and test-key.
        scope = "9c1c225d969dcea2dfc57d1fcef92ee5b1649087787c2b5170c0aa581ad925f3"
        at = "2026-11-30T10:00:00.123Z"
        with open(state_path, "w") as f:
            json.dump({"scope": scope, "resumeToken": "t9", "reconciledTo": {ACCOUNT: at}}, f)
        reader = AccountStreamReader(url, "test-key", state_path=state_path)
        self.assertEqual("t9", reader.resume_token)
        self.assertEqual(_time(at), reader.reconciled_to[ACCOUNT])
        self.assertEqual("8e8b3dd86ee30383a6d6681ed6f5610ec71c64086d2c5f5d9e02d42e3c12bce6", reader.scope)

    def test_the_checkpoint_is_readable_by_its_owner_alone(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")

        with open(state_path + ".tmp", "w") as temp:
            os.fchmod(temp.fileno(), 0o644)
        save_checkpoint(state_path, "scope", "t1", {})

        self.assertEqual(0o600, stat.S_IMODE(os.stat(state_path).st_mode))

    def test_a_new_snapshot_drops_an_account_the_last_one_had(self):
        with_other = snapshot() + [event("account", account(OTHER), OTHER), ready(), end()]
        reader = self.reader(self.serve([with_other, snapshot() + [ready(), end()]]))

        reader.attempt()
        self.assertEqual({ACCOUNT, OTHER}, set(reader.state.accounts))
        reader.attempt()

        self.assertEqual({ACCOUNT}, set(reader.state.accounts))

    def test_a_backfilled_fill_keeps_its_own_account(self):
        seen = []
        both = [event("account", account()), event("account", account(OTHER), OTHER), ready("t1", complete=False), end()]
        server = self.serve([both], lambda request: {"trades": [trade("tr-a" if request["accountId"] == ACCOUNT else "tr-b")], "hasMore": False})
        reader = self.reader(server, on_trade=lambda account_id, fill: seen.append((account_id, fill["tradeId"])))

        reader.attempt()

        self.assertEqual({(ACCOUNT, "tr-a"), (OTHER, "tr-b")}, set(seen))

    def test_the_next_backfill_starts_where_the_last_reconciled_window_ended(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        incomplete = snapshot() + [ready("t1", complete=False), end()]
        server = self.serve([incomplete, incomplete, snapshot() + [ready("t2"), end()], incomplete])
        overlap = timedelta(minutes=2)

        self.reader(server, state_path=state_path).attempt()
        restarted = self.reader(server, state_path=state_path)
        restarted.attempt()
        first, second = server.trade_requests
        self.assertEqual(_time(first["window"]["to"]) - overlap, _time(second["window"]["from"]), "the window survives a restart")

        # The window has millisecond steps, so the complete replay must connect in a later one to be told apart.
        time.sleep(0.005)
        restarted.attempt()
        restarted.attempt()
        third = server.trade_requests[2]
        self.assertGreater(_time(third["window"]["from"]), _time(second["window"]["to"]) - overlap, "a complete replay moves the window on")

    def run_main(self, env, reader_class=None):
        built = reader_class or mock.Mock()
        patches = mock.patch.dict(os.environ, {"HN_BASE_URL": EXAMPLE_URL, **env}), mock.patch.object(account_stream_reader, "AccountStreamReader", built)
        # main() would otherwise point the root logger at stdout for every later test.
        with patches[0], patches[1], mock.patch.object(logging, "basicConfig"):
            account_stream_reader.main()
        return built

    def test_a_key_loses_its_line_ending_and_one_no_header_can_carry_is_refused_unprinted(self):
        self.assertEqual("test-key", AccountStreamReader(EXAMPLE_URL, "test-key\r\n").api_key)
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        save_checkpoint(state_path, checkpoint_scope(EXAMPLE_URL, "test-key"), "t9", {})
        self.assertEqual("t9", AccountStreamReader(EXAMPLE_URL, " test-key\n", state_path=state_path).resume_token, "the scope is the stripped key's")
        for name, key in BAD_KEYS.items():
            with self.subTest(name):
                with self.assertRaises(ConfigError) as raised:
                    AccountStreamReader(EXAMPLE_URL, key)
                self.assertNotIn("secret", str(raised.exception))

    def test_main_ends_on_one_line_for_a_key_it_refuses(self):
        with self.assertRaises(SystemExit) as raised:
            self.run_main({"HN_API_KEY": "secret value"}, AccountStreamReader)

        self.assertIn("The API key holds whitespace", str(raised.exception.code))
        self.assertNotIn("secret", str(raised.exception.code))

    def test_an_empty_state_path_falls_back_to_the_default(self):
        for value, expected in (("", "account_stream_state.json"), ("elsewhere.json", "elsewhere.json")):
            with self.subTest(value):
                built = self.run_main({"HN_API_KEY": "test-key", "HN_STATE_PATH": value})

                self.assertEqual(expected, built.call_args.kwargs["state_path"])

    def test_a_checkpoint_that_cannot_be_read_stops_the_reader_with_its_path(self):
        scope = checkpoint_scope(EXAMPLE_URL, "test-key")
        cases = {
            "empty, as a power loss can leave it": "",
            "cut short": '{"scope":"x","resu',
            "not an object": "[]",
            "of this scope with a field missing": json.dumps({"scope": scope}),
            "with invalid pending work": json.dumps({"scope": scope, "resumeToken": "t1", "reconciledTo": {}, "backfillFrom": {ACCOUNT: "yesterday"}}),
            "with a time that is not one": json.dumps({"scope": scope, "resumeToken": "t1", "reconciledTo": {ACCOUNT: "yesterday"}}),
        }
        for name, content in cases.items():
            state_path = os.path.join(tempfile.mkdtemp(), "state.json")
            with open(state_path, "w", encoding="utf-8") as f:
                f.write(content)
            with self.subTest(name):
                with self.assertRaises(CheckpointError) as raised:
                    AccountStreamReader(EXAMPLE_URL, "test-key", state_path=state_path)
                self.assertIn(state_path, str(raised.exception))

    def test_the_checkpoint_is_synced_before_it_takes_its_name(self):
        state_path = os.path.join(tempfile.mkdtemp(), "state.json")
        calls = []
        synced = mock.patch.object(os, "fsync", side_effect=lambda fd: calls.append("fsync"))
        renamed = mock.patch.object(os, "replace", side_effect=lambda src, dst: calls.append("replace"))

        with synced, renamed:
            save_checkpoint(state_path, "scope", "t1", {})

        self.assertEqual(["fsync", "replace"], calls)

    def test_a_window_that_collapses_to_one_millisecond_uses_the_full_lookback(self):
        server = self.serve([snapshot() + [ready("t1", complete=False), end()]])
        reader = self.reader(server)
        now = datetime.now(timezone.utc).replace(microsecond=900)
        reader.reconciled_to[ACCOUNT] = now + timedelta(minutes=2, microseconds=-500)
        with mock.patch("hypernova_api.stream.datetime", wraps=datetime) as clock:
            clock.now.return_value = now
            reader.attempt()

        window = server.trade_requests[0]["window"]
        self.assertEqual(timedelta(hours=24), _time(window["to"]) - _time(window["from"]))

    def test_a_saved_window_ahead_of_the_clock_falls_back_to_the_whole_lookback(self):
        overlap, lookback = timedelta(minutes=2), timedelta(hours=24)
        cases = {
            "far ahead, as after the clock was set back": timedelta(hours=1),
            "ahead by less than the overlap, which absorbs it": timedelta(minutes=1),
        }
        for name, ahead in cases.items():
            with self.subTest(name):
                state_path = os.path.join(tempfile.mkdtemp(), "state.json")
                server = self.serve([snapshot() + [ready("t1", complete=False), end()]])
                # Whole seconds, so the window's millisecond times compare exactly.
                saved = datetime.now(timezone.utc).replace(microsecond=0) + ahead
                save_checkpoint(state_path, checkpoint_scope(server.url, "test-key"), "t0", {ACCOUNT: saved})
                reader = self.reader(server, state_path=state_path)
                saved = reader.reconciled_to[ACCOUNT]

                reader.attempt()

                window = server.trade_requests[0]["window"]
                start, to = _time(window["from"]), _time(window["to"])
                self.assertLess(start, to)
                self.assertEqual(saved - overlap if ahead < overlap else to - lookback, start)
                self.assertLess(reader.reconciled_to[ACCOUNT], saved, "the saved time is back on this clock")


def _time(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


if __name__ == "__main__":
    unittest.main()
