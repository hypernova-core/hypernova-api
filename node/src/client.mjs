import { randomUUID } from 'node:crypto';

import { DEFAULT_BASE_URL, checkedApiKey, checkedBaseUrl } from './config.mjs';
import { ApiError, retryAfterMs } from './errors.mjs';

// The edge's 403 and the gateway's 404 carry no code.
export const BARE_REFUSALS = {
  403: 'refused at the edge: check that the base URL ends in /api/v1; a restricted location is refused the same way',
  404: 'nothing answers at this URL: check that the base URL ends in /api/v1',
};

// The API reads this side as both.
const BOTH_SIDES = 'ORDER_SIDE_UNSPECIFIED';
const PAGE = ['symbol', 'window', 'limit', 'offset', 'cursor'];
const CHANGE = ['clientOrderId', 'price', 'quantity', 'triggerPrice'];
const ORDER = ['clientOrderId', 'symbol', 'type', 'side', 'quantity', 'price', 'triggerPrice', 'reduceOnly', 'positionId', 'takeProfitPrice', 'stopLossPrice', 'maxSlippageBps', 'postOnly'];

/** Calls the API over connections fetch keeps open. A failed call rejects with an ApiError, and none is retried. */
export class Client {
  #baseUrl;
  #apiKey;
  #timeoutMs;

  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, timeoutMs = 15_000, ...unknown }) {
    const names = Object.keys(unknown);
    if (names.length > 0) throw new TypeError(`Client: no option is named ${names.join(' or ')}; the options are apiKey, baseUrl, timeoutMs`);
    this.#baseUrl = checkedBaseUrl(baseUrl);
    this.#apiKey = checkedApiKey(apiKey);
    this.#timeoutMs = timeoutMs;
  }

  /** Makes one call to any procedure but the stream. */
  async call(procedure, request = {}) {
    // Outside the try, so a request JSON cannot hold fails as that.
    const body = JSON.stringify(request ?? {});
    // The id reads the order back, so every error of a call that carried one keeps it.
    const clientOrderId = typeof request?.clientOrderId === 'string' ? request.clientOrderId : '';
    let response;
    let text;
    try {
      // fetch resends by itself only on a 421, which says the server did not process the request.
      response = await fetch(`${this.#baseUrl}/${procedure}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
        body,
        // A followed redirect would carry the key to another address.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      if (!response || response.status === 200) {
        const why = cause.cause?.message || cause.cause?.code || cause.message;
        if (!response) throw new ApiError('transport', `${procedure}: could not reach ${new URL(this.#baseUrl).host}: ${why}`, { clientOrderId, cause });
        const requestId = response.headers.get('x-request-id') ?? '';
        throw new ApiError('transport', `${procedure}: the answer was cut short: ${why}`, { status: response.status, requestId, clientOrderId, cause });
      }
      // An interrupted body still has retry headers but cannot establish a bare refusal.
      text = null;
    }
    const requestId = response.headers.get('x-request-id') ?? '';
    if (response.status !== 200) throw refusal(procedure, response, text, requestId, clientOrderId);
    const answer = parsed(text);
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      throw new ApiError('malformed', `${procedure}: the answer is not a JSON object: check that the base URL ends in /api/v1`, { status: response.status, requestId, clientOrderId });
    }
    return answer;
  }

  /** Lists the key owner's accounts, newest first. A demo account is listed only when the key can use it. */
  listAccounts() {
    return this.call('ListAccounts');
  }

  /** Lists every market, with its tick size, lot size, maximum leverage and fee rates. */
  listMarkets() {
    return this.call('ListMarkets');
  }

  /** Reads an account's balance and open positions. */
  getAccountSnapshot(accountId) {
    return this.call('GetAccountSnapshot', { accountId });
  }

  /**
   * Lists an account's open orders, newest first, for every symbol or one: at most 1,000, without pair-trade legs or TWAP slices not yet released.
   * @param {{ symbol?: string }} [options]
   */
  listOpenOrders(accountId, options) {
    return this.call('ListOpenOrders', { accountId, ...checked('listOpenOrders', options, ['symbol']) });
  }

  /** Reads one order in any state. The client order id it was placed with is its order id. */
  getOrder(accountId, orderId) {
    return this.call('GetOrder', { accountId, orderId });
  }

  /**
   * Lists an account's finished orders, newest created first. `window` is { from, to } in RFC 3339 and bounds when an order was created, not when it finished; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again.
   * @param {{ status?: string, symbol?: string, window?: { from?: string, to?: string }, limit?: number, offset?: number, cursor?: string }} [options]
   */
  listOrderHistory(accountId, options) {
    return this.call('ListOrderHistory', { accountId, ...checked('listOrderHistory', options, ['status', ...PAGE]) });
  }

  /**
   * Lists an account's trades, newest first. `window` is { from, to } in RFC 3339; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again.
   * @param {{ symbol?: string, window?: { from?: string, to?: string }, limit?: number, offset?: number, cursor?: string }} [options]
   */
  listTrades(accountId, options) {
    return this.call('ListTrades', { accountId, ...checked('listTrades', options, PAGE) });
  }

  /**
   * Lists an account's funding payments, newest first. `window` is { from, to } in RFC 3339; either bound may be left out. For the next page, make the same call with `cursor` set to the answer's `nextCursor`, and stop when that is empty: an empty `cursor` reads the first page again.
   * @param {{ symbol?: string, window?: { from?: string, to?: string }, limit?: number, offset?: number, cursor?: string }} [options]
   */
  listFundingPayments(accountId, options) {
    return this.call('ListFundingPayments', { accountId, ...checked('listFundingPayments', options, PAGE) });
  }

  /**
   * Lists an account's leverage for every market or one, and its position mode.
   * @param {{ symbol?: string }} [options]
   */
  listLeverage(accountId, options) {
    return this.call('ListLeverage', { accountId, ...checked('listLeverage', options, ['symbol']) });
  }

  /**
   * Places one order. Quantities and prices are decimal strings. `clientOrderId` is a UUID you make and keep: it reads the order back after a lost reply.
   * @param {{ clientOrderId: string, symbol: string, type: string, side: string, quantity: string, price?: string, triggerPrice?: string, reduceOnly?: boolean, positionId?: string, takeProfitPrice?: string, stopLossPrice?: string, maxSlippageBps?: string, postOnly?: boolean }} options
   */
  placeOrder(accountId, options) {
    const order = checked('placeOrder', options, ORDER);
    return this.call('PlaceOrder', { accountId, ...order, clientOrderId: given('placeOrder', 'clientOrderId', order.clientOrderId) });
  }

  /**
   * Replaces one open order with a new one that carries the change. `clientOrderId` is a UUID you make and keep: it becomes the new order's id.
   * @param {{ clientOrderId: string, price?: string, quantity?: string, triggerPrice?: string }} options
   */
  modifyOrder(accountId, orderId, options) {
    const change = checked('modifyOrder', options, CHANGE);
    return this.call('ModifyOrder', { accountId, orderId, ...change, clientOrderId: given('modifyOrder', 'clientOrderId', change.clientOrderId) });
  }

  /** Cancels one open order. */
  cancelOrder(accountId, orderId, ...extra) {
    noOptions('cancelOrder', extra);
    return this.call('CancelOrder', { accountId, orderId });
  }

  /**
   * Cancels every open order, or those of one symbol or side, except pair-trade legs and TWAP slices not yet released. An empty string is refused, but a filter that is undefined counts as left out, so `{ symbol: undefined }` cancels every order. A second call also cancels orders opened since the first.
   * @param {{ symbol?: string, side?: string }} [options]
   */
  cancelAllOrders(accountId, options) {
    const filter = checked('cancelAllOrders', options, ['symbol', 'side']);
    for (const [name, value] of Object.entries(filter)) {
      if (value !== undefined) given('cancelAllOrders', name, value);
    }
    if (filter.side === BOTH_SIDES) throw new TypeError(`cancelAllOrders: side must name one side: ${BOTH_SIDES} cancels both`);
    return this.call('CancelAllOrders', { accountId, ...filter });
  }

  /**
   * Closes one position at market. With no `clientOrderId` one is made: a second close cannot close twice.
   * @param {{ maxSlippageBps?: string, clientOrderId?: string }} [options]
   */
  closePosition(accountId, positionId, options) {
    const close = checked('closePosition', options, ['maxSlippageBps', 'clientOrderId']);
    const clientOrderId = close.clientOrderId === undefined ? randomUUID() : given('closePosition', 'clientOrderId', close.clientOrderId);
    return this.call('ClosePosition', { accountId, positionId, ...close, clientOrderId });
  }

  /** Closes every open position at market, with no slippage cap. A second call also closes positions opened since the first. */
  closeAllPositions(accountId, ...extra) {
    noOptions('closeAllPositions', extra);
    return this.call('CloseAllPositions', { accountId });
  }

  /**
   * Sets an account's leverage for one market. `leverage` is a decimal string.
   * @param {{ symbol: string, leverage: string }} options
   */
  setLeverage(accountId, options) {
    return this.call('SetLeverage', { accountId, ...checked('setLeverage', options, ['symbol', 'leverage']) });
  }
}

/** Makes one call through a client of its own. */
export async function call(baseUrl, apiKey, endpoint, body = {}) {
  return new Client({ apiKey, baseUrl }).call(endpoint, body);
}

// A mistyped filter that was ignored would widen the call.
function checked(method, options, names) {
  if (options === undefined) return {};
  // A Map or a class instance would spread to nothing.
  const proto = options === null || typeof options !== 'object' ? undefined : Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) throw new TypeError(`${method}: the options must be a plain object, such as { ${names[0]} }`);
  const unknown = Object.keys(options).filter((name) => !names.includes(name));
  if (unknown.length > 0) throw new TypeError(`${method}: no option is named ${unknown.join(' or ')}; the options are ${names.join(', ')}`);
  return options;
}

function noOptions(method, extra) {
  if (extra.some((argument) => argument !== undefined)) throw new TypeError(`${method}: takes no options`);
}

// The API reads an empty filter as no filter.
function given(method, name, value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${method}: ${name} must be a string that is not empty`);
  return value;
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function refusal(procedure, response, text, requestId, clientOrderId) {
  const answer = parsed(text);
  let code = answer?.code;
  let detail;
  if (typeof code === 'string' && code) {
    detail = String(answer.message ?? '');
  } else {
    code = `http_${response.status}`;
    detail = text === null ? 'response body interrupted' : BARE_REFUSALS[response.status] ?? (text.slice(0, 200) || 'empty response body');
  }
  return new ApiError(code, `${procedure}: ${detail}`, {
    status: response.status,
    kind: response.headers.get('x-hn-error-kind') ?? '',
    retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
    requestId,
    clientOrderId,
  });
}
