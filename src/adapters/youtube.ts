// YouTube Data API v3: subida reanudable + consulta de videos.list hasta processed o rejected.
// El proyecto de Google va en Production (en Testing el refresh token caduca a los 7 días).
import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { Payload, YouTubePayload } from '../types.ts';
import { QuotaError, RejectedError, TokenError, realSleep, type Fetch, type PlatformAdapter, type PublishContext, type PublishResult, type Sleep } from './adapter.ts';

export interface YouTubeCredentials {
  refreshToken: string;
}

export interface YouTubeOptions {
  clientId: string;
  clientSecret: string;
  getCredentials: (projectId: string) => YouTubeCredentials | null;
  fetch?: Fetch;
  sleep?: Sleep;
  pollIntervalMs?: number;
  pollAttempts?: number;
  /** Reintentos de la parte de bytes si la conexión se corta (se reanuda desde el último byte confirmado). */
  resumeAttempts?: number;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const API_URL = 'https://www.googleapis.com/youtube/v3/videos';
const PARTS = 'snippet,status,paidProductPlacementDetails';

export class YouTubeAdapter implements PlatformAdapter {
  readonly platform = 'youtube' as const;
  private readonly fetch: Fetch;
  private readonly sleep: Sleep;
  private readonly opts: YouTubeOptions;

  constructor(opts: YouTubeOptions) {
    this.opts = opts;
    this.fetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? realSleep;
  }

  async publish(payload: Payload, ctx: PublishContext): Promise<PublishResult> {
    if (payload.platform !== 'youtube') throw new Error('payload no es de YouTube');
    const data = payload.data;
    if (data.media.kind !== 'video') throw new RejectedError('YouTube necesita un video');
    const creds = this.opts.getCredentials(ctx.projectId);
    if (!creds) throw new TokenError('el proyecto no tiene credenciales de YouTube');

    const token = await this.accessToken(creds);
    const size = (await stat(data.media.path)).size;
    const session = await this.startSession(token, data, size);
    const videoId = await this.uploadBytes(token, session, data.media.path, data.media.mimeType, size);
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const processed = await this.waitProcessed(token, videoId);
    return { platformId: videoId, platformUrl: url, note: processed ? undefined : 'subido; YouTube seguía procesando al terminar las consultas' };
  }

  private async accessToken(creds: YouTubeCredentials): Promise<string> {
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: creds.refreshToken, client_id: this.opts.clientId, client_secret: this.opts.clientSecret }),
    });
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (json.error === 'invalid_grant') throw new TokenError(`Google invalid_grant: ${json.error_description ?? 'refresh token revocado o caducado'}`);
    if (!res.ok || !json.access_token) throw new Error(`no se pudo renovar el token de Google: ${json.error ?? res.status}`);
    return json.access_token;
  }

  private async startSession(token: string, d: YouTubePayload, size: number): Promise<string> {
    const body = {
      snippet: { title: d.title, description: d.description, tags: d.tags, categoryId: d.categoryId ?? '22' },
      status: {
        privacyStatus: d.privacyStatus,
        selfDeclaredMadeForKids: d.selfDeclaredMadeForKids,
        containsSyntheticMedia: d.containsSyntheticMedia,
      },
      // Desde el 16-nov-2026 ya no tiene default: si se omite, el video queda sin declarar.
      paidProductPlacementDetails: { hasPaidProductPlacement: d.hasPaidProductPlacement },
    };
    const res = await this.fetch(`${UPLOAD_URL}?uploadType=resumable&part=${encodeURIComponent(PARTS)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-length': String(size),
        'x-upload-content-type': d.media.mimeType,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await apiError(res);
    const location = res.headers.get('location');
    if (!location) throw new Error('YouTube no devolvió la URL de sesión reanudable');
    return location;
  }

  private async uploadBytes(token: string, session: string, path: string, mime: string, size: number): Promise<string> {
    let offset = 0;
    const attempts = this.opts.resumeAttempts ?? 3;
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = Readable.toWeb(createReadStream(path, { start: offset })) as ReadableStream<Uint8Array>;
        const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': mime, 'content-length': String(size - offset) };
        if (offset > 0) headers['content-range'] = `bytes ${offset}-${size - 1}/${size}`;
        const res = await this.fetch(session, { method: 'PUT', headers, body: stream, duplex: 'half' } as RequestInit);
        if (res.ok) {
          const video = (await res.json()) as { id?: string };
          if (!video.id) throw new Error('YouTube no devolvió el id del video');
          return video.id;
        }
        if (res.status < 500) throw await apiError(res);
        throw new Error(`HTTP ${res.status} subiendo bytes`);
      } catch (e) {
        if (e instanceof TokenError || e instanceof QuotaError || e instanceof RejectedError || attempt >= attempts) throw e;
        await this.sleep(2 ** attempt * 1000);
        offset = await this.confirmedBytes(token, session, size);
      }
    }
  }

  /** Pregunta a la sesión cuántos bytes confirmó (respuesta 308 con header Range). */
  private async confirmedBytes(token: string, session: string, size: number): Promise<number> {
    const res = await this.fetch(session, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-length': '0', 'content-range': `bytes */${size}` } });
    if (res.status !== 308) return 0;
    const range = res.headers.get('range');
    const m = range?.match(/bytes=0-(\d+)/);
    return m ? Number(m[1]) + 1 : 0;
  }

  private async waitProcessed(token: string, videoId: string): Promise<boolean> {
    const attempts = this.opts.pollAttempts ?? 20;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await this.sleep(this.opts.pollIntervalMs ?? 30_000);
      const res = await this.fetch(`${API_URL}?part=status&id=${encodeURIComponent(videoId)}`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw await apiError(res);
      const json = (await res.json()) as { items?: Array<{ status?: { uploadStatus?: string; rejectionReason?: string; failureReason?: string } }> };
      const st = json.items?.[0]?.status;
      if (st?.uploadStatus === 'processed') return true;
      if (st?.uploadStatus === 'rejected') throw new RejectedError(`YouTube rechazó el video ${videoId}: ${st.rejectionReason ?? 'sin motivo'}`);
      if (st?.uploadStatus === 'failed') throw new RejectedError(`YouTube no pudo procesar el video ${videoId}: ${st.failureReason ?? 'sin motivo'}`);
      if (st?.uploadStatus === 'deleted') throw new RejectedError(`el video ${videoId} fue borrado`);
    }
    return false;
  }
}

async function apiError(res: Response): Promise<Error> {
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; errors?: Array<{ reason?: string }> } };
  const reason = json.error?.errors?.[0]?.reason ?? '';
  const detail = `YouTube HTTP ${res.status} ${reason}: ${json.error?.message ?? ''}`.trim();
  if (res.status === 401) return new TokenError(detail);
  if (res.status === 403 && /quotaExceeded|uploadLimitExceeded|rateLimitExceeded|userRateLimitExceeded/.test(reason)) return new QuotaError(detail);
  return new RejectedError(detail);
}
