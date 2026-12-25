// Run it with a read key in HN_API_KEY: node list-accounts.mjs

import { Client, DEFAULT_BASE_URL } from 'hypernova-api';

const apiKey = process.env.HN_API_KEY;
if (!apiKey) {
  console.error('Set HN_API_KEY to a read key from Settings → API Keys in the app.');
  process.exit(1);
}
try {
  const client = new Client({ apiKey, baseUrl: process.env.HN_BASE_URL || DEFAULT_BASE_URL });
  const { accounts } = await client.listAccounts();
  for (const account of accounts) console.log(account.accountId, account.type, account.state, account.startingBalance ?? '');
  if (accounts.length === 0) console.log('This key reaches no accounts.');
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
