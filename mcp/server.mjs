#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ApiError, Client } from 'hypernova-api';
import * as z from 'zod';

function fail(message) {
  process.stderr.write(`hypernova-mcp: ${message}\n`);
  process.exit(1);
}

function connect() {
  if (!process.env.HN_API_KEY) fail('HN_API_KEY is not set');
  try {
    // Empty counts as unset, so the client stays on production.
    return new Client({ apiKey: process.env.HN_API_KEY, baseUrl: process.env.HN_BASE_URL || undefined });
  } catch (err) {
    fail(err.message);
  }
}

const client = connect();
const writeTools = process.env.HN_WRITE_TOOLS === '1';

async function callApi(procedure, args) {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await client.call(procedure, args)) }] };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const error = {
      code: err.code,
      message: err.message,
      httpStatus: err.status || undefined,
      errorKind: err.kind || undefined,
      retryAfterSeconds: err.retryAfterMs ? err.retryAfterMs / 1000 : undefined,
      requestId: err.requestId || undefined,
      clientOrderId: err.clientOrderId || undefined,
    };
    return { content: [{ type: 'text', text: JSON.stringify(error) }], isError: true };
  }
}

const decimal = (what) => z.string().describe(`${what}, as a decimal string such as "0.25", never a number.`);
const timestamp = z.string().describe('RFC 3339 in UTC, such as 2026-10-15T06:30:00Z.');
const window = (field) =>
  z
    .strictObject({ from: timestamp.optional(), to: timestamp.optional() })
    .optional()
    .describe(`Bounds on ${field}: from is inclusive, to is exclusive, and either may be omitted.`);

const accountId = z.string().describe('The accountId of one of your accounts, from ListAccounts.');
const symbol = z
  .string()
  .describe('A market symbol exactly as ListMarkets lists it. Symbols are case-sensitive: kPEPE, not KPEPE.');
const symbolFilter = symbol.optional().describe(`${symbol.description} Omit for every symbol.`);
const limit = z.number().int().min(0).optional().describe('Page size: 50 when omitted, at most 200.');
const offset = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Rows to skip. A row that lands between pages shifts every offset by one, which a cursor does not.');
const cursor = z
  .string()
  .optional()
  .describe('The nextCursor of the page before; omit for the first page. Refused beside a non-zero offset.');
const paged = (field) => ({ accountId, symbol: symbolFilter, window: window(field), limit, offset, cursor });
const positionId = z.string().describe('The positionId of an open position, from GetAccountSnapshot.');
// A blank id leaves nothing to look up after a lost answer.
const clientOrderId = z
  .string()
  .regex(/\S/)
  .describe('A UUID in the 36-character hyphenated form, minted new for each order and reused only to retry that order. It becomes the orderId.');
const side = z.enum(['ORDER_SIDE_BUY', 'ORDER_SIDE_SELL']);

const NEEDS_WRITE_KEY = 'Needs a write-scope key.';
const RETRY_SAME_ID = 'If a call times out or fails without an answer, call GetOrder with the clientOrderId before sending it again, and retry only with the same clientOrderId.';

const TOOLS = [
  {
    name: 'ListAccounts',
    title: 'List accounts',
    description:
      'Lists your Hypernova trading accounts, newest first: type, state, starting balance and progress against the Assessment rules (daily loss, max drawdown, profit target). ACCOUNT_TYPE_EVALUATION is an Assessment account. Each accountId is what every other tool takes, and only an ACCOUNT_STATE_ACTIVE account can trade. A progressPct of "100" means the limit or target is reached. Read the room left to the daily loss limit from dailyLoss, not from dailyPnl. A figure that cannot be computed is omitted, never sent as zero.',
    input: {},
  },
  {
    name: 'ListMarkets',
    title: 'List markets',
    description:
      "Every market, ordered by symbol, with its tick size, lot size, maximum leverage, maximum position size in USD and fee rates. Reads no account. A price must be a multiple of tickSize and a quantity a multiple of lotSize. This API serves no prices: read them from Hyperliquid under the market's hyperliquidCoin.",
    input: {},
  },
  {
    name: 'GetAccountSnapshot',
    title: 'Get account snapshot',
    description:
      "One account's balance (equity, cash, available balance, margin, leverage) and its open positions with entry price, mark price and unrealized P&L, at the time of the call. An empty positions list beside a balance means a flat account. With no balance, the positions list proves nothing, even when it is empty: do not report the account as flat.",
    input: { accountId },
  },
  {
    name: 'ListOpenOrders',
    title: 'List open orders',
    description:
      "One account's open orders, newest first, optionally for one symbol, at most the newest 1,000. It leaves out the legs of a pair trade and TWAP slices not yet released, so an empty list does not prove nothing is outstanding.",
    input: { accountId, symbol: symbolFilter },
  },
  {
    name: 'GetOrder',
    title: 'Get order',
    description:
      "One order on the account by its orderId, in whatever state it is: open, filled, cancelled or rejected. An order you placed has the clientOrderId you sent as its orderId, so this says whether the order of a placement, modify or close that got no answer exists. not_found means the account has no order with that id that the API shows; right after a call that got no answer it can also mean the call is still in progress. After a failed call, an order that reads ORDER_STATUS_REJECTED or ORDER_STATUS_CANCELLED may still have a fill booked: read GetAccountSnapshot before placing anything.",
    input: { accountId, orderId: z.string().describe('The orderId, which for an order you placed is its clientOrderId.') },
  },
  {
    name: 'ListOrderHistory',
    title: 'List order history',
    description:
      "One account's finished orders, newest first: filled, cancelled and rejected, with a time window and paging. Every orderId on a trade is found here, and rejectionReason says why a rejected order was refused. Executed quantities are in ListTrades. While hasMore is true, pass nextCursor as cursor for the next page.",
    input: {
      ...paged('createdAt'),
      status: z
        .enum(['ORDER_STATUS_FILLED', 'ORDER_STATUS_CANCELLED', 'ORDER_STATUS_REJECTED'])
        .optional()
        .describe('Omit for all three.'),
    },
  },
  {
    name: 'ListTrades',
    title: 'List trades',
    description:
      "One account's trades, newest first, with a time window and paging. A trade is one fill of one order, with its price, fee, realized P&L and the positionId it belongs to. A fill that reverses a position is two trades on one orderId. While hasMore is true, pass nextCursor as cursor for the next page.",
    input: paged('executedAt'),
  },
  {
    name: 'ListFundingPayments',
    title: 'List funding payments',
    description:
      "One account's funding payments, newest first, with a time window and paging. A payment is one hourly funding settlement on one open position: positive when the position received funding, negative when it paid. Sum payment by positionId across all pages for a position's settled funding. While hasMore is true, pass nextCursor as cursor for the next page.",
    input: paged('fundingTime'),
  },
  {
    name: 'ListLeverage',
    title: 'List leverage',
    description:
      "One account's leverage on every market, ordered by symbol, or on one symbol: the value last set, or the market's maxLeverage when it was never set.",
    input: { accountId, symbol: symbolFilter },
  },
  {
    name: 'CancelOrder',
    title: 'Cancel order',
    description: `Cancels one open order. ${NEEDS_WRITE_KEY} Safe to retry: an order already cancelled answers success, and one that has filled answers failed_precondition with kind ORDER_ALREADY_FILLED.`,
    input: { accountId, orderId: z.string().describe('The orderId of an open order, from ListOpenOrders.') },
    write: { idempotentHint: true },
  },
  {
    name: 'CancelAllOrders',
    title: 'Cancel all orders',
    description: `Cancels every open order on the account, or only those in one symbol or on one side, and answers the cancelled order ids. ${NEEDS_WRITE_KEY} The legs of a pair trade and TWAP slices not yet released are left open. Sent again, it also cancels orders opened since the first call.`,
    // The API reads a blank symbol as every symbol.
    input: {
      accountId,
      symbol: symbol.regex(/\S/).optional().describe(symbolFilter.description),
      side: side.optional().describe('Omit for both sides.'),
    },
    write: {},
  },
  {
    name: 'PlaceOrder',
    title: 'Place order',
    description: `Places one order on a trading account. ${NEEDS_WRITE_KEY} It acts at once: a MARKET order, or a LIMIT that crosses the book, fills during the call. Mint a new UUID as clientOrderId for each order. ${RETRY_SAME_ID} If that retry is refused, the first attempt can still be recorded and fill: call GetOrder again well over ten seconds after the last send, because only then does not_found mean nothing was placed. LIMIT needs price, STOP_MARKET needs triggerPrice, and TAKE_PROFIT and STOP_LOSS need positionId and triggerPrice. To reduce or close a position, send reduceOnly true with its positionId, the side opposite the position and the quantity to close. A price must be a multiple of the market's tickSize and the quantity a multiple of its lotSize, both from ListMarkets. An order worth less than $10 is refused unless it is reduce-only, a TAKE_PROFIT, a STOP_LOSS or a MARKET order placed as a position's reduce-only exit.`,
    input: {
      accountId,
      clientOrderId,
      symbol,
      type: z.enum([
        'ORDER_TYPE_MARKET',
        'ORDER_TYPE_LIMIT',
        'ORDER_TYPE_STOP_MARKET',
        'ORDER_TYPE_TAKE_PROFIT',
        'ORDER_TYPE_STOP_LOSS',
      ]),
      side,
      quantity: decimal('The order size in units of the market'),
      price: decimal('The limit price').optional(),
      triggerPrice: decimal('The trigger price').optional(),
      reduceOnly: z.boolean().optional(),
      postOnly: z
        .boolean()
        .optional()
        .describe('LIMIT only: a price that would cross the book on arrival is refused instead of filling as taker.'),
      positionId: positionId.optional(),
      takeProfitPrice: decimal('A take-profit to attach to a MARKET or LIMIT order that opens a position').optional(),
      stopLossPrice: decimal('A stop-loss to attach to a MARKET or LIMIT order that opens a position').optional(),
      maxSlippageBps: decimal('MARKET only: how far the fill may move from the best bid or ask, in basis points').optional(),
    },
    write: { idempotentHint: true },
  },
  {
    name: 'ModifyOrder',
    title: 'Modify order',
    description: `Changes the price, quantity or trigger price of one open order by replacing it: the original is cancelled and a new order takes its place, with clientOrderId as its orderId. ${NEEDS_WRITE_KEY} Send at least one of price, quantity and triggerPrice; one left out keeps the order's value. A LIMIT that crosses the book when the modify runs fills during the call, even when only its quantity changes. Mint a new UUID as clientOrderId for each modify, different from orderId. ${RETRY_SAME_ID} Repeat every other field exactly too: the retry then answers the new order and changes nothing again, or performs the modify now when no new order is recorded. A refused first attempt changed nothing, except under kind MODIFY_REPLACE_FAILED: then the original is cancelled and no order rests in its place. The original can also be gone because it had already filled (kind ORDER_ALREADY_FILLED) or been cancelled. already_exists means the clientOrderId already names another order: nothing changed, so mint a new one. After no answer, deadline_exceeded, unavailable or internal, or any error on a retry, the modify may or may not have happened: read both the clientOrderId and the orderId with GetOrder before doing anything else. After MODIFY_REPLACE_FAILED, or when the new order reads ORDER_STATUS_REJECTED or ORDER_STATUS_CANCELLED, read GetAccountSnapshot before placing anything, because the new order's fill may already be booked.`,
    input: {
      accountId,
      orderId: z.string().describe('The orderId of the open order to change, from ListOpenOrders.'),
      clientOrderId,
      price: decimal('The new limit price, for a LIMIT order').optional(),
      quantity: decimal('The new order size in units of the market').optional(),
      triggerPrice: decimal('The new trigger price, for a STOP_MARKET, TAKE_PROFIT or STOP_LOSS order').optional(),
    },
    write: { idempotentHint: true },
  },
  {
    name: 'SetLeverage',
    title: 'Set leverage',
    description: `Sets the account's leverage for one symbol, from 1 up to the market's maxLeverage in ListMarkets. ${NEEDS_WRITE_KEY} It applies to an open position too, and a change that needs more margin than is free answers failed_precondition.`,
    input: { accountId, symbol, leverage: decimal('The leverage, with at most four decimal places') },
    write: { idempotentHint: true },
  },
  {
    name: 'ClosePosition',
    title: 'Close position',
    description: `Closes one open position at market, at whatever size it holds when the close executes. ${NEEDS_WRITE_KEY} Mint a new UUID as clientOrderId for each close. ${RETRY_SAME_ID} A closedQuantity below the position's size means the book could not take it all. failed_precondition with kind POSITION_ALREADY_CLOSED means this account holds no such position: it has closed, or it belongs to another account. Treat the close as done only if a GetAccountSnapshot read before the close listed that positionId under this accountId.`,
    // Required, though the API would mint one: an id the caller never saw cannot be looked up.
    input: {
      accountId,
      positionId,
      clientOrderId,
      maxSlippageBps: decimal('How far the fill may move from the best bid or ask, in basis points').optional(),
    },
    write: { idempotentHint: true },
  },
  {
    name: 'CloseAllPositions',
    title: 'Close all positions',
    description: `Closes every open position on the account at market, with no slippage cap. ${NEEDS_WRITE_KEY} It does not cancel open orders, so a resting order can open a position afterwards: call CancelAllOrders first. If it answers failed_precondition with no errorKind, it closed what it could: call it again, then check GetAccountSnapshot. With kind ACCOUNT_NOT_ACTIVE it closed nothing, because the account is not ACCOUNT_STATE_ACTIVE, and a repeat is refused too while it stays so. Sent again, it also closes positions opened since the first call.`,
    input: { accountId },
    write: {},
  },
];

serveStdio(() => {
  const server = new McpServer({ name: 'hypernova-public-api', version: '0.1.0' });
  for (const tool of TOOLS) {
    if (tool.write && !writeTools) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: z.strictObject(tool.input),
        annotations: tool.write ? { readOnlyHint: false, destructiveHint: true, ...tool.write } : { readOnlyHint: true },
      },
      async (args, ctx) => {
        // A sent write cannot be recalled; the yield lets stdio reach a cancellation buffered behind other requests.
        await new Promise((resolve) => setImmediate(resolve));
        ctx.mcpReq.signal.throwIfAborted();
        return callApi(tool.name, args);
      },
    );
  }
  return server;
});
