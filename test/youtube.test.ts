import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { YouTubeAdapter } from '../src/adapters/youtube.ts';
import { RejectedError, TokenError } from '../src/adapters/adapter.ts';
import type { Payload } from '../src/types.ts';
import { fakeFetch, json } from './helpers.ts';

let dir: string;
let video: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'imprenta-yt-'));
  video = join(dir, 'v.mp4');
  writeFileSync(video, Buffer.alloc(1234, 1));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const payload = (): Payload => ({
  platform: 'youtube',
  data: {
    title: 't',
    description: 'd',
    media: { path: video, kind: 'video', mimeType: 'video/mp4' },
    privacyStatus: 'public',
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: true,
    hasPaidProductPlacement: false,
  },
});
const ctx = { projectId: 'p1', pieceId: 'x' };
const tokenOk: [RegExp, () => Response] = [/oauth2\.googleapis\.com\/token/, () => json({ access_token: 'AT' })];
const session: [RegExp, () => Response] = [/^POST .*\/upload\/youtube\/v3\/videos$/, () => new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=U1' } })];
const put: [RegExp, () => Response] = [/^PUT .*\/upload\/youtube\/v3\/videos$/, () => json({ id: 'VID' })];

function adapter(routes: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(routes);
  return { a: new YouTubeAdapter({ clientId: 'cid', clientSecret: 'cs', getCredentials: () => ({ refreshToken: 'RT' }), fetch: f.fetch, sleep: async () => {} }), calls: f.calls };
}

test('subida reanudable con los cuatro campos fijados de forma explícita, y espera a processed', async () => {
  let polls = 0;
  const { a, calls } = adapter([tokenOk, session, put, [/youtube\/v3\/videos$/, () => json({ items: [{ status: { uploadStatus: ++polls < 3 ? 'uploaded' : 'processed' } }] })]]);
  const r = await a.publish(payload(), ctx);
  assert.deepEqual(r, { platformId: 'VID', platformUrl: 'https://www.youtube.com/watch?v=VID', note: undefined });
  const init = calls.find((c) => c.method === 'POST' && c.url.pathname.includes('/upload/'))!;
  assert.equal(init.url.searchParams.get('uploadType'), 'resumable');
  assert.equal(init.headers.get('x-upload-content-length'), '1234');
  assert.equal(init.headers.get('authorization'), 'Bearer AT');
  const body = JSON.parse(init.body);
  assert.deepEqual(body.status, { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  assert.deepEqual(body.paidProductPlacementDetails, { hasPaidProductPlacement: false });
  assert.match(init.url.searchParams.get('part')!, /paidProductPlacementDetails/);
  assert.equal(polls, 3);
});

test('invalid_grant al renovar: error de token', async () => {
  const { a } = adapter([[/oauth2/, () => json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400)]]);
  await assert.rejects(a.publish(payload(), ctx), TokenError);
});

test('video rechazado por YouTube: rechazada con el motivo', async () => {
  const { a } = adapter([tokenOk, session, put, [/youtube\/v3\/videos$/, () => json({ items: [{ status: { uploadStatus: 'rejected', rejectionReason: 'duplicate' } }] })]]);
  await assert.rejects(a.publish(payload(), ctx), (e: Error) => e instanceof RejectedError && /duplicate/.test(e.message));
});

test('si el corte llega a mitad de bytes, reanuda desde lo confirmado', async () => {
  let puts = 0;
  const { a, calls } = adapter([
    tokenOk,
    session,
    [
      /^PUT .*\/upload\/youtube\/v3\/videos$/,
      (c) => {
        if (c.headers.get('content-range') === 'bytes */1234') return new Response(null, { status: 308, headers: { range: 'bytes=0-499' } });
        return ++puts === 1 ? new Response('', { status: 503 }) : json({ id: 'VID' });
      },
    ],
    [/youtube\/v3\/videos$/, () => json({ items: [{ status: { uploadStatus: 'processed' } }] })],
  ]);
  await a.publish(payload(), ctx);
  const resumed = calls.filter((c) => c.method === 'PUT').at(-1)!;
  assert.equal(resumed.headers.get('content-range'), 'bytes 500-1233/1234');
});
