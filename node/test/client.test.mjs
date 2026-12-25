import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';

import * as api from '../src/index.mjs';
import { AccountStreamReader, ApiError, Client, StreamError } from '../src/index.mjs';

const OPENAPI = new URL('../../contract/openapi.json', import.meta.url);
const ACCOUNTS = { accounts: [{ accountId: 'a1' }] };
const ORDER = { symbol: 'BTC', type: 'ORDER_TYPE_LIMIT', side: 'ORDER_SIDE_BUY', quantity: '0.5', price: '65000' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WRITE_CALLS = {
  CancelAllOrders: (client) => client.cancelAllOrders('a1'),
  CancelOrder: (client) => client.cancelOrder('a1', 'o1'),
  CloseAllPositions: (client) => client.closeAllPositions('a1'),
  ClosePosition: (client) => client.closePosition('a1', 'p1'),
  ModifyOrder: (client) => client.modifyOrder('a1', 'o1', { clientOrderId: 'id-1', price: '64500' }),
  PlaceOrder: (client) => client.placeOrder('a1', { ...ORDER, clientOrderId: 'id-1' }),
  SetLeverage: (client) => client.setLeverage('a1', { symbol: 'BTC', leverage: '5' }),
  'PlaceOrder by name': (client) => client.call('PlaceOrder', { accountId: 'a1', clientOrderId: 'id-1', ...ORDER }),
};

// Answers every POST with `answer`, a [status, headers, body] triple or a function, and records what it was sent.
async function serve(t, answer) {
  const api = { calls: [], connections: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    api.calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString() });
    if (typeof answer === 'function') return answer(req, res, api.calls.length);
    const [status, headers, body] = answer;
    res.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  server.on('connection', () => (api.connections += 1));
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  api.url = `http://127.0.0.1:${server.address().port}/api/v1`;
  return api;
}

function failure(calling) {
  return calling.then(
    () => assert.fail('the call was answered'),
    (err) => (err instanceof ApiError ? err : assert.fail(err)),
  );
}

async function refusal(t, answer, baseUrl) {
  const client = new Client({ apiKey: 'test-key', baseUrl: baseUrl ?? (await serve(t, answer)).url });
  return failure(client.listTrades('a1'));
}

test('a call is one POST of JSON with the key as a bearer token', async (t) => {
  const api = await serve(t, [200, {}, ACCOUNTS]);

  const answer = await new Client({ apiKey: 'test-key', baseUrl: `${api.url}/` }).call('ListAccounts');

  assert.deepEqual(answer, ACCOUNTS);
  assert.deepEqual(api.calls, [{ method: 'POST', path: '/api/v1/ListAccounts', authorization: 'Bearer test-key', contentType: 'application/json', body: '{}' }]);
});

test('a base URL loses the whitespace a file left around it', async (t) => {
  const api = await serve(t, [200, {}, ACCOUNTS]);

  for (const ending of ['\r\n', ' ', ' \r\n', '/ \n']) {
    assert.deepEqual(await new Client({ apiKey: 'test-key', baseUrl: ` ${api.url}${ending}` }).listAccounts(), ACCOUNTS, JSON.stringify(ending));
  }

  assert.deepEqual([...new Set(api.calls.map((call) => call.path))], ['/api/v1/ListAccounts']);
});

test('a base URL that names no host is refused', () => {
  for (const baseUrl of ['https:///api/v1', 'https:api/v1', 'https://']) {
    assert.throws(() => new Client({ apiKey: 'test-key', baseUrl }), /The base URL names no host/, baseUrl);
  }
});

test('a base URL that cannot be read is refused as that', () => {
  for (const baseUrl of ['https://127.0.0.1:99999/api/v1', 'https://127.0.0.1:abc/api/v1', 'https://[::1/api/v1', 'https://a b/api/v1']) {
    assert.throws(() => new Client({ apiKey: 'test-key', baseUrl }), /The base URL is not a valid URL/, baseUrl);
  }
});

test('a base URL with a login is refused unprinted', () => {
  for (const baseUrl of ['https://user:secret@127.0.0.1/api/v1', 'https://user:secret/x@127.0.0.1/api/v1']) {
    for (const make of [() => new Client({ apiKey: 'test-key', baseUrl }), () => new AccountStreamReader({ apiKey: 'test-key', baseUrl })]) {
      assert.throws(make, (err) => /must not carry a user name or a password/.test(err.message) && !err.message.includes('secret'), baseUrl);
    }
  }
});

test('a null request is sent as an empty object', async (t) => {
  const api = await serve(t, [200, {}, ACCOUNTS]);

  await new Client({ apiKey: 'test-key', baseUrl: api.url }).call('ListAccounts', null);

  assert.equal(api.calls[0].body, '{}');
});

test('a misspelt client option is refused, so no call goes to the default URL', () => {
  assert.throws(() => new Client({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:1/api/v1' }), /no option is named baseURL/);
  assert.throws(() => new Client({ apiKey: 'test-key', timeoutMS: 5 }), TypeError);
});

test('the module-level call rejects, and never throws, on a base URL it will not use', async () => {
  let pending;
  assert.doesNotThrow(() => (pending = api.call('http://example.com/api/v1', 'test-key', 'ListAccounts')));

  await assert.rejects(pending, /must start with https/);
});

test('the module-level call makes one call through a client', async (t) => {
  const listed = await serve(t, [200, {}, ACCOUNTS]);
  const refused = await serve(t, [404, { 'X-Request-Id': 'req-7' }, { code: 'not_found', message: 'account not found' }]);

  const answer = await api.call(listed.url, 'test-key', 'ListAccounts');
  const err = await api.call(refused.url, 'test-key', 'GetAccountSnapshot', { accountId: 'a1' }).then(() => assert.fail('the call was answered'), (thrown) => thrown);

  assert.deepEqual(answer, ACCOUNTS);
  assert.equal(err instanceof ApiError, true);
  assert.equal(err.message, 'not_found: GetAccountSnapshot: account not found (request id req-7)');
  assert.deepEqual([...listed.calls, ...refused.calls].map((call) => [call.path, call.authorization, call.body]), [
    ['/api/v1/ListAccounts', 'Bearer test-key', '{}'],
    ['/api/v1/GetAccountSnapshot', 'Bearer test-key', '{"accountId":"a1"}'],
  ]);
});

test('a write is sent once when the connection drops unanswered', async (t) => {
  for (const [name, write] of Object.entries(WRITE_CALLS)) {
    const api = await serve(t, (req, res, call) => (call === 1 ? res.end(JSON.stringify(ACCOUNTS)) : req.socket.destroy()));
    const client = new Client({ apiKey: 'test-key', baseUrl: api.url });
    await client.listAccounts();

    const err = await failure(write(client));

    assert.equal(err.code, 'transport', name);
    assert.deepEqual(api.calls.map((call) => call.path.split('/').pop()), ['ListAccounts', name.split(' ')[0]], name);
  }
});

test('a call with no answer in time is a transport error', async (t) => {
  const stalls = {
    'no answer at all': [() => {}, 0, /^transport: ListAccounts: could not reach 127\.0\.0\.1:\d+: .*timeout/],
    'an answer that stops midway': [(req, res) => res.writeHead(200, { 'Content-Length': '20' }).write('{"acc'), 200, /^transport: ListAccounts: the answer was cut short: .*timeout/],
  };
  for (const [name, [stall, status, message]] of Object.entries(stalls)) {
    const api = await serve(t, stall);

    const calling = new Client({ apiKey: 'test-key', baseUrl: api.url, timeoutMs: 100 }).listAccounts();
    // Without the race a client that never gives up would hang the suite instead of failing it.
    const err = await failure(Promise.race([calling, delay(3000, null, { ref: false }).then(() => assert.fail('the call was still waiting after three seconds'))]));

    assert.deepEqual([err.code, err.status], ['transport', status], name);
    assert.match(err.message, message, name);
    // A slow machine can time out before the fake has read the request.
    assert.equal(api.calls.length <= 1, true, name);
  }
});

test('a connection cut midway through the answer is a transport error', async (t) => {
  const api = await serve(t, (req, res) => {
    res.writeHead(200, { 'Content-Length': '20', 'X-Request-Id': 'req-7' }).write('{"acc');
    setTimeout(() => req.socket.resetAndDestroy(), 20);
  });

  const err = await failure(WRITE_CALLS.CancelOrder(new Client({ apiKey: 'test-key', baseUrl: api.url })));

  assert.deepEqual([err.code, err.status, err.requestId, api.calls.length], ['transport', 200, 'req-7', 1]);
});

test("a placement needs the caller's id and is not sent without one", async (t) => {
  const api = await serve(t, [200, {}, { orderId: 'o1', status: 'ORDER_STATUS_OPEN' }]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  for (const [name, empty] of Object.entries({ 'no id': {}, 'an empty id': { clientOrderId: '' }, 'a blank id': { clientOrderId: '  ' }, 'a null id': { clientOrderId: null }, 'a number': { clientOrderId: 0 } })) {
    assert.throws(() => client.placeOrder('a1', { ...ORDER, ...empty }), TypeError, name);
  }
  assert.throws(() => client.placeOrder('a1'), TypeError);
  assert.deepEqual(api.calls, []);

  await client.placeOrder('a1', { ...ORDER, clientOrderId: 'given-1' });

  assert.deepEqual(api.calls.map((call) => JSON.parse(call.body)), [{ accountId: 'a1', clientOrderId: 'given-1', ...ORDER }]);
});

test("a modify needs the caller's id and sends only what changes", async (t) => {
  const api = await serve(t, [200, {}, { orderId: 'given-1', cancelledOrderId: 'o1', status: 'ORDER_STATUS_OPEN' }]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  for (const [name, empty] of Object.entries({ 'no id': {}, 'an empty id': { clientOrderId: '' }, 'a blank id': { clientOrderId: '  ' }, 'a null id': { clientOrderId: null }, 'a number': { clientOrderId: 0 } })) {
    assert.throws(() => client.modifyOrder('a1', 'o1', { price: '64500', ...empty }), TypeError, name);
  }
  assert.throws(() => client.modifyOrder('a1', 'o1', { clientOrderId: 'given-1', stopLossPrice: '60000' }), /stopLossPrice/);
  assert.deepEqual(api.calls, []);

  await client.modifyOrder('a1', 'o1', { clientOrderId: 'given-1', price: '64500' });

  assert.deepEqual(api.calls.map((call) => JSON.parse(call.body)), [{ accountId: 'a1', orderId: 'o1', clientOrderId: 'given-1', price: '64500' }]);
});

test('a close makes an id when none is given and refuses an empty one', async (t) => {
  const api = await serve(t, [200, {}, { orderId: 'o1', status: 'ORDER_STATUS_FILLED' }]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  for (const [name, empty] of Object.entries({ 'an empty id': '', 'a blank id': '  ', 'a null id': null, 'a number': 0 })) {
    assert.throws(() => client.closePosition('a1', 'p1', { clientOrderId: empty }), TypeError, name);
  }
  assert.deepEqual(api.calls, []);

  await client.closePosition('a1', 'p1');
  await client.closePosition('a1', 'p1', {});
  await client.closePosition('a1', 'p1', { clientOrderId: 'given-2' });

  const sent = api.calls.map((call) => JSON.parse(call.body).clientOrderId);
  assert.equal(sent[2], 'given-2');
  for (const made of sent.slice(0, 2)) assert.match(made, UUID);
  assert.notEqual(sent[0], sent[1], 'each close gets an id of its own');
});

test('a bulk cancel refuses a filter that is given but malformed', async (t) => {
  const api = await serve(t, [200, {}, { cancelledOrderIds: [] }]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });
  const malformed = {
    'a symbol in place of the options': 'BTC',
    'a filter the procedure does not have': { symbols: ['BTC'] },
    'a list in place of the options': ['BTC'],
    'an empty list in place of the options': [],
    'a number in place of the options': 5,
    'a flag in place of the options': true,
    null: null,
    'an empty symbol': { symbol: '' },
    'a null symbol': { symbol: null },
    'a list of symbols': { symbol: ['BTC'] },
    'a side that is no name': { side: 1 },
    'the side that means both': { side: 'ORDER_SIDE_UNSPECIFIED' },
    'the side that means both, next to a symbol': { symbol: 'BTC', side: 'ORDER_SIDE_UNSPECIFIED' },
    'a map in place of the options': new Map([['symbol', 'BTC']]),
  };

  for (const [name, filter] of Object.entries(malformed)) {
    assert.throws(() => client.cancelAllOrders('a1', filter), TypeError, name);
  }
  assert.deepEqual(api.calls, [], 'a filter that is refused must not become a cancel of every order');

  await client.cancelAllOrders('a1');
  await client.cancelAllOrders('a1', {});
  await client.cancelAllOrders('a1', { symbol: 'BTC', side: 'ORDER_SIDE_SELL' });

  assert.deepEqual(api.calls.map((call) => JSON.parse(call.body)), [{ accountId: 'a1' }, { accountId: 'a1' }, { accountId: 'a1', symbol: 'BTC', side: 'ORDER_SIDE_SELL' }]);
});

test('every method refuses options that are no options or that it does not have', () => {
  const client = new Client({ apiKey: 'test-key', baseUrl: 'https://api.example.test/api/v1' });
  client.call = () => assert.fail('a call was made');

  for (const method of ['listOpenOrders', 'listOrderHistory', 'listTrades', 'listFundingPayments', 'listLeverage', 'cancelAllOrders', 'setLeverage', 'placeOrder']) {
    assert.throws(() => client[method]('a1', 'BTC'), TypeError, method);
    assert.throws(() => client[method]('a1', { symbols: 'BTC' }), /symbols/, method);
    assert.throws(() => client[method]('a1', new Map([['symbol', 'BTC']])), /plain object/, method);
    assert.throws(() => client[method]('a1', new (class Filter { symbol = 'BTC'; })()), /plain object/, method);
  }
  assert.throws(() => client.closePosition('a1', 'p1', { maxSlippage: '5' }), /maxSlippage/);
  assert.throws(() => client.closePosition('a1', 'p1', new Map([['maxSlippageBps', 50]])), /plain object/);
  assert.throws(() => client.closeAllPositions('a1', { symbol: 'BTC' }), /closeAllPositions: takes no options/);
  assert.throws(() => client.cancelOrder('a1', 'o1', { symbol: 'BTC' }), /cancelOrder: takes no options/);
  assert.throws(() => client.cancelOrder('a1', 'o1', {}), /cancelOrder: takes no options/);
  assert.doesNotThrow(() => { client.call = () => {}; client.listTrades('a1', Object.assign(Object.create(null), { symbol: 'BTC' })); });
});

test('a failed order names the id it carried', async (t) => {
  const refused = (req, res) => res.writeHead(504, { 'X-Request-Id': 'req-7' }).end(JSON.stringify({ code: 'deadline_exceeded', message: 'deadline exceeded' }));
  const answers = [refused, refused, refused, refused, (req) => req.socket.destroy(), (req, res) => res.end('<html>')];
  const api = await serve(t, (req, res, call) => answers[call - 1](req, res));
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  const errors = [];
  for (const name of ['PlaceOrder', 'PlaceOrder by name', 'ClosePosition', 'CancelOrder', 'PlaceOrder', 'PlaceOrder']) errors.push(await failure(WRITE_CALLS[name](client)));

  const made = JSON.parse(api.calls[2].body).clientOrderId;
  assert.deepEqual(errors.map((err) => [err.code, err.clientOrderId]), [['deadline_exceeded', 'id-1'], ['deadline_exceeded', 'id-1'], ['deadline_exceeded', made], ['deadline_exceeded', ''], ['transport', 'id-1'], ['malformed', 'id-1']]);
  assert.equal(errors[0].message, 'deadline_exceeded: PlaceOrder: deadline exceeded (request id req-7) (order id id-1: GetOrder says whether it was placed)');
  assert.equal(errors[2].message.includes(`(order id ${made}: GetOrder says whether it was placed)`), true);
  assert.equal(errors[3].message, 'deadline_exceeded: CancelOrder: deadline exceeded (request id req-7)');
  for (const err of errors.slice(4)) assert.equal(err.message.endsWith('(order id id-1: GetOrder says whether it was placed)'), true, err.message);
});

test('an id that names another order is not looked up', async (t) => {
  const api = await serve(t, [409, {}, { code: 'already_exists', message: 'client_order_id already used by another order' }]);

  const err = await failure(WRITE_CALLS.ModifyOrder(new Client({ apiKey: 'test-key', baseUrl: api.url })));

  assert.equal(err.message.endsWith('(order id id-1 already names another order, so this call did nothing)'), true, err.message);
});

test('a request that cannot be written as JSON fails as that, before any connection', async (t) => {
  const api = await serve(t, [200, {}, {}]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  await assert.rejects(client.call('PlaceOrder', { accountId: 'a1', quantity: 1n }), (err) => err instanceof TypeError && !(err instanceof ApiError) && /BigInt/.test(err.message));

  assert.deepEqual([api.connections, api.calls.length], [0, 0]);
});

test('an interrupted refusal keeps its headers without guessing what the body said or resending', async (t) => {
  const headers = { 'Retry-After': '19', 'X-Request-Id': 'req-7', 'X-Hn-Error-Kind': 'kind' };
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const status of [404, 429]) {
    const response = new Response(null, { status, headers });
    t.mock.method(response, 'text', async () => { throw new Error('connection reset'); });
    fetch.mock.mockImplementation(async () => response);
    const err = await refusal(t, null, 'https://example.test/api/v1');
    assert.deepEqual([err.code, err.status, err.kind, err.retryAfterMs, err.requestId], [`http_${status}`, status, 'kind', 19000, 'req-7']);
    assert.equal(err.detail, 'ListTrades: response body interrupted');
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('a refusal carries the code, the kind, the wait and the request id', async (t) => {
  const cases = {
    'a revoked key': [[401, { 'X-Hn-Error-Kind': 'API_KEY_REVOKED', 'X-Request-Id': 'req-7' }, { code: 'unauthenticated', message: 'user is unauthenticated' }], ['unauthenticated', 401, 'API_KEY_REVOKED', 0, 'req-7']],
    'the rate limit': [[429, { 'Retry-After': '3' }, { code: 'resource_exhausted', message: 'rate limit exceeded' }], ['resource_exhausted', 429, '', 3000, '']],
    'a body over the size limit': [[413, {}, { code: 'resource_exhausted', message: 'request body too large' }], ['resource_exhausted', 413, '', 0, '']],
    "the gateway's throttle, which sends no code": [[429, {}, { message: 'Too Many Requests' }], ['http_429', 429, '', 0, '']],
    "the gateway's 404, which sends no code": [[404, {}, { message: 'Not Found' }], ['http_404', 404, '', 0, '']],
    "the edge's 403, which is a page": [[403, {}, '<html>blocked</html>'], ['http_403', 403, '', 0, '']],
  };
  for (const [name, [answer, expected]] of Object.entries(cases)) {
    const err = await refusal(t, answer);

    assert.deepEqual([err.code, err.status, err.kind, err.retryAfterMs, err.requestId], expected, name);
    assert.match(err.message, /ListTrades/, name);
  }
});

test('a refusal says what the server said and ends with the request id', async (t) => {
  const coded = await refusal(t, [400, { 'X-Request-Id': 'req-9' }, { code: 'invalid_argument', message: 'limit must not be negative' }]);
  const bare = await refusal(t, [429, {}, { message: 'Too Many Requests' }]);
  const wrongUrl = await refusal(t, [404, {}, { message: 'Not Found' }]);
  const empty = await refusal(t, [404, {}, '']);
  assert.equal(empty.detail, wrongUrl.detail);
  assert.equal((await refusal(t, [429, {}, ''])).detail, 'ListTrades: empty response body');

  assert.equal(coded.message, 'invalid_argument: ListTrades: limit must not be negative (request id req-9)');
  assert.match(bare.message, /Too Many Requests/);
  assert.match(wrongUrl.message, /ends in \/api\/v1/);
});

test('an answer that is not a JSON object is malformed', async (t) => {
  for (const [name, body] of Object.entries({ 'a page': '<html>', 'a list': '[]', nothing: 'null' })) {
    const err = await refusal(t, [200, { 'X-Request-Id': 'req-7' }, body]);

    assert.deepEqual([err.code, err.requestId], ['malformed', 'req-7'], name);
  }
});

test('an unreachable host is a transport error', async (t) => {
  const closed = http.createServer();
  await new Promise((listening) => closed.listen(0, '127.0.0.1', listening));
  const { port } = closed.address();
  await new Promise((done) => closed.close(done));

  const err = await refusal(t, null, `http://127.0.0.1:${port}/api/v1`);

  assert.deepEqual([err.code, err.status], ['transport', 0]);
  assert.match(err.message, new RegExp(`^transport: ListTrades: could not reach 127\\.0\\.0\\.1:${port}: .*ECONNREFUSED`));
});

test('a redirect is refused, so the key goes nowhere else', async (t) => {
  const elsewhere = await serve(t, [200, {}, { trades: [] }]);
  const api = await serve(t, [302, { Location: `${elsewhere.url}/ListTrades` }, {}]);

  const err = await refusal(t, null, api.url);

  assert.equal(err.code, 'http_302');
  assert.deepEqual(elsewhere.calls, []);
});

test('a field left out is not sent, and a zero is', async (t) => {
  const api = await serve(t, [200, {}, { trades: [] }]);
  const client = new Client({ apiKey: 'test-key', baseUrl: api.url });

  await client.listTrades('a1');
  await client.listTrades('a1', { offset: 0, window: { from: '2026-10-01T00:00:00Z' } });

  assert.deepEqual(api.calls.map((call) => JSON.parse(call.body)), [{ accountId: 'a1' }, { accountId: 'a1', window: { from: '2026-10-01T00:00:00Z' }, offset: 0 }]);
});

test('a key loses its line ending, is never shown, and one no header can carry is refused unprinted', async (t) => {
  const api = await serve(t, [200, {}, ACCOUNTS]);
  const client = new Client({ apiKey: 'secret-key\r\n', baseUrl: api.url });

  await client.listAccounts();

  assert.equal(api.calls[0].authorization, 'Bearer secret-key');
  assert.equal(inspect(client, { depth: 5, showHidden: true }).includes('secret'), false);
  const badKeys = {
    'a line break inside': 'secret\r\nvalue',
    'a space inside': 'secret value',
    'a control character': 'secret\x7fvalue',
    'not ASCII': 'secret…value',
  };
  for (const [name, apiKey] of Object.entries(badKeys)) {
    assert.throws(() => new Client({ apiKey, baseUrl: api.url }), (err) => /The API key holds whitespace/.test(err.message) && !err.message.includes('secret'), name);
  }
  assert.throws(() => new Client({ apiKey: 'test-key', baseUrl: 'http://example.test/api/v1' }), /must start with https:\/\//);
});

test('a stream error is caught as an API error', () => {
  const err = new StreamError('unavailable', 'try again', { kind: 'ACCOUNT_SNAPSHOT_UNAVAILABLE', retryAfterMs: 2000, accountId: 'a1', requestId: 'req-7' });

  assert.equal(err instanceof ApiError, true);
  assert.deepEqual([err.code, err.kind, err.retryAfterMs, err.requestId, err.accountId], ['unavailable', 'ACCOUNT_SNAPSHOT_UNAVAILABLE', 2000, 'req-7', 'a1']);
  assert.equal(err.message, 'unavailable: try again (request id req-7)');
});

// These two fail when the vendored OpenAPI file and the client disagree.
function contractFields() {
  const spec = JSON.parse(fs.readFileSync(OPENAPI, 'utf8'));
  const fields = {};
  for (const [path, item] of Object.entries(spec.paths)) {
    const schema = item.post.requestBody.content['application/json'].schema.$ref.split('/').pop();
    fields[path.replace('/api/v1/', '')] = Object.keys(spec.components.schemas[schema].properties ?? {});
  }
  return fields;
}

const camel = (name) => name[0].toLowerCase() + name.slice(1);

test('the client has one method for each procedure', () => {
  const procedures = Object.keys(contractFields());
  const methods = Object.getOwnPropertyNames(Client.prototype).filter((name) => !['constructor', 'call'].includes(name));

  assert.deepEqual(methods.sort(), procedures.map(camel).sort());
});

test('each method sends its procedure every field the contract defines', async () => {
  for (const [procedure, fields] of Object.entries(contractFields())) {
    // The id of the thing a call acts on is positional; a position an order only refers to is an option.
    const ids = procedure === 'ClosePosition' ? ['accountId', 'positionId'] : ['accountId', 'orderId'];
    const sent = [];
    const client = new Client({ apiKey: 'test-key', baseUrl: 'https://api.example.test/api/v1' });
    client.call = async (name, request = {}) => sent.push([name, JSON.parse(JSON.stringify(request))]);
    const value = (field) => `<${field}>`;
    // Every other field is an option, and a method with none is handed none.
    const options = fields.filter((field) => !ids.includes(field)).map((field) => [field, value(field)]);

    await client[camel(procedure)](...ids.filter((id) => fields.includes(id)).map(value), ...(options.length > 0 ? [Object.fromEntries(options)] : []));

    assert.deepEqual(sent, [[procedure, Object.fromEntries(fields.map((field) => [field, value(field)]))]], procedure);
  }
});
