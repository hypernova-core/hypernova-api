"""Run it with a read key in HN_API_KEY: python3 account_stream_reader.py"""

import logging
import os
import sys

from hypernova_api import DEFAULT_BASE_URL, AccountStreamReader, CheckpointError, ConfigError, StreamError

log = logging.getLogger("account_stream_reader")

DEFAULT_STATE_PATH = "account_stream_state.json"
SHOWN = {"balance": ("equity",), "order": ("orderId", "symbol", "status"), "orderCancelled": ("orderId", "reason")}


def print_accounts(state):
    for account_id, view in state.accounts.items():
        account, balance = view["account"] or {}, view["balance"] or {}
        log.info(
            "account %s %s %s equity=%s positions=%d open_orders=%d",
            account_id, account.get("type", ""), account.get("state", ""), balance.get("equity", "-"), len(view["positions"]), len(view["openOrders"]),
        )
    log.info("snapshot received")


def print_event(account_id, member, payload):
    # on_trade prints each fill once, wherever it came from.
    if member == "trade":
        return
    shown = f"{len(payload)} open" if member == "positions" else " ".join(str(payload.get(key, "")) for key in SHOWN.get(member, ()))
    log.info("%s %s %s", member, account_id, shown)


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stdout)
    if not os.environ.get("HN_API_KEY"):
        raise SystemExit("Set HN_API_KEY to a read key from Settings → API Keys in the app.")
    try:
        reader = AccountStreamReader(
            os.environ.get("HN_BASE_URL") or DEFAULT_BASE_URL,
            os.environ["HN_API_KEY"],
            state_path=os.environ.get("HN_STATE_PATH") or DEFAULT_STATE_PATH,
            on_trade=lambda account_id, trade: log.info("fill %s %s %s @ %s", account_id, trade["symbol"], trade["quantity"], trade["price"]),
            on_ready=print_accounts,
            on_event=print_event,
        )
        reader.run()
    except KeyboardInterrupt:
        pass
    except (ConfigError, CheckpointError) as err:
        raise SystemExit(str(err))
    except StreamError as err:
        raise SystemExit(f"the stream refused this key or request: {err} {err.kind}")


if __name__ == "__main__":
    main()
