import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { inspect } from 'node:util';

import { AccountStreamReader, CheckpointError, StreamError, checkpointScope, saveCheckpoint } from '../src/stream.mjs';

const ACCOUNT = '018f3c6a-0000-7000-8000-00000000000a';
const OTHER = '018f3c6a-0000-7000-8000-00000000000b';
const DROP = Symbol('drop');
// A 429 with Retry-After always carries this code.
const THROTTLED = { status: 429, headers: { 'Retry-After': '7' }, refusal: { code: 'resource_exhausted', message: 'rate limit exceeded' } };
const EXAMPLE_URL = 'https://api.example.test/api/v1';

// Thrown from the injected sleep to end run().
class Done extends Error {}
const tempStatePath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reader-')), 'state.json');

// The reader's default logger warns on stderr, which would bury the test report.
console.warn = () => {};

function raw(text, flags = 0) {
  const payload = Buffer.from(text);
  const prefix = Buffer.alloc(5);
  prefix[0] = flags;
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

const frame = (message, flags = 0) => raw(JSON.stringify(message), flags);
const event = (member, payload, accountId = ACCOUNT) => frame({ accountId, [member]: payload });
const ready = (resumeToken = 't1', tradesComplete = true) => frame({ ready: { resumeToken, tradesComplete } });
const heartbeat = (fields = {}) => frame({ heartbeat: fields });

function end(code, kind, metadata = {}) {
  const message = {};
  if (code) message.error = { code, message: 'refused' };
  if (kind) metadata = { ...metadata, 'X-Hn-Error-Kind': kind };
  const names = Object.keys(metadata);
  if (names.length > 0) message.metadata = Object.fromEntries(names.map((name) => [name, [metadata[name]]]));
  return frame(message, 0x02);
}

const account = (accountId = ACCOUNT, state = 'ACCOUNT_STATE_ACTIVE') => ({ accountId, type: 'ACCOUNT_TYPE_FUNDED', state });
const balance = (equity) => ({ equity, cashBalance: equity });
const position = (size) => ({ positionId: 'p1', symbol: 'BTC', side: 'POSITION_SIDE_LONG', size });
const order = (orderId, status = 'ORDER_STATUS_OPEN') => ({ orderId, symbol: 'BTC', status, quantity: '0.5' });
const trade = (tradeId) => ({ tradeId, orderId: 'o1', symbol: 'BTC', quantity: '0.5', price: '100000' });

function snapshot(equity = '1000', orders = ['o1']) {
  return [
    event('account', account()),
    event('balance', balance(equity)),
    event('positions', { positions: [position('0.5')] }),
    event('openOrders', { orders: orders.map((orderId) => order(orderId)) }),
  ];
}

// Serves one scripted stream per connection, in order, and answers ListTrades from a callback.
async function serve(t, streams, tradePages = () => ({ trades: [], hasMore: false })) {
  const api = { streams: [...streams], streamRequests: [], tradeRequests: [] };
  const plain = (res, answer, headers = {}, refusal = null) => {
    const status = typeof answer === 'number' ? answer : 200;
    res.writeHead(status, headers);
    res.end(typeof answer === 'number' ? (refusal ? JSON.stringify(refusal) : '') : JSON.stringify(answer));
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url === '/api/v1/ListTrades') {
      const request = JSON.parse(body);
      api.tradeRequests.push(request);
      const answer = tradePages(request);
      if (typeof answer.status === 'number') plain(res, answer.status, answer.headers, answer.refusal);
      else plain(res, answer);
      return;
    }
    const length = body.readUInt32BE(1);
    api.streamRequests.push({ path: req.url, headers: req.headers, body: JSON.parse(body.subarray(5, 5 + length)) });
    const script = api.streams.shift();
    if (!Array.isArray(script)) {
      plain(res, script.status, script.headers);
      return;
    }
    api.streamClosed = once(res, 'close');
    res.writeHead(200, { 'Content-Type': 'application/connect+json', 'X-Request-Id': 'req-9' });
    for (const step of script) {
      if (step === DROP) {
        res.destroy();
        return;
      }
      if (step instanceof Promise) {
        await step;
        res.destroy();
        return;
      }
      await new Promise((written) => res.write(step, written));
    }
    res.end();
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  api.url = `http://127.0.0.1:${server.address().port}/api/v1`;
  return api;
}

const newReader = (api, options = {}) => new AccountStreamReader({ baseUrl: api.url, apiKey: 'test-key', watchdogMs: 5000, ...options });
const view = (reader, accountId = ACCOUNT) => reader.state.accounts.get(accountId);
const keys = (map) => [...map.keys()].sort();

// Thrown from the sleep, so a reader that fails to stop fails its test instead of reconnecting forever.
const wentOn = async () => assert.fail('the reader waited to reconnect when it should have stopped');

async function failure(reader) {
  const err = await reader.attempt().then(
    () => assert.fail('the attempt should have failed'),
    (caught) => caught,
  );
  assert.ok(err instanceof StreamError, String(err));
  return err;
}

test('snapshot commits on ready, then live events apply', async (t) => {
  const staleDuringLive = [];
  const live = [event('order', order('o2')), event('trade', trade('tr1')), event('balance', balance('990'))];
  const api = await serve(t, [[...snapshot(), ready('v1.hojvcu4pq2'), ...live, end()]]);
  const reader = newReader(api, { onTrade: () => staleDuringLive.push(reader.state.stale) });

  assert.equal(reader.state.stale, true);
  await reader.attempt();

  const request = api.streamRequests[0];
  assert.equal(request.path, '/api/v1/StreamAccountEvents');
  assert.equal(request.headers.authorization, 'Bearer test-key');
  assert.equal(request.headers['content-type'], 'application/connect+json');
  assert.deepEqual(request.body, {});
  assert.deepEqual(view(reader).account, account());
  assert.equal(view(reader).balance.equity, '990');
  assert.deepEqual(view(reader).positions, [position('0.5')]);
  assert.deepEqual(keys(view(reader).openOrders), ['o1', 'o2']);
  assert.deepEqual(keys(reader.state.seenTrades), ['tr1']);
  assert.equal(reader.resumeToken, 'v1.hojvcu4pq2');
  assert.deepEqual(staleDuringLive, [false]);
  assert.equal(reader.state.stale, true, 'a reader that is no longer connected holds stale state');
  assert.deepEqual(api.tradeRequests, [], 'a complete replay needs no ListTrades');
});

test('an attempt that ends before ready keeps the old state, stale', async (t) => {
  const partial = [event('account', account()), event('balance', balance('5')), event('positions', { positions: [] }), event('trade', trade('tr9'))];
  const endings = { dropped: [[DROP], 'transport'], 'clean end': [[end()], null], refused: [[end('unavailable')], 'unavailable'] };
  for (const [name, [ending, code]] of Object.entries(endings)) {
    await t.test(name, async (t) => {
      const api = await serve(t, [[...snapshot(), ready(), end()], [...partial, ...ending]]);
      const reader = newReader(api);
      await reader.attempt();

      if (code === null) await reader.attempt();
      else assert.equal((await failure(reader)).code, code);

      assert.equal(view(reader).balance.equity, '1000');
      assert.deepEqual(view(reader).positions, [position('0.5')]);
      assert.equal(reader.state.seenTrades.has('tr9'), false);
      assert.equal(reader.state.stale, true);
    });
  }
});

test('a first connect backfills once, and a reconnect takes its fills from the replay', async (t) => {
  const seen = [];
  const closed = event('account', account(OTHER, 'ACCOUNT_STATE_FAILED'), OTHER);
  const api = await serve(
    t,
    [
      [closed, ...snapshot(), ready('t1', false), event('trade', trade('tr2')), end()],
      [closed, ...snapshot('900'), event('trade', trade('tr2')), event('trade', trade('tr3')), ready('t2'), end()],
    ],
    (request) => ({ trades: request.accountId === ACCOUNT ? [trade('tr1')] : [], hasMore: false }),
  );
  const reader = newReader(api, { onTrade: (accountId, fill) => seen.push(fill.tradeId) });

  await reader.attempt();
  await reader.attempt();

  assert.deepEqual(api.streamRequests.map((request) => request.body), [{}, { resumeToken: 't1' }]);
  assert.deepEqual(api.tradeRequests.map((request) => request.accountId), [OTHER, ACCOUNT], 'only the first connect pages ListTrades');
  assert.deepEqual(seen, ['tr1', 'tr2', 'tr3']);
  assert.equal(view(reader).balance.equity, '900');
  assert.deepEqual(view(reader, OTHER), { account: account(OTHER, 'ACCOUNT_STATE_FAILED'), balance: null, positions: [], openOrders: new Map(), unresolved: new Set() });
  assert.equal(reader.resumeToken, 't2');
});

test('reconnect sends the token of the last ready, even after a restart', async (t) => {
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reader-')), 'state.json');
  const api = await serve(t, [
    [...snapshot(), ready('t1'), end()],
    [...snapshot(), heartbeat({ resumeToken: 'early' }), ready('t2'), heartbeat(), heartbeat({ resumeToken: 't3' }), heartbeat({ resumeToken: 7 }), end()],
    [end()],
  ]);
  const reader = newReader(api, { statePath });
  await reader.attempt();
  await reader.attempt();
  assert.equal(reader.resumeToken, 't2', 'a heartbeat carries no token, so a field of that name on one is unknown');

  await newReader(api, { statePath }).attempt();

  assert.deepEqual(api.streamRequests.map((request) => request.body), [{}, { resumeToken: 't1' }, { resumeToken: 't2' }]);
});

test('unknown members and new metadata are ignored', async (t) => {
  const unknown = [frame({ accountId: ACCOUNT, fundingPayment: { paymentId: 'f1' } }), frame({ maintenance: { at: '2026-11-27T00:00:00Z' } })];
  const metadataFirst = raw(`{"eventId":"7","accountId":"${ACCOUNT}","balance":{"equity":"990","cashBalance":"990","bonus":"1"},"sentAt":"x"}`);
  const metadataLast = raw(`{"order":{"orderId":"o2","symbol":"BTC","status":"ORDER_STATUS_OPEN"},"sequence":3,"accountId":"${ACCOUNT}"}`);
  const newReady = frame({ ready: { resumeToken: 't1', tradesComplete: true, serverTime: 'x' }, eventId: '8' });
  const api = await serve(t, [[...unknown, ...snapshot(), ...unknown, newReady, ...unknown, metadataFirst, metadataLast, ...unknown, end()]]);
  const reader = newReader(api);

  await reader.attempt();

  assert.deepEqual(keys(reader.state.accounts), [ACCOUNT]);
  assert.equal(view(reader).balance.equity, '990');
  assert.deepEqual(keys(view(reader).openOrders), ['o1', 'o2']);
  assert.equal(reader.resumeToken, 't1');
});

test('malformed known data fails the attempt', async (t) => {
  const cases = {
    'trade without an id': event('trade', { orderId: 'o1', symbol: 'BTC', quantity: '1', price: '1' }),
    'positions not a list': event('positions', { positions: { p1: position('1') } }),
    'open orders missing': event('openOrders', {}),
    'no account id': frame({ order: order('o2') }),
    'payload not an object': event('order', 'o2'),
    'end error not an object': frame({ error: 'x' }, 0x02),
    'not json': raw('{not json'),
    'not an object': raw('[1]'),
  };
  for (const [name, bad] of Object.entries(cases)) {
    await t.test(`${name}, after ready`, async (t) => {
      const reader = newReader(await serve(t, [[...snapshot(), ready(), bad, event('balance', balance('1')), end()]]));

      const err = await failure(reader);
      assert.deepEqual([err.code, err.requestId], ['malformed', 'req-9']);
      assert.equal(view(reader).balance.equity, '1000');
    });
    await t.test(`${name}, before ready`, async (t) => {
      const reader = newReader(await serve(t, [[...snapshot(), bad, ready(), end()]]));

      const err = await failure(reader);
      assert.deepEqual([err.code, err.requestId], ['malformed', 'req-9']);
      assert.equal(reader.state.accounts.size, 0);
    });
  }
});

test('a truncated stream fails the attempt', async (t) => {
  const cut = event('balance', balance('1'));
  const cases = {
    'payload cut short': [[cut.subarray(0, cut.length - 4)], 'truncated'],
    'prefix cut short': [[cut.subarray(0, 3)], 'truncated'],
    'no end-of-stream frame': [[], 'truncated'],
    'connection dropped mid-frame': [[cut.subarray(0, cut.length - 4), DROP], 'transport'],
  };
  for (const [name, [tail, code]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const reader = newReader(await serve(t, [[...snapshot(), ready(), ...tail]]));

      const err = await failure(reader);
      assert.deepEqual([err.code, err.requestId], [code, 'req-9']);
      assert.equal(view(reader).balance.equity, '1000');
      assert.equal(reader.state.stale, true);
    });
  }
});

test('a silent stream trips the watchdog', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(release);
  const reader = newReader(await serve(t, [[...snapshot(), ready(), heartbeat(), held]]), { watchdogMs: 200 });

  const err = await failure(reader);

  assert.equal(err.code, 'transport');
  assert.match(err.message, /watchdog/);
  assert.equal(reader.state.stale, true);
});

test('an incomplete replay pages ListTrades before saving the token', async (t) => {
  const tokensWhilePaging = [];
  const seen = [];
  let reader;
  const tradePages = (request) => {
    tokensWhilePaging.push(reader.resumeToken);
    if (request.accountId === OTHER) return { trades: [], hasMore: false };
    if (request.offset === 0) return { trades: [trade('tr2'), trade('tr1')], hasMore: true };
    return { trades: [trade('tr0')], hasMore: false };
  };
  const both = [...snapshot(), event('account', account(OTHER), OTHER), event('trade', trade('tr1'))];
  const api = await serve(t, [[...both, ready('t1', false), end()], [...both, ready('t2', false), end()]], tradePages);
  reader = newReader(api, { onTrade: (accountId, fill) => seen.push(fill.tradeId) });

  await reader.attempt();

  const first = [...api.tradeRequests];
  assert.deepEqual(first.map((request) => [request.accountId, request.offset]), [[ACCOUNT, 0], [ACCOUNT, 2], [OTHER, 0]]);
  assert.deepEqual(first.map((request) => request.limit), [200, 200, 200]);
  assert.equal(new Set(first.map((request) => JSON.stringify(request.window))).size, 1, 'the window is pinned across pages and accounts');
  assert.equal(Date.parse(first[0].window.to) - Date.parse(first[0].window.from), 24 * 60 * 60_000);
  assert.deepEqual(seen, ['tr1', 'tr2', 'tr0']);
  assert.deepEqual(tokensWhilePaging, ['', '', '']);
  assert.equal(reader.resumeToken, 't1');

  await reader.attempt();

  assert.equal(Date.parse(api.tradeRequests[3].window.from), Date.parse(first[0].window.to) - 2 * 60_000);
  assert.deepEqual(seen, ['tr1', 'tr2', 'tr0']);
});

test('orders close by either cancel shape and never reopen', async (t) => {
  const live = [
    event('orderCancelled', { orderId: 'o1', reason: 'ORDER_CANCEL_REASON_USER' }),
    event('order', order('o2', 'ORDER_STATUS_CANCELLED')),
    event('order', order('o1')),
    event('order', order('o2')),
    event('order', order('o5', 'ORDER_STATUS_FILLED')),
    event('order', order('o6', 'ORDER_STATUS_FROM_A_LATER_VERSION')),
  ];
  const api = await serve(t, [
    [...snapshot('1000', ['o1', 'o2', 'o3']), ready(), ...live, end()],
    [...snapshot('1000', ['o1', 'o4']), ready(), event('openOrders', { orders: [order('o2'), order('o7')] }), end()],
  ]);
  const reader = newReader(api);

  await reader.attempt();

  assert.deepEqual(keys(view(reader).openOrders), ['o3', 'o6']);
  assert.deepEqual(keys(reader.state.closedOrders), ['o1', 'o2', 'o5']);

  await reader.attempt();

  assert.deepEqual(keys(view(reader).openOrders), ['o7'], 'each list replaces the last whole, minus closed orders');
});

test('a stream redirect keeps the original refusal and never forwards the request', async (t) => {
  const headers = { Location: '/elsewhere', 'Retry-After': '19', 'X-Request-Id': 'req-7' };
  const api = await serve(t, [{ status: 307, headers }, { status: 404 }]);
  const err = await failure(newReader(api));
  assert.deepEqual(api.streamRequests.map((r) => r.path), ['/api/v1/StreamAccountEvents']);
  assert.deepEqual([err.code, err.status, err.requestId, err.retryAfterMs], ['http_307', 307, 'req-7', 19000]);
});

test('the end-of-stream error carries its code, kind and metadata', async (t) => {
  const lowerCase = frame({ error: { code: 'resource_exhausted' }, metadata: { 'x-hn-error-kind': ['TOO_MANY_STREAMS'], 'retry-after': ['3'] } }, 0x02);
  const cases = {
    'the account that could not be read': [end('unavailable', 'ACCOUNT_SNAPSHOT_UNAVAILABLE', { 'X-Hn-Account-Id': ACCOUNT }), ['unavailable', 'ACCOUNT_SNAPSHOT_UNAVAILABLE', ACCOUNT, 0]],
    'how long to wait': [end('resource_exhausted', null, { 'Retry-After': '12' }), ['resource_exhausted', '', '', 12_000]],
    'lower-case names': [lowerCase, ['resource_exhausted', 'TOO_MANY_STREAMS', '', 3000]],
    'no metadata': [end('internal'), ['internal', '', '', 0]],
  };
  for (const [name, [ending, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const err = await failure(newReader(await serve(t, [[ending]])));

      assert.deepEqual([err.code, err.kind, err.accountId, err.retryAfterMs], expected);
      assert.equal(err.status, 200, 'the stream answered 200 and refused in its last frame');
    });
  }
});

test('run reconnects on every end, with backoff', async (t) => {
  const delays = [];
  const api = await serve(t, [
    [end()],
    [end('unavailable')],
    { status: 429, headers: { 'Retry-After': '7' } },
    [DROP],
    [...snapshot(), ready(), end('unavailable')],
    [end('unavailable')],
    [end('resource_exhausted', 'TOO_MANY_STREAMS', { 'Retry-After': '20' })],
    // A deploy cuts the stream with no last frame.
    [...snapshot(), ready()],
  ]);
  const reader = newReader(api, {
    rand: (low, high) => high,
    sleep: async (ms) => {
      delays.push(ms);
      if (delays.length === 8) throw new Done();
    },
  });

  await assert.rejects(reader.run(), Done);

  assert.deepEqual(delays, [2000, 2000, 7000, 8000, 2000, 4000, 20_000, 2000]);
  assert.equal(api.streamRequests.length, 8);
});

test('run stops on a refusal a reconnect cannot change', async (t) => {
  const cases = {
    'the key is not valid': [[end('unauthenticated')], 'unauthenticated'],
    'the key was revoked while streaming': [[...snapshot(), ready(), end('unauthenticated')], 'unauthenticated'],
    'the stream is not enabled for the user': [[end('permission_denied', 'EVENT_STREAM_DISABLED')], 'permission_denied'],
    'the user has no account to stream': [[end('failed_precondition')], 'failed_precondition'],
    'any other 4xx': [{ status: 400, headers: {} }, 'http_400'],
    'a wrong url': [{ status: 404, headers: {} }, 'http_404'],
    'a restricted location': [{ status: 403, headers: {} }, 'http_403'],
    'a redirect': [{ status: 307, headers: { Location: '/elsewhere' } }, 'http_307'],
  };
  for (const [name, [refusal, code]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const api = await serve(t, [refusal, [end()]]);
      const reader = newReader(api, { sleep: wentOn });

      await assert.rejects(reader.run(), (err) => err instanceof StreamError && err.code === code);

      assert.equal(api.streamRequests.length, 1);
    });
  }
});

test('run reconnects after a 408', async (t) => {
  const api = await serve(t, [{ status: 408, headers: {} }]);
  const reader = newReader(api, {
    sleep: async () => {
      throw new Done();
    },
  });

  await assert.rejects(reader.run(), Done);
});

test('backoff is capped', async (t) => {
  const delays = [];
  const reader = newReader(await serve(t, [[end('unavailable')]]), {
    rand: (low, high) => high,
    sleep: async (ms) => {
      delays.push(ms);
      throw new Done();
    },
  });
  reader.failures = 10;

  await assert.rejects(reader.run(), Done);

  assert.deepEqual(delays, [30_000]);
});

test('onReady sees the committed snapshot, and onEvent only what follows', async (t) => {
  const seen = [];
  const api = await serve(t, [[...snapshot(), ready(), event('order', order('o2')), event('trade', trade('tr1')), end()]]);
  const reader = newReader(api, {
    onReady: (state) => seen.push(['ready', keys(state.accounts.get(ACCOUNT).openOrders), state.stale]),
    onEvent: (accountId, member, payload) => seen.push([member, accountId, payload.orderId]),
  });

  await reader.attempt();

  assert.deepEqual(seen, [
    ['ready', ['o1'], false],
    ['order', ACCOUNT, 'o2'],
    ['trade', ACCOUNT, 'o1'],
  ]);
});

test('the base URL carries the API path', async (t) => {
  const api = await serve(t, [[end()]]);
  await newReader(api, { baseUrl: `${api.url}/` }).attempt();

  assert.equal(api.streamRequests[0].path, '/api/v1/StreamAccountEvents');
});

test('a fill an async callback rejected is not marked seen, and the token does not move past it', async (t) => {
  const fill = event('trade', trade('tr1'));
  const paths = {
    live: [[...snapshot(), ready('t1'), fill, end()], 't1'],
    'in the replay': [[...snapshot(), fill, ready('t1'), end()], ''],
    'from ListTrades': [[...snapshot(), ready('t1', false), end()], ''],
  };
  for (const [name, [first, tokenAfterFailure]] of Object.entries(paths)) {
    await t.test(name, async (t) => {
      const calls = [];
      const api = await serve(t, [first, [...snapshot(), fill, ready('t2'), end()]], () => ({ trades: [trade('tr1')], hasMore: false }));
      const reader = newReader(api, {
        onTrade: async (accountId, taken) => {
          calls.push(taken.tradeId);
          await pause(1);
          if (calls.length === 1) throw new Error('the store is down');
        },
      });

      assert.equal((await failure(reader)).code, 'callback', 'a store failure takes the reconnect path');
      assert.deepEqual([keys(reader.state.seenTrades), reader.resumeToken], [[], tokenAfterFailure]);
      await reader.attempt();

      assert.deepEqual(calls, ['tr1', 'tr1']);
      assert.deepEqual([keys(reader.state.seenTrades), reader.resumeToken], [['tr1'], 't2']);
    });
  }
});

test('a failed callback closes the stream it came from', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(release);
  const api = await serve(t, [[...snapshot(), ready(), held]]);
  const reader = newReader(api, {
    onReady: () => {
      throw new Error('store is down');
    },
  });

  assert.equal((await failure(reader)).code, 'callback');

  assert.notEqual(await Promise.race([api.streamClosed, pause(5000, 'left open', { ref: false })]), 'left open');
});

test('an event callback that throws takes the reconnect path', async (t) => {
  const api = await serve(t, [[...snapshot(), ready(), event('balance', balance('990')), end()]]);
  const reader = newReader(api, {
    onEvent: () => {
      throw new Error('no such row');
    },
  });

  assert.equal((await failure(reader)).code, 'callback');
});

test('a failed first backfill retries from the same boundary', async (t) => {
  const incomplete = [...snapshot(), ready('t1', false), end()];
  const api = await serve(t, [incomplete, incomplete], () => ({ trades: [trade('tr1')] }));
  let attempts = 0;
  const reader = newReader(api, {
    onTrade: () => {
      if (++attempts === 1) throw new Error('store unavailable');
    },
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal((await failure(reader)).code, 'callback');
  now += 7000;
  await reader.attempt();
  const [first, next] = api.tradeRequests;
  assert.equal(next.window.from, first.window.from);
  assert.notEqual(next.window.to, first.window.to);
  assert.equal(attempts, 2);
});

test('a restart retries every account from the first backfill even if the first page failed', async (t) => {
  const statePath = tempStatePath();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const at = now - 24 * 60 * 60_000 + 1000;
  const both = [...snapshot(), event('account', account(OTHER), OTHER), ready('t1', false), end()];
  const api = await serve(t, [both, both], ({ accountId, window }) => ({
    trades: Date.parse(window.from) <= at ? [trade(accountId)] : [],
  }));
  const calls = [];
  const options = {
    statePath,
    onTrade: (id) => {
      calls.push(id);
      if (calls.length === 1) throw new Error('store unavailable');
    },
  };
  assert.equal((await failure(newReader(api, options))).code, 'callback');
  now += 7000;
  await newReader(api, options).attempt();

  assert.deepEqual(calls, [ACCOUNT, ACCOUNT, OTHER]);
  assert.deepEqual(api.streamRequests.map((r) => r.body), [{}, {}]);
  assert.equal(newReader(api, { statePath }).resumeToken, 't1');
});

test('a complete replay cannot discard a pending ListTrades window', async (t) => {
  const statePath = tempStatePath();
  const complete = [...snapshot(), ready('new'), end()];
  const pages = [{ trades: [trade('late')] }, { status: 503 }, { trades: [trade('late')] }];
  const api = await serve(t, [[...snapshot(), ready('early', false), end()], complete, complete, complete], () => pages.shift());
  const last = Date.now();
  saveCheckpoint(statePath, checkpointScope(api.url, 'test-key'), 'old', new Map([[ACCOUNT, last]]));
  const calls = [];
  const options = {
    statePath,
    onTrade: (id, fill) => {
      calls.push(fill.tradeId);
      if (calls.length === 1) throw new Error('store unavailable');
    },
  };
  const reader = newReader(api, options);
  assert.equal((await failure(reader)).code, 'callback');
  assert.equal((await failure(reader)).status, 503);
  const restarted = newReader(api, options);
  assert.equal(restarted.resumeToken, 'old');
  assert.equal(restarted.reconciledTo.get(ACCOUNT), last);
  await restarted.attempt();
  await newReader(api, options).attempt();

  assert.deepEqual(calls, ['late', 'late']);
  assert.deepEqual(api.tradeRequests.map((r) => Date.parse(r.window.from)), Array(3).fill(last - 2 * 60_000));
  assert.deepEqual(api.streamRequests.map((r) => r.body.resumeToken), ['old', 'old', 'old', 'new']);
});

test('a throttled page is asked again at the same offset', async (t) => {
  const waits = [];
  const seen = [];
  const answers = [THROTTLED, { ...THROTTLED, headers: {} }, { trades: [trade('tr0')], hasMore: false }];
  const tradePages = (request) => (request.offset === 0 ? { trades: [trade('tr2'), trade('tr1')], hasMore: true } : answers.shift());
  const api = await serve(t, [[...snapshot(), ready('t1', false), end()]], tradePages);
  const reader = newReader(api, { sleep: async (ms) => waits.push(ms), onTrade: (accountId, fill) => seen.push(fill.tradeId) });

  await reader.attempt();

  assert.deepEqual(api.tradeRequests.map((request) => request.offset), [0, 2, 2, 2]);
  assert.equal(new Set(api.tradeRequests.map((request) => JSON.stringify(request.window))).size, 1, 'the retry keeps the window');
  assert.deepEqual(waits, [7000, 1000], 'a refusal with no Retry-After still waits a second');
  assert.deepEqual(seen, ['tr2', 'tr1', 'tr0']);
  assert.equal(reader.resumeToken, 't1');
});

test('a backfill that stays throttled fails the attempt, and backs off', async (t) => {
  const delays = [];
  const incomplete = [...snapshot(), ready('t1', false), end()];
  const api = await serve(t, [incomplete, incomplete, incomplete], () => THROTTLED);
  const reader = newReader(api, {
    rand: (low, high) => high,
    sleep: async (ms) => {
      delays.push(ms);
      if (delays.length === 15) throw new Done();
    },
  });

  await assert.rejects(reader.run(), Done);

  const fourWaits = [7000, 7000, 7000, 7000];
  assert.deepEqual([0, 5, 10].map((n) => delays.slice(n, n + 4)), [fourWaits, fourWaits, fourWaits], 'four waits for the one page, then the attempt fails');
  assert.deepEqual([delays[4], delays[9], delays[14]], [7000, 7000, 8000], 'Retry-After is the floor between attempts, and the backoff still doubles under it');
  assert.deepEqual([...new Set(api.tradeRequests.map((request) => request.offset))], [0]);
  assert.equal(reader.resumeToken, '');
});

test("a refused page stops the reader under the server's code", async (t) => {
  const cases = {
    unauthenticated: { status: 401, headers: {}, refusal: { code: 'unauthenticated', message: 'the key was revoked' } },
    invalid_argument: { status: 400, headers: {}, refusal: { code: 'invalid_argument', message: 'limit is out of range' } },
  };
  for (const [code, refusal] of Object.entries(cases)) {
    await t.test(code, async (t) => {
      const api = await serve(t, [[...snapshot(), ready('t1', false), end()]], () => refusal);
      const reader = newReader(api, { sleep: wentOn });

      const err = await reader.run().then(() => assert.fail('the reader went on'), (thrown) => thrown);

      assert.deepEqual([err instanceof StreamError, err.code, err.status], [true, code, refusal.status]);
    });
  }
});

test('a full page is followed by the next offset, even when it says no more', async (t) => {
  const seen = [];
  const tradePages = (request) => {
    if (request.offset === 0) return { trades: Array.from({ length: 200 }, (_, n) => trade(`tr${n}`)), hasMore: false };
    return { trades: request.offset === 200 ? [trade('oldest')] : [], hasMore: false };
  };
  const api = await serve(t, [[...snapshot(), ready('t1', false), end()]], tradePages);
  const reader = newReader(api, { onTrade: (accountId, fill) => seen.push(fill.tradeId) });

  await reader.attempt();

  assert.deepEqual(api.tradeRequests.map((request) => request.offset), [0, 200]);
  assert.equal(seen.at(-1), 'oldest');
});

test('a backfill delivers each page before asking for the next', async (t) => {
  const orderOf = [];
  const tradePages = (request) => {
    orderOf.push(`page ${request.offset}`);
    return request.offset === 0 ? { trades: [trade('tr1')], hasMore: true } : { trades: [trade('tr0')], hasMore: false };
  };
  const api = await serve(t, [[...snapshot(), ready('t1', false), end()]], tradePages);
  const reader = newReader(api, { onTrade: (accountId, fill) => orderOf.push(fill.tradeId) });

  await reader.attempt();

  assert.deepEqual(orderOf, ['page 0', 'tr1', 'page 1', 'tr0']);
});

test('conflicting open updates are flagged until a list or a final update settles them', async (t) => {
  const resized = { ...order('o1'), quantity: '1' };
  const cases = {
    'a second open update that differs': [[event('order', resized)], '0.5', ['o1']],
    'a repeat of what is held conflicts with nothing': [[event('order', order('o1'))], '0.5', []],
    'a final update settles it': [[event('order', resized), event('order', order('o1', 'ORDER_STATUS_FILLED'))], undefined, []],
    'the next list settles it': [[event('order', resized), event('openOrders', { orders: [resized] })], '1', []],
    'a list that omits it settles it': [[event('order', resized), event('openOrders', { orders: [] })], undefined, []],
  };
  for (const [name, [live, quantity, unresolved]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const reader = newReader(await serve(t, [[...snapshot(), ready(), ...live, end()]]));

      await reader.attempt();

      assert.equal(view(reader).openOrders.get('o1')?.quantity, quantity);
      assert.deepEqual([...view(reader).unresolved], unresolved);
    });
  }
});

test('a checkpoint that cannot be written stops the reader, with the token unadvanced', async (t) => {
  const statePath = path.join(path.dirname(tempStatePath()), 'missing', 'state.json');
  const api = await serve(t, [[...snapshot(), ready('t1'), end()], [end()]]);
  const reader = newReader(api, { statePath, sleep: async () => {} });

  await assert.rejects(reader.run(), (err) => err instanceof CheckpointError && err.message.includes(statePath));

  assert.equal(reader.resumeToken, '');
  assert.equal(api.streamRequests.length, 1);
});

test('the reader prints nothing to stdout itself, and sends its lines to the logger it is given', async (t) => {
  const printed = [];
  for (const method of ['log', 'info']) t.mock.method(console, method, (line) => printed.push(line));
  const warned = t.mock.method(console, 'warn', () => {});
  const twoEnds = async (options) => {
    const waits = [];
    const sleep = async (ms) => {
      if (waits.push(ms) === 2) throw new Done();
    };
    await assert.rejects(newReader(await serve(t, [[end()], [end('unavailable')]]), { sleep, rand: (low, high) => high, ...options }).run(), Done);
  };
  const lines = { info: [], warn: [] };

  await twoEnds({});
  await twoEnds({ logger: null });
  await twoEnds({ logger: { info: (line) => lines.info.push(line), warn: (line) => lines.warn.push(line) } });

  assert.deepEqual(printed, [], 'the routine line is dropped unless a logger asks for it');
  assert.equal(warned.mock.callCount(), 2, 'with no logger a failed attempt still warns, on stderr');
  assert.deepEqual(lines.info, ['stream ended cleanly; reconnecting in 2000ms']);
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /^stream ended: unavailable: .*; reconnecting in 2000ms$/);
});

test('a misspelt reader option is refused, so no fill is dropped for want of its callback', () => {
  const options = { baseUrl: EXAMPLE_URL, apiKey: 'test-key' };

  assert.throws(() => new AccountStreamReader({ ...options, ontrade: () => {} }), (err) => err instanceof TypeError && /no option is named ontrade/.test(err.message));
  assert.throws(() => new AccountStreamReader({ ...options, statepath: 'state.json', onready: () => {} }), /no option is named statepath or onready/);
});

test('the key is only sent over https, or to this machine', () => {
  for (const baseUrl of ['http://example.test/api/v1', 'ftp://example.test/api/v1', 'example.test/api/v1']) {
    assert.throws(() => new AccountStreamReader({ baseUrl, apiKey: 'test-key' }), /https:\/\//, baseUrl);
  }
  for (const baseUrl of ['https://example.test/api/v1', 'http://localhost:8080/api/v1', 'http://127.0.0.1:1/api/v1', 'http://[::1]:1/api/v1']) {
    new AccountStreamReader({ baseUrl, apiKey: 'test-key' });
  }
});

test('a refusal names what to fix and the request id', async (t) => {
  const cases = {
    'a wrong url': [{ status: 404, headers: { 'X-Request-Id': 'req-7' } }, ['the base URL ends in /api/v1', 'req-7']],
    'a base url outside the api path': [{ status: 403, headers: { 'X-Request-Id': 'req-8' } }, ['the base URL ends in /api/v1', 'req-8']],
  };
  for (const [name, [script, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const err = await failure(newReader(await serve(t, [script])));

      for (const part of expected) assert.ok(err.message.includes(part), `${err.message} names ${part}`);
    });
  }
});

test('a saved checkpoint resumes in its own scope alone', () => {
  const statePath = tempStatePath();
  const reconciled = [[ACCOUNT, Date.parse('2026-11-30T10:00:00.123Z')]];
  saveCheckpoint(statePath, checkpointScope(EXAMPLE_URL, 'test-key'), 't9', new Map(reconciled));
  const cases = {
    'the url and key it was saved under': [`${EXAMPLE_URL}/`, 'test-key', ['t9', reconciled]],
    'padded url': ['  ' + EXAMPLE_URL + '/ \n', 'test-key', ['t9', reconciled]],
    'another key': [EXAMPLE_URL, 'other-key', ['', []]],
    'another url': ['https://dev.example.test/api/v1', 'test-key', ['', []]],
  };
  for (const [name, [baseUrl, apiKey, expected]] of Object.entries(cases)) {
    const reader = new AccountStreamReader({ baseUrl, apiKey, statePath });

    assert.deepEqual([reader.resumeToken, [...reader.reconciledTo]], expected, name);
  }
  assert.equal(fs.readFileSync(statePath, 'utf8').includes('test-key'), false);
});

test('a checkpoint saved under an untrimmed url still resumes', () => {
  const statePath = tempStatePath();
  const baseUrl = EXAMPLE_URL + ' ';
  // sha256 of the url with its trailing space, a newline and test-key, as readers before the trim hashed it.
  const scope = '9c1c225d969dcea2dfc57d1fcef92ee5b1649087787c2b5170c0aa581ad925f3';
  const at = Date.parse('2026-11-30T10:00:00.123Z');
  fs.writeFileSync(statePath, JSON.stringify({ scope, resumeToken: 't9', reconciledTo: { [ACCOUNT]: at } }));
  const reader = new AccountStreamReader({ baseUrl, apiKey: 'test-key', statePath });
  assert.equal(reader.scope, '8e8b3dd86ee30383a6d6681ed6f5610ec71c64086d2c5f5d9e02d42e3c12bce6');
  assert.equal(reader.resumeToken, 't9');
  assert.equal(reader.reconciledTo.get(ACCOUNT), at);
});

test('the checkpoint is readable by its owner alone', () => {
  const statePath = tempStatePath();
  fs.writeFileSync(statePath + '.tmp', '');
  fs.chmodSync(statePath + '.tmp', 0o644);

  saveCheckpoint(statePath, 'scope', 't1', new Map());

  assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
});

test('a new snapshot drops an account the last one had', async (t) => {
  const withOther = [...snapshot(), event('account', account(OTHER), OTHER), ready(), end()];
  const api = await serve(t, [withOther, [...snapshot(), ready(), end()]]);
  const reader = newReader(api);

  await reader.attempt();
  assert.deepEqual(keys(reader.state.accounts), [ACCOUNT, OTHER]);
  await reader.attempt();

  assert.deepEqual(keys(reader.state.accounts), [ACCOUNT]);
});

test('the next backfill starts where the last reconciled window ended', async (t) => {
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reader-')), 'state.json');
  const incomplete = [...snapshot(), ready('t1', false), end()];
  const api = await serve(t, [incomplete, incomplete, [...snapshot(), ready('t2'), end()], incomplete]);
  const overlapMs = 2 * 60_000;

  await newReader(api, { statePath }).attempt();
  const restarted = newReader(api, { statePath });
  await restarted.attempt();
  const [first, second] = api.tradeRequests;
  assert.equal(Date.parse(second.window.from), Date.parse(first.window.to) - overlapMs, 'the window survives a restart');

  // The clock has millisecond steps, so the complete replay must connect in a later one to be told apart.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await restarted.attempt();
  await restarted.attempt();
  const third = api.tradeRequests[2];
  assert.ok(Date.parse(third.window.from) > Date.parse(second.window.to) - overlapMs, 'a complete replay moves the window on');
});

const BAD_KEYS = {
  'a line break inside': 'secret\r\nvalue',
  'a space inside': 'secret value',
  'a control character': 'secret\x7fvalue',
  'not ASCII': 'secret\u2026value',
  'only whitespace': ' \n',
};

test('a key loses its line ending, is never shown, and one no header can carry is refused unprinted', async (t) => {
  const api = await serve(t, [[...snapshot(), ready(), end()]]);
  const reader = newReader(api, { apiKey: 'secret-key\r\n' });
  await reader.attempt();
  assert.equal(api.streamRequests[0].headers.authorization, 'Bearer secret-key');
  assert.equal(inspect(reader, { depth: 5, showHidden: true }).includes('secret'), false);
  // The scope is the stripped key's, so a checkpoint saved under test-key resumes.
  const statePath = tempStatePath();
  saveCheckpoint(statePath, checkpointScope(EXAMPLE_URL, 'test-key'), 't9', new Map());
  assert.equal(new AccountStreamReader({ baseUrl: EXAMPLE_URL, apiKey: ' test-key\n', statePath }).resumeToken, 't9');
  for (const [name, apiKey] of Object.entries(BAD_KEYS)) {
    assert.throws(() => new AccountStreamReader({ baseUrl: EXAMPLE_URL, apiKey }), (err) => /The API key holds whitespace/.test(err.message) && !err.message.includes('secret'), name);
  }
});

test('a checkpoint that cannot be read stops the reader with its path', () => {
  const scope = checkpointScope(EXAMPLE_URL, 'test-key');
  const cases = {
    'empty, as a power loss can leave it': '',
    'cut short': '{"scope":"x","resu',
    'not an object': '[]',
    'of this scope with a field missing': JSON.stringify({ scope }),
    'with invalid pending work': JSON.stringify({ scope, resumeToken: 't1', reconciledTo: {}, backfillFrom: { [ACCOUNT]: 'yesterday' } }),
    'with a time that is not one': JSON.stringify({ scope, resumeToken: 't1', reconciledTo: { [ACCOUNT]: 'yesterday' } }),
  };
  for (const [name, content] of Object.entries(cases)) {
    const statePath = tempStatePath();
    fs.writeFileSync(statePath, content);

    assert.throws(() => new AccountStreamReader({ baseUrl: EXAMPLE_URL, apiKey: 'test-key', statePath }), (err) => err instanceof CheckpointError && err.message.includes(statePath), name);
  }
});

test('the checkpoint is synced before it takes its name', (t) => {
  const calls = [];
  t.mock.method(fs, 'fsyncSync', () => calls.push('fsync'));
  t.mock.method(fs, 'renameSync', () => calls.push('rename'));

  saveCheckpoint(tempStatePath(), 'scope', 't1', new Map());

  assert.deepEqual(calls, ['fsync', 'rename']);
});

test('a saved window ahead of the clock falls back to the whole lookback', async (t) => {
  const overlapMs = 2 * 60_000;
  const cases = {
    'far ahead, as after the clock was set back': 60 * 60_000,
    'ahead by less than the overlap, which absorbs it': 60_000,
  };
  for (const [name, aheadMs] of Object.entries(cases)) {
    const statePath = tempStatePath();
    const api = await serve(t, [[...snapshot(), ready('t1', false), end()]]);
    const saved = Date.now() + aheadMs;
    saveCheckpoint(statePath, checkpointScope(api.url, 'test-key'), 't0', new Map([[ACCOUNT, saved]]));
    const reader = newReader(api, { statePath });

    await reader.attempt();

    const { from, to } = api.tradeRequests[0].window;
    assert.ok(Date.parse(from) < Date.parse(to), name);
    assert.equal(Date.parse(from), aheadMs < overlapMs ? saved - overlapMs : Date.parse(to) - 24 * 60 * 60_000, name);
    assert.ok(reader.reconciledTo.get(ACCOUNT) < saved, `${name}: the saved time is back on this clock`);
  }
});
