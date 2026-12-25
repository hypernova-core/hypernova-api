// Run it with a read key in HN_API_KEY: node account-stream-reader.mjs

import { AccountStreamReader, DEFAULT_BASE_URL, StreamError } from 'hypernova-api';

const DEFAULT_STATE_PATH = 'account-stream-state.json';
const SHOWN = { balance: ['equity'], order: ['orderId', 'symbol', 'status'], orderCancelled: ['orderId', 'reason'] };

function printAccounts(state) {
  for (const [accountId, view] of state.accounts) {
    const { account, balance } = view;
    console.log(
      `account ${accountId} ${account?.type ?? ''} ${account?.state ?? ''} equity=${balance?.equity ?? '-'} positions=${view.positions.length} open_orders=${view.openOrders.size}`,
    );
  }
  console.log('snapshot received');
}

function printEvent(accountId, member, payload) {
  // onTrade prints each fill once, wherever it came from.
  if (member === 'trade') return;
  const shown = member === 'positions' ? `${payload.length} open` : (SHOWN[member] ?? []).map((key) => payload[key] ?? '').join(' ');
  console.log(`${member} ${accountId} ${shown}`);
}

if (!process.env.HN_API_KEY) {
  console.error('Set HN_API_KEY to a read key from Settings → API Keys in the app.');
  process.exit(1);
}
try {
  const reader = new AccountStreamReader({
    baseUrl: process.env.HN_BASE_URL || DEFAULT_BASE_URL,
    apiKey: process.env.HN_API_KEY,
    statePath: process.env.HN_STATE_PATH || DEFAULT_STATE_PATH,
    onTrade: (accountId, trade) => console.log(`fill ${accountId} ${trade.symbol} ${trade.quantity} @ ${trade.price}`),
    onReady: printAccounts,
    onEvent: printEvent,
    logger: console,
  });
  await reader.run();
} catch (err) {
  console.error(err instanceof StreamError ? `the stream refused this key or request: ${err.message} ${err.kind}` : err.message);
  process.exitCode = 1;
}
