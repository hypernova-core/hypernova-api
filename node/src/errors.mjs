/**
 * A failed call. `code` is the server's code, http_<status> when it sent none, or transport or malformed.
 * `clientOrderId` is the id a failed placement, modify or close carried: getOrder with it says whether the order exists.
 */
export class ApiError extends Error {
  constructor(code, detail, { status = 0, kind = '', retryAfterMs = 0, requestId = '', clientOrderId = '', cause } = {}) {
    const hint = code === 'already_exists' ? ' already names another order, so this call did nothing' : ': GetOrder says whether it was placed';
    const order = clientOrderId ? ` (order id ${clientOrderId}${hint})` : '';
    super(`${code}: ${detail}${requestId ? ` (request id ${requestId})` : ''}${order}`, { cause });
    this.code = code;
    this.detail = detail;
    this.status = status;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.requestId = requestId;
    this.clientOrderId = clientOrderId;
  }
}

export function retryAfterMs(seconds) {
  return typeof seconds === 'string' && /^\d+$/.test(seconds) ? Number(seconds) * 1000 : 0;
}
