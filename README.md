# Hypernova API for Python and Node.js

The official Python and Node.js packages for the [Hypernova Public API](https://hypernova.xyz/docs/api/overview), with runnable examples on top. Clone the repo, set a read key, and you can list your accounts, read their balance, positions, orders and trades, and watch them change live. With a write key the client also places and cancels orders, and one example places an order when you tell it to.

Each language has one package with no dependencies, and each example is a short file that imports it. To use a package in your own project, [install it pinned to a commit](#use-the-package-in-your-own-code).

| | Python | Node.js |
| --- | --- | --- |
| The package | [`python/hypernova_api/`](python/hypernova_api) | [`node/src/`](node/src) |
| List your accounts | [`python/list_accounts.py`](python/list_accounts.py) | [`node/list-accounts.mjs`](node/list-accounts.mjs) |
| Read an account | [`python/account_overview.py`](python/account_overview.py) | [`node/account-overview.mjs`](node/account-overview.mjs) |
| Follow your accounts live | [`python/account_stream_reader.py`](python/account_stream_reader.py) | [`node/account-stream-reader.mjs`](node/account-stream-reader.mjs) |
| Place an order | [`python/place_order.py`](python/place_order.py) | [`node/place-order.mjs`](node/place-order.mjs) |

To let Claude or another AI assistant make the same calls for you, run the MCP server in [`mcp/`](mcp): its [README](mcp/README.md) sets it up.

## Before you start

- **Python 3.15 or later, or Node.js 24 or later.** There is nothing to install: the packages use only the standard library, and the examples import them straight from the clone.
- **An API key.** In the Hypernova app, open **Settings → API Keys**, create a key and choose **read**. The key is shown once. A read key is enough for everything here but placing an order, which is step 4 and needs a **write** key.
- If you do not see **API Keys** in Settings, ask in the [Hypernova Discord](https://discord.gg/PBvZbvRTrN).

## Set your key

```bash
git clone https://github.com/hypernova-core/hypernova-api.git
```

```bash
cd hypernova-api
```

Read the key into the shell without echoing it, then export it. Typing the key on the command line itself would leave it in your shell history.

```bash
read -rs HN_API_KEY
```

```bash
export HN_API_KEY
```

The first command waits for you to paste the key and press Enter, and shows nothing while you do. The examples read the key from `HN_API_KEY` and nowhere else. A line ending around the key, as a `.env` file or a stored secret can add, is dropped, and a key that holds any other whitespace is refused without being printed.

They call production, `https://hypernova.xyz/api/v1`, unless `HN_BASE_URL` says otherwise. To use a test environment, set `HN_BASE_URL` to the base URL you were given for it, ending in `/api/v1`, and use a key from that environment. The URL must start with `https://`: the examples refuse to send a key in the clear to anything but this machine.

## 1. List your accounts

```bash
python3 python/list_accounts.py
```

```bash
node node/list-accounts.mjs
```

Each prints one line per account: its id, type, state and starting balance. The ids and figures in the sample output here are made up.

```text
018f3c6a-0000-7000-8000-00000000000a ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE 100000
```

An API key cannot use a demo account: a call that names one answers `permission_denied` with the kind `DEMO_VIA_API_KEY`, and the stream does not carry demo accounts. If you have never held an Assessment or funded account, every call is refused with `unauthenticated` and kind `ACCOUNT_REQUIRED`. The key itself is fine, so you do not need a new one.

## 2. Read an account

```bash
python3 python/account_overview.py
```

```bash
node node/account-overview.mjs
```

Each lists every account and, for one that is active or suspended, prints its balance, open positions, open orders and five newest trades. Every call goes through one client.

```text
018f3c6a-0000-7000-8000-00000000000a ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE
  equity 100500 available 98000
  position BTC POSITION_SIDE_LONG 0.25 entry 98000 unrealized 500
  open order BTC ORDER_SIDE_SELL ORDER_TYPE_LIMIT 0.25 018f3c6a-0000-7000-8000-0000000000f1
  trade 2026-10-14T05:12:08Z BTC ORDER_SIDE_BUY 0.25 at 98000
```

A snapshot can arrive without a balance. The example then says so instead of showing the account as flat, because such a snapshot can list no position while one is open.

## 3. Follow your accounts live

```bash
python3 python/account_stream_reader.py
```

```bash
node node/account-stream-reader.mjs
```

The reader opens one connection, prints a line for each account once its snapshot is complete, and then prints each change as it arrives. Stop it with Ctrl-C.

```text
account 018f3c6a-0000-7000-8000-00000000000a ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE equity=100500 positions=1 open_orders=2
snapshot received
order 018f3c6a-0000-7000-8000-00000000000a 018f3c6a-0000-7000-8000-0000000000f1 BTC ORDER_STATUS_FILLED
fill 018f3c6a-0000-7000-8000-00000000000a BTC 0.01 @ 100200
positions 018f3c6a-0000-7000-8000-00000000000a 1 open
balance 018f3c6a-0000-7000-8000-00000000000a 100498.99
```

- An account with no open position is silent between heartbeats, so place or cancel an order in the app to see an event.
- If the reader stops with `permission_denied EVENT_STREAM_DISABLED`, your key is fine and the stream is not turned on for you: ask in the Discord.
- The reader keeps its resume token in a state file in the working directory, so a restart picks up the fills it missed: `account_stream_state.json` for the Python reader and `account-stream-state.json` for the Node.js one. `HN_STATE_PATH` names another file, in a directory that exists. Each reader reads only the file it wrote, so do not point one at the other's. A state file that cannot be read stops the reader with the file's path: delete it to start from a first connect.
- The file belongs to the base URL and key it was saved under. Change either and the reader starts fresh, as on a first run, and never sends one environment's token to another.

## 4. Place an order

This step can trade. It needs a **write** key in `HN_API_KEY`, and it sends nothing until you add `--client-order-id` and `--send`.

```bash
python3 python/place_order.py ACCOUNT_ID BTC buy 0.01 65000
```

```bash
node node/place-order.mjs ACCOUNT_ID BTC buy 0.01 65000
```

Each prints the LIMIT order it would place, here a buy of 0.01 BTC at 65000, makes an id for it, and stops:

```text
ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 on account 018f3c6a-0000-7000-8000-00000000000a
Not sent: add --client-order-id 5f0c2a9e-3b1d-4c7a-9e21-0d6f8a4b7c11 --send to place this order.
```

Run the same command with that ending to place it. The id becomes the order's `clientOrderId`. The example makes one PlaceOrder call and prints the answer:

```text
ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 on account 018f3c6a-0000-7000-8000-00000000000a
order 5f0c2a9e-3b1d-4c7a-9e21-0d6f8a4b7c11 ORDER_STATUS_OPEN
```

- `--send` must be written in full, and it is refused without `--client-order-id`. The id is made before anything is sent, so the line that places the order is safe to run again: a second run answers the order the first one placed and never places another. If the first run placed nothing, the second places the order now, at the price in the line: read the order first when time has passed.
- A LIMIT order priced away from the market rests on the book until it fills or you cancel it, in the app or with `cancel_order`. One priced through the market fills at once. Add `--post-only` to have such an order refused instead; the printed order then says `post-only`.
- The call is made once and never repeated for you. If it fails, the example tells you to read the order before sending it again: the same command without `--send`. That makes one GetOrder call and sends nothing. It prints the order as recorded, its status, and the reason for a rejection or the price of a fill. When the order reads rejected or cancelled it also says to read the position before you place anything, because a fill may already be booked.
- A send refused with `already_exists` placed nothing: the id names an order on another account. Run the command without `--send` and `--client-order-id` to preview a new id. An id on another account can also be refused with `failed_precondition`, but that code has other causes too, so it is no reason on its own to take a new id.
- If GetOrder finds no such order, the placement may still be in progress. The same command with `--send` settles it: it answers the first order when there is one, and places the order when there is not.
- A read key is refused with `permission_denied` when it places, and is enough to read an order back.

## Use the package in your own code

The examples run from the clone with nothing installed. To import the package from your own project, install it from this repo with Git, pinned to one commit:

```bash
pip install "git+https://github.com/hypernova-core/hypernova-api@<commit>#subdirectory=python"
```

```bash
npm install "git+https://github.com/hypernova-core/hypernova-api.git#<commit>::path:node"
```

Put the full 40-character id of the commit you want in place of `<commit>`. This prints the newest one on `main`:

```bash
git ls-remote https://github.com/hypernova-core/hypernova-api.git main
```

- Both need `git` on the machine. pip builds the package from the `python` folder at that commit, and npm installs the `node` folder: that is what `#subdirectory=python` and `::path:node` say.
- npm needs the full id. Given a tag, a branch or a shortened id it loses the `node` folder and the install fails. This needs npm 11.11 or later: the npm that came with Node.js before 24.14.1 ignores `::path:node` and fails.
- npm 12 refuses packages from Git until the project allows them. Put `allow-git=root` in the `.npmrc` beside your `package.json`, for `npm ci` as well as the install.
- npm writes the commit into `package.json` and your lockfile, so `npm ci` installs the same code again. In a requirements file, write the pip address as `hypernova-api @ git+https://…`.
- To move to newer code, install again with a newer commit id.
- The distribution is named `hypernova-api` in both languages, and the Python import is `hypernova_api`. The packages are not on PyPI or npm, so a bare `pip install hypernova-api` or `npm install hypernova-api` does not get them.
- To work on a package itself, install it from a clone by its path instead: `pip install /path/to/hypernova-api/python` or `npm install /path/to/hypernova-api/node`.

Then import it by name, as the examples do:

```python
from hypernova_api import AccountStreamReader, ApiError, Client
```

```js
import { AccountStreamReader, ApiError, Client } from 'hypernova-api';
```

`Client` makes every call but the stream, `AccountStreamReader` follows the stream, and `ApiError` is what a failed call raises.

The packages also still export `call`, for code written before `Client`: `call(base_url, api_key, endpoint, body)` makes one call through a client of its own and fails with an `ApiError`.

### Make calls with the client

```python
import os

from hypernova_api import Client

with Client(os.environ["HN_API_KEY"]) as client:
    for account in client.list_accounts()["accounts"]:
        trades = client.list_trades(account["accountId"], limit=50)["trades"]
```

```js
import { Client } from 'hypernova-api';

const client = new Client({ apiKey: process.env.HN_API_KEY });
for (const account of (await client.listAccounts()).accounts) {
  const { trades } = await client.listTrades(account.accountId, { limit: 50 });
}
```

The client takes the key and, for another environment, the base URL: `Client(api_key, base_url)` or `new Client({ apiKey, baseUrl })`. The base URL ends in `/api/v1`. The reference writes a call as `{base}/api/v1/<Procedure>`, so its `{base}` is this URL without the `/api/v1`.

There is one method for each procedure. The reads:

| Procedure | Python | Node.js |
| --- | --- | --- |
| ListAccounts | `list_accounts()` | `listAccounts()` |
| ListMarkets | `list_markets()` | `listMarkets()` |
| GetAccountSnapshot | `get_account_snapshot(account_id)` | `getAccountSnapshot(accountId)` |
| ListOpenOrders | `list_open_orders(account_id, symbol=…)` | `listOpenOrders(accountId, { symbol })` |
| GetOrder | `get_order(account_id, order_id)` | `getOrder(accountId, orderId)` |
| ListOrderHistory | `list_order_history(account_id, symbol=…, status=…, window=…, limit=…, offset=…, cursor=…)` | `listOrderHistory(accountId, { symbol, status, window, limit, offset, cursor })` |
| ListTrades | `list_trades(account_id, symbol=…, window=…, limit=…, offset=…, cursor=…)` | `listTrades(accountId, { symbol, window, limit, offset, cursor })` |
| ListFundingPayments | `list_funding_payments(account_id, symbol=…, window=…, limit=…, offset=…, cursor=…)` | `listFundingPayments(accountId, { symbol, window, limit, offset, cursor })` |
| ListLeverage | `list_leverage(account_id, symbol=…)` | `listLeverage(accountId, { symbol })` |

And the writes, which need a write key:

| Procedure | Python | Node.js |
| --- | --- | --- |
| PlaceOrder | `place_order(account_id, client_order_id=…, symbol=…, type=…, side=…, quantity=…, price=…, trigger_price=…, reduce_only=…, position_id=…, take_profit_price=…, stop_loss_price=…, max_slippage_bps=…, post_only=…)` | `placeOrder(accountId, { clientOrderId, symbol, type, side, quantity, price, triggerPrice, reduceOnly, positionId, takeProfitPrice, stopLossPrice, maxSlippageBps, postOnly })` |
| ModifyOrder | `modify_order(account_id, order_id, client_order_id=…, price=…, quantity=…, trigger_price=…)` | `modifyOrder(accountId, orderId, { clientOrderId, price, quantity, triggerPrice })` |
| CancelOrder | `cancel_order(account_id, order_id)` | `cancelOrder(accountId, orderId)` |
| CancelAllOrders | `cancel_all_orders(account_id, symbol=…, side=…)` | `cancelAllOrders(accountId, { symbol, side })` |
| ClosePosition | `close_position(account_id, position_id, max_slippage_bps=…, client_order_id=…)` | `closePosition(accountId, positionId, { maxSlippageBps, clientOrderId })` |
| CloseAllPositions | `close_all_positions(account_id)` | `closeAllPositions(accountId)` |
| SetLeverage | `set_leverage(account_id, symbol=…, leverage=…)` | `setLeverage(accountId, { symbol, leverage })` |

- **Requests.** Every option is a request field of the reference and is sent only when you give it. `window` is `{"from": …, "to": …}` with RFC 3339 times, and either bound may be left out. Quantities, prices, leverage and `max_slippage_bps` are decimal strings, such as `"0.25"`, never numbers. In Node.js, options that are not a plain object, or that name an option the method does not have, are refused before anything is sent, and so is an option handed to a write that takes none.
- **Responses.** Each method returns the response as the reference shapes it, under the reference's field names. Paging, windows and what each field means are in the [reference](https://hypernova.xyz/docs/api/overview).
- **One connection.** Share one client between your calls. The Python client keeps one connection open and takes calls from several threads one at a time; `close()` or the end of a `with` block closes it. In Node.js, `fetch` keeps the connections.
- **No retries.** A failed call is not sent again for you. The one exception is a read in Python: when the server has closed the kept connection while it sat idle, the read is sent once more on a new one. A write is never retried, and neither is any other procedure sent with `client.call`. In Node.js `fetch` itself sends a request once more when the answer is a 421, the status that says the server did not process it.
- **Proxies.** The calls and the account stream go the same way. Python follows `HTTPS_PROXY` and `NO_PROXY`; the proxy must be an `http://` one, and any other kind is refused with a `ConfigError`. Node.js follows the proxy `fetch` is set to use, with `NODE_USE_ENV_PROXY=1`. The proxy is asked only for a tunnel, so it never sees the key of an `https://` call. If you point Node.js at an `http://localhost` base URL with that proxy on, set `NO_PROXY=localhost,127.0.0.1,[::1]`, brackets included, or the key goes through the proxy unencrypted.
- **Redirects.** A redirect is not followed, so the key is never sent on to another address.

### Place and cancel orders

```python
import uuid

order_id = str(uuid.uuid4())
order = client.place_order(account_id, client_order_id=order_id, symbol="BTC", type="ORDER_TYPE_LIMIT", side="ORDER_SIDE_BUY", quantity="0.01", price="65000")
client.cancel_order(account_id, order["orderId"])
```

```js
import { randomUUID } from 'node:crypto';

const orderId = randomUUID();
const order = await client.placeOrder(accountId, { clientOrderId: orderId, symbol: 'BTC', type: 'ORDER_TYPE_LIMIT', side: 'ORDER_SIDE_BUY', quantity: '0.01', price: '65000' });
await client.cancelOrder(accountId, order.orderId);
```

**You make the order's id.** A placement carries a `clientOrderId`: a UUID that becomes the order's id. `place_order` does not make one for you, and it refuses a missing or empty one before anything is sent. Make it and save it before the call, because it is the only handle on an order whose answer never reaches you. `close_position` takes one too, and makes one when you give none: a second close of a position cannot close it twice.

**A write is not retried.** The client never repeats a placement, a modify, a cancel, a close or a leverage change, whatever went wrong.

**A modify replaces the order.** `modify_order` cancels the order you name and puts a new one in its place, under a `client_order_id` you make for that modify. Send only what changes. What a failed modify leaves behind depends on its answer:

- **Refused on the first attempt:** nothing changed, except under the kind `MODIFY_REPLACE_FAILED`. The original is still open, unless it had already filled (kind `ORDER_ALREADY_FILLED`), been cancelled or been rejected before the modify reached it.
- **`MODIFY_REPLACE_FAILED`:** the original is cancelled and no order rests in its place. Only a LIMIT that crosses the book when the modify runs can answer it, and that includes a modify that changes nothing but the quantity. Read the position with `get_account_snapshot` before you place anything, because the new order's fill may already be booked.
- **`already_exists`:** the new id already names another order, on this account or on another one, and nothing changed. Make a new id.
- **No answer, `deadline_exceeded`, `unavailable`, `internal` or an `http_5xx`, and any error on a second attempt:** the modify may or may not have happened. Send it again with the same ids and the same fields: that answers the new order when one is recorded, and makes the change now when none is. If it answers `failed_precondition`, the first attempt may still be running, or the original is no longer open: read both ids with `get_order` before you do anything else.

**A failed placement does not tell you whether the order exists.** The answer can be lost after the order was placed. A second attempt that is throttled, or refused for the key, says nothing about the first. So after any failed placement, read the order before you decide:

```python
limit_buy = {"symbol": "BTC", "type": "ORDER_TYPE_LIMIT", "side": "ORDER_SIDE_BUY", "quantity": "0.01", "price": "65000"}
try:
    order = client.place_order(account_id, client_order_id=order_id, **limit_buy)
except ApiError as err:
    try:
        order = client.get_order(account_id, err.client_order_id)["order"]
    except ApiError as lookup:
        if lookup.code != "not_found":
            raise
        order = None
```

- The error carries the id as `client_order_id` or `clientOrderId`, and its message names it.
- GetOrder answers the order in whatever state it is: open, filled, cancelled or rejected. After a failed call, `ORDER_STATUS_REJECTED` or `ORDER_STATUS_CANCELLED` does not prove that nothing traded, because a fill may already be booked: read the position with `get_account_snapshot` before you place anything.
- `not_found` means no such order is recorded. Straight after a call with no answer the placement can still be in progress, so it is not yet proof that nothing was placed. Sending the same placement again, with the same id and the same order, settles it: it answers the first order when there is one, and places the order when there is not.
- Never send a placement again under a new id unless you mean to place a second order.

What a second call does for the other writes:

| Call | Sent a second time |
| --- | --- |
| `close_position` | With the same `client_order_id` it answers what the first close did. With a new one, or none, it closes whatever is left of the position, or answers `POSITION_ALREADY_CLOSED`. |
| `modify_order` | With the same ids and the same fields it answers the new order and changes nothing again, or runs as a first attempt when no new order was recorded. Read the `status`: `ORDER_STATUS_REJECTED` or `ORDER_STATUS_CANCELLED` means the original is cancelled and the new order is not working, but its fill may already be booked, so read the position before you place anything. |
| `cancel_order` | Safe. An order already cancelled answers success, and a filled one answers `ORDER_ALREADY_FILLED`. |
| `cancel_all_orders` | Cancels every matching order open at that moment. That includes orders opened since the first call, by you or by a fill that attached a take-profit or stop-loss. |
| `close_all_positions` | Closes whatever is open at that moment, including a position opened since the first call. |
| `set_leverage` | Safe. `list_leverage` shows whether the first call took. |

`cancel_all_orders` refuses a `symbol` or `side` that is given but empty, or is not a string, and it refuses the side `ORDER_SIDE_UNSPECIFIED`, which the API reads as both. Passed on, such a filter would cancel every order on the account.

The [reference](https://hypernova.xyz/docs/api/overview) has the rest under PlaceOrder and GetOrder, and the steps to flatten an account in an emergency.

### Handle a failed call

A failed call raises an `ApiError` in Python and rejects with one in Node.js. The reader's `StreamError` is an `ApiError` too, so one handler catches both.

| Python | Node.js | What it holds |
| --- | --- | --- |
| `code` | `code` | The server's code, such as `invalid_argument` or `resource_exhausted`. Branch on this, not on the status. |
| `status` | `status` | The HTTP status, or `0` when no answer came. |
| `kind` | `kind` | The `X-Hn-Error-Kind` header, or `""` when the refusal names no kind. |
| `retry_after`, in seconds | `retryAfterMs` | The `Retry-After` header, or `0` when there is none. |
| `request_id` | `requestId` | The `X-Request-Id` header, which support asks for. |
| `client_order_id` | `clientOrderId` | The id a failed placement, modify or close carried, or `""` on any other call. Pass it to `get_order`. |

Three codes are the package's own, for a call the server gave no code:

- `http_<status>`, such as `http_404`: refused before it reached a procedure, or the refusal was cut short before its code. A wrong base URL is the usual cause.
- `transport`: no whole answer came, because the host could not be reached, the call timed out or the answer was cut short. `status` is 200 when it was cut short.
- `malformed`: the answer was not a JSON object.

```python
try:
    trades = client.list_trades(account_id)["trades"]
except ApiError as err:
    if err.code != "resource_exhausted" or not err.retry_after:
        raise
    time.sleep(err.retry_after)
```

## What the stream reader does

The [streaming reference](https://hypernova.xyz/docs/api/streaming) is the contract. `AccountStreamReader`, in [`python/hypernova_api/stream.py`](python/hypernova_api/stream.py) and [`node/src/stream.mjs`](node/src/stream.mjs), is one way to follow it:

- **Framing.** The request and every message are a 5-byte prefix, one flags byte and a big-endian length, followed by JSON, sent as `application/connect+json`. The last message has flag `0x02` and is `{}` on a clean end or carries the error. A stream that reached the API answers HTTP 200 even when it is refused, so the code is read from that last message, and what a plain call would put in response headers (`X-Hn-Error-Kind`, `Retry-After`, `X-Hn-Account-Id`) is in its `metadata`.
- **Staging.** A connection opens with one `account` event per account, then `balance`, `positions` and `openOrders` for each account that is active or suspended, then any replayed fills, then `ready`. Everything before `ready` is one snapshot: it is held back and applied in one step at `ready`. If the connection ends first, the partial snapshot is dropped and the previous state is kept, marked stale.
- **Reconnecting.** The server ends every stream cleanly after five to six minutes, and a deploy on our side can cut it with no last message. Both are routine, and the reader reconnects within two seconds with the saved token. After an error it waits a jittered backoff that doubles to a 30-second ceiling, or the `Retry-After` it was given when that is longer.
- **Refusals.** The reader stops on an end a reconnect cannot change: `unauthenticated` (the key, or an owner who has never held an Assessment or funded account), `permission_denied` (the stream is not enabled for you) and `failed_precondition` (no account to stream). It also stops on a redirect, and on an HTTP 4xx other than 408 and 429, whether from opening the stream or from a ListTrades call: 404 for a wrong URL, and 403 most often for a base URL that does not end in `/api/v1`, though a restricted location is refused the same way. Everything else is retried.
- **Watchdog.** A heartbeat arrives every 20 seconds, so 45 seconds with nothing arriving means the path is dead: the reader drops the connection and reconnects.
- **Resume token.** The token from `ready` is saved only after the snapshot is applied, and the next connect sends only a token the file already holds. When `tradesComplete` is false, the reader first pages ListTrades for every account on the stream and delivers those fills, and only then saves the token. A backfill that is interrupted starts again from the same time on the next connect, even after a restart or when `tradesComplete` is then true. A file that cannot be written stops the reader with the path in the error. Killing the reader is safe at any point for the same reason: a fill delivered just before the kill comes again in the next replay, where your store inserts it once by `tradeId`.
- **Backfill.** Each ListTrades page is delivered before the next is asked for. A page that comes back full is followed by the next offset even when it says there is no more, because the count is taken before the page is read. A page refused with 429 is asked for again at the same offset after the `Retry-After` it carried, up to five times.
- **Fills.** A fill is delivered once by `tradeId`, however often it arrives: the replay reaches back past the token on purpose, so a reconnect repeats recent fills. A fill counts as delivered only when your callback has returned, or for an async callback in Node.js has resolved. One that raises or rejects ends the attempt, and the fill comes again after the reconnect. A fill is never applied to a position or a balance. Those change only when a new sample replaces them, so a fill and the position it changed can arrive in either order.
- **Orders.** Each `openOrders` list replaces the last. An order closes on a final `order` update or on an `orderCancelled`, which can both arrive for one cancel, and a closed order never returns to the open set. Two open updates for one order can arrive in either order, so when a second one differs from the one held the reader keeps the first and puts the order in the account's `unresolved` set, where it stays until the next `openOrders` list or a final update settles it. The reader never acts on an order. If your adaptation does, read ListOpenOrders before acting on one in that set.
- **Forward compatibility.** An event the reader does not know is skipped, and unknown fields are ignored. A known payload that is malformed, a frame that is cut short and a connection that ends without the last message all fail the attempt.

## What to change when you build on the reader

- **Store fills in your own database, inserting once by `tradeId`.** The reader remembers the ids it has seen only in memory. After a restart the replay and the ListTrades overlap deliver recent fills again, and your store is what must drop them.
- **Replace `State` with your own store and keep its rules.** As written it remembers the id of every fill and every closed order for the life of the process, and nothing else about them.
- **Send the reader's own lines where you want them.** It reports each reconnect: the routine one as information, one after a failed attempt as a warning. Left alone, the package prints only the warnings, on stderr. In Python the lines go through `logging` under `hypernova_api.stream`. In Node.js pass `logger`, an object with `info` and `warn`, such as `console`. The examples show both kinds.
- **Choose the first backfill's reach.** With no earlier window to start from, the first backfill reads the last 24 hours of trades. Later ones start two minutes before the previous window's end.
- **Expect the backfill to pause the stream.** The reader does not read the stream while it pages ListTrades. A backfill long enough for the server to see a stalled consumer ends the stream, and the reader reconnects and backfills again.
- **Keep the machine's clock in sync.** The backfill windows are taken from the local clock, so a clock more than a minute off can leave a fill outside a window. A saved window that lies ahead of the clock by more than the two-minute overlap is not trusted: that account is backfilled over the whole 24 hours instead.
- **Settle an order from ListOrderHistory, and a fill from ListTrades.** A live order or fill event can be missing, so an order whose final update never came is settled in ListOrderHistory. `FILLED` there is not yet an execution: an order can show `FILLED` while its trade is still being booked and then turn `REJECTED` or `CANCELLED`. Book an execution only when ListTrades or the stream gives you a trade with the same `orderId`.

## Run the tests

```bash
(cd python && python3 -m unittest)
```

```bash
(cd node && node --test)
```

```bash
(cd mcp && npm ci && npm test)
```

Each suite runs its package and examples, or the MCP server, against a local fake of the API. Nothing reaches the network and no key is needed.

Each suite also checks the client against [`contract/openapi.json`](contract/openapi.json), a copy of the API's OpenAPI description: the client must have one method for each procedure there, taking and sending every request field. When the API changes, a maintainer refreshes the copy and the failing check names what the client lacks.

## Keep your key safe

- Use a read key unless you place orders. Of the examples, only `place_order` needs a write key, and it sends nothing without `--client-order-id` and `--send`.
- Keep the key in the environment. Do not paste it into a command line, a file in this repo, a commit, an issue or a chat with an AI assistant.
- Revoke a key in **Settings → API Keys** as soon as you stop using it.

## Release the packages

Maintainers only. Merging a pull request never publishes anything: a release starts when a maintainer runs the `Release` workflow from `main`. Each package has its own version, and a run releases only a package whose version is not released yet.

1. Open a pull request that bumps the version of each package that changed, in `python/pyproject.toml`, `node/package.json` or both, and merge it. For the first release of a package, that pull request also changes the install section to `pip install hypernova-api` or `npm install hypernova-api` and removes the note that the package is not on PyPI or npm.
2. In the **Actions** tab, choose `Release`, then **Run workflow** on `main`.
3. For each package whose tag, `python-v<version>` or `node-v<version>`, does not exist yet, the workflow builds the package, publishes it to PyPI or npm, and tags the commit with a GitHub Release. A package whose tag exists is skipped. If both tags exist, the run stops: bump a version first.

The workflow publishes through trusted publishing: PyPI and npm accept the workflow itself, so no token is stored in the repo. The two packages are released separately, so a failure in one does not stop the other. If a run fails partway, use **Re-run failed jobs**. A version number can never be reused once published: if a release is wrong, fix it and release the next version.

npm accepts the workflow only for a package that already exists. Before the first npm release, make the repository public, then publish a placeholder by hand from a clone of `main` and allow the workflow to publish. This needs npm 11.15 or later, and two-factor authentication on your npm account. Push no tag:

```bash
cd node
npm version 0.0.1 --no-git-tag-version
npm publish
git checkout package.json
npm trust github hypernova-api --file release.yml --repo hypernova-core/hypernova-api --env release --allow-publish
```

Then run `Release` within 2 days: npm drops the permission if nothing is published with it by then.

## Contribute

Found a bug or want a feature? Open an issue. Refer to [CONTRIBUTING.md](CONTRIBUTING.md).

## Help

Ask in the [Hypernova Discord](https://discord.gg/PBvZbvRTrN). For a failed call, include its request id and never the key. The examples print the id at the end of the error line, as `(request id …)`, whenever the server sent one; it is the `X-Request-Id` response header.
