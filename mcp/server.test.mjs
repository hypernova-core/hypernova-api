import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client, ProtocolErrorCode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));
const OPENAPI = new URL('../contract/openapi.json', import.meta.url);
const KEY = 'hn_test_fake_key_for_these_tests';
const ACCOUNT = '018f3c6a-7b2e-7c3d-9e4f-0a1b2c3d4e5f';
const ORDER_ID = '018f3c6a-7b2e-7c3d-9e4f-0a1b2c3d4e61';
const READ_TOOLS = [
  'ListAccounts',
  'ListMarkets',
  'GetAccountSnapshot',
  'ListOpenOrders',
  'GetOrder',
  'ListOrderHistory',
  'ListTrades',
  'ListFundingPayments',
  'ListLeverage',
];
const WRITE_TOOLS = ['CancelOrder', 'CancelAllOrders', 'PlaceOrder', 'ModifyOrder', 'SetLeverage', 'ClosePosition', 'CloseAllPositions'];

let fake;
let baseUrl;
let calls;
let answer;

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      calls.push({ method: req.method, path: req.url, headers: req.headers, body: raw });
      const { status = 200, headers = {}, body = '{}' } = answer;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(body);
    });
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  baseUrl = `http://127.0.0.1:${fake.address().port}/api/v1`;
});

after(() => fake.close());

beforeEach(() => {
  calls = [];
  answer = {};
});

async function connect(t, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { HN_BASE_URL: baseUrl, HN_API_KEY: KEY, ...env },
    stderr: 'pipe',
  });
  const output = { stderr: '' };
  transport.stderr.on('data', (chunk) => (output.stderr += chunk));
  const client = new Client({ name: 'server-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  return { client, output };
}

const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const errorOf = (result) => JSON.parse(result.content[0].text);

function start(env) {
  return spawnSync(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env }, input: '', encoding: 'utf8' });
}

function contractFields() {
  const spec = JSON.parse(fs.readFileSync(OPENAPI, 'utf8'));
  const fields = {};
  for (const [path, item] of Object.entries(spec.paths)) {
    const schema = item.post.requestBody.content['application/json'].schema.$ref.split('/').pop();
    fields[path.replace('/api/v1/', '')] = Object.keys(spec.components.schemas[schema].properties ?? {}).sort();
  }
  return fields;
}

test('with write tools on there is one tool per procedure, taking the fields the contract defines', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const { tools } = await client.listTools();
  const offered = Object.fromEntries(tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()]));
  assert.deepEqual(offered, contractFields());
});

test('lists the nine read tools, each marked read-only', async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    READ_TOOLS,
  );
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(tool.description.length > 0, tool.name);
  }
});

test('adds the seven write tools only when HN_WRITE_TOOLS is 1', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...READ_TOOLS, ...WRITE_TOOLS],
  );
  for (const tool of tools.filter((candidate) => WRITE_TOOLS.includes(candidate.name))) {
    assert.equal(tool.annotations.readOnlyHint, false, tool.name);
    assert.equal(tool.annotations.destructiveHint, true, tool.name);
  }
});

test('HN_WRITE_TOOLS set to 0 leaves the write tools off', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '0' });
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    READ_TOOLS,
  );
});

test('user-visible copy says Assessment, never Evaluation', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const { tools } = await client.listTools();
  const copy = JSON.stringify(tools).replaceAll('ACCOUNT_TYPE_EVALUATION', '');
  assert.doesNotMatch(copy, /evaluation|\beval\b/i);
});

test('a call is one JSON POST to the procedure with the bearer key, and the answer comes back unchanged', async (t) => {
  const body = '{"balance":{"equity":"100500.10","cashBalance":"100000"},"positions":[]}';
  answer = { body };
  const { client } = await connect(t);
  const result = await call(client, 'GetAccountSnapshot', { accountId: ACCOUNT });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v1/GetAccountSnapshot');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(calls[0].body), { accountId: ACCOUNT });
  assert.ok(!result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), JSON.parse(body));
});

test('a request with no fields sends an empty object', async (t) => {
  const { client } = await connect(t);
  await call(client, 'ListAccounts');
  assert.equal(calls[0].body, '{}');
});

test('filters, the window and paging pass through as the API takes them', async (t) => {
  const { client } = await connect(t);
  const args = {
    accountId: ACCOUNT,
    symbol: 'kPEPE',
    status: 'ORDER_STATUS_FILLED',
    window: { from: '2026-10-01T00:00:00Z', to: '2026-10-15T00:00:00Z' },
    limit: 100,
    offset: 200,
  };
  await call(client, 'ListOrderHistory', args);
  assert.equal(calls[0].path, '/api/v1/ListOrderHistory');
  assert.deepEqual(JSON.parse(calls[0].body), args);

  const next = { accountId: ACCOUNT, limit: 100, cursor: 'opaque-cursor' };
  await call(client, 'ListTrades', next);
  assert.deepEqual(JSON.parse(calls[1].body), next);
});

test('GetOrder reads one order by its id', async (t) => {
  const { client } = await connect(t);
  await call(client, 'GetOrder', { accountId: ACCOUNT, orderId: ORDER_ID });
  assert.equal(calls[0].path, '/api/v1/GetOrder');
  assert.deepEqual(JSON.parse(calls[0].body), { accountId: ACCOUNT, orderId: ORDER_ID });
});

test('a trailing slash on the base URL is dropped', async (t) => {
  const { client } = await connect(t, { HN_BASE_URL: `${baseUrl}/` });
  await call(client, 'ListMarkets');
  assert.equal(calls[0].path, '/api/v1/ListMarkets');
});

test('an unknown field, a missing accountId and an open status never reach the API', async (t) => {
  const { client } = await connect(t);
  const refused = [
    ['GetAccountSnapshot', { accountId: ACCOUNT, acountId: ACCOUNT }],
    ['ListTrades', {}],
    ['ListOrderHistory', { accountId: ACCOUNT, status: 'ORDER_STATUS_OPEN' }],
    ['ListTrades', { accountId: ACCOUNT, limit: -1 }],
  ];
  for (const [name, args] of refused) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0);
});

test('an API error is a tool error with its code, kind and request id', async (t) => {
  answer = {
    status: 403,
    headers: { 'X-Hn-Error-Kind': 'DEMO_VIA_API_KEY', 'X-Request-Id': 'req-123' },
    body: '{"code":"permission_denied","message":"permission denied"}',
  };
  const { client } = await connect(t);
  const result = await call(client, 'GetAccountSnapshot', { accountId: ACCOUNT });
  assert.equal(result.isError, true);
  assert.deepEqual(errorOf(result), {
    code: 'permission_denied',
    message: 'permission_denied: GetAccountSnapshot: permission denied (request id req-123)',
    httpStatus: 403,
    errorKind: 'DEMO_VIA_API_KEY',
    requestId: 'req-123',
  });
});

test('a failed placement names the clientOrderId to look the order up by', async (t) => {
  answer = { status: 503, body: '{"code":"unavailable","message":"try again"}' };
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const order = { accountId: ACCOUNT, clientOrderId: ORDER_ID, symbol: 'BTC', type: 'ORDER_TYPE_MARKET', side: 'ORDER_SIDE_BUY', quantity: '0.001' };
  const error = errorOf(await call(client, 'PlaceOrder', order));
  assert.equal(error.clientOrderId, ORDER_ID);
  assert.match(error.message, /GetOrder/);
});

test('a rate-limit refusal passes on its Retry-After', async (t) => {
  answer = {
    status: 429,
    headers: { 'Retry-After': '7' },
    body: '{"code":"resource_exhausted","message":"rate limit exceeded"}',
  };
  const { client } = await connect(t);
  const error = errorOf(await call(client, 'ListTrades', { accountId: ACCOUNT }));
  assert.equal(error.code, 'resource_exhausted');
  assert.equal(error.retryAfterSeconds, 7);
});

test('an edge refusal without the envelope reports its status, and a wrong base URL says to check it', async (t) => {
  const { client } = await connect(t);
  const edge = [
    [{ status: 403, headers: { 'Content-Type': 'text/html' }, body: '<html>blocked</html>' }, /ends in \/api\/v1/],
    [{ status: 404, body: '{"message":"Not Found"}' }, /ends in \/api\/v1/],
    [{ status: 502, headers: { 'Content-Type': 'text/html' }, body: '<html>bad gateway</html>' }, /ListAccounts/],
  ];
  for (const [response, cause] of edge) {
    answer = response;
    const result = await call(client, 'ListAccounts');
    assert.equal(result.isError, true);
    const error = errorOf(result);
    assert.equal(error.httpStatus, response.status);
    assert.equal(error.code, `http_${response.status}`);
    assert.match(error.message, cause);
  }
});

test('an unreachable API is a tool error, and the server keeps serving', async (t) => {
  const { client } = await connect(t, { HN_BASE_URL: 'http://127.0.0.1:1/api/v1' });
  const result = await call(client, 'ListAccounts');
  assert.equal(result.isError, true);
  assert.equal(errorOf(result).code, 'transport');
  assert.match(errorOf(result).message, /could not reach/);
  assert.equal((await client.listTools()).tools.length, READ_TOOLS.length);
});

test('the key appears in no tool result and nothing is written to stderr', async (t) => {
  const { client, output } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const results = [JSON.stringify(await client.listTools())];
  results.push(JSON.stringify(await call(client, 'ListAccounts')));
  answer = { status: 401, body: '{"code":"unauthenticated","message":"unauthenticated"}' };
  results.push(JSON.stringify(await call(client, 'ListAccounts')));
  results.push(JSON.stringify(await call(client, 'ListTrades', { nope: true })));
  for (const text of results) assert.ok(!text.includes(KEY));
  assert.equal(output.stderr, '');
});

test('a write tool sends its request as given', async (t) => {
  answer = { body: '{"orderId":"018f3c6a-7b2e-7c3d-9e4f-0a1b2c3d4e61","status":"ORDER_STATUS_OPEN"}' };
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const order = {
    accountId: ACCOUNT,
    clientOrderId: '018f3c6a-7b2e-7c3d-9e4f-0a1b2c3d4e61',
    symbol: 'BTC',
    type: 'ORDER_TYPE_LIMIT',
    side: 'ORDER_SIDE_BUY',
    quantity: '0.5',
    price: '65000',
  };
  const result = await call(client, 'PlaceOrder', order);
  assert.ok(!result.isError);
  assert.equal(calls[0].path, '/api/v1/PlaceOrder');
  assert.deepEqual(JSON.parse(calls[0].body), order);
});

test('a missing or blank clientOrderId, or a cancel filter that would widen the cancel, never reaches the API', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const order = { accountId: ACCOUNT, symbol: 'BTC', type: 'ORDER_TYPE_MARKET', side: 'ORDER_SIDE_BUY', quantity: '0.001' };
  const refused = [
    ['ClosePosition', { accountId: ACCOUNT, positionId: ORDER_ID }],
    ['ClosePosition', { accountId: ACCOUNT, positionId: ORDER_ID, clientOrderId: ' ' }],
    ['PlaceOrder', order],
    ['PlaceOrder', { ...order, clientOrderId: '' }],
    ['ModifyOrder', { accountId: ACCOUNT, orderId: ORDER_ID, price: '64500' }],
    ['ModifyOrder', { accountId: ACCOUNT, orderId: ORDER_ID, price: '64500', clientOrderId: ' ' }],
    ['CancelAllOrders', { accountId: ACCOUNT, symbol: '', side: 'ORDER_SIDE_SELL' }],
    ['CancelAllOrders', { accountId: ACCOUNT, symbol: 'BTC', side: 'ORDER_SIDE_UNSPECIFIED' }],
  ];
  for (const [name, args] of refused) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0);
});

test('a cancel with no symbol still cancels on every symbol', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const result = await call(client, 'CancelAllOrders', { accountId: ACCOUNT, side: 'ORDER_SIDE_SELL' });
  assert.ok(!result.isError);
  assert.equal(calls[0].path, '/api/v1/CancelAllOrders');
  assert.deepEqual(JSON.parse(calls[0].body), { accountId: ACCOUNT, side: 'ORDER_SIDE_SELL' });
});

test('a write tool is not callable unless write tools are on', async (t) => {
  const { client } = await connect(t);
  await assert.rejects(call(client, 'CloseAllPositions', { accountId: ACCOUNT }), {
    code: ProtocolErrorCode.InvalidParams,
    message: /CloseAllPositions not found/,
  });
  assert.equal(calls.length, 0);
});

test('a decimal sent as a number is refused before it reaches the API', async (t) => {
  const { client } = await connect(t, { HN_WRITE_TOOLS: '1' });
  const result = await call(client, 'SetLeverage', { accountId: ACCOUNT, symbol: 'BTC', leverage: 5 });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 0);
});

test('a write cancelled behind other requests is never sent, and the requests before its cancellation are', async () => {
  // The timeout kills a server that never answers, so a missing reply fails the test instead of hanging it.
  const child = spawn(process.execPath, [SERVER], { env: { HN_BASE_URL: baseUrl, HN_API_KEY: KEY, HN_WRITE_TOOLS: '1' }, timeout: 5000 });
  // Two reads are too few: a yield of one microtask would still pass.
  const reads = Array.from({ length: 10 }, (_, i) => i + 3);
  const pending = new Set(reads);
  createInterface({ input: child.stdout }).on('line', (raw) => {
    if (pending.delete(JSON.parse(raw).id) && pending.size === 0) child.stdin.end();
  });
  const line = (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
  child.stdin.write(
    line({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cancel', version: '0' } } }) +
      line({ method: 'notifications/initialized' }),
  );
  child.stdin.write(
    line({ id: 2, method: 'tools/call', params: { name: 'CloseAllPositions', arguments: { accountId: ACCOUNT } } }) +
      reads.map((id) => line({ id, method: 'tools/call', params: { name: 'ListAccounts', arguments: {} } })).join('') +
      line({ method: 'notifications/cancelled', params: { requestId: 2 } }),
  );
  await once(child, 'close');

  assert.equal(pending.size, 0);
  assert.deepEqual(
    calls.map(({ path }) => path),
    reads.map(() => '/api/v1/ListAccounts'),
  );
});

test('it refuses to start without a key, with a base URL that is not https, or with a broken key, never printing the key', () => {
  const cases = [
    [{ HN_BASE_URL: baseUrl }, /HN_API_KEY is not set/],
    [{ HN_BASE_URL: 'not a url', HN_API_KEY: KEY }, /must start with https:\/\//],
    [{ HN_BASE_URL: 'http://api.example.com/api/v1', HN_API_KEY: KEY }, /must start with https:\/\//],
    [{ HN_BASE_URL: baseUrl, HN_API_KEY: `${KEY} ${KEY}` }, /API key holds whitespace/],
  ];
  for (const [env, message] of cases) {
    const run = start(env);
    assert.equal(run.status, 1);
    assert.match(run.stderr, message);
    assert.ok(!run.stderr.includes(KEY));
    assert.equal(run.stdout, '');
  }
});

test('it answers a client that opens with an older protocol revision', async () => {
  const child = spawn(process.execPath, [SERVER], { env: { HN_BASE_URL: baseUrl, HN_API_KEY: KEY } });
  const lines = [];
  createInterface({ input: child.stdout }).on('line', (raw) => {
    if (lines.push(JSON.parse(raw)) === 2) child.stdin.end();
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '0' } },
  });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  const [code] = await once(child, 'exit');

  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.equal(lines[1].result.tools.length, READ_TOOLS.length);
  assert.equal(code, 0);
});
