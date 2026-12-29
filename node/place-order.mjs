// Run it with a write key in HN_API_KEY: node place-order.mjs ACCOUNT_ID SYMBOL buy|sell QUANTITY PRICE [--post-only]

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { ApiError, Client, DEFAULT_BASE_URL } from 'hypernova-api';

const USAGE = `usage: node place-order.mjs ACCOUNT_ID SYMBOL buy|sell QUANTITY PRICE [--post-only] [--client-order-id ID [--send]]

  --post-only           refuse the order instead of letting it fill on arrival
  --client-order-id ID  the id a run without it printed: without --send, reads that order; with --send, places it, once however often it is sent
  --send                place the order under --client-order-id; without this nothing is sent`;

function parsed(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { 'post-only': { type: 'boolean' }, 'client-order-id': { type: 'string' }, send: { type: 'boolean' } },
    }));
  } catch (err) {
    return { refused: err.message };
  }
  if (positionals.length !== 5 || !['buy', 'sell'].includes(positionals[2])) return { refused: 'an order is ACCOUNT_ID SYMBOL buy|sell QUANTITY PRICE' };
  // An id given empty is refused, never replaced by a new one: that would place a second order.
  if (values['client-order-id']?.trim() === '') return { refused: '--client-order-id must not be empty' };
  // An id made at send time would differ on every run: the same line sent twice would place two orders.
  if (values.send && values['client-order-id'] === undefined) {
    return { refused: '--send needs --client-order-id: run the command without --send first, and it prints the id to send under' };
  }
  return { values, positionals };
}

function described(order, accountId) {
  return `${order.type} ${order.side} ${order.quantity} ${order.symbol}${order.price ? ` at ${order.price}` : ''}${order.postOnly ? ' post-only' : ''} on account ${accountId}`;
}

function printPositionHint(status) {
  if (['ORDER_STATUS_REJECTED', 'ORDER_STATUS_CANCELLED'].includes(status)) console.log('  a fill may already be booked: read the position with GetAccountSnapshot before you place anything');
}

async function readBack(client, accountId, clientOrderId) {
  let order;
  try {
    ({ order } = await client.getOrder(accountId, clientOrderId));
  } catch (err) {
    console.error(err.message);
    if (err instanceof ApiError && err.code === 'not_found') {
      console.error(`No order ${clientOrderId} is recorded. Well over ten seconds after the last send, that means nothing was placed. Before then the placement can still be in progress: read the order again later, or run the same command with --send, which answers the first order or places it.`);
    }
    return 1;
  }
  // Printed as the preview prints it, so an id that belongs to another order shows.
  console.log(described(order, accountId));
  console.log(`order ${order.orderId} ${order.status}`);
  if (order.rejectionReason && !order.rejectionReason.endsWith('_UNSPECIFIED')) console.log(`  rejected ${order.rejectionReason}`);
  if (order.averageFillPrice) console.log(`  filled at ${order.averageFillPrice} ${order.filledAt ?? ''}`.trimEnd());
  printPositionHint(order.status);
  return 0;
}

async function place(client, accountId, order) {
  let placed;
  try {
    placed = await client.placeOrder(accountId, order);
  } catch (err) {
    console.error(err.message);
    if (err instanceof ApiError && err.code === 'already_exists') {
      console.error('This id names an order on another account, so nothing was placed. Remove both --send and --client-order-id ID to preview a new id.');
      return 1;
    }
    // No failure settles whether the order exists, so each points at the read.
    console.error('Read the order before you send it again: the same command without --send.');
    return 1;
  }
  console.log(`order ${placed.orderId} ${placed.status}`);
  if ('acceptedQuantity' in placed) console.log(`  accepted ${placed.acceptedQuantity} of ${order.quantity}`);
  if ('filledQuantity' in placed) console.log(`  filled ${placed.filledQuantity} at ${placed.averageFillPrice} fee ${placed.fee} position ${placed.positionId}`);
  // A second send answers the first order as it is now, which can be cancelled.
  printPositionHint(placed.status);
  return 0;
}

async function main(argv) {
  const args = parsed(argv);
  if (args.refused) {
    console.error(`${USAGE}\n\nplace-order.mjs: ${args.refused}`);
    return 2;
  }
  const [accountId, symbol, buyOrSell, quantity, price] = args.positionals;
  const clientOrderId = args.values['client-order-id'];
  const order = { clientOrderId, symbol, type: 'ORDER_TYPE_LIMIT', side: `ORDER_SIDE_${buyOrSell.toUpperCase()}`, quantity, price, postOnly: args.values['post-only'] };
  if (clientOrderId === undefined) {
    console.log(described(order, accountId));
    console.log(`Not sent: add --client-order-id ${randomUUID()} --send to place this order.`);
    return 0;
  }
  const apiKey = process.env.HN_API_KEY;
  if (!apiKey) {
    console.error('Set HN_API_KEY to a key from Settings → API Keys in the app: a write key to place the order, a read key to read one back.');
    return 1;
  }
  let client;
  try {
    client = new Client({ apiKey, baseUrl: process.env.HN_BASE_URL || DEFAULT_BASE_URL });
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (!args.values.send) return readBack(client, accountId, clientOrderId);
  console.log(described(order, accountId));
  return place(client, accountId, order);
}

process.exitCode = await main(process.argv.slice(2));
