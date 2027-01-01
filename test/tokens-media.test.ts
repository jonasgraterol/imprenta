import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { guardInstagramToken } from '../src/tokens.ts';
import { presignV4 } from '../src/media.ts';
import type { InstagramCredentials } from '../src/adapters/instagram.ts';
import { RecordingNotifier, fakeFetch, json } from './helpers.ts';

const NOW = new Date('2027-03-01T00:00:00Z');
const DAY = 86_400_000;

function setup(expiresInDays: number | null) {
  const store = new Store(':memory:');
  store.addProject('p1', 'proyecto 1');
  store.setCredentials('p1', 'instagram', {
    igUserId: '1',
    accessToken: 'OLD',
    tokenIssuedAt: new Date(NOW.getTime() - 50 * DAY).toISOString(),
    tokenExpiresAt: expiresInDays === null ? null : new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
  } satisfies InstagramCredentials);
  return { store, notifier: new RecordingNotifier() };
}

test('token con margen: no se toca', async () => {
  const { store, notifier } = setup(30);
  const f = fakeFetch([]);
  assert.equal(await guardInstagramToken(store, notifier, 'p1', { appId: 'a', appSecret: 's', fetch: f.fetch, now: () => NOW }), 'vigente');
  assert.equal(f.calls.length, 0);
});

test('token de Página que no caduca: no se toca', async () => {
  const { store, notifier } = setup(null);
  assert.equal(await guardInstagramToken(store, notifier, 'p1', { appId: 'a', appSecret: 's', fetch: fakeFetch([]).fetch, now: () => NOW }), 'no_caduca');
});

test('faltan menos de 10 días: renueva con fb_exchange_token y guarda el token nuevo', async () => {
  const { store, notifier } = setup(5);
  const f = fakeFetch([[/oauth\/access_token/, () => json({ access_token: 'NEW', expires_in: 5_184_000 })]]);
  assert.equal(await guardInstagramToken(store, notifier, 'p1', { appId: 'a', appSecret: 's', fetch: f.fetch, now: () => NOW }), 'renovado');
  assert.equal(f.calls[0].url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(f.calls[0].url.searchParams.get('fb_exchange_token'), 'OLD');
  const c = store.getCredentials<InstagramCredentials>('p1', 'instagram')!;
  assert.equal(c.accessToken, 'NEW');
  assert.equal(c.tokenExpiresAt, new Date(NOW.getTime() + 60 * DAY).toISOString());
});

test('token ya caducado: frena y avisa (no se puede renovar un token caducado)', async () => {
  const { store, notifier } = setup(-1);
  assert.equal(await guardInstagramToken(store, notifier, 'p1', { appId: 'a', appSecret: 's', fetch: fakeFetch([]).fetch, now: () => NOW }), 'frenado');
  assert.equal(store.getProject('p1').braked, true);
  assert.equal(notifier.events[0].kind, 'token');
});

test('renovación con error 190 (acceso revocado): frena y avisa', async () => {
  const { store, notifier } = setup(5);
  const f = fakeFetch([[/oauth\/access_token/, () => json({ error: { code: 190, error_subcode: 458, message: 'app not installed' } }, 400)]]);
  assert.equal(await guardInstagramToken(store, notifier, 'p1', { appId: 'a', appSecret: 's', fetch: f.fetch, now: () => NOW }), 'frenado');
  assert.equal(store.getProject('p1').braked, true);
});

test('firma S3 V4: reproduce el ejemplo oficial de AWS para URL prefirmada', () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = presignV4({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    expires: 86400,
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});
