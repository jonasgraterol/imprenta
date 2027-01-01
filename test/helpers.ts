import type { Fetch } from '../src/adapters/adapter.ts';
import type { Notifier } from '../src/types.ts';

export interface Call {
  method: string;
  url: URL;
  body: string;
  headers: Headers;
}

type Handler = (c: Call) => Response | Promise<Response>;

/** fetch falso: cada ruta `MÉTODO host/path` responde con su handler, en orden de registro. */
export function fakeFetch(routes: Array<[RegExp, Handler]>): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    let body = '';
    if (typeof init?.body === 'string') body = init.body;
    else if (init?.body instanceof URLSearchParams) body = init.body.toString();
    const call = { method, url, body, headers: new Headers(init?.headers) };
    calls.push(call);
    const key = `${method} ${url.host}${url.pathname}`;
    for (const [re, h] of routes) if (re.test(key)) return h(call);
    throw new Error(`ruta sin handler: ${key}`);
  };
  return { fetch: f as Fetch, calls };
}

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

export class RecordingNotifier implements Notifier {
  events: Array<Parameters<Notifier['notify']>[0]> = [];
  fail = false;
  async notify(e: Parameters<Notifier['notify']>[0]): Promise<void> {
    if (this.fail) throw new Error('canal caído');
    this.events.push(e);
  }
}

export const noSleep = async (): Promise<void> => {};
