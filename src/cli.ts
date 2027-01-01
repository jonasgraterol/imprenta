// CLI de la tubería. Los secretos se leen de .env o de stdin, nunca de argumentos (quedarían en el historial).
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Store } from './store.ts';
import { PublishQueue } from './queue.ts';
import { InstagramAdapter, type InstagramCredentials } from './adapters/instagram.ts';
import { YouTubeAdapter, type YouTubeCredentials } from './adapters/youtube.ts';
import type { PlatformAdapter } from './adapters/adapter.ts';
import { S3MediaHost } from './media.ts';
import { ConsoleNotifier, MultiNotifier, WebhookNotifier } from './notify.ts';
import { guardInstagramToken } from './tokens.ts';
import type { Notifier, Payload, PublishMode } from './types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = (k: string): string | undefined => process.env[k] || undefined;
const need = (k: string): string => {
  const v = env(k);
  if (!v) throw new Error(`falta la variable ${k} (ver .env.example)`);
  return v;
};

function openStore(): Store {
  const path = env('IMPRENTA_DB') ?? './data/imprenta.db';
  mkdirSync(dirname(path), { recursive: true });
  return new Store(path);
}

function notifier(): Notifier {
  const url = env('NOTIFY_WEBHOOK_URL');
  return url ? new MultiNotifier([new WebhookNotifier(url), new ConsoleNotifier()]) : new ConsoleNotifier();
}

function adapters(store: Store): PlatformAdapter[] {
  const list: PlatformAdapter[] = [];
  if (env('MEDIA_S3_ENDPOINT')) {
    list.push(
      new InstagramAdapter({
        getCredentials: (p) => store.getCredentials<InstagramCredentials>(p, 'instagram'),
        graphVersion: env('META_GRAPH_VERSION'),
        media: new S3MediaHost({
          endpoint: need('MEDIA_S3_ENDPOINT'),
          bucket: need('MEDIA_S3_BUCKET'),
          region: env('MEDIA_S3_REGION') ?? 'auto',
          accessKeyId: need('MEDIA_S3_ACCESS_KEY_ID'),
          secretAccessKey: need('MEDIA_S3_SECRET_ACCESS_KEY'),
        }),
      }),
    );
  }
  if (env('GOOGLE_CLIENT_ID')) {
    list.push(
      new YouTubeAdapter({
        clientId: need('GOOGLE_CLIENT_ID'),
        clientSecret: need('GOOGLE_CLIENT_SECRET'),
        getCredentials: (p) => store.getCredentials<YouTubeCredentials>(p, 'youtube'),
      }),
    );
  }
  return list;
}

function stdinSecret(): string {
  const s = readFileSync(0, 'utf8').trim();
  if (!s) throw new Error('el secreto se pasa por stdin');
  return s;
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...a] = argv;
  const store = openStore();
  const n = notifier();
  const queue = new PublishQueue(store, n, adapters(store));

  switch (cmd) {
    case 'project:add':
      console.log(store.addProject(a[0], a[1] ?? a[0]));
      return;
    case 'project:mode':
      store.setMode(a[0], a[1] as PublishMode);
      return;
    case 'brake':
      store.setBrake(a[0], a[1] !== 'off', a.slice(2).join(' ') || undefined);
      console.log(store.getProject(a[0]));
      return;
    case 'enqueue':
      console.log(store.enqueue(a[0], JSON.parse(readFileSync(a[1], 'utf8')) as Payload).id);
      return;
    case 'approve':
      queue.approve(a[0]);
      return;
    case 'retry':
      queue.retry(a[0]);
      return;
    case 'creds:instagram': {
      // uso: echo "$TOKEN" | npm run cli -- creds:instagram <proyecto> <ig-user-id> <expira ISO | never>
      const expires = a[2] === 'never' ? null : new Date(a[2] ?? Date.now() + 60 * 86_400_000).toISOString();
      store.setCredentials(a[0], 'instagram', { igUserId: a[1], accessToken: stdinSecret(), tokenIssuedAt: new Date().toISOString(), tokenExpiresAt: expires } satisfies InstagramCredentials);
      return;
    }
    case 'creds:youtube':
      store.setCredentials(a[0], 'youtube', { refreshToken: stdinSecret() } satisfies YouTubeCredentials);
      return;
    case 'status': {
      const project = store.getProject(a[0]);
      console.log(project);
      for (const p of store.listPieces(a[0])) console.log(`${p.status.padEnd(10)} ${p.platform.padEnd(9)} ${p.id} ${p.platformId ?? ''} ${p.error ?? ''}`);
      return;
    }
    case 'log':
      for (const e of store.events(a[0])) console.log(`${e.at} ${e.kind.padEnd(22)} ${e.pieceId ?? '-'} ${e.detail ?? ''}`);
      return;
    case 'run': {
      const once = a.includes('--once');
      await queue.recoverInterrupted();
      do {
        if (env('META_APP_ID')) {
          for (const p of store.listProjects()) await guardInstagramToken(store, n, p.id, { appId: need('META_APP_ID'), appSecret: need('META_APP_SECRET'), graphVersion: env('META_GRAPH_VERSION') });
        }
        const r = await queue.tick();
        if (r.published.length || r.failed.length || r.deferred.length) console.log(new Date().toISOString(), JSON.stringify(r));
        if (!once) await new Promise((res) => setTimeout(res, 60_000));
      } while (!once);
      return;
    }
    default:
      console.log('comandos: project:add | project:mode | brake <p> on|off | enqueue <p> <payload.json> | approve | retry | creds:instagram | creds:youtube | status | log | run [--once]');
  }
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
