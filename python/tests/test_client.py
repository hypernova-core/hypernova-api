import inspect
import json
import os
import pathlib
import re
import threading
import time
import unittest
import uuid
from unittest import mock

import hypernova_api
from hypernova_api import AccountStreamReader, ApiError, Client, ConfigError, StreamError

from .fake_api import FakeApi, FakeProxy

OPENAPI = pathlib.Path(__file__).resolve().parents[2] / "contract" / "openapi.json"
WRITES = {"CancelAllOrders", "CancelOrder", "CloseAllPositions", "ClosePosition", "ModifyOrder", "PlaceOrder", "SetLeverage"}
ACCOUNTS = {"accounts": [{"accountId": "a1"}]}
ORDER = {"symbol": "BTC", "type": "ORDER_TYPE_LIMIT", "side": "ORDER_SIDE_BUY", "quantity": "0.5", "price": "65000"}
WRITE_CALLS = {
    "CancelAllOrders": lambda client: client.cancel_all_orders("a1"),
    "CancelOrder": lambda client: client.cancel_order("a1", "o1"),
    "CloseAllPositions": lambda client: client.close_all_positions("a1"),
    "ClosePosition": lambda client: client.close_position("a1", "p1"),
    "ModifyOrder": lambda client: client.modify_order("a1", "o1", client_order_id="id-1", price="64500"),
    "PlaceOrder": lambda client: client.place_order("a1", client_order_id="id-1", **ORDER),
    "SetLeverage": lambda client: client.set_leverage("a1", symbol="BTC", leverage="5"),
    "PlaceOrder by name": lambda client: client.call("PlaceOrder", {"accountId": "a1", "clientOrderId": "id-1", **ORDER}),
}


def snake(name):
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


class ClientTest(unittest.TestCase):
    def serve(self, answer):
        server = FakeApi(answer if callable(answer) else lambda procedure, request: answer)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def client(self, base_url):
        client = Client("test-key", base_url)
        self.addCleanup(client.close)
        return client

    def refusal(self, answer, base_url=None):
        with self.assertRaises(ApiError) as raised:
            self.client(base_url or self.serve(answer).url).list_trades("a1")
        return raised.exception

    def test_a_call_is_one_post_of_json_with_the_key_as_a_bearer_token(self):
        server = self.serve((200, {}, ACCOUNTS))

        answer = self.client(server.url + "/").call("ListAccounts")

        self.assertEqual(ACCOUNTS, answer)
        self.assertEqual([{"method": "POST", "path": "/api/v1/ListAccounts", "authorization": "Bearer test-key", "content_type": "application/json", "request": {}}], server.calls)

    def test_a_base_url_loses_the_whitespace_a_file_left_around_it(self):
        server = self.serve((200, {}, ACCOUNTS))

        for ending in ("\r\n", " ", " \r\n", "/ \n"):
            with self.subTest(repr(ending)):
                self.assertEqual(ACCOUNTS, self.client(f" {server.url}{ending}").list_accounts())

        self.assertEqual({"/api/v1/ListAccounts"}, {call["path"] for call in server.calls})

    def test_calls_share_one_connection(self):
        server = self.serve((200, {}, ACCOUNTS))
        client = self.client(server.url)

        for _ in range(3):
            client.list_accounts()

        self.assertEqual((3, 1), (len(server.calls), server.connections))

    def test_calls_from_several_threads_each_get_their_own_answer(self):
        def answer(procedure, request):
            time.sleep(0.002)
            return 200, {}, {"order": {"orderId": request["orderId"]}}

        server = self.serve(answer)
        client = self.client(server.url)
        wrong = []

        def read(thread):
            for order_id in (f"{thread}-{call}" for call in range(20)):
                try:
                    got = client.get_order("a1", order_id)["order"]["orderId"]
                except Exception as err:
                    got = repr(err)
                if got != order_id:
                    wrong.append((order_id, got))

        threads = [threading.Thread(target=read, args=(n,)) for n in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        self.assertEqual([], wrong)
        self.assertEqual(1, server.connections)

    def test_a_write_with_no_answer_in_time_is_a_transport_error_and_sent_once(self):
        release = threading.Event()
        self.addCleanup(release.set)
        server = self.serve(lambda procedure, request: (procedure == "PlaceOrder" and release.wait(5), (200, {}, ACCOUNTS))[1])
        client = Client("test-key", server.url, timeout=0.2)
        self.addCleanup(client.close)
        # Only a kept connection can tempt the client to send again.
        client.list_accounts()

        with self.assertRaises(ApiError) as raised:
            WRITE_CALLS["PlaceOrder"](client)

        self.assertEqual(("transport", "id-1"), (raised.exception.code, raised.exception.client_order_id))
        # A slow machine can time out before the fake has read the request.
        self.assertLessEqual(len(server.calls), 2)

    def test_the_end_of_a_with_block_closes_the_connection(self):
        with Client("test-key", self.serve((200, {}, ACCOUNTS)).url) as client:
            client.list_accounts()
            self.assertIsNotNone(client._conn)

        self.assertIsNone(client._conn)

    def test_a_connection_the_server_closed_while_idle_is_replaced(self):
        server = self.serve((200, {}, ACCOUNTS))
        server.hang_up = "after"
        client = self.client(server.url)

        answers = [client.list_accounts(), client.list_accounts()]

        self.assertEqual([ACCOUNTS, ACCOUNTS], answers)
        self.assertEqual(2, server.connections)

    def test_a_call_goes_out_again_once_at_most(self):
        server = self.serve((200, {}, ACCOUNTS))
        client = self.client(server.url)
        client.list_accounts()
        server.hang_up = "before"

        with self.assertRaises(ApiError) as raised:
            client.list_accounts()

        self.assertEqual("transport", raised.exception.code)
        self.assertEqual(3, len(server.calls), "the kept connection, then one new connection, then no more")

    def test_a_write_is_sent_once_when_the_kept_connection_drops_unanswered(self):
        for name, write in WRITE_CALLS.items():
            with self.subTest(name):
                server = self.serve((200, {}, ACCOUNTS))
                client = self.client(server.url)
                client.list_accounts()
                server.hang_up = "before"

                with self.assertRaises(ApiError) as raised:
                    write(client)

                self.assertEqual("transport", raised.exception.code)
                self.assertEqual(["ListAccounts", name.split()[0]], [call["path"].rsplit("/", 1)[-1] for call in server.calls])

    def test_a_write_is_not_sent_on_a_connection_the_server_has_closed(self):
        server = self.serve((200, {}, {}))
        server.hang_up = "after"
        client = self.client(server.url)
        client.list_accounts()
        self.assertTrue(server.closed.wait(5))
        server.hang_up = None

        client.set_leverage("a1", symbol="BTC", leverage="5")

        self.assertEqual((2, 2), (len(server.calls), server.connections))

    def test_a_base_url_that_cannot_be_read_is_refused(self):
        cases = {
            "an open bracket": ("https://[::1/api/v1", "is not a valid URL"),
            "a port that is no number": ("https://127.0.0.1:abc/api/v1", "is not a valid URL"),
            "a port out of range": ("https://127.0.0.1:99999/api/v1", "is not a valid URL"),
            "an empty label": ("https://127..1/api/v1", "is not a valid URL"),
            "no host": ("https:///api/v1", "names no host"),
            "a space in the host": ("https://a b/api/v1", "holds a space"),
            "a space in the path": ("https://127.0.0.1/a b", "holds a space"),
            "a path that is not ASCII": ("https://127.0.0.1/api/v\u00e9", "holds a space, a control character or a path that is not ASCII"),
        }
        for name, (base_url, reason) in cases.items():
            for made in (Client, lambda key, url: AccountStreamReader(url, key)):
                with self.subTest(name), self.assertRaisesRegex(ConfigError, f"The base URL {reason}"):
                    made("test-key", base_url)

    def test_a_base_url_with_a_login_is_refused_unprinted(self):
        for base_url in ("https://user:secret@127.0.0.1/api/v1", "https://user:secret/x@127.0.0.1/api/v1"):
            with self.subTest(base_url), self.assertRaisesRegex(ConfigError, "must not carry a user name or a password") as raised:
                Client("test-key", base_url)
            self.assertNotIn("secret", str(raised.exception))

    def test_a_placement_needs_the_callers_id_and_is_not_sent_without_one(self):
        server = self.serve((200, {}, {"orderId": "o1", "status": "ORDER_STATUS_OPEN"}))
        client = self.client(server.url)

        with self.assertRaises(TypeError):
            client.place_order("a1", **ORDER)
        for name, empty in {"an empty id": "", "a blank id": "  ", "no id": None, "a number": 0}.items():
            with self.subTest(name), self.assertRaises((TypeError, ValueError)):
                client.place_order("a1", client_order_id=empty, **ORDER)
        self.assertEqual([], server.calls)

        client.place_order("a1", client_order_id="given-1", **ORDER)

        self.assertEqual([{"accountId": "a1", "clientOrderId": "given-1", **ORDER}], [call["request"] for call in server.calls])

    def test_a_modify_needs_the_callers_id_and_sends_only_what_changes(self):
        server = self.serve((200, {}, {"orderId": "given-1", "cancelledOrderId": "o1", "status": "ORDER_STATUS_OPEN"}))
        client = self.client(server.url)

        with self.assertRaises(TypeError):
            client.modify_order("a1", "o1", price="64500")
        for name, empty in {"an empty id": "", "a blank id": "  ", "no id": None, "a number": 0}.items():
            with self.subTest(name), self.assertRaises((TypeError, ValueError)):
                client.modify_order("a1", "o1", client_order_id=empty, price="64500")
        self.assertEqual([], server.calls)

        client.modify_order("a1", "o1", client_order_id="given-1", price="64500")

        self.assertEqual([{"accountId": "a1", "orderId": "o1", "clientOrderId": "given-1", "price": "64500"}], [call["request"] for call in server.calls])

    def test_a_close_makes_an_id_when_none_is_given_and_refuses_an_empty_one(self):
        server = self.serve((200, {}, {"orderId": "o1", "status": "ORDER_STATUS_FILLED"}))
        client = self.client(server.url)

        for name, empty in {"an empty id": "", "a blank id": "  ", "a number": 0}.items():
            with self.subTest(name), self.assertRaises((TypeError, ValueError)):
                client.close_position("a1", "p1", client_order_id=empty)
        self.assertEqual([], server.calls)

        client.close_position("a1", "p1")
        client.close_position("a1", "p1")
        client.close_position("a1", "p1", client_order_id="given-2")

        sent = [call["request"]["clientOrderId"] for call in server.calls]
        self.assertEqual("given-2", sent[2])
        self.assertEqual(sent[:2], [str(uuid.UUID(made)) for made in sent[:2]], "an id made here is a UUID in the hyphenated lower-case form")
        self.assertNotEqual(sent[0], sent[1], "each close gets an id of its own")

    def test_a_bulk_cancel_refuses_a_filter_that_is_given_but_malformed(self):
        server = self.serve((200, {}, {"cancelledOrderIds": []}))
        client = self.client(server.url)
        malformed = {
            "an empty symbol": {"symbol": ""},
            "an empty side": {"side": ""},
            "a list of symbols": {"symbol": ["BTC"]},
            "a side that is no name": {"side": 1},
            "the side that means both": {"side": "ORDER_SIDE_UNSPECIFIED"},
            "the side that means both, next to a symbol": {"symbol": "BTC", "side": "ORDER_SIDE_UNSPECIFIED"},
            "a filter the procedure does not have": {"symbols": ["BTC"]},
        }

        for name, filters in malformed.items():
            with self.subTest(name), self.assertRaises((TypeError, ValueError)):
                client.cancel_all_orders("a1", **filters)
        with self.assertRaises(TypeError):
            client.cancel_all_orders("a1", "BTC")
        self.assertEqual([], server.calls, "a filter that is refused must not become a cancel of every order")

        client.cancel_all_orders("a1")
        client.cancel_all_orders("a1", symbol="BTC", side="ORDER_SIDE_SELL")

        self.assertEqual([{"accountId": "a1"}, {"accountId": "a1", "symbol": "BTC", "side": "ORDER_SIDE_SELL"}], [call["request"] for call in server.calls])

    def test_a_failed_order_names_the_id_it_carried(self):
        server = self.serve((504, {"X-Request-Id": "req-7"}, {"code": "deadline_exceeded", "message": "deadline exceeded"}))
        client = self.client(server.url)
        errors = []
        for write in (WRITE_CALLS["PlaceOrder"], WRITE_CALLS["PlaceOrder by name"], WRITE_CALLS["ClosePosition"], WRITE_CALLS["CancelOrder"]):
            with self.assertRaises(ApiError) as raised:
                write(client)
            errors.append(raised.exception)
        server.hang_up = "before"
        with self.assertRaises(ApiError) as unanswered:
            WRITE_CALLS["PlaceOrder"](client)

        made = server.calls[2]["request"]["clientOrderId"]
        self.assertEqual(["id-1", "id-1", made, ""], [err.client_order_id for err in errors])
        self.assertEqual(("transport", "id-1"), (unanswered.exception.code, unanswered.exception.client_order_id))
        self.assertIn("(order id id-1: GetOrder says whether it was placed)", str(unanswered.exception))
        self.assertEqual("deadline_exceeded: PlaceOrder: deadline exceeded (request id req-7) (order id id-1: GetOrder says whether it was placed)", str(errors[0]))
        self.assertIn(f"(order id {made}: GetOrder says whether it was placed)", str(errors[2]))
        self.assertEqual("deadline_exceeded: CancelOrder: deadline exceeded (request id req-7)", str(errors[3]))

    def test_an_id_that_names_another_order_is_not_looked_up(self):
        client = self.client(self.serve((409, {}, {"code": "already_exists", "message": "client_order_id already used by another order"})).url)

        with self.assertRaises(ApiError) as raised:
            WRITE_CALLS["ModifyOrder"](client)

        self.assertTrue(str(raised.exception).endswith("(order id id-1 already names another order, so this call did nothing)"), str(raised.exception))

    def test_an_https_call_goes_through_the_configured_proxy_which_never_sees_the_key(self):
        proxy = FakeProxy()
        self.addCleanup(proxy.close)

        with mock.patch.dict(os.environ, {"HTTPS_PROXY": f"http://user:pass@{proxy.address}"}, clear=True):
            err = self.refusal(None, base_url="https://127.0.0.1:1/api/v1")
        with mock.patch.dict(os.environ, {"HTTPS_PROXY": f"http://{proxy.address}", "NO_PROXY": "127.0.0.1"}, clear=True):
            direct = self.refusal(None, base_url="https://127.0.0.1:1/api/v1")

        self.assertEqual(("transport", "transport"), (err.code, direct.code))
        (asked,), (tunnelled,) = proxy.asked, proxy.tunnelled
        self.assertTrue(asked.startswith(b"CONNECT 127.0.0.1:1 HTTP/1."), asked)
        self.assertIn(b"Proxy-Authorization: Basic dXNlcjpwYXNz\r\n", asked)
        self.assertEqual(0x16, tunnelled[0], "what goes through the tunnel opens with a TLS handshake")
        self.assertNotIn(b"test-key", asked + tunnelled)

    def test_a_proxy_that_is_not_plain_http_is_refused_and_sent_nothing(self):
        proxy = FakeProxy()
        self.addCleanup(proxy.close)
        refused = {
            "an https proxy": f"https://user:hunter2@{proxy.address}",
            "a socks proxy": f"socks5://{proxy.address}",
            "a port that is no number": "http://user:hunter2@127.0.0.1:80a",
            "no host": "http://:8080",
        }
        client = self.client("https://127.0.0.1:1/api/v1")

        for name, value in refused.items():
            with self.subTest(name), mock.patch.dict(os.environ, {"HTTPS_PROXY": value}, clear=True):
                with self.assertRaises(ConfigError) as raised:
                    client.list_accounts()
                self.assertIn("HTTPS_PROXY", str(raised.exception))
                self.assertNotIn("hunter2", str(raised.exception))
        self.assertEqual([], proxy.asked)

    def test_the_module_level_call_makes_one_call_through_a_client_of_its_own(self):
        server = self.serve(lambda procedure, request: (200, {}, ACCOUNTS) if procedure == "ListAccounts" else (404, {"X-Request-Id": "req-7"}, {"code": "not_found", "message": "account not found"}))

        answer = hypernova_api.call(server.url, "test-key", "ListAccounts")
        with self.assertRaises(ApiError) as raised:
            hypernova_api.call(server.url, "test-key", "GetAccountSnapshot", {"accountId": "a1"})

        self.assertEqual(ACCOUNTS, answer)
        self.assertEqual(2, server.connections)
        self.assertEqual("not_found: GetAccountSnapshot: account not found (request id req-7)", str(raised.exception))
        self.assertEqual([("/api/v1/ListAccounts", "Bearer test-key", {}), ("/api/v1/GetAccountSnapshot", "Bearer test-key", {"accountId": "a1"})], [(call["path"], call["authorization"], call["request"]) for call in server.calls])

    def test_a_broken_refusal_body_keeps_its_headers_without_a_resend(self):
        client = self.client("https://example.test/api/v1")
        for status in (404, 429):
            with self.subTest(status=status):
                conn = mock.Mock(sock=None)
                response = conn.getresponse.return_value
                response.status = status
                response.headers = {"Retry-After": "19", "X-Request-Id": "req-7", "X-Hn-Error-Kind": "kind"}
                response.read.side_effect = ConnectionResetError()
                client._conn = conn
                with mock.patch("hypernova_api.client.connection", return_value=conn), self.assertRaises(ApiError) as raised:
                    client.list_accounts()
                conn.request.assert_called_once()
                err = raised.exception
                self.assertEqual((f"http_{status}", status, "kind", 19, "req-7"), (err.code, err.status, err.kind, err.retry_after, err.request_id))
                self.assertEqual("ListAccounts: response body interrupted", err.detail)
                self.assertIsNone(client._conn)

    def test_an_answer_cut_midway_keeps_the_request_id(self):
        client = self.client("https://example.test/api/v1")
        conn = mock.Mock(sock=None)
        conn.getresponse.return_value = mock.Mock(status=200, headers={"X-Request-Id": "req-7"}, **{"read.side_effect": ConnectionResetError()})
        with mock.patch("hypernova_api.client.connection", return_value=conn), self.assertRaises(ApiError) as raised:
            WRITE_CALLS["PlaceOrder"](client)

        conn.request.assert_called_once()
        err = raised.exception
        self.assertEqual(("transport", 200, "req-7", "id-1"), (err.code, err.status, err.request_id, err.client_order_id))
        self.assertIn("PlaceOrder: the answer was cut short", str(err))

    def test_a_refusal_carries_the_code_the_kind_the_wait_and_the_request_id(self):
        cases = {
            "a revoked key": ((401, {"X-Hn-Error-Kind": "API_KEY_REVOKED", "X-Request-Id": "req-7"}, {"code": "unauthenticated", "message": "user is unauthenticated"}), ("unauthenticated", 401, "API_KEY_REVOKED", 0.0, "req-7")),
            "the rate limit": ((429, {"Retry-After": "3"}, {"code": "resource_exhausted", "message": "rate limit exceeded"}), ("resource_exhausted", 429, "", 3.0, "")),
            "a body over the size limit": ((413, {}, {"code": "resource_exhausted", "message": "request body too large"}), ("resource_exhausted", 413, "", 0.0, "")),
            "the gateway's throttle, which sends no code": ((429, {}, {"message": "Too Many Requests"}), ("http_429", 429, "", 0.0, "")),
            "the gateway's 404, which sends no code": ((404, {}, {"message": "Not Found"}), ("http_404", 404, "", 0.0, "")),
            "the edge's 403, which is a page": ((403, {}, b"<html>blocked</html>"), ("http_403", 403, "", 0.0, "")),
        }
        for name, (answer, expected) in cases.items():
            with self.subTest(name):
                err = self.refusal(answer)

                self.assertEqual(expected, (err.code, err.status, err.kind, err.retry_after, err.request_id))
                self.assertIn("ListTrades", str(err))

    def test_a_refusal_says_what_the_server_said_and_ends_with_the_request_id(self):
        coded = self.refusal((400, {"X-Request-Id": "req-9"}, {"code": "invalid_argument", "message": "limit must not be negative"}))
        bare = self.refusal((429, {}, {"message": "Too Many Requests"}))
        wrong_url = self.refusal((404, {}, {"message": "Not Found"}))
        self.assertEqual(wrong_url.detail, self.refusal((404, {}, b"")).detail)
        self.assertEqual("ListTrades: empty response body", self.refusal((429, {}, b"")).detail)

        self.assertEqual("invalid_argument: ListTrades: limit must not be negative (request id req-9)", str(coded))
        self.assertIn("Too Many Requests", str(bare))
        self.assertIn("ends in /api/v1", str(wrong_url))

    def test_an_answer_that_is_not_a_json_object_is_malformed(self):
        for name, body in {"a page": b"<html>", "a list": b"[]"}.items():
            with self.subTest(name):
                err = self.refusal((200, {"X-Request-Id": "req-7"}, body))

                self.assertEqual(("malformed", "req-7"), (err.code, err.request_id))

    def test_an_unreachable_host_is_a_transport_error(self):
        err = self.refusal(None, base_url="http://127.0.0.1:1/api/v1")

        self.assertEqual(("transport", 0), (err.code, err.status))
        self.assertIn("could not reach 127.0.0.1:1", str(err))

    def test_a_redirect_is_refused_so_the_key_goes_nowhere_else(self):
        elsewhere = self.serve((200, {}, {"trades": []}))
        server = self.serve((302, {"Location": elsewhere.url + "/ListTrades"}, {}))

        err = self.refusal(None, base_url=server.url)

        self.assertEqual("http_302", err.code)
        self.assertEqual([], elsewhere.calls)

    def test_a_field_left_out_is_not_sent_and_a_zero_is(self):
        server = self.serve((200, {}, {"trades": []}))
        client = self.client(server.url)

        client.list_trades("a1")
        client.list_trades("a1", offset=0, window={"from": "2026-10-01T00:00:00Z"})

        self.assertEqual([{"accountId": "a1"}, {"accountId": "a1", "offset": 0, "window": {"from": "2026-10-01T00:00:00Z"}}], [call["request"] for call in server.calls])

    def test_a_stream_error_is_caught_as_an_api_error(self):
        err = StreamError("unavailable", "try again", kind="ACCOUNT_SNAPSHOT_UNAVAILABLE", retry_after=2.0, account_id="a1", request_id="req-7")

        self.assertIsInstance(err, ApiError)
        self.assertEqual(("unavailable", "ACCOUNT_SNAPSHOT_UNAVAILABLE", 2.0, "req-7", "a1"), (err.code, err.kind, err.retry_after, err.request_id, err.account_id))


class ContractTest(unittest.TestCase):
    """Fails when the vendored OpenAPI file and the client disagree."""

    def setUp(self):
        spec = json.loads(OPENAPI.read_text(encoding="utf-8"))
        self.fields = {}
        for path, item in spec["paths"].items():
            schema = item["post"]["requestBody"]["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[-1]
            self.fields[path.removeprefix("/api/v1/")] = set(spec["components"]["schemas"][schema].get("properties", {}))

    def test_the_client_has_one_method_for_each_procedure(self):
        methods = {name for name, member in vars(Client).items() if callable(member) and not name.startswith("_")} - {"call", "close"}

        self.assertEqual({snake(procedure) for procedure in self.fields}, methods)

    def test_only_a_read_may_be_sent_a_second_time(self):
        self.assertEqual(set(self.fields) - WRITES, hypernova_api.client.READS)
        self.assertLessEqual(WRITES, set(self.fields))

    def test_each_method_takes_and_sends_every_field_its_procedure_defines(self):
        for procedure in sorted(self.fields):
            with self.subTest(procedure):
                sent = []
                client = Client("test-key", "https://api.example.test/api/v1")
                client.call = lambda procedure, request=None: sent.append((procedure, request or {}))
                method = getattr(client, snake(procedure))
                fields = self.fields[procedure]

                self.assertEqual({snake(field) for field in fields}, set(inspect.signature(method).parameters))
                method(**{snake(field): f"<{field}>" for field in fields})

                self.assertEqual([(procedure, {field: f"<{field}>" for field in fields})], sent)


if __name__ == "__main__":
    unittest.main()
