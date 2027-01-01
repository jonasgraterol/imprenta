// Storage de medios para Instagram: Meta descarga el archivo desde una URL pública.
// La implementación S3-compatible sirve para Cloudflare R2, AWS S3, Supabase Storage (S3), MinIO, etc.
// Sube con PUT prefirmado y entrega un GET prefirmado que caduca: el bucket nunca es público.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { MediaRef } from './types.ts';
import type { Fetch } from './adapters/adapter.ts';

export interface HostedMedia {
  url: string;
  remove(): Promise<void>;
}

export interface MediaHost {
  host(media: MediaRef): Promise<HostedMedia>;
}

export interface S3Config {
  /** p. ej. https://<cuenta>.r2.cloudflarestorage.com o https://s3.us-east-1.amazonaws.com */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Vida de la URL de lectura. Los contenedores de IG caducan a las 24 h; 1 h sobra para la descarga. */
  urlTtlSeconds?: number;
  prefix?: string;
}

export class S3MediaHost implements MediaHost {
  private readonly cfg: S3Config;
  private readonly fetch: Fetch;
  private readonly now: () => Date;

  constructor(cfg: S3Config, fetchImpl: Fetch = fetch, now: () => Date = () => new Date()) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.now = now;
  }

  async host(media: MediaRef): Promise<HostedMedia> {
    const key = `${this.cfg.prefix ?? 'ig'}/${randomUUID()}${extname(media.path)}`;
    const bytes = await readFile(media.path);
    const put = await this.fetch(this.presign('PUT', key, 900), { method: 'PUT', body: bytes, headers: { 'content-type': media.mimeType } });
    if (!put.ok) throw new Error(`no se pudo subir ${media.path} al storage: HTTP ${put.status}`);
    return {
      url: this.presign('GET', key, this.cfg.urlTtlSeconds ?? 3600),
      remove: async () => {
        await this.fetch(this.presign('DELETE', key, 900), { method: 'DELETE' });
      },
    };
  }

  /** AWS Signature V4 con query string (path-style). */
  presign(method: string, key: string, expires: number): string {
    const url = new URL(this.cfg.endpoint);
    const host = url.host;
    const path = `/${this.cfg.bucket}/${key.split('/').map(encodeRfc3986).join('/')}`;
    return presignV4({ method, host, path, region: this.cfg.region, accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey, expires, now: this.now(), protocol: url.protocol });
  }
}

export interface PresignInput {
  method: string;
  host: string;
  /** Ya codificado. */
  path: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expires: number;
  now: Date;
  protocol?: string;
  service?: string;
}

export function presignV4(i: PresignInput): string {
  const service = i.service ?? 's3';
  const amzDate = i.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${i.region}/${service}/aws4_request`;
  const query: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${i.accessKeyId}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(i.expires)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const canonicalQuery = query
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [i.method, i.path, canonicalQuery, `host:${i.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${i.secretAccessKey}`, day);
  const kRegion = hmac(kDate, i.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `${i.protocol ?? 'https:'}//${i.host}${i.path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function encodeRfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}
