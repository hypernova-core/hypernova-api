// Run it with a read key in HN_API_KEY: node account-overview.mjs

import { Client, DEFAULT_BASE_URL } from 'hypernova-api';

// An account in any other state may have no portfolio to read.
const LIVE = new Set(['ACCOUNT_STATE_ACTIVE', 'ACCOUNT_STATE_SUSPENDED']);

async function show(client, account) {
  const { accountId } = account;
  console.log(accountId, account.type, account.state);
  if (!LIVE.has(account.state)) return;
  const snapshot = await client.getAccountSnapshot(accountId);
  if (snapshot.balance) {
    console.log(`  equity ${snapshot.balance.equity} available ${snapshot.balance.availableBalance}`);
  } else {
    // Without a balance the snapshot can list no position while one is open.
    console.log('  balance unavailable: the positions below may be incomplete');
  }
  for (const position of snapshot.positions) {
    console.log(`  position ${position.symbol} ${position.side} ${position.size} entry ${position.entryPrice} unrealized ${position.unrealizedPnl}`);
  }
  for (const order of (await client.listOpenOrders(accountId)).orders) {
    console.log(`  open order ${order.symbol} ${order.side} ${order.type} ${order.closePosition ? 'full position' : order.quantity} ${order.orderId}`);
  }
  for (const trade of (await client.listTrades(accountId, { limit: 5 })).trades) {
    console.log(`  trade ${trade.executedAt} ${trade.symbol} ${trade.side} ${trade.quantity} at ${trade.price}`);
  }
}

const apiKey = process.env.HN_API_KEY;
if (!apiKey) {
  console.error('Set HN_API_KEY to a read key from Settings → API Keys in the app.');
  process.exit(1);
}
try {
  const client = new Client({ apiKey, baseUrl: process.env.HN_BASE_URL || DEFAULT_BASE_URL });
  const { accounts } = await client.listAccounts();
  if (accounts.length === 0) console.log('This key reaches no accounts.');
  for (const account of accounts) {
    try {
      await show(client, account);
    } catch (err) {
      if (err.kind !== 'DEMO_VIA_API_KEY') throw err;
      console.log('  demo account unavailable with this key');
    }
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
