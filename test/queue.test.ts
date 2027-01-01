import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { PublishQueue } from '../src/queue.ts';
import { QuotaError, RejectedError, TokenError, type PlatformAdapter } from '../src/adapters/adapter.ts';
import type { Payload } from '../src/types.ts';
import { RecordingNotifier } from './helpers.ts';

const igPayload: Payload = { platform: 'instagram', data: { format: 'image', caption: 'c', media: [{ path: '/x.jpg', kind: 'image', mimeType: 'image/jpeg' }] } };

function fakeAdapter(behave: (n: number) => Promise<{ platformId: string }> | { platformId: string }) {
  let calls = 0;
  const adapter: PlatformAdapter = {
    platform: 'instagram',
    publish: async () => behave(++calls),
  };
  return { adapter, calls: () => calls };
}

function setup(behave: Parameters<typeof fakeAdapter>[0]) {
  const store = new Store(':memory:');
  store.addProject('p1', 'proyecto 1');
  const notifier = new RecordingNotifier();
  const fa = fakeAdapter(behave);
  const queue = new PublishQueue(store, notifier, [fa.adapter]);
  return { store, notifier, queue, calls: fa.calls };
}

test('con_aprobacion: nada sale hasta que el director aprueba; lo publicado queda en el registro con su id', async () => {
  const { store, queue, calls } = setup((n) => ({ platformId: `ig-${n}` }));
  const piece = store.enqueue('p1', igPayload);
  await queue.tick();
  assert.equal(calls(), 0);
  assert.equal(store.getPiece(piece.id).status, 'pendiente');

  queue.approve(piece.id);
  const r = await queue.tick();
  assert.deepEqual(r.published, [piece.id]);
  const done = store.getPiece(piece.id);
  assert.equal(done.status, 'publicada');
  assert.equal(done.platformId, 'ig-1');
  assert.ok(done.publishedAt);
  assert.deepEqual(
    store.events('p1').filter((e) => e.pieceId === piece.id).map((e) => e.kind),
    ['encolada', 'aprobada', 'publicando', 'publicada'],
  );
});

test('automatico: la cola aprueba y publica sin esperar a nadie', async () => {
  const { store, queue } = setup(() => ({ platformId: 'ig-1' }));
  store.setMode('p1', 'automatico');
  const piece = store.enqueue('p1', igPayload);
  await queue.tick();
  assert.equal(store.getPiece(piece.id).status, 'publicada');
});

test('freno: con el freno activo no se envía nada; al soltarlo reanuda', async () => {
  const { store, queue, calls } = setup(() => ({ platformId: 'ig-1' }));
  store.setMode('p1', 'automatico');
  const piece = store.enqueue('p1', igPayload);
  store.setBrake('p1', true, 'director');
  const r = await queue.tick();
  assert.deepEqual(r.braked, ['p1']);
  assert.equal(calls(), 0);
  assert.equal(store.getPiece(piece.id).status, 'pendiente');

  store.setBrake('p1', false);
  await queue.tick();
  assert.equal(calls(), 1);
  assert.equal(store.getPiece(piece.id).status, 'publicada');
});

test('freno: se relee antes de cada envío (frenar a mitad de pasada corta lo que falta)', async () => {
  let store!: Store;
  const s = setup((n) => {
    store.setBrake('p1', true, 'director a mitad de pasada');
    return { platformId: `ig-${n}` };
  });
  store = s.store;
  store.setMode('p1', 'automatico');
  const a = store.enqueue('p1', igPayload);
  const b = store.enqueue('p1', igPayload);
  await s.queue.tick();
  assert.equal(store.getPiece(a.id).status, 'publicada');
  assert.equal(store.getPiece(b.id).status, 'aprobada');
  assert.equal(s.calls(), 1);
});

test('token inválido: frena el proyecto, avisa y no reintenta', async () => {
  const { store, queue, notifier, calls } = setup(() => {
    throw new TokenError('Graph 190/460: contraseña cambiada');
  });
  store.setMode('p1', 'automatico');
  const a = store.enqueue('p1', igPayload);
  store.enqueue('p1', igPayload);
  await queue.tick();
  await queue.tick();
  assert.equal(calls(), 1, 'una sola llamada: ni la segunda pieza ni la segunda pasada reintentan');
  const project = store.getProject('p1');
  assert.equal(project.braked, true);
  assert.match(project.brakeReason ?? '', /token/);
  assert.equal(store.getPiece(a.id).status, 'aprobada', 'no salió: sigue en cola para cuando se reconecte');
  assert.deepEqual(notifier.events.map((e) => e.kind), ['token']);
});

test('pieza rechazada por la plataforma: queda fallida y genera aviso', async () => {
  const { store, queue, notifier } = setup(() => {
    throw new RejectedError('contenedor X: ERROR');
  });
  store.setMode('p1', 'automatico');
  const piece = store.enqueue('p1', igPayload);
  const r = await queue.tick();
  assert.deepEqual(r.failed, [piece.id]);
  const p = store.getPiece(piece.id);
  assert.equal(p.status, 'fallida');
  assert.match(p.error ?? '', /ERROR/);
  assert.equal(notifier.events.length, 1);
  assert.equal(notifier.events[0].kind, 'fallida');
  assert.equal(notifier.events[0].pieceId, piece.id);
  assert.equal(store.getProject('p1').braked, false, 'un rechazo no frena el proyecto');
});

test('tope de publicación: la pieza espera en cola, sin aviso ni fallo', async () => {
  const { store, queue, notifier, calls } = setup(() => {
    throw new QuotaError('tope 50/50');
  });
  store.setMode('p1', 'automatico');
  const a = store.enqueue('p1', igPayload);
  store.enqueue('p1', igPayload);
  const r = await queue.tick();
  assert.equal(calls(), 1, 'con el cupo agotado no se intenta la segunda');
  assert.deepEqual(r.deferred, [a.id]);
  assert.equal(store.getPiece(a.id).status, 'aprobada');
  assert.equal(notifier.events.length, 0);
});

test('interrumpida a mitad de envío: no se reenvía (evita duplicar), queda fallida y avisa', async () => {
  const { store, queue, notifier, calls } = setup(() => ({ platformId: 'x' }));
  const piece = store.enqueue('p1', igPayload);
  queue.approve(piece.id);
  store.transition(piece.id, 'aprobada', 'publicando'); // simula un proceso que murió aquí
  const ids = await queue.recoverInterrupted();
  assert.deepEqual(ids, [piece.id]);
  await queue.tick();
  assert.equal(calls(), 0);
  assert.equal(store.getPiece(piece.id).status, 'fallida');
  assert.equal(notifier.events[0].kind, 'interrumpida');
  queue.retry(piece.id);
  await queue.tick();
  assert.equal(store.getPiece(piece.id).status, 'publicada');
});

test('un canal de avisos caído no tumba la cola y queda en el registro', async () => {
  const { store, queue, notifier } = setup(() => {
    throw new RejectedError('rechazo');
  });
  notifier.fail = true;
  store.setMode('p1', 'automatico');
  store.enqueue('p1', igPayload);
  await queue.tick();
  assert.ok(store.events('p1').some((e) => e.kind === 'aviso_fallido'));
});

test('los proyectos no se mezclan: el freno de uno no para al otro', async () => {
  const { store, queue } = setup(() => ({ platformId: 'x' }));
  store.addProject('p2', 'proyecto 2');
  store.setMode('p1', 'automatico');
  store.setMode('p2', 'automatico');
  const a = store.enqueue('p1', igPayload);
  const b = store.enqueue('p2', igPayload);
  store.setBrake('p1', true);
  await queue.tick();
  assert.notEqual(store.getPiece(a.id).status, 'publicada');
  assert.equal(store.getPiece(b.id).status, 'publicada');
});
