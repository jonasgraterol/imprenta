// Avisos al director. El canal definitivo lo decide el director; mientras tanto: webhook genérico o consola.
import type { Notifier } from './types.ts';
import type { Fetch } from './adapters/adapter.ts';

export class ConsoleNotifier implements Notifier {
  async notify(e: Parameters<Notifier['notify']>[0]): Promise<void> {
    console.error(`[AVISO ${e.kind}] proyecto=${e.projectId}${e.pieceId ? ` pieza=${e.pieceId}` : ''}: ${e.message}`);
  }
}

/** POST JSON a una URL (Slack/Discord/Telegram vía puente, n8n, etc.). */
export class WebhookNotifier implements Notifier {
  private readonly url: string;
  private readonly fetch: Fetch;
  constructor(url: string, fetchImpl: Fetch = fetch) {
    this.url = url;
    this.fetch = fetchImpl;
  }
  async notify(e: Parameters<Notifier['notify']>[0]): Promise<void> {
    const res = await this.fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...e, text: `[Imprenta · ${e.kind}] ${e.message}` }) });
    if (!res.ok) throw new Error(`webhook de avisos respondió HTTP ${res.status}`);
  }
}

export class MultiNotifier implements Notifier {
  private readonly all: Notifier[];
  constructor(all: Notifier[]) {
    this.all = all;
  }
  async notify(e: Parameters<Notifier['notify']>[0]): Promise<void> {
    const results = await Promise.allSettled(this.all.map((n) => n.notify(e)));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length === results.length) throw (failed[0] as PromiseRejectedResult).reason;
  }
}
