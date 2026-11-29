import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createApp } from '../server/app.js';

async function fixture(t, options = {}) {
  const server = createApp({ config: { provider: 'ollama', model: 'fixture' },
    reply: async () => ({ text: 'Respuesta del fixture', truncated: false }),
    tts: { synthesize: async () => { throw new Error('Sin motor de prueba'); } }, ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await fetch(base + '/api/voice/link').then(r => r.json());
  const post = (path, body, viewer = false) => fetch(base + path, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(viewer ? { Authorization: `Bearer ${token}` } : {}),
  }, body: JSON.stringify(body) });
  const log = () => fetch(base + '/api/conversation').then(r => r.json());
  return { base, post, log, token };
}

test('pregunta de visor y respuesta quedan visibles al control aunque falle TTS; comandos y PC no duplican', async t => {
  const f = await fixture(t);
  const response = await f.post('/api/voice/ask', { text: '¿Qué ves?' }, true);
  assert.equal(response.status, 200);
  const snapshot = await f.log();
  assert.deepEqual(snapshot.messages.map(m => [m.role, m.text, m.source]), [
    ['user', '¿Qué ves?', 'viewer'], ['assistant', 'Respuesta del fixture', 'viewer'],
  ]);
  await f.post('/api/voice/ask', { text: 'baila la Macarena' }, true);
  assert.equal((await f.log()).messages.at(-1).command, 'dance');
  const body = { requestId: 'request-control-1', message: 'Hola desde PC' };
  await f.post('/api/chat', body); await f.post('/api/chat', body);
  const messages = (await f.log()).messages;
  assert.equal(messages.length, 6); assert.equal(new Set(messages.map(m => m.id)).size, 6);
  assert.equal(messages.at(-2).source, 'pc');
  assert.equal((await fetch(f.base + '/api/conversation', { headers: { Origin: 'https://evil.example' } })).status, 403);
  const remote = await new Promise(resolve => {
    httpRequest(f.base + '/api/conversation', { headers: { Host: '192.168.1.20', Authorization: `Bearer ${f.token}` } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    }).end();
  });
  assert.equal(remote, 403);
  const state = await fetch(f.base + '/api/presentation').then(r => r.json());
  assert.deepEqual(Object.keys(state).sort(), ['animation', 'phase', 'revision', 'sessionId']);
  await f.post('/api/reset', {}); assert.deepEqual((await f.log()).messages, []);
});

test('pregunta se publica durante espera; cancelar descarta respuesta tardía y admite recuperación', async t => {
  let started, release;
  const begun = new Promise(resolve => { started = resolve; });
  let first = true;
  const f = await fixture(t, { reply: async () => {
    if (!first) return { text: 'Recuperada' };
    first = false; started(); return new Promise(resolve => { release = resolve; });
  } });
  const pending = f.post('/api/voice/ask', { text: 'Pregunta pendiente' }, true);
  await begun;
  const messages = (await f.log()).messages;
  assert.equal(messages.length, 1); assert.equal(messages[0].text, 'Pregunta pendiente');
  assert.equal((await f.post('/api/voice/ask', { text: 'Concurrente' }, true)).status, 409);
  await f.post('/api/cancel', { requestId: messages[0].id.replace(/-user$/, '') });
  release({ text: 'Antigua' }); assert.equal((await pending).status, 499);
  assert.equal((await f.log()).messages.length, 1);
  await f.post('/api/voice/ask', { text: 'De nuevo' }, true);
  assert.equal((await f.log()).messages.at(-1).text, 'Recuperada');
});

test('registro en memoria se acota a 40 mensajes y cambiar proveedor lo limpia', async t => {
  const config = { provider: 'ollama', model: 'fixture' };
  const f = await fixture(t, { config, configs: { ollama: config }, models: async () => ['fixture'] });
  for (let i = 0; i < 24; i++) await f.post('/api/chat', { requestId: `command-transcript-${i}`, message: 'baila' });
  assert.equal((await f.log()).messages.length, 40);
  await f.post('/api/provider', { provider: 'ollama', model: 'fixture' });
  assert.deepEqual((await f.log()).messages, []);
});

test('respuesta sin receptor de sonido conectado conserva texto y no anuncia spoken', async t => {
  let synthesis = 0;
  const f = await fixture(t, { tts: { synthesize: async () => { synthesis++; return Buffer.alloc(100); } } });
  const response = await f.post('/api/voice/ask', { text: 'Hola' }, true);
  const result = await response.json();
  assert.equal(result.spoken, false); assert.match(result.voiceError, /sonido.*no está conectado/);
  assert.equal(synthesis, 0); assert.equal((await f.log()).messages.at(-1).text, 'Respuesta del fixture');
});
