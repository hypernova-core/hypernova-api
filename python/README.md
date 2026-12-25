# hypernova-api

The official Python client for the [Hypernova Public API](https://hypernova.xyz/docs/api/overview). 

It uses only the Python standard library and needs Python 3.15 or later.

## Install

The [guide](https://github.com/hypernova-core/hypernova-api#use-the-package-in-your-own-code) says how to install it.

## Get a key

In the Hypernova app, open **Settings → API Keys**, create a key and choose **read**. A read key is enough for every read and the live stream. Placing, changing or cancelling an order, closing a position and setting leverage need a **write** key. Put the key in the environment without it reaching your shell history:

```bash
read -rs HN_API_KEY
```

```bash
export HN_API_KEY
```

## List your accounts

```python
import os

from hypernova_api import ApiError, Client

try:
    with Client(os.environ["HN_API_KEY"]) as client:
        for account in client.list_accounts()["accounts"]:
            print(account["accountId"], account["type"], account["state"])
except ApiError as err:
    # The message names the call and the server's code, and ends with the request id support asks for.
    print(err)
```

`Client` makes every call but the stream, `AccountStreamReader` follows your accounts live, and `ApiError` is what a failed call raises. The client calls production unless you pass another base URL, ending in `/api/v1`: `Client(api_key, base_url)`.

## Learn more

- [Examples and full guide](https://github.com/hypernova-core/hypernova-api#readme): every method, the live stream reader, placing orders safely, and handling errors.
- [API reference](https://hypernova.xyz/docs/api/overview)
- [Requests, errors and rate limits](https://hypernova.xyz/docs/api/conventions)

Read the guide's section on placing orders before you place one. The client never retries a write, and every placement needs a `client_order_id` that you make and keep.

## Keep your key safe

Use a read key unless you change something: orders, positions or leverage. Keep the key in the environment, never in code, a commit or a chat, and revoke it in **Settings → API Keys** when you stop using it.

## Help

Ask in the [Hypernova Discord](https://discord.gg/PBvZbvRTrN). For a failed call, include its request id and never the key.
