# Hypernova MCP server

A local [MCP](https://modelcontextprotocol.io) server for the [Hypernova Public API](https://hypernova.xyz/docs/api/overview). It runs on your own machine and lets Claude, or any other MCP client, read your accounts, positions, orders, trades and funding by calling the API with your own key. Each call goes through the Node.js client in [`../node`](../node), so it checks the base URL and the key, and reports a failed call, the same way.

## Set up

Node.js 24 or later. Unlike the packages, the server has dependencies: the MCP SDK and `zod`.

```bash
cd mcp
```

```bash
npm ci
```

Create a key in the app under **Settings → API Keys**. A **read** key is enough for everything the server offers by default, and is the one to use unless you want the assistant to trade.

| Variable | Meaning |
| --- | --- |
| `HN_API_KEY` | Your key. It is read from the environment only and never logged. |
| `HN_BASE_URL` | Optional. Another environment's base URL, ending in `/api/v1`. Production, `https://hypernova.xyz/api/v1`, when unset. |
| `HN_WRITE_TOOLS` | Optional. Set to `1` to add the trading tools. They need a write key. |

## Add it to Claude Code

Put the key in the environment first, as the main [README](../README.md#set-your-key) shows, so it never lands in your shell history:

```bash
read -rs HN_API_KEY
```

```bash
export HN_API_KEY
```

Then, from the `mcp` folder:

```bash
claude mcp add hypernova -s user -e HN_API_KEY="$HN_API_KEY" -- node "$PWD/server.mjs"
```

`/mcp` inside Claude Code shows whether it connected. Claude asks for your approval the first time it uses each tool.

## Add it to Claude Desktop

Add the server to `claude_desktop_config.json` (`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows), with the absolute path to `server.mjs`, then quit Claude Desktop completely and start it again.

```json
{
  "mcpServers": {
    "hypernova": {
      "command": "node",
      "args": ["/absolute/path/to/hypernova-api/mcp/server.mjs"],
      "env": { "HN_API_KEY": "…" }
    }
  }
}
```

Either way the key is stored in plain text in that client's settings on your machine. Revoke it in **Settings → API Keys** when you remove the server.

## Tools

Each tool is one procedure of the API, with the same name, the same request fields and the same answer.

- Always on: `ListAccounts`, `ListMarkets`, `GetAccountSnapshot`, `ListOpenOrders`, `GetOrder`, `ListOrderHistory`, `ListTrades`, `ListFundingPayments`, `ListLeverage`.
- With `HN_WRITE_TOOLS=1`: `CancelOrder`, `CancelAllOrders`, `PlaceOrder`, `ModifyOrder`, `SetLeverage`, `ClosePosition`, `CloseAllPositions`. These act on your account the moment the assistant calls them. With a read key each answers `permission_denied`.

`ClosePosition` takes a `clientOrderId` here although the API would make one up: an id the assistant never saw is one it cannot retry with or look up with `GetOrder`.

`StreamAccountEvents` is not offered: a long-lived stream does not fit a tool call, and `GetAccountSnapshot` reads the same state on demand.

A refused call comes back as a tool error holding the client's error: its `code` and `message`, the HTTP status, the `X-Hn-Error-Kind`, `Retry-After` and `X-Request-Id` the API sent, and the `clientOrderId` of a failed placement, modify or close. The server never retries on its own, and one tool call is one API call, so tool calls count against your rate limit as any other call does.

## Run the tests

```bash
npm test
```

The suite runs the server over stdio against a local fake of the API. Nothing reaches the network and no key is needed. It also checks that there is one tool for each procedure in [`../contract/openapi.json`](../contract/openapi.json), taking every request field.
