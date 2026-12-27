import hashlib
import http.client
import json
import logging
import os
import random
import struct
import time
from datetime import datetime, timedelta, timezone

from .client import BARE_REFUSALS, Client, connection
from .config import checked_api_key, checked_base_url
from .errors import ApiError, retry_after_seconds

log = logging.getLogger(__name__)

END_STREAM = 0x02
TERMINAL = {"ORDER_STATUS_FILLED", "ORDER_STATUS_CANCELLED", "ORDER_STATUS_REJECTED"}
MEMBERS = ("account", "balance", "positions", "openOrders", "order", "orderCancelled", "trade", "ready", "heartbeat")
CONNECTION_MEMBERS = ("ready", "heartbeat")
STOP_CODES = {"unauthenticated", "permission_denied", "failed_precondition"}
PAGE_SIZE = 200
PAGE_TRIES = 5
BACKFILL_LOOKBACK = timedelta(hours=24)
# A trade can be listed after one with a later executedAt, and the local clock can be off.
BACKFILL_OVERLAP = timedelta(minutes=2)
# An unset field arrives as "", so only the fields read here are required.
REQUIRED = {
    "order": ("orderId", "status"),
    "orderCancelled": ("orderId",),
    "trade": ("tradeId", "symbol", "quantity", "price"),
}


class StreamError(ApiError):
    """A failed stream attempt. `stops` is true when a reconnect cannot help."""

    def __init__(self, code, message, kind="", retry_after=0.0, account_id="", request_id="", status=0):
        super().__init__(code, message, status=status, kind=kind, retry_after=retry_after, request_id=request_id)
        self.account_id = account_id

    @property
    def stops(self):
        # A redirect is never followed, so it repeats on a retry as a 4xx does.
        return self.code in STOP_CODES or (300 <= self.status < 500 and self.status not in (408, 429))


class CheckpointError(Exception):
    """The state file could not be read or written."""


def read_envelope(read, request_id):
    """Reads one Connect envelope: a flags byte, a big-endian uint32 length, then that much JSON."""
    prefix = read(5)
    if len(prefix) != 5:
        raise StreamError("truncated", "the connection closed before the end-of-stream frame", request_id=request_id)
    flags, length = struct.unpack(">BI", prefix)
    payload = read(length)
    if len(payload) != length:
        raise StreamError("truncated", f"frame cut short at {len(payload)} of {length} bytes", request_id=request_id)
    try:
        message = json.loads(payload)
    except ValueError as err:
        raise StreamError("malformed", f"frame is not JSON: {err}", request_id=request_id) from err
    if not isinstance(message, dict):
        raise StreamError("malformed", "frame is not a JSON object", request_id=request_id)
    return bool(flags & END_STREAM), message


def require(kind, value, request_id=""):
    if not isinstance(value, dict):
        raise StreamError("malformed", f"{kind} is not an object", request_id=request_id)
    for key in REQUIRED.get(kind, ()):
        if not isinstance(value.get(key), str) or not value[key]:
            raise StreamError("malformed", f"{kind}.{key} is missing", request_id=request_id)
    return value


def require_list(kind, value, key, item_kind, request_id=""):
    items = require(kind, value, request_id).get(key)
    if not isinstance(items, list):
        raise StreamError("malformed", f"{kind}.{key} is not a list", request_id=request_id)
    return [require(item_kind, item, request_id) for item in items]


def parse_event(message, request_id):
    member = next((m for m in MEMBERS if m in message), None)
    if member is None:
        return None, None, None
    payload = message[member]
    if member in CONNECTION_MEMBERS:
        return member, None, require(member, payload, request_id)
    account_id = message.get("accountId")
    if not isinstance(account_id, str) or not account_id:
        raise StreamError("malformed", f"{member} event carries no accountId", request_id=request_id)
    if member == "positions":
        payload = require_list(member, payload, "positions", "position", request_id)
    elif member == "openOrders":
        payload = require_list(member, payload, "orders", "order", request_id)
    else:
        require(member, payload, request_id)
    return member, account_id, payload


def deliver(callback, *args):
    """A callback that raises fails the attempt, so the reconnect delivers again what was not taken."""
    if not callback:
        return
    try:
        callback(*args)
    except Exception as err:
        raise StreamError("callback", repr(err)) from err


def checkpoint_scope(base_url, api_key):
    """A hash of the environment and the key, so the file never holds the key."""
    return hashlib.sha256(f"{base_url.rstrip('/')}\n{api_key}".encode()).hexdigest()


def _checkpoint_times(values):
    times = {k: datetime.fromisoformat(v) for k, v in values.items()}
    if any(t.tzinfo is None for t in times.values()):
        raise ValueError("checkpoint time has no timezone")
    return times


def load_checkpoint(path, scope, *legacy_scopes):
    if not path or not os.path.exists(path):
        return "", {}, {}
    try:
        with open(path, encoding="utf-8") as f:
            saved = json.load(f)
        # A token from another environment or key would replay the wrong window.
        if saved.get("scope") not in (scope, *legacy_scopes):
            return "", {}, {}
        if not isinstance(saved["resumeToken"], str):
            raise TypeError("resumeToken is not a string")
        return saved["resumeToken"], _checkpoint_times(saved["reconciledTo"]), _checkpoint_times(saved.get("backfillFrom", {}))
    except (OSError, ValueError, LookupError, TypeError, AttributeError) as err:
        # Not a silent fresh start: that would drop the saved windows.
        raise CheckpointError(f"cannot read the checkpoint {path}: {err!r}; delete it to start from a first connect") from err


def save_checkpoint(path, scope, resume_token, reconciled_to, backfill_from=None):
    saved = {"scope": scope, "resumeToken": resume_token, "reconciledTo": {k: v.isoformat() for k, v in reconciled_to.items()}}
    if backfill_from:
        saved["backfillFrom"] = {k: v.isoformat() for k, v in backfill_from.items()}
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        os.fchmod(fd, 0o600)
        json.dump(saved, f)
        # Synced before the rename, or a power loss can leave the name on an empty file.
        f.flush()
        os.fsync(fd)
    os.replace(path + ".tmp", path)


class State:
    """What the stream has told us. Replace it with your own store and keep its rules."""

    def __init__(self, on_trade=None):
        self.accounts = {}
        self.seen_trades = set()
        self.closed_orders = set()
        self.stale = True
        self.on_trade = on_trade

    def commit_snapshot(self, staged):
        self.accounts = {}
        for account_id, member, payload in staged:
            self.apply(account_id, member, payload)
        self.stale = False

    def apply(self, account_id, member, payload):
        view = self.accounts.setdefault(account_id, {"account": None, "balance": None, "positions": [], "openOrders": {}, "unresolved": set()})
        if member in ("account", "balance", "positions"):
            view[member] = payload
        elif member == "openOrders":
            # A list sampled before a cancel or fill can still hold the order.
            view["openOrders"] = {o["orderId"]: o for o in payload if o["orderId"] not in self.closed_orders}
            view["unresolved"] = set()
        elif member == "order":
            order_id = payload["orderId"]
            if payload["status"] in TERMINAL:
                self._close(view, order_id)
            elif order_id not in self.closed_orders:
                held = view["openOrders"].setdefault(order_id, payload)
                # Two open updates can arrive in either order.
                if held != payload:
                    view["unresolved"].add(order_id)
        elif member == "orderCancelled":
            self._close(view, payload["orderId"])
        elif member == "trade":
            self.add_trade(account_id, payload)

    def _close(self, view, order_id):
        view["openOrders"].pop(order_id, None)
        view["unresolved"].discard(order_id)
        self.closed_orders.add(order_id)

    def add_trade(self, account_id, trade):
        if trade["tradeId"] in self.seen_trades:
            return
        # Marked seen only after the callback returns, so a fill it failed to take comes again.
        deliver(self.on_trade, account_id, trade)
        self.seen_trades.add(trade["tradeId"])


class AccountStreamReader:
    """Follows the key owner's accounts live, a demo account only when the key can use it. Call `run()`. `state` holds the last view, which is out of date while `state.stale` is true.

    `on_trade(account_id, trade)` gets each fill once per process: a first start also delivers the last 24 hours, and a restart delivers recent fills again, so store them by `tradeId`. `on_ready(state)` follows each snapshot. `on_event(account_id, member, payload)` gets each live event, fills included and repeats not dropped.
    `state_path` is a file that keeps the resume token between runs.
    """

    def __init__(self, base_url, api_key, state_path=None, on_trade=None, watchdog_seconds=45.0, sleep=time.sleep, rand=random.uniform, on_ready=None, on_event=None):
        self.base = checked_base_url(base_url)
        self.api_key = checked_api_key(api_key)
        self.state_path = state_path
        self.scope = checkpoint_scope(base_url.strip(), self.api_key)
        self.state = State(on_trade)
        self.watchdog_seconds = watchdog_seconds
        self.sleep, self.rand = sleep, rand
        self.on_ready, self.on_event = on_ready, on_event
        # Older readers hashed the untrimmed URL. Accept that exact scope once and save the normalized one.
        self.resume_token, self.reconciled_to, self._backfill_from = load_checkpoint(state_path, self.scope, checkpoint_scope(base_url, self.api_key))
        self._client = Client(self.api_key, base_url)
        self.failures = 0

    def run(self):
        """Reconnects on every end, and raises the refusals a reconnect cannot change."""
        while True:
            try:
                self.attempt()
                delay = self.rand(0, 2)
                log.info("stream ended cleanly; reconnecting in %.1fs", delay)
            except StreamError as err:
                if err.stops:
                    raise
                self.failures += 1
                delay = max(self.rand(0, min(30, 2**self.failures)), err.retry_after)
                log.warning("stream ended: %s %s %s; reconnecting in %.1fs", err, err.kind, err.account_id, delay)
            self.sleep(delay)

    def attempt(self):
        """One connection: returns on a clean end, raises StreamError on any other."""
        staged, ready, request_id = [], False, ""
        connected_at = datetime.now(timezone.utc)
        body = json.dumps({"resumeToken": self.resume_token} if self.resume_token else {}).encode()
        conn = connection(self.base, self.watchdog_seconds)
        try:
            conn.request(
                "POST",
                self.base.path.rstrip("/") + "/StreamAccountEvents",
                struct.pack(">BI", 0, len(body)) + body,
                {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/connect+json", "Connect-Protocol-Version": "1"},
            )
            response = conn.getresponse()
            request_id = response.headers.get("X-Request-Id", "")
            if response.status != 200:
                # A stream that reached the handler answers 200, so this is the edge or a wrong URL.
                wait = retry_after_seconds(response.headers.get("Retry-After", ""))
                raise StreamError(f"http_{response.status}", BARE_REFUSALS.get(response.status, "refused before the stream"), retry_after=wait, request_id=request_id, status=response.status)
            while True:
                end, message = read_envelope(response.read, request_id)
                if end:
                    self._raise_end_error(message, request_id)
                    return
                member, account_id, payload = parse_event(message, request_id)
                if member is None:
                    continue
                if member == "ready":
                    if not ready:
                        self.state.commit_snapshot(staged)
                        ready = True
                        deliver(self.on_ready, self.state)
                    self._reconcile_trades(payload.get("tradesComplete", False), connected_at, payload.get("resumeToken", ""))
                    # Reset only once the token is saved, so a backfill that keeps failing keeps backing off.
                    self.failures = 0
                elif member == "heartbeat":
                    continue
                elif not ready:
                    staged.append((account_id, member, payload))
                else:
                    self.state.apply(account_id, member, payload)
                    deliver(self.on_event, account_id, member, payload)
        except (OSError, http.client.HTTPException) as err:
            raise StreamError("transport", repr(err), request_id=request_id) from err
        finally:
            self.state.stale = True
            conn.close()
            self._client.close()

    def _raise_end_error(self, message, request_id):
        if "error" not in message:
            return
        error = require("end-of-stream error", message["error"], request_id)
        # On a stream, what a unary call puts in response headers arrives in the end frame's metadata.
        metadata = {k.lower(): v[0] for k, v in (message.get("metadata") or {}).items() if isinstance(v, list) and v}
        raise StreamError(
            error.get("code", "unknown"),
            error.get("message", ""),
            kind=metadata.get("x-hn-error-kind", ""),
            retry_after=retry_after_seconds(metadata.get("retry-after", "")),
            account_id=metadata.get("x-hn-account-id", ""),
            request_id=request_id,
            status=200,
        )

    def _reconcile_trades(self, trades_complete, connected_at, resume_token):
        accounts = list(self.state.accounts)
        # Even a complete replay can start later than an interrupted ListTrades window.
        pending = [a for a in accounts if not trades_complete or a in self._backfill_from]
        now = datetime.now(timezone.utc)
        # A start in the same millisecond would produce an empty window on the wire.
        to = now.replace(microsecond=now.microsecond // 1000 * 1000)
        # Pin every lower bound before the first page. A retry may be hours later.
        for account_id in pending:
            start = self._backfill_from.get(account_id)
            if start is None and account_id in self.reconciled_to:
                start = self.reconciled_to[account_id] - BACKFILL_OVERLAP
            # A checkpoint from a clock far ahead of this one cannot bound the window.
            self._backfill_from[account_id] = start if start is not None and start < to else to - BACKFILL_LOOKBACK
        if pending:
            self._save(self.resume_token, self.reconciled_to, self._backfill_from)
        for account_id in pending:
            start = self._backfill_from[account_id]
            # `to` stays pinned across pages, or a fill landing between two shifts every later offset.
            window = {"from": _rfc3339(start), "to": _rfc3339(to)}
            offset = 0
            while True:
                page = self._list_trades(account_id, window, offset)
                trades = require_list("ListTradesResponse", page, "trades", "trade")
                for trade in trades:
                    self.state.add_trade(account_id, trade)
                offset += len(trades)
                # ListTrades counts before it reads the page, so a full page can say hasMore false with a fill behind it.
                if not trades or (len(trades) < PAGE_SIZE and not page.get("hasMore")):
                    break
        # Moved only once every page of every account was delivered.
        reconciled_to = self.reconciled_to.copy()
        remaining = self._backfill_from.copy()
        for account_id in accounts:
            reconciled_to[account_id] = to if account_id in remaining else connected_at
            remaining.pop(account_id, None)
        self._save(resume_token, reconciled_to, remaining)

    def _list_trades(self, account_id, window, offset):
        for tries_left in reversed(range(PAGE_TRIES)):
            try:
                return self._client.list_trades(account_id, window=window, limit=PAGE_SIZE, offset=offset)
            except ApiError as err:
                if err.status != 429 or not tries_left:
                    raise StreamError(err.code, err.detail, kind=err.kind, retry_after=err.retry_after, request_id=err.request_id, status=err.status) from err
                # The same page again: starting over would meet the limit at this page every time.
                self.sleep(max(err.retry_after, 1.0))

    def _save(self, resume_token, reconciled_to, backfill_from):
        if self.state_path:
            try:
                save_checkpoint(self.state_path, self.scope, resume_token, reconciled_to, backfill_from)
            except OSError as err:
                raise CheckpointError(f"cannot write the checkpoint {self.state_path}: {err}") from err
        # Advanced only once the file holds it, so a token that was never saved is never sent.
        self.resume_token = resume_token
        self.reconciled_to = reconciled_to
        self._backfill_from = backfill_from


def _rfc3339(moment):
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
