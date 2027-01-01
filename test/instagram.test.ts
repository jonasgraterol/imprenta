import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InstagramAdapter, type InstagramCredentials } from '../src/adapters/instagram.ts';
import { QuotaError, RejectedError, TokenError } from '../src/adapters/adapter.ts';
import type { MediaHost } from '../src/media.ts';
import type { InstagramPayload, Payload } from '../src/types.ts';
import { fakeFetch, json } from './helpers.ts';

const creds: InstagramCredentials = { igUserId: '17840000', accessToken: 'TKN', tokenIssuedAt: '2027-01-01T00:00:00Z', tokenExpiresAt: null };
const ctx = { projectId: 'p1', pieceId: 'x' };
const jpg = { path: '/a.jpg', kind: 'image' as const, mimeType: 'image/jpeg' };
const mp4 = { path: '/a.mp4', kind: 'video' as const, mimeType: 'video/mp4' };
const ig = (data: InstagramPayload): Payload => ({ platform: 'instagram', data });

function mediaHost() {
  const removed: string[] = [];
  let n = 0;
  const host: MediaHost = {
    host: async (m) => {
      const url = `https://media.test/${++n}${m.path}`;
      return { url, remove: async () => void removed.push(url) };
    },
  };
  return { host, removed };
}

function adapter(routes: Parameters<typeof fakeFetch>[0], sleeps: number[] = []) {
  const f = fakeFetch(routes);
  const m = mediaHost();
  const a = new InstagramAdapter({ getCredentials: () => creds, media: m.host, fetch: f.fetch, sleep: async (ms) => void sleeps.push(ms) });
  return { a, calls: f.calls, removed: m.removed };
}

const limitOk: [RegExp, () => Response] = [/content_publishing_limit/, () => json({ data: [{ quota_usage: 3, config: { quota_total: 50 } }] })];

test('imagen: lee el tope, crea el contenedor, espera FINISHED, publica y limpia el storage', async () => {
  const { a, calls, removed } = adapter([
    limitOk,
    [/^POST .*\/17840000\/media$/, () => json({ id: 'C1' })],
    [/^GET .*\/C1$/, () => json({ status_code: 'FINISHED' })],
    [/media_publish/, () => json({ id: 'M1' })],
    [/^GET .*\/M1$/, () => json({ permalink: 'https://www.instagram.com/p/abc/' })],
  ]);
  const r = await a.publish(ig({ format: 'image', caption: 'hola', media: [jpg] }), ctx);
  assert.deepEqual(r, { platformId: 'M1', platformUrl: 'https://www.instagram.com/p/abc/' });
  const create = calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/media'))!;
  const params = new URLSearchParams(create.body);
  assert.equal(params.get('image_url'), 'https://media.test/1/a.jpg');
  assert.equal(params.get('caption'), 'hola');
  assert.equal(new URLSearchParams(calls.find((c) => c.url.pathname.endsWith('media_publish'))!.body).get('creation_id'), 'C1');
  assert.ok(calls[0].url.pathname.startsWith('/v27.0/'), 'usa la versión fijada de Graph');
  assert.deepEqual(removed, ['https://media.test/1/a.jpg']);
});

test('tope de 24 h alcanzado: no crea contenedor', async () => {
  const { a, calls } = adapter([[/content_publishing_limit/, () => json({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] })]]);
  await assert.rejects(a.publish(ig({ format: 'image', media: [jpg] }), ctx), QuotaError);
  assert.equal(calls.length, 1);
});

test('contenedor en ERROR: rechazada', async () => {
  const { a } = adapter([limitOk, [/^POST .*\/media$/, () => json({ id: 'C1' })], [/^GET .*\/C1$/, () => json({ status_code: 'ERROR', status: 'Error: formato' })]]);
  await assert.rejects(a.publish(ig({ format: 'reel', media: [mp4] }), ctx), RejectedError);
});

test('consulta el estado una vez por minuto, 5 veces como máximo', async () => {
  const sleeps: number[] = [];
  const { a, calls } = adapter([limitOk, [/^POST .*\/media$/, () => json({ id: 'C1' })], [/^GET .*\/C1$/, () => json({ status_code: 'IN_PROGRESS' })]], sleeps);
  await assert.rejects(a.publish(ig({ format: 'reel', media: [mp4] }), ctx), /no terminó/);
  assert.equal(calls.filter((c) => c.url.pathname.endsWith('/C1')).length, 5);
  assert.deepEqual(sleeps, [60_000, 60_000, 60_000, 60_000]);
});

test('error 190/460 (contraseña cambiada) es error de token', async () => {
  const { a } = adapter([[/content_publishing_limit/, () => json({ error: { code: 190, error_subcode: 460, message: 'password changed' } }, 400)]]);
  await assert.rejects(a.publish(ig({ format: 'image', media: [jpg] }), ctx), TokenError);
});

test('solo JPEG: un PNG se rechaza sin llamar a Meta', async () => {
  const { a, calls } = adapter([]);
  await assert.rejects(a.publish(ig({ format: 'image', media: [{ path: '/a.png', kind: 'image', mimeType: 'image/png' }] }), ctx), /JPEG/);
  assert.equal(calls.length, 0);
});

test('carrusel: crea cada ítem, espera los videos y arma el contenedor con children', async () => {
  let n = 0;
  const { a, calls } = adapter([
    limitOk,
    [/^POST .*\/17840000\/media$/, (c) => json({ id: new URLSearchParams(c.body).get('media_type') === 'CAROUSEL' ? 'CAR' : `K${++n}` })],
    [/^GET .*\/(K\d|CAR)$/, () => json({ status_code: 'FINISHED' })],
    [/media_publish/, () => json({ id: 'M9' })],
    [/^GET .*\/M9$/, () => json({})],
  ]);
  const r = await a.publish(ig({ format: 'carousel', caption: 'c', media: [jpg, mp4, jpg] }), ctx);
  assert.equal(r.platformId, 'M9');
  const posts = calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/media')).map((c) => new URLSearchParams(c.body));
  assert.equal(posts.length, 4);
  assert.equal(posts[1].get('media_type'), 'VIDEO');
  assert.equal(posts[0].get('is_carousel_item'), 'true');
  assert.equal(posts[3].get('children'), 'K1,K2,K3');
});

test('story con video usa media_type STORIES', async () => {
  const { a, calls } = adapter([limitOk, [/^POST .*\/media$/, () => json({ id: 'C1' })], [/^GET .*\/C1$/, () => json({ status_code: 'FINISHED' })], [/media_publish/, () => json({ id: 'S1' })], [/^GET .*\/S1$/, () => json({})]]);
  await a.publish(ig({ format: 'story', media: [mp4] }), ctx);
  const p = new URLSearchParams(calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/media'))!.body);
  assert.equal(p.get('media_type'), 'STORIES');
  assert.ok(p.get('video_url'));
});
