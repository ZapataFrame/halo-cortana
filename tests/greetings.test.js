import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server/app.js';
import { parseCommand } from '../server/commands.js';
const WAV = Buffer.alloc(44 + 44100 * 2);
async function fixture(t, extra = {}) {
  let llm = 0; const texts = [];
  const synthesize = async text => { texts.push(text); return WAV; };
  const app = createApp({ config: { provider: 'ollama', model: 'fixture' }, reply: async () => { llm++; return { text: 'Fixture' }; },
    tts: { synthesize }, relayOptions: { delayMs: 20, readyTimeoutMs: 500 }, ...extra });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const { token } = await fetch(base + '/api/voice/link').then(r => r.json());
  const auth = { Authorization: `Bearer ${token}` };
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const state = () => fetch(base + '/api/presentation').then(r => r.json());
  async function connect() {
    const ac = new AbortController();
    const response = await fetch(base + '/api/voice/events', { headers: { ...auth, 'X-Voice-Client': 'greeting-viewer-1' }, signal: ac.signal });
    const pump = (async () => {
      const reader = response.body.getReader(); let text = '';
      while (!ac.signal.aborted) {
        const { value, done } = await reader.read(); if (done) return;
        text += new TextDecoder().decode(value); let end;
        while ((end = text.indexOf('\n\n')) >= 0) {
          const cue = JSON.parse(text.slice(6, end)); text = text.slice(end + 2);
          if (cue.phase === 'prepared') await post('/api/voice/ready', { clientId: 'greeting-viewer-1', speechId: cue.speechId }, auth);
        }
      }
    })().catch(error => { if (!ac.signal.aborted) throw error; });
    t.after(async () => { ac.abort(); await pump; });
  }
  return { post, state, auth, connect, texts, llm: () => llm };
}

test('saludos personalizados preservan nombres y acentos, admiten variantes y no interpretan preguntas o código', () => {
  for (const phrase of ['un saludo a', 'salúdame a', 'saluda a', 'mándale un saludo a', 'envíale un saludo a', 'dale un saludo a', 'un saludo para', 'quiero un saludo para']) {
    assert.deepEqual(parseCommand(`Hey Cortana, ${phrase} María José, por favor.`), { type: 'greet', recipient: 'María José' });
  }
  assert.deepEqual(parseCommand("saluda a Ana y O’Connor"), { type: 'greet', recipient: 'Ana y O’Connor' });
  for (const phrase of ['¿Puedes mandar un saludo a Ana?', 'saluda a', 'saluda a <script>', 'saluda a Ana, y baila', 'saluda a https://example.com', 'un saludo a ' + 'a'.repeat(81)]) {
    assert.equal(parseCommand(phrase), null);
  }
});

test('visor habla el saludo sin LLM; wave comienza solo con reproducción real y termina al detener', async t => {
  const f = await fixture(t); await f.connect();
  const response = await f.post('/api/voice/ask', { text: 'un saludo a María' }, f.auth);
  const result = await response.json();
  assert.equal(result.command, 'greet'); assert.equal(result.spoken, true); assert.match(result.reply, /María/);
  assert.equal(f.llm(), 0); assert.match(f.texts[0], /María/);
  assert.equal((await f.state()).animation, 'idle');
  const playing = { clientId: 'greeting-viewer-1', speechId: result.speechId, playing: true };
  assert.equal((await f.post('/api/voice/playback', playing, f.auth)).status, 200);
  const current = await f.state(); assert.equal(current.phase, 'speaking'); assert.equal(current.animation, 'wave');
  await f.post('/api/voice/playback', playing, f.auth); assert.equal((await f.state()).revision, current.revision);
  assert.equal((await f.post('/api/voice/ask', { text: 'saluda a Ana' }, f.auth)).status, 409);
  assert.equal((await f.post('/api/stt/session', { captureId: 'greet-mic-1', action: 'reserve' })).status, 409);
  await f.post('/api/voice/stop', {}, f.auth); assert.equal((await f.state()).animation, 'idle');
  assert.equal((await f.post('/api/voice/playback', playing, f.auth)).status, 409);
});

test('saludo escrito es idempotente y su voz en PC activa wave; otro gesto manual no se borra al parar voz', async t => {
  const f = await fixture(t);
  const body = { requestId: 'greet-pc-01', message: 'salúdame a Pedro' };
  const result = await (await f.post('/api/chat', body)).json(); assert.equal(result.command, 'greet');
  assert.equal((await (await f.post('/api/chat', body)).json()).cached, true);
  assert.equal(f.llm(), 0); assert.equal(f.texts.length, 0); assert.equal((await f.state()).animation, 'idle');
  const speechId = 'greet-speech-pc';
  assert.equal((await f.post('/api/tts', { requestId: body.requestId, speechId })).status, 200);
  await f.post('/api/tts/playback', { speechId, playing: true });
  assert.equal((await f.state()).animation, 'wave');
  await f.post('/api/animation', { animation: 'nod' });
  await f.post('/api/tts/playback', { speechId, playing: false });
  assert.equal((await f.state()).animation, 'nod');
});

test('cancelar síntesis de saludo no mueve la mano; recuperación y origen siguen protegidos', async t => {
  let started, release; const began = new Promise(resolve => { started = resolve; }); let first = true;
  const f = await fixture(t, { tts: { synthesize: async (_text, signal) => {
    if (!first) return WAV;
    first = false; started(); return new Promise((resolve, reject) => {
      release = resolve; signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
    });
  } } });
  await f.connect();
  assert.equal((await f.post('/api/voice/ask', { text: 'saluda a Ana' }, { ...f.auth, Origin: 'https://evil.example' })).status, 403);
  const pending = f.post('/api/voice/ask', { text: 'saluda a Ana' }, f.auth); await began;
  await f.post('/api/performance/stop', {}); release(WAV);
  assert.equal((await (await pending).json()).spoken, false); assert.equal((await f.state()).animation, 'idle');
  const next = await (await f.post('/api/voice/ask', { text: 'saluda a Pedro' }, f.auth)).json(); assert.equal(next.spoken, true);
});
