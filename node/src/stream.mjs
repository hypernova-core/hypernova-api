import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { BARE_REFUSALS, Client } from './client.mjs';
import { checkedApiKey, checkedBaseUrl } from './config.mjs';
import { ApiError, retryAfterMs } from './errors.mjs';

const END_STREAM = 0x02;
const TERMINAL = new Set(['ORDER_STATUS_FILLED', 'ORDER_STATUS_CANCELLED', 'ORDER_STATUS_REJECTED']);
const MEMBERS = ['account', 'balance', 'positions', 'openOrders', 'order', 'orderCancelled', 'trade', 'ready', 'heartbeat'];
const CONNECTION_MEMBERS = ['ready', 'heartbeat'];
const STOP_CODES = new Set(['unauthenticated', 'permission_denied', 'failed_precondition']);
const PAGE_SIZE = 200;
const PAGE_TRIES = 5;
const BACKFILL_LOOKBACK_MS = 24 * 60 * 60_000;
// A trade can be listed after one with a later executedAt, and the local clock can be off.
const BACKFILL_OVERLAP_MS = 2 * 60_000;
// An unset field arrives as "", so only the fields read here are required.
const REQUIRED = {
  order: ['orderId', 'status'],
  orderCancelled: ['orderId'],
  trade: ['tradeId', 'symbol', 'quantity', 'price'],
};

/** A failed stream attempt. `stops` is true when a reconnect cannot help. */
export class StreamError extends ApiError {
  constructor(code, message, { accountId = '', ...rest } = {}) {
    super(code, message, rest);
    this.accountId = accountId;
  }

  get stops() {
    // A redirect is never followed, so it repeats on a retry as a 4xx does.
    return STOP_CODES.has(this.code) || (this.status >= 300 && this.status < 500 && this.status !== 408 && this.status !== 429);
  }
}

/** The state file could not be read or written. */
export class CheckpointError extends Error {}

// One Connect envelope is a flags byte, a big-endian uint32 length, then that much JSON.
function envelopeReader(body, requestId) {
  const chunks = body.getReader();
  let buffer = Buffer.alloc(0);
  const take = async (length) => {
    while (buffer.length < length) {
      const { done, value } = await chunks.read();
      if (done) break;
      buffer = Buffer.concat([buffer, value]);
    }
    const taken = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return taken;
  };
  return async () => {
    const prefix = await take(5);
    if (prefix.length !== 5) throw new StreamError('truncated', 'the connection closed before the end-of-stream frame', { requestId });
    const flags = prefix[0];
    const length = prefix.readUInt32BE(1);
    const payload = await take(length);
    if (payload.length !== length) throw new StreamError('truncated', `frame cut short at ${payload.length} of ${length} bytes`, { requestId });
    let message;
    try {
      message = JSON.parse(payload.toString('utf8'));
    } catch (cause) {
      throw new StreamError('malformed', `frame is not JSON: ${cause.message}`, { requestId, cause });
    }
    if (!isObject(message)) throw new StreamError('malformed', 'frame is not a JSON object', { requestId });
    return [Boolean(flags & END_STREAM), message];
  };
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFields(kind, value, requestId) {
  if (!isObject(value)) throw new StreamError('malformed', `${kind} is not an object`, { requestId });
  for (const key of REQUIRED[kind] ?? []) {
    if (typeof value[key] !== 'string' || value[key] === '') throw new StreamError('malformed', `${kind}.${key} is missing`, { requestId });
  }
  return value;
}

function requireList(kind, value, key, itemKind, requestId) {
  const items = requireFields(kind, value, requestId)[key];
  if (!Array.isArray(items)) throw new StreamError('malformed', `${kind}.${key} is not a list`, { requestId });
  return items.map((item) => requireFields(itemKind, item, requestId));
}

function parseEvent(message, requestId) {
  const member = MEMBERS.find((known) => known in message);
  if (member === undefined) return [null, null, null];
  const payload = message[member];
  if (CONNECTION_MEMBERS.includes(member)) return [member, null, requireFields(member, payload, requestId)];
  const accountId = message.accountId;
  if (typeof accountId !== 'string' || accountId === '') throw new StreamError('malformed', `${member} event carries no accountId`, { requestId });
  if (member === 'positions') return [member, accountId, requireList(member, payload, 'positions', 'position', requestId)];
  if (member === 'openOrders') return [member, accountId, requireList(member, payload, 'orders', 'order', requestId)];
  return [member, accountId, requireFields(member, payload, requestId)];
}

// A callback that throws or rejects fails the attempt, so the reconnect delivers again what was not taken.
async function deliver(callback, ...args) {
  try {
    await callback?.(...args);
  } catch (cause) {
    throw new StreamError('callback', String(cause), { cause });
  }
}

// A hash of the environment and the key, so the file never holds the key.
export function checkpointScope(baseUrl, apiKey) {
  return createHash('sha256').update(`${baseUrl.replace(/\/+$/, '')}\n${apiKey}`).digest('hex');
}

function checkpointTimes(values, field) {
  if (!isObject(values)) throw new TypeError(`${field} is not an object`);
  const isTime = (at) => Number.isSafeInteger(at) && Number.isFinite(new Date(at).getTime());
  if (!Object.values(values).every(isTime)) throw new TypeError(`${field} holds a value that is not a time`);
  return new Map(Object.entries(values));
}

export function loadCheckpoint(statePath, scope, legacyScope = scope) {
  const fresh = { resumeToken: '', reconciledTo: new Map(), backfillFrom: new Map() };
  if (!statePath || !fs.existsSync(statePath)) return fresh;
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) throw new TypeError('not a JSON object');
    // A token from another environment or key would replay the wrong window.
    if (saved.scope !== scope && saved.scope !== legacyScope) return fresh;
    if (typeof saved.resumeToken !== 'string') throw new TypeError('resumeToken is not a string');
    return {
      resumeToken: saved.resumeToken,
      reconciledTo: checkpointTimes(saved.reconciledTo, 'reconciledTo'),
      backfillFrom: 'backfillFrom' in saved ? checkpointTimes(saved.backfillFrom, 'backfillFrom') : new Map(),
    };
  } catch (cause) {
    // Not a silent fresh start: that would drop the saved windows.
    throw new CheckpointError(`cannot read the checkpoint ${statePath}: ${cause.message}; delete it to start from a first connect`, { cause });
  }
}

export function saveCheckpoint(statePath, scope, resumeToken, reconciledTo, backfillFrom = new Map()) {
  const saved = { scope, resumeToken, reconciledTo: Object.fromEntries(reconciledTo) };
  if (backfillFrom.size) saved.backfillFrom = Object.fromEntries(backfillFrom);
  const fd = fs.openSync(`${statePath}.tmp`, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(saved));
    // Synced before the rename, or a power loss can leave the name on an empty file.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(`${statePath}.tmp`, statePath);
}

/** What the stream has told us. Replace it with your own store and keep its rules. */
export class State {
  constructor(onTrade = null) {
    this.accounts = new Map();
    this.seenTrades = new Set();
    this.closedOrders = new Set();
    this.stale = true;
    this.onTrade = onTrade;
  }

  async commitSnapshot(staged) {
    this.accounts = new Map();
    for (const [accountId, member, payload] of staged) await this.apply(accountId, member, payload);
    this.stale = false;
  }

  async apply(accountId, member, payload) {
    if (!this.accounts.has(accountId)) {
      this.accounts.set(accountId, { account: null, balance: null, positions: [], openOrders: new Map(), unresolved: new Set() });
    }
    const view = this.accounts.get(accountId);
    if (member === 'account' || member === 'balance' || member === 'positions') {
      view[member] = payload;
    } else if (member === 'openOrders') {
      // A list sampled before a cancel or fill can still hold the order.
      const stillOpen = payload.filter((order) => !this.closedOrders.has(order.orderId));
      view.openOrders = new Map(stillOpen.map((order) => [order.orderId, order]));
      view.unresolved = new Set();
    } else if (member === 'order') {
      if (TERMINAL.has(payload.status)) {
        this.#close(view, payload.orderId);
      } else if (!this.closedOrders.has(payload.orderId)) {
        const held = view.openOrders.get(payload.orderId);
        // Two open updates can arrive in either order.
        if (held === undefined) view.openOrders.set(payload.orderId, payload);
        else if (JSON.stringify(held) !== JSON.stringify(payload)) view.unresolved.add(payload.orderId);
      }
    } else if (member === 'orderCancelled') {
      this.#close(view, payload.orderId);
    } else if (member === 'trade') {
      await this.addTrade(accountId, payload);
    }
  }

  #close(view, orderId) {
    view.openOrders.delete(orderId);
    view.unresolved.delete(orderId);
    this.closedOrders.add(orderId);
  }

  async addTrade(accountId, trade) {
    if (this.seenTrades.has(trade.tradeId)) return;
    // Marked seen only after the callback settles, so a fill it failed to take comes again.
    await deliver(this.onTrade, accountId, trade);
    this.seenTrades.add(trade.tradeId);
  }
}

// With no logger, the routine reconnect is dropped and a failed attempt warns on stderr.
const STDERR_WARNINGS = { info() {}, warn: (line) => console.warn(line) };

/**
 * Follows the key owner's accounts live, a demo account only when the key can use it. Call `run()`. `state` holds the last view, which is out of date while `state.stale` is true.
 *
 * `onTrade(accountId, trade)` gets each fill once per process: a first start also delivers the last 24 hours, and a restart delivers recent fills again, so store them by `tradeId`. `onReady(state)` follows each snapshot. `onEvent(accountId, member, payload)` gets each live event, fills included and repeats not dropped. All three are awaited.
 * `statePath` is a file that keeps the resume token between runs.
 */
export class AccountStreamReader {
  #client;
  #backfillFrom;
  #apiKey;

  constructor({
    baseUrl,
    apiKey,
    statePath = null,
    onTrade = null,
    watchdogMs = 45_000,
    sleep = (ms) => delay(ms),
    rand = (low, high) => low + Math.random() * (high - low),
    onReady = null,
    onEvent = null,
    logger = null,
    ...unknown
  }) {
    const names = Object.keys(unknown);
    if (names.length > 0) throw new TypeError(`AccountStreamReader: no option is named ${names.join(' or ')}`);
    this.baseUrl = checkedBaseUrl(baseUrl);
    this.#apiKey = checkedApiKey(apiKey);
    this.statePath = statePath;
    this.scope = checkpointScope(this.baseUrl, this.#apiKey);
    this.state = new State(onTrade);
    this.watchdogMs = watchdogMs;
    this.sleep = sleep;
    this.rand = rand;
    this.onReady = onReady;
    this.onEvent = onEvent;
    this.logger = logger ?? STDERR_WARNINGS;
    // Older readers hashed the untrimmed URL. Accept that exact scope once and save the normalized one.
    const saved = loadCheckpoint(statePath, this.scope, checkpointScope(String(baseUrl), this.#apiKey));
    this.resumeToken = saved.resumeToken;
    this.reconciledTo = saved.reconciledTo;
    this.#backfillFrom = saved.backfillFrom;
    this.failures = 0;
    this.#client = new Client({ apiKey: this.#apiKey, baseUrl });
  }

  /** Reconnects on every end, and rejects with the refusals a reconnect cannot change. */
  async run() {
    for (;;) {
      let delayMs;
      try {
        await this.attempt();
        delayMs = this.rand(0, 2000);
        this.logger.info(`stream ended cleanly; reconnecting in ${Math.round(delayMs)}ms`);
      } catch (err) {
        if (!(err instanceof StreamError) || err.stops) throw err;
        this.failures += 1;
        delayMs = Math.max(this.rand(0, Math.min(30_000, 1000 * 2 ** this.failures)), err.retryAfterMs);
        this.logger.warn(`stream ended: ${err.message} ${err.kind} ${err.accountId}; reconnecting in ${Math.round(delayMs)}ms`);
      }
      await this.sleep(delayMs);
    }
  }

  /** One connection: resolves on a clean end, rejects with a StreamError on any other. */
  async attempt() {
    const staged = [];
    let ready = false;
    let requestId = '';
    const connectedAt = Date.now();
    const controller = new AbortController();
    // fetch has no read timeout.
    const watched = async (step) => {
      const timer = setTimeout(() => controller.abort(new Error('no complete frame within the watchdog limit')), this.watchdogMs);
      try {
        return await step();
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const body = Buffer.from(JSON.stringify(this.resumeToken ? { resumeToken: this.resumeToken } : {}));
      const prefix = Buffer.alloc(5);
      prefix.writeUInt32BE(body.length, 1);
      const response = await watched(() =>
        fetch(`${this.baseUrl}/StreamAccountEvents`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.#apiKey}`,
            'Content-Type': 'application/connect+json',
            'Connect-Protocol-Version': '1',
          },
          body: Buffer.concat([prefix, body]),
          redirect: 'manual',
          signal: controller.signal,
        }),
      );
      requestId = response.headers.get('x-request-id') ?? '';
      if (response.status !== 200) {
        // A stream that reached the handler answers 200, so this is the edge or a wrong URL.
        throw new StreamError(`http_${response.status}`, BARE_REFUSALS[response.status] ?? 'refused before the stream', {
          retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
          requestId,
          status: response.status,
        });
      }
      const readEnvelope = envelopeReader(response.body, requestId);
      for (;;) {
        const [end, message] = await watched(readEnvelope);
        if (end) {
          this.#throwEndError(message, requestId);
          return;
        }
        const [member, accountId, payload] = parseEvent(message, requestId);
        if (member === null) continue;
        if (member === 'ready') {
          if (!ready) {
            await this.state.commitSnapshot(staged);
            ready = true;
            await deliver(this.onReady, this.state);
          }
          await this.#reconcileTrades(payload.tradesComplete ?? false, connectedAt, payload.resumeToken ?? '');
          // Reset only once the token is saved, so a backfill that keeps failing keeps backing off.
          this.failures = 0;
        } else if (member === 'heartbeat') {
          continue;
        } else if (!ready) {
          staged.push([accountId, member, payload]);
        } else {
          await this.state.apply(accountId, member, payload);
          await deliver(this.onEvent, accountId, member, payload);
        }
      }
    } catch (err) {
      if (err instanceof StreamError || err instanceof CheckpointError) throw err;
      throw new StreamError('transport', String(err.cause ?? err), { requestId, cause: err });
    } finally {
      this.state.stale = true;
      // abort() is what closes the connection.
      controller.abort();
    }
  }

  #throwEndError(message, requestId) {
    if (!('error' in message)) return;
    const error = requireFields('end-of-stream error', message.error, requestId);
    // On a stream, what a unary call puts in response headers arrives in the end frame's metadata.
    const metadata = {};
    for (const [name, values] of Object.entries(message.metadata ?? {})) {
      if (Array.isArray(values) && values.length > 0) metadata[name.toLowerCase()] = values[0];
    }
    throw new StreamError(error.code ?? 'unknown', error.message ?? '', {
      kind: metadata['x-hn-error-kind'] ?? '',
      retryAfterMs: retryAfterMs(metadata['retry-after']),
      accountId: metadata['x-hn-account-id'] ?? '',
      requestId,
      status: 200,
    });
  }

  async #reconcileTrades(tradesComplete, connectedAt, resumeToken) {
    const accounts = [...this.state.accounts.keys()];
    // Even a complete replay can start later than an interrupted ListTrades window.
    const pending = accounts.filter((id) => !tradesComplete || this.#backfillFrom.has(id));
    const to = Date.now();
    // Pin every lower bound before the first page. A retry may be hours later.
    for (const accountId of pending) {
      let start = this.#backfillFrom.get(accountId);
      if (start === undefined && this.reconciledTo.has(accountId)) start = this.reconciledTo.get(accountId) - BACKFILL_OVERLAP_MS;
      // A checkpoint from a clock far ahead of this one cannot bound the window.
      this.#backfillFrom.set(accountId, start !== undefined && start < to ? start : to - BACKFILL_LOOKBACK_MS);
    }
    if (pending.length) this.#save(this.resumeToken, this.reconciledTo, this.#backfillFrom);
    for (const accountId of pending) {
      const start = this.#backfillFrom.get(accountId);
      // `to` stays pinned across pages, or a fill landing between two shifts every later offset.
      const window = { from: new Date(start).toISOString(), to: new Date(to).toISOString() };
      for (let offset = 0; ; ) {
        const page = await this.#listTrades(accountId, { window, limit: PAGE_SIZE, offset });
        const trades = requireList('ListTradesResponse', page, 'trades', 'trade');
        for (const trade of trades) await this.state.addTrade(accountId, trade);
        offset += trades.length;
        // ListTrades counts before it reads the page, so a full page can say hasMore false with a fill behind it.
        if (trades.length === 0 || (trades.length < PAGE_SIZE && !page.hasMore)) break;
      }
    }
    // Moved only once every page of every account was delivered.
    const reconciledTo = new Map(this.reconciledTo);
    const remaining = new Map(this.#backfillFrom);
    for (const id of accounts) {
      reconciledTo.set(id, remaining.has(id) ? to : connectedAt);
      remaining.delete(id);
    }
    this.#save(resumeToken, reconciledTo, remaining);
  }

  async #listTrades(accountId, options) {
    for (let triesLeft = PAGE_TRIES - 1; ; triesLeft -= 1) {
      try {
        return await this.#client.listTrades(accountId, options);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (err.status !== 429 || triesLeft === 0) {
          throw new StreamError(err.code, err.detail, { kind: err.kind, retryAfterMs: err.retryAfterMs, requestId: err.requestId, status: err.status, cause: err });
        }
        // The same page again: starting over would meet the limit at this page every time.
        await this.sleep(Math.max(err.retryAfterMs, 1000));
      }
    }
  }

  #save(resumeToken, reconciledTo, backfillFrom) {
    if (this.statePath) {
      try {
        saveCheckpoint(this.statePath, this.scope, resumeToken, reconciledTo, backfillFrom);
      } catch (cause) {
        throw new CheckpointError(`cannot write the checkpoint ${this.statePath}: ${cause.message}`, { cause });
      }
    }
    // Advanced only once the file holds it, so a token that was never saved is never sent.
    this.resumeToken = resumeToken;
    this.reconciledTo = reconciledTo;
    this.#backfillFrom = backfillFrom;
  }
}
