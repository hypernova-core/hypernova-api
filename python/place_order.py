"""Run it with a write key in HN_API_KEY: python3 place_order.py ACCOUNT_ID SYMBOL buy|sell QUANTITY PRICE [--post-only]"""

import argparse
import os
import sys
import uuid

from hypernova_api import DEFAULT_BASE_URL, ApiError, Client, ConfigError


def order_id(value):
    if not value.strip():
        raise argparse.ArgumentTypeError("the id must not be empty")
    return value


def options():
    # Without abbreviations, so nothing shorter than --send can place an order.
    parser = argparse.ArgumentParser(description="Places one LIMIT order, and only when you add --client-order-id and --send.", allow_abbrev=False)
    parser.add_argument("account_id")
    parser.add_argument("symbol", help="as ListMarkets lists it, such as BTC")
    parser.add_argument("side", choices=["buy", "sell"])
    parser.add_argument("quantity", help="a decimal, such as 0.01")
    parser.add_argument("price", help="a decimal, such as 65000")
    parser.add_argument("--post-only", action="store_true", help="refuse the order instead of letting it fill on arrival")
    parser.add_argument("--client-order-id", type=order_id, help="the id a run without it printed: without --send, reads that order; with --send, places it, once however often it is sent")
    parser.add_argument("--send", action="store_true", help="place the order under --client-order-id; without this nothing is sent")
    return parser


def described(order, account_id):
    price = f" at {order['price']}" if order.get("price") else ""
    return f"{order['type']} {order['side']} {order['quantity']} {order['symbol']}{price}{' post-only' if order.get('postOnly') else ''} on account {account_id}"


def print_position_hint(status):
    if status in ("ORDER_STATUS_REJECTED", "ORDER_STATUS_CANCELLED"):
        print("  a fill may already be booked: read the position with GetAccountSnapshot before you place anything")


def read_back(client, account_id, client_order_id):
    try:
        order = client.get_order(account_id, client_order_id)["order"]
    except ApiError as err:
        if err.code != "not_found":
            raise
        sys.exit(
            f"{err}\nNo order {client_order_id} is recorded. Well over ten seconds after the last send, that means nothing was placed. "
            "Before then the placement can still be in progress: read the order again later, or run the same command with --send, "
            "which answers the first order or places it."
        )
    # Printed as the preview prints it, so an id that belongs to another order shows.
    print(described(order, account_id))
    print(f"order {order['orderId']} {order['status']}")
    reason = order.get("rejectionReason") or ""
    if reason and not reason.endswith("_UNSPECIFIED"):
        print(f"  rejected {reason}")
    if order.get("averageFillPrice"):
        print(f"  filled at {order['averageFillPrice']} {order.get('filledAt', '')}".rstrip())
    print_position_hint(order["status"])


def place(client, account_id, order):
    try:
        placed = client.place_order(
            account_id,
            client_order_id=order["clientOrderId"],
            symbol=order["symbol"],
            type=order["type"],
            side=order["side"],
            quantity=order["quantity"],
            price=order["price"],
            post_only=order["postOnly"],
        )
    except ApiError as err:
        if err.code == "already_exists":
            sys.exit(f"{err}\nThis id names an order on another account, so nothing was placed. Remove both --send and --client-order-id ID to preview a new id.")
        # No failure settles whether the order exists, so each points at the read.
        sys.exit(f"{err}\nRead the order before you send it again: the same command without --send.")
    print(f"order {placed['orderId']} {placed['status']}")
    if "acceptedQuantity" in placed:
        print(f"  accepted {placed['acceptedQuantity']} of {order['quantity']}")
    if "filledQuantity" in placed:
        print(f"  filled {placed['filledQuantity']} at {placed['averageFillPrice']} fee {placed['fee']} position {placed['positionId']}")
    # A second send answers the first order as it is now, which can be cancelled.
    print_position_hint(placed["status"])


def main(argv=None):
    parser = options()
    args = parser.parse_args(argv)
    order = {
        "clientOrderId": args.client_order_id,
        "symbol": args.symbol,
        "type": "ORDER_TYPE_LIMIT",
        "side": f"ORDER_SIDE_{args.side.upper()}",
        "quantity": args.quantity,
        "price": args.price,
        "postOnly": args.post_only or None,
    }
    if args.client_order_id is None:
        if args.send:
            # An id made at send time would differ on every run: the same line sent twice would place two orders.
            parser.error("--send needs --client-order-id: run the command without --send first, and it prints the id to send under")
        print(described(order, args.account_id))
        print(f"Not sent: add --client-order-id {uuid.uuid4()} --send to place this order.")
        return
    api_key = os.environ.get("HN_API_KEY")
    if not api_key:
        sys.exit("Set HN_API_KEY to a key from Settings → API Keys in the app: a write key to place the order, a read key to read one back.")
    try:
        with Client(api_key, os.environ.get("HN_BASE_URL") or DEFAULT_BASE_URL) as client:
            if not args.send:
                read_back(client, args.account_id, args.client_order_id)
                return
            print(described(order, args.account_id))
            place(client, args.account_id, order)
    except (ApiError, ConfigError) as err:
        sys.exit(str(err))


if __name__ == "__main__":
    main()
