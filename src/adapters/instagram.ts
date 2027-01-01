// Instagram Graph API con Facebook Login for Business (cuenta Professional vinculada a una Página).
// Flujo: leer content_publishing_limit → crear contenedor(es) → esperar status_code FINISHED → media_publish.
import type { InstagramPayload, MediaRef, Payload } from '../types.ts';
import type { MediaHost } from '../media.ts';
import { QuotaError, RejectedError, TokenError, realSleep, type Fetch, type PlatformAdapter, type PublishContext, type PublishResult, type Sleep } from './adapter.ts';

export interface InstagramCredentials {
  igUserId: string;
  accessToken: string;
  /** ISO. Token de usuario de larga duración (~60 días): la guardia lo renueva antes. */
  tokenIssuedAt: string;
  /** ISO, o null si es un token de Página de larga duración, que no caduca por tiempo. */
  tokenExpiresAt: string | null;
}

export interface InstagramOptions {
  getCredentials: (projectId: string) => InstagramCredentials | null;
  media: MediaHost;
  fetch?: Fetch;
  sleep?: Sleep;
  /** Versión fijada de Graph API. Cada versión dura al menos 2 años; subirla es un cambio revisado. */
  graphVersion?: string;
  /** Meta pide consultar una vez por minuto, como mucho 5 minutos. */
  pollIntervalMs?: number;
  pollAttempts?: number;
}

// Última versión según la doc de Facebook Login, leída el 1-ene-2027.
export const DEFAULT_GRAPH_VERSION = 'v27.0';

interface GraphError {
  code?: number;
  error_subcode?: number;
  message?: string;
}

export class InstagramAdapter implements PlatformAdapter {
  readonly platform = 'instagram' as const;
  private readonly fetch: Fetch;
  private readonly sleep: Sleep;
  private readonly base: string;
  private readonly pollIntervalMs: number;
  private readonly pollAttempts: number;
  private readonly opts: InstagramOptions;

  constructor(opts: InstagramOptions) {
    this.opts = opts;
    this.fetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? realSleep;
    this.base = `https://graph.facebook.com/${opts.graphVersion ?? DEFAULT_GRAPH_VERSION}`;
    this.pollIntervalMs = opts.pollIntervalMs ?? 60_000;
    this.pollAttempts = opts.pollAttempts ?? 5;
  }

  async publish(payload: Payload, ctx: PublishContext): Promise<PublishResult> {
    if (payload.platform !== 'instagram') throw new Error('payload no es de Instagram');
    const data = payload.data;
    validate(data);
    const creds = this.opts.getCredentials(ctx.projectId);
    if (!creds) throw new TokenError('el proyecto no tiene credenciales de Instagram');

    await this.checkLimit(creds);

    const hosted: Array<{ remove(): Promise<void> }> = [];
    const host = async (m: MediaRef): Promise<string> => {
      const h = await this.opts.media.host(m);
      hosted.push(h);
      return h.url;
    };

    try {
      const containerId = await this.createContainer(creds, data, host);
      await this.waitFinished(creds, containerId);
      const published = await this.call<{ id: string }>(creds, 'POST', `/${creds.igUserId}/media_publish`, { creation_id: containerId });
      const info = await this.call<{ permalink?: string }>(creds, 'GET', `/${published.id}`, { fields: 'permalink' }).catch(() => ({ permalink: undefined }));
      return { platformId: published.id, platformUrl: info.permalink };
    } finally {
      // Meta ya descargó el archivo (o falló): la URL pública no tiene por qué seguir viva.
      await Promise.allSettled(hosted.map((h) => h.remove()));
    }
  }

  private async checkLimit(creds: InstagramCredentials): Promise<void> {
    const res = await this.call<{ data?: Array<{ quota_usage?: number; config?: { quota_total?: number } }> }>(
      creds,
      'GET',
      `/${creds.igUserId}/content_publishing_limit`,
      { fields: 'quota_usage,config' },
    );
    const row = res.data?.[0];
    const used = row?.quota_usage ?? 0;
    const total = row?.config?.quota_total;
    // No suponemos el tope (la doc dice 50 en un lugar y 100 en otro): lo leemos.
    if (total !== undefined && used >= total) throw new QuotaError(`tope de publicación alcanzado: ${used}/${total} en 24 h`);
  }

  private async createContainer(creds: InstagramCredentials, data: InstagramPayload, host: (m: MediaRef) => Promise<string>): Promise<string> {
    const caption: Record<string, string> = data.caption ? { caption: data.caption } : {};
    const post = (params: Record<string, string>) => this.call<{ id: string }>(creds, 'POST', `/${creds.igUserId}/media`, params).then((r) => r.id);
    const [first] = data.media;

    switch (data.format) {
      case 'image':
        return post({ image_url: await host(first), ...caption });
      case 'reel':
        return post({ media_type: 'REELS', video_url: await host(first), ...caption });
      case 'story':
        return first.kind === 'image'
          ? post({ media_type: 'STORIES', image_url: await host(first) })
          : post({ media_type: 'STORIES', video_url: await host(first) });
      case 'carousel': {
        const children: string[] = [];
        for (const m of data.media) {
          const id =
            m.kind === 'image'
              ? await post({ is_carousel_item: 'true', image_url: await host(m) })
              : await post({ is_carousel_item: 'true', media_type: 'VIDEO', video_url: await host(m) });
          await this.waitFinished(creds, id);
          children.push(id);
        }
        return post({ media_type: 'CAROUSEL', children: children.join(','), ...caption });
      }
    }
  }

  private async waitFinished(creds: InstagramCredentials, containerId: string): Promise<void> {
    for (let attempt = 0; attempt < this.pollAttempts; attempt++) {
      if (attempt > 0) await this.sleep(this.pollIntervalMs);
      const { status_code, status } = await this.call<{ status_code?: string; status?: string }>(creds, 'GET', `/${containerId}`, { fields: 'status_code,status' });
      if (status_code === 'FINISHED' || status_code === 'PUBLISHED') return;
      if (status_code === 'ERROR' || status_code === 'EXPIRED') throw new RejectedError(`contenedor ${containerId}: ${status_code}${status ? ` (${status})` : ''}`);
    }
    throw new RejectedError(`contenedor ${containerId} no terminó de procesarse en ${this.pollAttempts} consultas`);
  }

  private async call<T>(creds: InstagramCredentials, method: 'GET' | 'POST', path: string, params: Record<string, string>): Promise<T> {
    const body = new URLSearchParams({ ...params, access_token: creds.accessToken });
    const res =
      method === 'GET'
        ? await this.fetch(`${this.base}${path}?${body}`)
        : await this.fetch(`${this.base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const json = (await res.json().catch(() => ({}))) as { error?: GraphError } & T;
    if (!res.ok || json.error) throw graphError(json.error ?? { message: `HTTP ${res.status}` });
    return json;
  }
}

/** Código 190 = token inválido (subcódigos 458, 460, 463, 467, 492). Nunca se reintenta. */
export function graphError(e: GraphError): Error {
  const detail = `Graph ${e.code ?? '?'}${e.error_subcode ? `/${e.error_subcode}` : ''}: ${e.message ?? 'error'}`;
  if (e.code === 190) return new TokenError(detail);
  if (e.code === 4 || e.code === 17 || e.code === 32 || e.code === 613) return new QuotaError(detail);
  return new RejectedError(detail);
}

function validate(d: InstagramPayload): void {
  if (d.media.length === 0) throw new RejectedError('la pieza no trae medios');
  for (const m of d.media) {
    if (m.kind === 'image' && m.mimeType !== 'image/jpeg') throw new RejectedError(`Instagram solo acepta imágenes JPEG (${m.path} es ${m.mimeType})`);
  }
  if (d.format === 'carousel' && (d.media.length < 2 || d.media.length > 20)) throw new RejectedError('un carrusel lleva entre 2 y 20 ítems');
  if (d.format !== 'carousel' && d.media.length !== 1) throw new RejectedError(`el formato ${d.format} lleva un solo medio`);
  if ((d.format === 'image') && d.media[0].kind !== 'image') throw new RejectedError('el formato image necesita una imagen');
  if (d.format === 'reel' && d.media[0].kind !== 'video') throw new RejectedError('un Reel necesita un video');
}
