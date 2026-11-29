/**
 * The app's own HTTP requests (model list, update check): one bounded GET of a JSON document,
 * without credentials, cache or redirects.
 */

/** `fetch`-compatible function (Electron `net.fetch` in the app, a fake in tests). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchJsonOptions {
  accept: string;
  headers?: Record<string, string>;
  /** Limit of the body in bytes, checked on `content-length` before reading and on the read body. */
  maxBytes: number;
  timeoutMs?: number | undefined;
}

/**
 * GETs a URL and parses its body as JSON.
 * @throws On a network error, a non-2xx status, a body over the limit or invalid JSON.
 */
export async function fetchJson(fetch: FetchLike, url: string, o: FetchJsonOptions): Promise<unknown> {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { accept: o.accept, ...o.headers },
    signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > o.maxBytes) throw new Error(`response too large (${length} bytes)`);
  const text = await response.text();
  if (Buffer.byteLength(text) > o.maxBytes) throw new Error('response too large');
  return JSON.parse(text) as unknown;
}
