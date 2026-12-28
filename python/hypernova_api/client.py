import base64
import http.client
import json
import selectors
import threading
import urllib.parse
import urllib.request
import uuid

from .config import DEFAULT_BASE_URL, ConfigError, checked_api_key, checked_base_url
from .errors import ApiError, retry_after_seconds

# The edge's 403 and the gateway's 404 carry no code.
BARE_REFUSALS = {
    403: "refused at the edge: check that the base URL ends in /api/v1; a restricted location is refused the same way",
    404: "nothing answers at this URL: check that the base URL ends in /api/v1",
}
# The API reads this side as both.
BOTH_SIDES = "ORDER_SIDE_UNSPECIFIED"
# Only these may be sent a second time: any other procedure may be a write.
READS = frozenset({"GetAccountSnapshot", "GetOrder", "ListAccounts", "ListFundingPayments", "ListLeverage", "ListMarkets", "ListOpenOrders", "ListOrderHistory", "ListTrades"})


class Client:
    """Calls the API over one kept connection. A failed call raises ApiError, and a write is never sent twice."""

    def __init__(self, api_key, base_url=DEFAULT_BASE_URL, timeout=15.0):
        self._base = checked_base_url(base_url)
        self._api_key = checked_api_key(api_key)
        self._timeout = timeout
        self._conn = None
        self._lock = threading.Lock()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        """Closes the kept connection. The end of a `with` block does this too."""
        with self._lock:
            self._drop()

    def call(self, procedure, request=None):
        """Makes one call to any procedure but the stream."""
        body = json.dumps(request or {})
        headers = {"Authorization": f"Bearer {self._api_key}", "Content-Type": "application/json"}
        try:
            with self._lock:
                status, answered, data = self._post(procedure, body, headers, resend=procedure in READS)
            request_id = answered.get("X-Request-Id", "")
            if status != 200:
                raise _refusal(procedure, status, answered, data, request_id)
            try:
                answer = json.loads(data)
            except ValueError:
                answer = None
            if not isinstance(answer, dict):
                raise ApiError("malformed", f"{procedure}: the answer is not a JSON object: check that the base URL ends in /api/v1", status=status, request_id=request_id)
            return answer
        except ApiError as err:
            # The id reads the order back, so every error of a call that carried one keeps it.
            order_id = request.get("clientOrderId") if isinstance(request, dict) else None
            err.client_order_id = order_id if isinstance(order_id, str) else ""
            raise

    def list_accounts(self):
        """Lists the key owner's accounts, newest first. A demo account is listed only when the key can use it."""
        return self.call("ListAccounts")

    def list_markets(self):
        """Lists every market, with its tick size, lot size, maximum leverage and fee rates."""
        return self.call("ListMarkets")

    def get_account_snapshot(self, account_id):
        """Reads an account's balance and open positions."""
        return self.call("GetAccountSnapshot", _set(accountId=account_id))

    def list_open_orders(self, account_id, *, symbol=None):
        """Lists an account's open orders, newest first, for every symbol or one: at most 1,000, without pair-trade legs or TWAP slices not yet released."""
        return self.call("ListOpenOrders", _set(accountId=account_id, symbol=symbol))

    def get_order(self, account_id, order_id):
        """Reads one order in any state. The client order id it was placed with is its order id."""
        return self.call("GetOrder", _set(accountId=account_id, orderId=order_id))

    def list_order_history(self, account_id, *, symbol=None, status=None, window=None, limit=None, offset=None, cursor=None):
        """Lists an account's finished orders, newest created first. `window` is {"from": ..., "to": ...} in RFC 3339 and bounds when an order was created, not when it finished; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again."""
        return self.call("ListOrderHistory", _set(accountId=account_id, symbol=symbol, status=status, window=window, limit=limit, offset=offset, cursor=cursor))

    def list_trades(self, account_id, *, symbol=None, window=None, limit=None, offset=None, cursor=None):
        """Lists an account's trades, newest first. `window` is {"from": ..., "to": ...} in RFC 3339; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again."""
        return self.call("ListTrades", _set(accountId=account_id, symbol=symbol, window=window, limit=limit, offset=offset, cursor=cursor))

    def list_funding_payments(self, account_id, *, symbol=None, window=None, limit=None, offset=None, cursor=None):
        """Lists an account's funding payments, newest first. `window` is {"from": ..., "to": ...} in RFC 3339; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again."""
        return self.call("ListFundingPayments", _set(accountId=account_id, symbol=symbol, window=window, limit=limit, offset=offset, cursor=cursor))

    def list_leverage(self, account_id, *, symbol=None):
        """Lists an account's leverage for every market or one, and its position mode."""
        return self.call("ListLeverage", _set(accountId=account_id, symbol=symbol))

    def place_order(
        self,
        account_id,
        *,
        client_order_id,
        symbol,
        type,
        side,
        quantity,
        price=None,
        trigger_price=None,
        reduce_only=None,
        position_id=None,
        take_profit_price=None,
        stop_loss_price=None,
        max_slippage_bps=None,
        post_only=None,
    ):
        """Places one order. Quantities and prices are decimal strings. `client_order_id` is a UUID you make and keep: it reads the order back after a lost reply."""
        request = _set(
            accountId=account_id,
            clientOrderId=_given("client_order_id", client_order_id),
            symbol=symbol,
            type=type,
            side=side,
            quantity=quantity,
            price=price,
            triggerPrice=trigger_price,
            reduceOnly=reduce_only,
            positionId=position_id,
            takeProfitPrice=take_profit_price,
            stopLossPrice=stop_loss_price,
            maxSlippageBps=max_slippage_bps,
            postOnly=post_only,
        )
        return self.call("PlaceOrder", request)

    def modify_order(self, account_id, order_id, *, client_order_id, price=None, quantity=None, trigger_price=None):
        """Replaces one open order with a new one that carries the change. `client_order_id` is a UUID you make and keep: it becomes the new order's id."""
        request = _set(
            accountId=account_id,
            orderId=order_id,
            clientOrderId=_given("client_order_id", client_order_id),
            price=price,
            quantity=quantity,
            triggerPrice=trigger_price,
        )
        return self.call("ModifyOrder", request)

    def cancel_order(self, account_id, order_id):
        """Cancels one open order."""
        return self.call("CancelOrder", _set(accountId=account_id, orderId=order_id))

    def cancel_all_orders(self, account_id, *, symbol=None, side=None):
        """Cancels every open order, or those of one symbol or side, except pair-trade legs and TWAP slices not yet released. An empty string is refused, but a filter that is None counts as left out, so `symbol=None` cancels every order. A second call also cancels orders opened since the first."""
        if side == BOTH_SIDES:
            raise ValueError(f"side must name one side: {BOTH_SIDES} cancels both")
        return self.call("CancelAllOrders", _set(accountId=account_id, symbol=_given_or_none("symbol", symbol), side=_given_or_none("side", side)))

    def close_position(self, account_id, position_id, *, max_slippage_bps=None, client_order_id=None):
        """Closes one position at market. With no `client_order_id` one is made: a second close cannot close twice."""
        made = str(uuid.uuid4()) if client_order_id is None else _given("client_order_id", client_order_id)
        return self.call("ClosePosition", _set(accountId=account_id, positionId=position_id, maxSlippageBps=max_slippage_bps, clientOrderId=made))

    def close_all_positions(self, account_id):
        """Closes every open position at market, with no slippage cap. A second call also closes positions opened since the first."""
        return self.call("CloseAllPositions", _set(accountId=account_id))

    def set_leverage(self, account_id, *, symbol, leverage):
        """Sets an account's leverage for one market. `leverage` is a decimal string."""
        return self.call("SetLeverage", _set(accountId=account_id, symbol=symbol, leverage=leverage))

    def _post(self, procedure, body, headers, resend):
        # Checked before sending: a write gets no second try.
        if self._conn is not None and _closed_by_server(self._conn):
            self._drop()
        reused = self._conn is not None
        while True:
            response = None
            try:
                if self._conn is None:
                    self._conn = connection(self._base, self._timeout)
                self._conn.request("POST", f"{self._base.path.rstrip('/')}/{procedure}", body, headers)
                response = self._conn.getresponse()
                return response.status, response.headers, response.read()
            except (OSError, http.client.HTTPException) as err:
                self._drop()
                if response is not None and response.status != 200:
                    # An interrupted body still has retry headers but cannot establish a bare refusal.
                    return response.status, response.headers, None
                # An idle close can show only on the next use, so a read goes once more on a new connection.
                if response is None and resend and reused and isinstance(err, ConnectionError):
                    reused = False
                    continue
                why = str(err) or repr(err)
                if response is not None:
                    raise ApiError("transport", f"{procedure}: the answer was cut short: {why}", status=response.status, request_id=response.headers.get("X-Request-Id", "")) from err
                raise ApiError("transport", f"{procedure}: could not reach {self._base.netloc}: {why}") from err

    def _drop(self):
        if self._conn is not None:
            self._conn.close()
            self._conn = None


def call(base_url, api_key, endpoint, body=None):
    """Makes one call through a client of its own."""
    with Client(api_key, base_url) as client:
        return client.call(endpoint, body)


def connection(base, timeout):
    """Connects to the base URL, through HTTPS_PROXY unless NO_PROXY exempts the host."""
    if base.scheme != "https":
        return http.client.HTTPConnection(base.netloc, timeout=timeout)
    proxy = None if urllib.request.proxy_bypass(base.netloc) else urllib.request.getproxies().get("https")
    if not proxy:
        return http.client.HTTPSConnection(base.netloc, timeout=timeout)
    via = urllib.parse.urlsplit(proxy if "//" in proxy else f"//{proxy}")
    try:
        host, port = via.hostname, via.port or 80
    except ValueError:
        host = None
    # The CONNECT and its login go out in plain HTTP, so only an http proxy is used.
    if via.scheme not in ("", "http") or not host:
        raise ConfigError("The proxy in HTTPS_PROXY must be an http:// proxy, with a port that is a number if it names one")
    headers = {}
    if via.username:
        login = f"{urllib.parse.unquote(via.username)}:{urllib.parse.unquote(via.password or '')}"
        headers["Proxy-Authorization"] = "Basic " + base64.b64encode(login.encode()).decode()
    conn = http.client.HTTPSConnection(host, port, timeout=timeout)
    conn.set_tunnel(base.hostname, base.port or 443, headers)
    return conn


def _closed_by_server(conn):
    if conn.sock is None:
        return False
    # Nothing is owed between calls, so anything to read is the server's close.
    with selectors.DefaultSelector() as selector:
        selector.register(conn.sock, selectors.EVENT_READ)
        return bool(selector.select(0))


def _given(name, value):
    # The API reads an empty filter as no filter.
    if not isinstance(value, str):
        raise TypeError(f"{name} must be a string, not {type(value).__name__}")
    if not value.strip():
        raise ValueError(f"{name} must not be empty")
    return value


def _given_or_none(name, value):
    return None if value is None else _given(name, value)


def _set(**fields):
    return {name: value for name, value in fields.items() if value is not None}


def _refusal(procedure, status, answered, data, request_id):
    try:
        answer = json.loads(data) if data is not None else None
    except ValueError:
        answer = None
    code = answer.get("code") if isinstance(answer, dict) else None
    if isinstance(code, str) and code:
        detail = str(answer.get("message", ""))
    else:
        code = f"http_{status}"
        detail = "response body interrupted" if data is None else BARE_REFUSALS.get(status) or data[:200].decode(errors="replace") or "empty response body"
    return ApiError(
        code,
        f"{procedure}: {detail}",
        status=status,
        kind=answered.get("X-Hn-Error-Kind", ""),
        retry_after=retry_after_seconds(answered.get("Retry-After", "")),
        request_id=request_id,
    )
