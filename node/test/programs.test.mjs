import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = ['a1', 'BTC', 'buy', '0.01', '65000'];
const ORDER_LINE = 'ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 on account a1\n';
const SEND = ['--client-order-id', 'id-1', '--send'];
const POSITION_HINT = '  a fill may already be booked: read the position with GetAccountSnapshot before you place anything\n';
// Each example with the arguments that make it call the API.
const PROGRAMS = { 'list-accounts.mjs': [], 'account-overview.mjs': [], 'account-stream-reader.mjs': [], 'place-order.mjs': [...ORDER, ...SEND] };

// No program run here may reach a real environment, whatever check breaks: nothing listens on this port.
const NOWHERE = 'http://127.0.0.1:9/api/v1';

for (const [program, args] of Object.entries(PROGRAMS)) {
  test(`${program} asks for the key when none is set`, () => {
    const env = { ...process.env, HN_BASE_URL: NOWHERE };
    delete env.HN_API_KEY;

    const result = spawnSync(process.execPath, [path.join(here, program), ...args], { env, encoding: 'utf8' });

    assert.deepEqual([result.status, result.stdout], [1, '']);
    assert.match(result.stderr, /^Set HN_API_KEY/);
  });
}

const frame = (message, flags = 0) => {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(5);
  head[0] = flags;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
};

// spawnSync would block the fake server this process runs, so a program that needs an answer is run this way.
function run(program, env, cwd, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, program), ...args], { env: { ...process.env, ...env }, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

for (const [program, args] of Object.entries(PROGRAMS)) {
  test(`${program} refuses a key with a line break inside, and never prints it`, async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

    const result = await run(program, { HN_API_KEY: 'secret\r\nvalue', HN_BASE_URL: NOWHERE }, cwd, args);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /The API key holds whitespace/);
    assert.doesNotMatch(result.stdout + result.stderr, /secret/);
  });
}

test('an empty HN_STATE_PATH falls back to the default file', async (t) => {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'Content-Type': 'application/connect+json' });
    res.write(frame({ ready: { resumeToken: 't1', tradesComplete: true } }));
    res.end(frame({ error: { code: 'unauthenticated', message: 'revoked' } }, 2));
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => server.close());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { HN_API_KEY: 'test-key', HN_BASE_URL: `http://127.0.0.1:${server.address().port}/api/v1`, HN_STATE_PATH: '' };

  const result = await run('account-stream-reader.mjs', env, cwd);

  assert.match(result.stderr, /unauthenticated/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'account-stream-state.json'), 'utf8')).resumeToken, 't1');
});

test('account-stream-reader.mjs prints the reader\'s own lines, the routine reconnect included', async (t) => {
  const streams = [frame({}, 2), frame({ error: { code: 'unauthenticated', message: 'revoked' } }, 2)];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'Content-Type': 'application/connect+json' }).end(streams.shift());
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => server.close());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const result = await run('account-stream-reader.mjs', { HN_API_KEY: 'test-key', HN_BASE_URL: `http://127.0.0.1:${server.address().port}/api/v1`, HN_STATE_PATH: '' }, cwd);

  assert.match(result.stdout, /^stream ended cleanly; reconnecting in \d+ms\n$/);
  assert.match(result.stderr, /unauthenticated/);
});

const OVERVIEW = {
  ListAccounts: {
    accounts: [
      { accountId: 'a1', type: 'ACCOUNT_TYPE_FUNDED', state: 'ACCOUNT_STATE_ACTIVE' },
      { accountId: 'a2', type: 'ACCOUNT_TYPE_EVALUATION', state: 'ACCOUNT_STATE_FAILED' },
      { accountId: 'a3', type: 'ACCOUNT_TYPE_DEMO', state: 'ACCOUNT_STATE_SUSPENDED' },
    ],
  },
  GetAccountSnapshot: {
    a1: {
      balance: { equity: '100500', availableBalance: '98000' },
      positions: [{ symbol: 'BTC', side: 'POSITION_SIDE_LONG', size: '0.25', entryPrice: '98000', unrealizedPnl: '500' }],
    },
    a3: { positions: [] },
  },
  ListOpenOrders: {
    a1: {
      orders: [
        { orderId: 'o1', symbol: 'BTC', side: 'ORDER_SIDE_SELL', type: 'ORDER_TYPE_LIMIT', quantity: '0.25' },
        { orderId: 'o2', symbol: 'BTC', side: 'ORDER_SIDE_SELL', type: 'ORDER_TYPE_STOP_LOSS', quantity: '1', closePosition: true },
      ],
    },
    a3: { orders: [] },
  },
  ListTrades: {
    a1: { trades: [{ executedAt: '2026-10-14T05:12:08Z', symbol: 'BTC', side: 'ORDER_SIDE_BUY', quantity: '0.25', price: '98000' }], hasMore: true },
    a3: { trades: [], hasMore: false },
  },
};
const OVERVIEW_PRINTED = `a1 ACCOUNT_TYPE_FUNDED ACCOUNT_STATE_ACTIVE
  equity 100500 available 98000
  position BTC POSITION_SIDE_LONG 0.25 entry 98000 unrealized 500
  open order BTC ORDER_SIDE_SELL ORDER_TYPE_LIMIT 0.25 o1
  open order BTC ORDER_SIDE_SELL ORDER_TYPE_STOP_LOSS full position o2
  trade 2026-10-14T05:12:08Z BTC ORDER_SIDE_BUY 0.25 at 98000
a2 ACCOUNT_TYPE_EVALUATION ACCOUNT_STATE_FAILED
a3 ACCOUNT_TYPE_DEMO ACCOUNT_STATE_SUSPENDED
  balance unavailable: the positions below may be incomplete
`;

async function serveOverview(t, refusedAccount, accounts = OVERVIEW.ListAccounts.accounts) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const procedure = req.url.split('/').pop();
    const request = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ procedure, request });
    if (request.accountId === 'restricted') {
      res.writeHead(403, { 'X-Hn-Error-Kind': 'DEMO_VIA_API_KEY' }).end('{}');
      return;
    }
    if (refusedAccount && request.accountId === refusedAccount) {
      res.writeHead(404, { 'X-Request-Id': 'req-7' }).end(JSON.stringify({ code: 'not_found', message: 'account not found' }));
      return;
    }
    res.end(JSON.stringify('accountId' in request ? OVERVIEW[procedure][request.accountId] : { accounts }));
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => server.close());
  return { calls, env: { HN_API_KEY: 'test-key', HN_BASE_URL: `http://127.0.0.1:${server.address().port}/api/v1` } };
}

test('account-overview.mjs prints each live account, and only lists one that is not', async (t) => {
  const api = await serveOverview(t);

  const result = await run('account-overview.mjs', api.env);

  assert.deepEqual([result.stderr, result.stdout, result.status], ['', OVERVIEW_PRINTED, 0]);
  assert.deepEqual(api.calls.find((call) => call.procedure === 'ListTrades').request, { accountId: 'a1', limit: 5 });
});

test('the overview distinguishes no accounts from a restricted demo before a funded account', async (t) => {
  const empty = await serveOverview(t, null, []);
  const none = await run('account-overview.mjs', empty.env);
  assert.deepEqual([none.status, none.stdout.trim()], [0, 'This key reaches no accounts.']);
  const demo = { accountId: 'restricted', type: 'ACCOUNT_TYPE_DEMO', state: 'ACCOUNT_STATE_ACTIVE' };
  const mixed = await serveOverview(t, null, [demo, OVERVIEW.ListAccounts.accounts[0]]);
  const result = await run('account-overview.mjs', mixed.env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /demo account unavailable with this key.*equity 100500/s);
});

test('account-overview.mjs ends a refused call on one line', async (t) => {
  const api = await serveOverview(t, 'a1');

  const result = await run('account-overview.mjs', api.env);

  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'not_found: GetAccountSnapshot: account not found (request id req-7)\n');
});

const THROTTLED = [429, { 'Retry-After': '3' }, { code: 'resource_exhausted', message: 'rate limit exceeded' }];
const RECORDED = { orderId: 'id-1', symbol: 'BTC', type: 'ORDER_TYPE_LIMIT', side: 'ORDER_SIDE_BUY', quantity: '0.01', price: '65000', postOnly: false, status: 'ORDER_STATUS_OPEN' };

// Answers every call with `answer`, a [status, headers, body] triple or a function of the request, and records the requests.
async function serveOrders(t, answer = [200, {}, { orderId: 'o1', status: 'ORDER_STATUS_OPEN' }]) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { procedure: req.url.split('/').pop(), ...JSON.parse(Buffer.concat(chunks).toString()) };
    requests.push(request);
    const [status, headers, body] = typeof answer === 'function' ? answer(request) : answer;
    res.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => server.close());
  return { requests, env: { HN_API_KEY: 'test-key', HN_BASE_URL: `http://127.0.0.1:${server.address().port}/api/v1` } };
}

test('place-order.mjs sends nothing on a first run, and prints the line that places the order', async (t) => {
  const api = await serveOrders(t);

  const plain = await run('place-order.mjs', api.env, undefined, ORDER);
  const postOnly = await run('place-order.mjs', api.env, undefined, [...ORDER, '--post-only']);

  const added = plain.stdout.slice(ORDER_LINE.length).match(/^Not sent: add (--client-order-id ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) --send) to place this order\.\n$/);
  assert.notEqual(added, null, plain.stdout);
  assert.deepEqual([plain.stderr, plain.stdout.slice(0, ORDER_LINE.length), plain.status], ['', ORDER_LINE, 0]);
  assert.equal(postOnly.stdout.startsWith('ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\nNot sent: add --client-order-id '), true, postOnly.stdout);
  assert.deepEqual(api.requests, []);

  await run('place-order.mjs', api.env, undefined, [...ORDER, ...added[1].split(' ')]);

  assert.deepEqual(api.requests.map((request) => request.clientOrderId), [added[2]], 'the line it printed places the order under the id it printed');
});

test('place-order.mjs --send places the order once, under the id given', async (t) => {
  const api = await serveOrders(t);

  const result = await run('place-order.mjs', api.env, undefined, ['a1', 'ETH', 'sell', '0.5', '3100', ...SEND]);

  assert.deepEqual(api.requests, [{ procedure: 'PlaceOrder', accountId: 'a1', clientOrderId: 'id-1', symbol: 'ETH', type: 'ORDER_TYPE_LIMIT', side: 'ORDER_SIDE_SELL', quantity: '0.5', price: '3100' }]);
  assert.deepEqual([result.stderr, result.stdout, result.status], ['', 'ORDER_TYPE_LIMIT ORDER_SIDE_SELL 0.5 ETH at 3100 on account a1\norder o1 ORDER_STATUS_OPEN\n', 0]);
});

test('place-order.mjs refuses --send without an id, with the reason, and sends nothing', async (t) => {
  const api = await serveOrders(t);

  const result = await run('place-order.mjs', api.env, undefined, [...ORDER, '--send']);

  assert.deepEqual([result.stdout, result.status, api.requests], ['', 2, []]);
  assert.match(result.stderr, /\nplace-order\.mjs: --send needs --client-order-id: run the command without --send first/);
});

test('place-order.mjs prints a fill and a smaller accepted size', async (t) => {
  const filled = { orderId: 'o1', status: 'ORDER_STATUS_FILLED', acceptedQuantity: '0.005', filledQuantity: '0.005', averageFillPrice: '64990', fee: '0.12', positionId: 'p1' };
  const api = await serveOrders(t, [200, {}, filled]);

  const result = await run('place-order.mjs', api.env, undefined, [...ORDER, '--post-only', ...SEND]);

  assert.equal(result.stdout, 'ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\norder o1 ORDER_STATUS_FILLED\n  accepted 0.005 of 0.01\n  filled 0.005 at 64990 fee 0.12 position p1\n');
  assert.deepEqual([api.requests[0].clientOrderId, api.requests[0].postOnly], ['id-1', true]);
});

test('place-order.mjs says to read the order after any failed placement, and does not retry', async (t) => {
  const cases = {
    "the server's deadline": [504, { 'X-Request-Id': 'req-7' }, { code: 'deadline_exceeded', message: 'deadline exceeded' }],
    'an answer that is no JSON': [200, {}, '<html>'],
    'a refusal': [400, {}, { code: 'invalid_argument', message: 'price is off the tick' }],
    'a throttle, which says nothing about an earlier attempt': THROTTLED,
    'a refusal for the key': [401, {}, { code: 'unauthenticated', message: 'user is unauthenticated' }],
  };
  for (const [name, answer] of Object.entries(cases)) {
    const api = await serveOrders(t, answer);

    const result = await run('place-order.mjs', api.env, undefined, [...ORDER, ...SEND]);

    assert.deepEqual(api.requests.map((request) => request.clientOrderId), ['id-1'], name);
    const [first, hint] = result.stderr.trimEnd().split('\n');
    assert.equal(result.status, 1, name);
    assert.equal(first.includes('(order id id-1: GetOrder says whether it was placed)'), true, name);
    assert.equal(hint, 'Read the order before you send it again: the same command without --send.', name);
  }
});

test('place-order.mjs says an id on another account placed nothing and to preview a new one', async (t) => {
  const api = await serveOrders(t, [409, {}, { code: 'already_exists', message: 'client order id is taken' }]);

  const result = await run('place-order.mjs', api.env, undefined, [...ORDER, ...SEND]);

  assert.deepEqual(api.requests.map((request) => request.clientOrderId), ['id-1']);
  const [first, hint] = result.stderr.trimEnd().split('\n');
  assert.equal(result.status, 1);
  assert.equal(first.startsWith('already_exists: PlaceOrder: client order id is taken'), true, first);
  assert.equal(hint, 'This id names an order on another account, so nothing was placed. Remove both --send and --client-order-id ID to preview a new id.');
});

test('place-order.mjs with an id and no --send reads that order as the preview shows one, and sends nothing', async (t) => {
  const cases = {
    open: [{}, `${ORDER_LINE}order id-1 ORDER_STATUS_OPEN\n`],
    'no reason recorded': [{ rejectionReason: 'ORDER_REJECTION_REASON_UNSPECIFIED' }, `${ORDER_LINE}order id-1 ORDER_STATUS_OPEN\n`],
    rejected: [
      { postOnly: true, status: 'ORDER_STATUS_REJECTED', rejectionReason: 'ORDER_REJECTION_REASON_INSUFFICIENT_MARGIN' },
      'ORDER_TYPE_LIMIT ORDER_SIDE_BUY 0.01 BTC at 65000 post-only on account a1\norder id-1 ORDER_STATUS_REJECTED\n  rejected ORDER_REJECTION_REASON_INSUFFICIENT_MARGIN\n' + POSITION_HINT,
    ],
    cancelled: [{ status: 'ORDER_STATUS_CANCELLED' }, `${ORDER_LINE}order id-1 ORDER_STATUS_CANCELLED\n${POSITION_HINT}`],
    filled: [{ status: 'ORDER_STATUS_FILLED', averageFillPrice: '64990', filledAt: '2026-10-14T05:12:08Z' }, `${ORDER_LINE}order id-1 ORDER_STATUS_FILLED\n  filled at 64990 2026-10-14T05:12:08Z\n`],
    "another order's id": [{ side: 'ORDER_SIDE_SELL', type: 'ORDER_TYPE_MARKET', price: null }, 'ORDER_TYPE_MARKET ORDER_SIDE_SELL 0.01 BTC on account a1\norder id-1 ORDER_STATUS_OPEN\n'],
  };
  for (const [name, [recorded, shown]] of Object.entries(cases)) {
    const api = await serveOrders(t, [200, {}, { order: { ...RECORDED, ...recorded } }]);

    const result = await run('place-order.mjs', api.env, undefined, [...ORDER, ...SEND.slice(0, 2)]);

    assert.deepEqual([result.stderr, result.stdout, result.status], ['', shown, 0], name);
    assert.deepEqual(api.requests, [{ procedure: 'GetOrder', accountId: 'a1', orderId: 'id-1' }], name);
  }
});

test('place-order.mjs says to read the position when a second send answers a cancelled order', async (t) => {
  const api = await serveOrders(t, [200, {}, { orderId: 'id-1', status: 'ORDER_STATUS_CANCELLED' }]);

  const result = await run('place-order.mjs', api.env, undefined, [...ORDER, ...SEND]);

  assert.deepEqual([result.stderr, result.stdout, result.status], ['', `${ORDER_LINE}order id-1 ORDER_STATUS_CANCELLED\n${POSITION_HINT}`, 0]);
});

test('place-order.mjs says an order that is not recorded may still be on its way', async (t) => {
  const missing = await serveOrders(t, [404, {}, { code: 'not_found', message: 'order not found' }]);
  const throttled = await serveOrders(t, THROTTLED);

  const result = await run('place-order.mjs', missing.env, undefined, [...ORDER, ...SEND.slice(0, 2)]);
  const other = await run('place-order.mjs', throttled.env, undefined, [...ORDER, ...SEND.slice(0, 2)]);

  assert.deepEqual([result.stdout, result.status], ['', 1]);
  assert.equal(
    result.stderr,
    'not_found: GetOrder: order not found\n' +
      'No order id-1 is recorded. Well over ten seconds after the last send, that means nothing was placed. ' +
      'Before then the placement can still be in progress: read the order again later, or run the same command with --send, ' +
      'which answers the first order or places it.\n',
  );
  assert.deepEqual([other.stderr, other.status], ['resource_exhausted: GetOrder: rate limit exceeded\n', 1]);
});

test('place-order.mjs refuses a base URL that is not https on one line, and sends nothing', async () => {
  const result = await run('place-order.mjs', { HN_API_KEY: 'test-key', HN_BASE_URL: 'http://example.test/api/v1' }, undefined, [...ORDER, ...SEND]);

  assert.deepEqual([result.stderr, result.stdout, result.status], ['The base URL must start with https://, so the key is never sent in the clear\n', '', 1]);
});

test('place-order.mjs shows its usage and sends nothing for an order that is not whole, an empty id or a shortened flag', async (t) => {
  const api = await serveOrders(t);
  const cases = [[], ORDER.slice(0, 4), ['a1', 'BTC', 'hold', '0.01', '65000', ...SEND], [...ORDER, ...SEND.slice(0, 2), '--sned'], [...ORDER, ...SEND.slice(0, 2), '--s'], [...ORDER, '--client-order-id', '', '--send'], [...ORDER, '--client-order-id=  ', '--send']];
  for (const args of cases) {
    const result = await run('place-order.mjs', api.env, undefined, args);

    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /^usage: node place-order\.mjs/, args.join(' '));
  }
  assert.deepEqual(api.requests, []);
});
