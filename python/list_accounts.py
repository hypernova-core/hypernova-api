"""Run it with a read key in HN_API_KEY: python3 list_accounts.py"""

import os
import sys

from hypernova_api import DEFAULT_BASE_URL, ApiError, Client, ConfigError


def main():
    api_key = os.environ.get("HN_API_KEY")
    if not api_key:
        sys.exit("Set HN_API_KEY to a read key from Settings → API Keys in the app.")
    try:
        with Client(api_key, os.environ.get("HN_BASE_URL") or DEFAULT_BASE_URL) as client:
            accounts = client.list_accounts()["accounts"]
    except (ApiError, ConfigError) as err:
        sys.exit(str(err))
    for account in accounts:
        print(account["accountId"], account["type"], account["state"], account.get("startingBalance", ""))
    if not accounts:
        print("This key reaches no accounts.")


if __name__ == "__main__":
    main()
