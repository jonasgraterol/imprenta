// Guardia de tokens de Instagram (Facebook Login for Business).
// El token de usuario de larga duración dura ~60 días y, sin SDK, hay que renovarlo a mano con
// fb_exchange_token mientras siga vivo: un token caducado ya no se puede renovar y obliga a reconectar.
// Fuente: developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived (1-ene-2027).
import type { Store } from './store.ts';
import type { Notifier } from './types.ts';
import { DEFAULT_GRAPH_VERSION, graphError, type InstagramCredentials } from './adapters/instagram.ts';
import { TokenError, type Fetch } from './adapters/adapter.ts';

export interface TokenGuardOptions {
  appId: string;
  appSecret: string;
  fetch?: Fetch;
  now?: () => Date;
  graphVersion?: string;
  /** Renovar cuando falten menos de estos días. Con 10 días de margen hay varias pasadas para reintentar. */
  renewWithinDays?: number;
}

const DAY = 86_400_000;

export type GuardOutcome = 'sin_credenciales' | 'no_caduca' | 'vigente' | 'renovado' | 'frenado';

export async function guardInstagramToken(store: Store, notifier: Notifier, projectId: string, o: TokenGuardOptions): Promise<GuardOutcome> {
  const creds = store.getCredentials<InstagramCredentials>(projectId, 'instagram');
  if (!creds) return 'sin_credenciales';
  if (creds.tokenExpiresAt === null) return 'no_caduca';

  const now = (o.now ?? (() => new Date()))();
  const expires = new Date(creds.tokenExpiresAt).getTime();
  if (expires <= now.getTime()) {
    await brakeForToken(store, notifier, projectId, 'el token de Instagram caducó: hay que reconectar la cuenta');
    return 'frenado';
  }
  if (expires - now.getTime() > (o.renewWithinDays ?? 10) * DAY) return 'vigente';

  const url = new URL(`https://graph.facebook.com/${o.graphVersion ?? DEFAULT_GRAPH_VERSION}/oauth/access_token`);
  url.search = new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: o.appId, client_secret: o.appSecret, fb_exchange_token: creds.accessToken }).toString();
  const res = await (o.fetch ?? fetch)(url);
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: { code?: number; error_subcode?: number; message?: string } };
  if (!res.ok || json.error || !json.access_token) {
    const err = graphError(json.error ?? { message: `HTTP ${res.status}` });
    if (err instanceof TokenError) {
      await brakeForToken(store, notifier, projectId, `no se pudo renovar el token de Instagram (${err.message})`);
      return 'frenado';
    }
    // Falla transitoria: queda margen, se reintenta en la próxima pasada.
    store.log(projectId, null, 'token_renovacion_fallida', err.message);
    return 'vigente';
  }
  const expiresIn = json.expires_in ?? 60 * 86_400;
  store.setCredentials(projectId, 'instagram', {
    ...creds,
    accessToken: json.access_token,
    tokenIssuedAt: now.toISOString(),
    tokenExpiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(),
  } satisfies InstagramCredentials);
  store.log(projectId, null, 'token_renovado', 'instagram');
  return 'renovado';
}

export async function brakeForToken(store: Store, notifier: Notifier, projectId: string, message: string): Promise<void> {
  store.setBrake(projectId, true, `token: ${message}`);
  await safeNotify(store, notifier, { projectId, kind: 'token', message });
}

export async function safeNotify(store: Store, notifier: Notifier, event: Parameters<Notifier['notify']>[0]): Promise<void> {
  try {
    await notifier.notify(event);
    store.log(event.projectId, event.pieceId ?? null, 'aviso', `${event.kind}: ${event.message}`);
  } catch (e) {
    // Un aviso que no sale no puede tumbar la cola, pero queda en el registro.
    store.log(event.projectId, event.pieceId ?? null, 'aviso_fallido', `${event.kind}: ${event.message} — ${(e as Error).message}`);
  }
}
