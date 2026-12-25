export const DEFAULT_BASE_URL = 'https://hypernova.xyz/api/v1';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function checkedBaseUrl(given) {
  // A trailing space would be sent as part of the path.
  const baseUrl = String(given).trim();
  // Checked on the raw text, because every later error can show a part of it.
  if (baseUrl.includes('@')) throw new Error('The base URL must not carry a user name or a password');
  // new URL reads https:///api/v1 as the host api.
  if (/^https?:(?!\/\/[^/])/i.test(baseUrl)) throw new Error('The base URL names no host');
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!url && /^https?:/i.test(baseUrl)) throw new Error('The base URL is not a valid URL: check its host and port');
  if (url?.protocol !== 'https:' && !(url?.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Error('The base URL must start with https://, so the key is never sent in the clear');
  }
  return baseUrl.replace(/\/+$/, '');
}

export function checkedApiKey(apiKey) {
  const key = String(apiKey ?? '').trim();
  // fetch's own error would show the whole header, key included.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Error('The API key holds whitespace or a character no key has: set it again from the key as the app showed it');
  }
  return key;
}
