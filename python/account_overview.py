"""Run it with a read key in HN_API_KEY: python3 account_overview.py"""

import os
import sys

from hypernova_api import DEFAULT_BASE_URL, ApiError, Client, ConfigError

# An account in any other state may have no portfolio to read.
LIVE = {"ACCOUNT_STATE_ACTIVE", "ACCOUNT_STATE_SUSPENDED"}


def show(client, account):
    account_id = account["accountId"]
    print(account_id, account["type"], account["state"])
    if account["state"] not in LIVE:
        return
    snapshot = client.get_account_snapshot(account_id)
    balance = snapshot.get("balance")
    if balance:
        print(f"  equity {balance['equity']} available {balance['availableBalance']}")
    else:
        # Without a balance the snapshot can list no position while one is open.
        print("  balance unavailable: the positions below may be incomplete")
    for position in snapshot["positions"]:
        print(f"  position {position['symbol']} {position['side']} {position['size']} entry {position['entryPrice']} unrealized {position['unrealizedPnl']}")
    for order in client.list_open_orders(account_id)["orders"]:
        quantity = "full position" if order.get("closePosition") else order["quantity"]
        print(f"  open order {order['symbol']} {order['side']} {order['type']} {quantity} {order['orderId']}")
    for trade in client.list_trades(account_id, limit=5)["trades"]:
        print(f"  trade {trade['executedAt']} {trade['symbol']} {trade['side']} {trade['quantity']} at {trade['price']}")


def main():
    api_key = os.environ.get("HN_API_KEY")
    if not api_key:
        sys.exit("Set HN_API_KEY to a read key from Settings → API Keys in the app.")
    try:
        with Client(api_key, os.environ.get("HN_BASE_URL") or DEFAULT_BASE_URL) as client:
            accounts = client.list_accounts()["accounts"]
            if not accounts:
                print("This key reaches no accounts.")
            for account in accounts:
                try:
                    show(client, account)
                except ApiError as err:
                    if err.kind != "DEMO_VIA_API_KEY":
                        raise
                    print("  demo account unavailable with this key")
    except (ApiError, ConfigError) as err:
        sys.exit(str(err))


if __name__ == "__main__":
    main()
