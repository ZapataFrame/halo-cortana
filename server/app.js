import { createServer } from 'node:http';
import { ANIMATIONS, hasAnimation } from '../src/services/animation-catalog.js';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { generateReply, providerHealth, localModels, checkProviderConnection, PROVIDERS } from './providers.js';
import { createTts, speechText } from './tts.js';
import { createVoiceRelay } from './voice-relay.js';
import { createWhisper, AUDIO_LIMIT, validateAudioType, validateAudio } from './stt.js';
import { matchWakeWord } from './wake-word.js';
import { parseCommand, greetingReply } from './commands.js';
import { createSongStore, SONG_LIMIT } from './song.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.glb': 'model/gltf-binary', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};

export function validateChat(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Solicitud inválida.');
  if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 2000) throw new Error('Escribe de 1 a 2000 caracteres.');
  if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.requestId)) throw new Error('Identificador de solicitud inválido.');
  return { message: body.message.trim(), requestId: body.requestId };
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Envía JSON.');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 12000) throw new Error('Solicitud demasiado grande.');
  }
  try { return JSON.parse(text); } catch { throw new Error('JSON inválido.'); }
}

function readAudio(req, signal, limit = AUDIO_LIMIT) {
  return new Promise((resolveBytes, reject) => {
    const chunks = []; let size = 0;
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); signal.removeEventListener('abort', abort); };
    const error = () => { cleanup(); reject(new Error('STT_INVALID_AUDIO')); };
    const abort = () => { cleanup(); req.resume(); reject(new Error('STT_CANCELLED')); };
    const data = chunk => {
      size += chunk.length;
      if (size > limit) { cleanup(); req.resume(); reject(new Error('STT_AUDIO_TOO_LARGE')); }
      else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolveBytes(Buffer.concat(chunks)); };
    req.on('data', data); req.on('end', end); req.on('error', error);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function createApp({ config, configs = { [config.provider]: config }, models = localModels, root = resolve('dist'), port = 3000, httpsPort = null, reply = generateReply, health = providerHealth, check = checkProviderConnection, checkTimeoutMs = 8000, timeoutMs = 60000, readAsset = readFile, tts = createTts(), ttsTimeoutMs = tts.timeoutMs || 20000, speechLeaseMs = 15000, stt = createWhisper(), sttTimeoutMs = 30000, captureLeaseMs = 35000, wakeLeaseMs = 15000, animationMs, relayOptions, songs = createSongStore() } = {}) {
  const sessionId = randomUUID();
  let revision = 0, chatGeneration = 0, phase = 'idle', animation = 'idle', active = null, history = [];
  const completed = new Map();
  let transcript = [];
  function recordUser(requestId, text, source) {
    if (transcript.some(message => message.id === `${requestId}-user`)) return;
    transcript = [...transcript, { id: `${requestId}-user`, role: 'user', text, source }].slice(-40);
    revision++;
  }
  function recordAnswer(requestId, result) {
    const source = transcript.find(message => message.id === `${requestId}-user`)?.source || 'pc';
    transcript = [...transcript.filter(message => message.id !== requestId), {
      id: requestId, role: 'assistant', text: result.reply, source,
      model: result.model, elapsedMs: result.elapsedMs, truncated: result.truncated, command: result.command,
    }].slice(-40);
    revision++;
  }
  let animationTimer, animationOwner;
  const relay = createVoiceRelay({ ...relayOptions, onPlayback(id, playing) {
    if (speech?.id !== id) return;
    const audible = Boolean(playing || speech.pcPlaying);
    if (audible) startSpeechGesture(speech);
    if (!audible && speech.playing && speech.owner !== 'pc') { stopSpeech(); return; }
    if (speech.playing !== audible) { speech.playing = audible; revision++; }
  } });
  let speech;
  function stopSpeech() {
    relay.stop();
    if (!speech) return;
    if (animationOwner === speech.id) setAnimation('idle');
    speech.controller.abort(); clearTimeout(speech.timer); speech = undefined; revision++;
  }
  function renewSpeech(ms = speechLeaseMs) {
    clearTimeout(speech.timer);
    speech.timer = setTimeout(stopSpeech, ms); speech.timer.unref();
  }
  let capture;
  let viewerListening;
  function stopViewerListening() {
    if (!viewerListening) return;
    clearTimeout(viewerListening.timer); viewerListening = undefined; revision++;
  }
  function startViewerListening() {
    clearTimeout(viewerListening?.timer);
    const created = !viewerListening;
    viewerListening = { timer: setTimeout(stopViewerListening, wakeLeaseMs) };
    viewerListening.timer.unref();
    if (created) revision++;
  }
  function stopCapture() {
    stopViewerListening();
    if (!capture) return;
    capture.controller.abort(); clearTimeout(capture.timer); capture = undefined; revision++;
  }
  const state = () => ({ sessionId, revision, phase: capture?.stage === 'recording' || viewerListening ? 'listening'
    : capture?.stage === 'transcribing' ? 'processing' : speech?.playing ? 'speaking' : phase, animation });
  const setPhase = value => { phase = value; revision++; };
  const localWrite = (req, res) => {
    if (!LOCAL.has(req.socket.remoteAddress)) { json(res, 403, { error: 'El chat se controla desde el PC en localhost.' }); return false; }
    const host = req.headers.host || '';
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)) { json(res, 403, { error: 'Abre el control mediante localhost.' }); return false; }
    if (req.headers.origin && req.headers.origin !== `http://${host}` && req.headers.origin !== `https://${host}`) { json(res, 403, { error: 'Origen no permitido.' }); return false; }
    return true;
  };
  function setAnimation(value, owner = null) {
    clearTimeout(animationTimer); animation = value; animationOwner = owner; revision++;
    if (value !== 'idle') {
      animationTimer = setTimeout(() => { animation = 'idle'; animationOwner = null; revision++; }, animationMs ?? ANIMATIONS[value].manualSeconds * 1000);
      animationTimer.unref();
    }
  }
  function startSpeechGesture(token) {
    if (token.waveOnPlayback && !token.waveStarted) {
      token.waveStarted = true; setAnimation('wave', token.id);
    }
  }
  function remember(requestId, message, result) {
    history.push({ role: 'user', content: message }, { role: 'assistant', content: result.reply });
    history = history.slice(-12);
    recordAnswer(requestId, result);
    completed.set(requestId, { message, result });
    if (completed.size > 20) completed.delete(completed.keys().next().value);
  }
  async function runCommand(command, message, requestId, req, res) {
    let answer, speechId;
    const start = performance.now();
    if (command.type === 'sing') {
      if (!relay.listenerCount) throw new Error('Activa el sonido en un visor antes de decir «canta», o usa «Probar canción» en el PC.');
      const token = { id: randomUUID(), requestId, controller: new AbortController(), prepared: false, playing: false };
      speech = token; renewSpeech(15000);
      const disconnected = () => { if (!res.writableEnded && speech === token) stopSpeech(); };
      res.on('close', disconnected);
      try {
        const { audio } = await songs.read();
        if (speech !== token || token.controller.signal.aborted) throw new Error('Reproducción cancelada.');
        token.prepared = true; relay.prepare(token.id, audio);
        const scheduled = await relay.schedule(token.id);
        if (speech !== token || token.controller.signal.aborted) throw new Error('Reproducción cancelada.');
        const delay = Math.max(0, scheduled.startAt - scheduled.serverNow);
        renewSpeech(delay + scheduled.durationMs + 500);
        speechId = token.id; answer = 'Reproduciendo la canción preparada en el PC.';
      } catch (error) { if (speech === token) stopSpeech(); throw error; }
      finally { res.off('close', disconnected); }
    } else if (command.type === 'greet') {
      answer = greetingReply(command);
    } else if (command.type === 'dance') {
      setAnimation(command.animation); answer = `Bailando ${ANIMATIONS[command.animation].label}.`;
    } else if (command.type === 'gesture') {
      setAnimation(command.animation);
      answer = command.animation === 'idle' ? 'Modo automático. Sigo la conversación.' : `Movimiento: ${ANIMATIONS[command.animation].label}.`;
    } else if (command.type === 'stop') {
      stopSpeech(); setAnimation('idle'); answer = 'Actuación detenida.';
    } else if (command.type === 'wake') {
      answer = 'Aquí estoy. Puedes pedirme «baila la Macarena», «canta» o hacerme una pregunta.';
    } else {
      answer = 'Puedo bailar Gangnam Style, Hip Hop, Macarena y Twerk. Dime, por ejemplo, «baila Hip Hop».';
    }
    setPhase('responded');
    const result = { reply: answer, transcript: message, command: command.type, spoken: Boolean(speechId),
      ...(speechId ? { speechId } : {}), provider: 'local-command', model: 'Comando local', truncated: false,
      elapsedMs: Math.round(performance.now() - start), ...state() };
    remember(requestId, message, result);
    return result;
  }
  function sttFailure(error, timedOut, cancelled) {
    const details = {
      STT_NOT_CONFIGURED: [503, 'Falta instalar reconocimiento local. Ejecuta npm run setup:stt en el PC.'],
      STT_AUDIO_TOO_LARGE: [413, 'La grabación supera 2 MiB. Graba una frase más corta.'],
      STT_AUDIO_TOO_LONG: [413, 'La grabación supera 16 segundos. Graba una frase más corta.'],
      STT_INVALID_AUDIO: [400, 'El audio no es válido. Graba de nuevo desde el micrófono.'],
      STT_NO_SPEECH: [422, 'No se detectó voz. Acércate al micrófono y vuelve a grabar.'],
    }[error.message];
    return {
      status: timedOut ? 504 : cancelled ? 499 : details?.[0] || 502,
      body: {
        error: timedOut ? 'La transcripción tardó demasiado. Puedes escribir o volver a grabar.'
          : cancelled ? 'Transcripción cancelada.' : details?.[1] || 'No se pudo transcribir. Puedes escribir el mensaje.',
        code: timedOut ? 'STT_TIMEOUT' : cancelled ? 'STT_CANCELLED' : details ? error.message : 'STT_UNAVAILABLE',
      },
    };
  }
  function providerFailure(requestConfig, error, timedOut, cancelled) {
    const cloud = requestConfig.provider === 'ollama-cloud';
    const gemini = requestConfig.provider === 'gemini';
    const providerError = gemini ? {
      PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta GEMINI_API_KEY. Guárdala en .env del PC y reinicia el servidor.'],
      PROVIDER_HTTP_400: [502, 'INVALID_REQUEST', 'Gemini rechazó la solicitud. Revisa GEMINI_API_KEY y GEMINI_MODEL en el PC.'],
      PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'Gemini rechazó la clave API. Comprueba GEMINI_API_KEY en el PC.'],
      PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'La clave o proyecto no tiene acceso a Gemini. Revisa permisos, restricciones y disponibilidad.'],
      PROVIDER_HTTP_404: [502, 'MODEL_UNAVAILABLE', 'El modelo Gemini no está disponible. Comprueba GEMINI_MODEL en el PC.'],
      PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'Gemini alcanzó un límite de solicitudes o cuota. Revisa tu cuenta e intenta más tarde.'],
      PROVIDER_BLOCKED_RESPONSE: [502, 'BLOCKED_RESPONSE', 'Gemini no pudo entregar esa respuesta. Reformula el mensaje; el visor continúa.'],
      PROVIDER_EMPTY_RESPONSE: [502, 'EMPTY_RESPONSE', 'Gemini no devolvió texto. Reformula el mensaje o revisa el modelo y vuelve a intentar.'],
    }[error.message] : cloud ? {
      PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta OLLAMA_API_KEY. Guárdala en .env del PC y reinicia el servidor.'],
      PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'Ollama Cloud rechazó la clave. Comprueba OLLAMA_API_KEY en el PC.'],
      PROVIDER_HTTP_402: [503, 'USAGE_LIMIT', 'Ollama Cloud requiere créditos o acceso adicional para este modelo. Revisa tu cuenta; no se activan pagos desde la aplicación.'],
      PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'Tu cuenta de Ollama Cloud no tiene acceso al modelo. Revisa sus permisos y el plan gratuito disponible.'],
      PROVIDER_HTTP_404: [502, 'MODEL_UNAVAILABLE', 'El modelo cloud no está disponible. Comprueba OLLAMA_CLOUD_MODEL con el catálogo de Ollama.'],
      PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'Ollama Cloud alcanzó un límite de uso o solicitudes. Revisa tu cuota e intenta más tarde.'],
    }[error.message] : {
      PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta la clave de GPT. Añade OPENAI_API_KEY al archivo .env del PC y reinicia el servidor.'],
      PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'GPT rechazó la clave API. Comprueba OPENAI_API_KEY en el PC.'],
      PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'La cuenta API no tiene acceso al modelo seleccionado. Revisa su configuración en OpenAI Platform.'],
      PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'GPT alcanzó un límite de solicitudes o de saldo API. Revisa los límites de tu cuenta e intenta más tarde.'],
    }[error.message];
    return {
      status: timedOut ? 504 : cancelled ? 499 : providerError?.[0] || 502,
      body: {
        error: timedOut ? `El modelo tardó más de ${Math.round(timeoutMs / 1000)} s. Puedes reintentar; el visor continúa.`
          : cancelled ? 'Solicitud cancelada.' : providerError?.[2] || 'El proveedor no pudo responder. Revisa su configuración o disponibilidad.',
        code: timedOut ? 'TIMEOUT' : cancelled ? 'CANCELLED' : providerError?.[1] || 'PROVIDER_ERROR',
      },
    };
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch { json(res, 400, { error: 'Ruta inválida.' }); return; }
    try {
      if (req.method === 'POST' && pathname === '/api/voice/join') {
        // El visor abierto en el servidor se enlaza sin pasar por el control PC.
        const origin = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
        const hosts = new Set(['localhost', '127.0.0.1', '[::1]',
          ...Object.values(networkInterfaces()).flat().filter(Boolean).map(item =>
            item.family === 'IPv6' ? `[${item.address}]` : item.address)]);
        let hostname;
        try { hostname = new URL(origin).hostname; } catch { /* Rechazar Host inválido. */ }
        if (!hosts.has(hostname) || req.headers.origin !== origin ||
          req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
          json(res, 403, { error: 'Abre el visor desde la dirección del PC en tu red.' }); return;
        }
        const body = await readJson(req);
        if (!body || Array.isArray(body) || Object.keys(body).length) {
          json(res, 400, { error: 'Envía un objeto vacío.' }); return;
        }
        json(res, 200, { token: relay.token }); return;
      }
      if (req.method === 'GET' && pathname === '/api/conversation') {
        if (!localWrite(req, res)) return;
        json(res, 200, { sessionId, revision, messages: transcript }); return;
      }
      if (req.method === 'GET' && pathname === '/api/voice/link') {
        if (!localWrite(req, res)) return;
        json(res, 200, { token: relay.token }); return;
      }
      if (req.method === 'POST' && ['/api/voice/stop', '/api/performance/stop'].includes(pathname)) {
        if (pathname === '/api/voice/stop' ? !relay.authorize(req) : !localWrite(req, res)) {
          if (!res.writableEnded) json(res, 403, { error: 'Enlace de voz no autorizado.' }); return;
        }
        const body = await readJson(req);
        if (!body || Array.isArray(body) || Object.keys(body).length) { json(res, 400, { error: 'Envía un objeto vacío.' }); return; }
        stopSpeech(); stopCapture(); setAnimation('idle');
        json(res, 200, state()); return;
      }
      if (req.method === 'POST' && ['/api/voice/state', '/api/voice/wake', '/api/voice/ask'].includes(pathname)) {
        if (!relay.authorize(req)) {
          json(res, 403, { error: 'Abre el enlace de visor con voz desde el control del PC.' }); return;
        }
        if (pathname === '/api/voice/state') {
          const body = await readJson(req);
          if (!body || Array.isArray(body) || Object.keys(body).join(',') !== 'listening' || typeof body.listening !== 'boolean') {
            json(res, 400, { error: 'Estado de escucha inválido.' }); return;
          }
          if (body.listening) {
            if (active || speech || capture) { json(res, 409, { error: 'Cortana está ocupada en este momento.' }); return; }
            startViewerListening();
          } else stopViewerListening();
          json(res, 200, state()); return;
        }
        if (pathname === '/api/voice/wake') {
          if (active || speech || capture) { json(res, 409, { busy: true, matched: false, error: 'Cortana está ocupada.' }); return; }
          const token = { id: randomUUID(), stage: 'wake', controller: new AbortController() };
          capture = token;
          let timedOut = false;
          token.timer = setTimeout(() => { timedOut = true; token.controller.abort(); }, sttTimeoutMs);
          const disconnected = () => { if (!res.writableEnded && capture === token) stopCapture(); };
          res.on('close', disconnected);
          try {
            const mime = validateAudioType(req.headers['content-type']);
            if (Number(req.headers['content-length']) > AUDIO_LIMIT) throw new Error('STT_AUDIO_TOO_LARGE');
            const bytes = await readAudio(req, token.controller.signal); validateAudio(bytes, mime);
            const result = await stt.transcribe(bytes, token.controller.signal);
            if (token.controller.signal.aborted || capture !== token) throw new Error('STT_CANCELLED');
            stopCapture();
            const detected = matchWakeWord(result.text);
            if (detected.matched && !detected.command && !active && !speech) startViewerListening();
            json(res, 200, { matched: detected.matched, command: detected.command, transcript: result.text, ...state() });
          } catch (error) {
            const cancelled = token.controller.signal.aborted;
            if (capture === token) stopCapture();
            if (error.message === 'STT_NO_SPEECH') {
              if (!res.destroyed) json(res, 200, { matched: false, command: '', transcript: '', ...state() });
            } else {
              const fail = sttFailure(error, timedOut, cancelled);
              if (!res.destroyed) json(res, fail.status, fail.body);
            }
          } finally { clearTimeout(token.timer); res.off('close', disconnected); }
          return;
        }
        // POST /api/voice/ask — flujo manos libres autorizado desde el visor (STT opcional -> LLM -> TTS sincronizado).
        stopViewerListening();
        if (active || speech || capture) { json(res, 409, { error: 'Cortana está ocupada. Espera a que termine.' }); return; }
        let question = '';
        if (req.headers['content-type']?.startsWith('application/json')) {
          const body = await readJson(req);
          if (!body || Array.isArray(body) || Object.keys(body).join(',') !== 'text' || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) {
            json(res, 400, { error: 'Envía una pregunta válida de 1 a 2000 caracteres.' }); return;
          }
          question = body.text.trim();
        } else {
          const sttToken = { id: randomUUID(), stage: 'transcribing', controller: new AbortController() };
          capture = sttToken; revision++;
          let timedOut = false;
          sttToken.timer = setTimeout(() => { timedOut = true; sttToken.controller.abort(); }, sttTimeoutMs);
          const disconnected = () => { if (!res.writableEnded && capture === sttToken) stopCapture(); };
          res.on('close', disconnected);
          try {
            const mime = validateAudioType(req.headers['content-type']);
            if (Number(req.headers['content-length']) > AUDIO_LIMIT) throw new Error('STT_AUDIO_TOO_LARGE');
            const bytes = await readAudio(req, sttToken.controller.signal); validateAudio(bytes, mime);
            const result = await stt.transcribe(bytes, sttToken.controller.signal);
            if (sttToken.controller.signal.aborted || capture !== sttToken) throw new Error('STT_CANCELLED');
            stopCapture();
            question = result.text.trim().slice(0, 2000);
          } catch (error) {
            const cancelled = sttToken.controller.signal.aborted;
            if (capture === sttToken) stopCapture();
            const fail = sttFailure(error, timedOut, cancelled);
            if (!res.destroyed) json(res, fail.status, fail.body);
            return;
          } finally { clearTimeout(sttToken.timer); res.off('close', disconnected); }
        }
        if (active || speech || capture) { json(res, 409, { error: 'Cortana está ocupada. Espera a que termine.' }); return; }
        const requestId = randomUUID();
        recordUser(requestId, question, 'viewer');
        const command = parseCommand(question);
        if (command && command.type !== 'greet') {
          try { json(res, 200, await runCommand(command, question, requestId, req, res)); }
          catch (error) { if (!res.destroyed) json(res, 422, { error: error.message }); }
          return;
        }
        const controller = new AbortController();
        const requestConfig = command?.type === 'greet' ? { provider: 'local-command', model: 'Saludo local' } : config;
        const chatToken = { requestId, controller };
        active = chatToken; chatGeneration++; setPhase('processing');
        let timedOut = false;
        const chatTimer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        const disconnectedChat = () => { if (!res.writableEnded && active === chatToken) controller.abort(); };
        res.on('close', disconnectedChat);
        const started = performance.now();
        let generated, result;
        try {
          generated = command?.type === 'greet' ? { text: greetingReply(command), truncated: false }
            : await reply(requestConfig, history.slice(), question, controller.signal);
          if (controller.signal.aborted || active !== chatToken) throw new Error('CANCELLED');
          history.push({ role: 'user', content: question }, { role: 'assistant', content: generated.text });
          history = history.slice(-12);
          setPhase('responded');
          result = { ...(command?.type === 'greet' ? { command: 'greet' } : {}), transcript: question, reply: generated.text, truncated: generated.truncated, provider: requestConfig.provider, model: requestConfig.model, elapsedMs: Math.round(performance.now() - started), ...state() };
          recordAnswer(requestId, result);
          completed.set(requestId, { message: question, result });
          if (completed.size > 20) completed.delete(completed.keys().next().value);
        } catch (error) {
          if (active === chatToken) setPhase(controller.signal.aborted && !timedOut ? 'idle' : 'error');
          const fail = providerFailure(requestConfig, error, timedOut, controller.signal.aborted);
          if (!res.destroyed) json(res, fail.status, fail.body);
          return;
        } finally {
          clearTimeout(chatTimer); res.off('close', disconnectedChat);
          if (active === chatToken) active = null;
        }
        // Sin receptor conectado no anunciar una respuesta como reproducida.
        if (!relay.listenerCount) {
          if (!res.destroyed) json(res, 200, { ...result, spoken: false,
            voiceError: 'El sonido del visor no está conectado. Toca la pantalla y vuelve a preguntar.' });
          return;
        }
        // Sintetizar y programar la misma voz en los visores conectados.
        const spoken = speechText(generated.text);
        if (!spoken) { if (!res.destroyed) json(res, 200, { ...result, spoken: false }); return; }
        const speechToken = { id: randomUUID(), requestId, controller: new AbortController(), playing: false, prepared: false, waveOnPlayback: command?.type === 'greet' };
        speech = speechToken;
        let ttsTimedOut = false;
        const ttsTimer = setTimeout(() => { ttsTimedOut = true; speechToken.controller.abort(); }, ttsTimeoutMs);
        const disconnectedTts = () => { if (!res.writableEnded && speech === speechToken) stopSpeech(); };
        res.on('close', disconnectedTts);
        try {
          const audio = await tts.synthesize(spoken, speechToken.controller.signal);
          if (speechToken.controller.signal.aborted || speech !== speechToken) throw new Error('TTS_CANCELLED');
          if (!relay.listenerCount) throw new Error('VIEWER_AUDIO_DISCONNECTED');
          speechToken.prepared = true; relay.prepare(speechToken.id, audio);
          const scheduled = await relay.schedule(speechToken.id);
          if (speechToken.controller.signal.aborted || speech !== speechToken) throw new Error('TTS_CANCELLED');
          if (!relay.listenerCount) throw new Error('VIEWER_AUDIO_DISCONNECTED');
          const remainingMs = Math.max(1000, Math.ceil(Math.max(0, scheduled.startAt - scheduled.serverNow) + scheduled.durationMs + 500));
          renewSpeech(remainingMs);
          if (!res.destroyed) json(res, 200, { ...result, spoken: true, speechId: speechToken.id, ...state() });
        } catch (error) {
          if (speech === speechToken) stopSpeech();
          const detail = ttsTimedOut ? 'La voz tardó demasiado.' : error.message === 'TTS_NOT_CONFIGURED'
            ? 'Falta preparar la voz local en el PC.' : error.message === 'TTS_TOO_LONG'
              ? 'La respuesta supera dos minutos de audio.' : 'No se pudo reproducir la voz.';
          if (!res.destroyed) json(res, 200, { ...result, spoken: false, voiceError: detail, ...state() });
        } finally { clearTimeout(ttsTimer); res.off('close', disconnectedTts); }
        return;
      }
      if (await relay.handle(req, res, pathname)) return;
      if (req.method === 'GET' && pathname === '/api/presentation') { json(res, 200, state()); return; }
      if (req.method === 'GET' && pathname === '/api/tts') {
        if (!localWrite(req, res)) return;
        json(res, 200, await tts.health()); return;
      }
      if (req.method === 'GET' && pathname === '/api/song') {
        if (!localWrite(req, res)) return;
        json(res, 200, await songs.status()); return;
      }
      if (req.method === 'GET' && pathname === '/api/stt') {
        if (!localWrite(req, res)) return;
        json(res, 200, await stt.health()); return;
      }
      if (req.method === 'GET' && pathname === '/api/providers') {
        if (!localWrite(req, res)) return;
        let installed = [], detail = '';
        try { if (configs.ollama) installed = await models(configs.ollama); }
        catch { detail = 'Ollama no responde. Inicia Ollama en el PC y pulsa Actualizar modelos.'; }
        json(res, 200, { provider: config.provider, model: config.model, openaiModel: configs.openai?.model,
          geminiModel: configs.gemini?.model,
          cloudModel: configs['ollama-cloud']?.model, cloudConfigured: Boolean(configs['ollama-cloud']?.key),
          localModels: installed, detail }); return;
      }
      if (req.method === 'GET' && pathname === '/api/info') {
        const ipv4 = Object.values(networkInterfaces()).flat().filter(item => item && !item.internal && item.family === 'IPv4');
        const addresses = ipv4.map(item => `http://${item.address}:${port}/hologram`);
        const secureViewerUrls = httpsPort ? ipv4.map(item => `https://${item.address}:${httpsPort}/hologram`) : [];
        json(res, 200, { provider: config.provider, model: config.model, health: await health(config), localControl: LOCAL.has(req.socket.remoteAddress), viewerUrls: addresses, secureViewerUrls, limits: { input: 2000, historyPairs: 6, timeoutMs } }); return;
      }
      if (req.method === 'POST' && pathname.startsWith('/api/')) {
        if (!localWrite(req, res)) return;
        if (pathname === '/api/song') {
          if (active || speech || capture) { json(res, 409, { error: 'Detén la voz o el micrófono antes de cargar la canción.' }); return; }
          if (!['audio/wav', 'audio/x-wav', 'audio/mpeg'].includes(req.headers['content-type']?.split(';')[0])) {
            json(res, 400, { error: 'Selecciona un WAV o MP3.' }); return;
          }
          if (Number(req.headers['content-length']) > SONG_LIMIT) { req.resume(); json(res, 413, { error: 'La canción supera 20 MiB.' }); return; }
          const token = { id: randomUUID(), controller: new AbortController() }; speech = token; renewSpeech(30000);
          const disconnected = () => { if (!res.writableEnded && speech === token) stopSpeech(); };
          res.on('close', disconnected);
          try {
            const bytes = await readAudio(req, token.controller.signal, SONG_LIMIT);
            const result = await songs.save(bytes, token.controller.signal);
            if (speech !== token || token.controller.signal.aborted) throw new Error('Preparación de canción cancelada.');
            json(res, 200, result);
          } catch (error) {
            if (!res.destroyed) json(res, error.message === 'STT_AUDIO_TOO_LARGE' ? 413 : 422, { error: error.message === 'STT_AUDIO_TOO_LARGE' ? 'La canción supera 20 MiB.' : error.message });
          } finally { res.off('close', disconnected); if (speech === token) stopSpeech(); }
          return;
        }
        if (pathname === '/api/stt') {
          const token = capture;
          if (!token || token.id !== req.headers['x-capture-id'] || token.stage !== 'stopped') {
            json(res, 409, { error: 'La grabación ya no está activa. Graba de nuevo.' }); return;
          }
          let timedOut = false;
          clearTimeout(token.timer); token.stage = 'transcribing'; revision++;
          token.timer = setTimeout(() => { timedOut = true; token.controller.abort(); }, sttTimeoutMs);
          const disconnected = () => { if (!res.writableEnded && capture === token) stopCapture(); };
          res.on('close', disconnected);
          const started = performance.now();
          try {
            const mime = validateAudioType(req.headers['content-type']);
            if (Number(req.headers['content-length']) > AUDIO_LIMIT) throw new Error('STT_AUDIO_TOO_LARGE');
            const bytes = await readAudio(req, token.controller.signal); validateAudio(bytes, mime);
            const result = await stt.transcribe(bytes, token.controller.signal);
            if (token.controller.signal.aborted || capture !== token) throw new Error('STT_CANCELLED');
            stopCapture();
            json(res, 200, { ...result, elapsedMs: Math.round(performance.now() - started), ...state() });
          } catch (error) {
            const cancelled = token.controller.signal.aborted;
            if (capture === token) stopCapture();
            const details = {
              STT_NOT_CONFIGURED: [503, 'Falta instalar reconocimiento local. Ejecuta npm run setup:stt en el PC.'],
              STT_AUDIO_TOO_LARGE: [413, 'La grabación supera 2 MiB. Graba una frase más corta.'],
              STT_AUDIO_TOO_LONG: [413, 'La grabación supera 16 segundos. Graba una frase más corta.'],
              STT_INVALID_AUDIO: [400, 'El audio no es válido. Graba de nuevo desde el micrófono.'],
              STT_NO_SPEECH: [422, 'No se detectó voz. Acércate al micrófono y vuelve a grabar.'],
            }[error.message];
            if (!res.destroyed) json(res, timedOut ? 504 : cancelled ? 499 : details?.[0] || 502,
              { error: timedOut ? 'La transcripción tardó demasiado. Puedes escribir o volver a grabar.'
                : cancelled ? 'Transcripción cancelada.' : details?.[1] || 'No se pudo transcribir. Puedes escribir el mensaje.',
                code: timedOut ? 'STT_TIMEOUT' : cancelled ? 'STT_CANCELLED' : details ? error.message : 'STT_UNAVAILABLE' });
          } finally { clearTimeout(token.timer); res.off('close', disconnected); }
          return;
        }
        const body = await readJson(req);
        if (pathname === '/api/stt/session') {
          if (!body || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'action,captureId'
            || typeof body.captureId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.captureId)
            || !['reserve', 'start', 'stop', 'cancel'].includes(body.action)) {
            json(res, 400, { error: 'Solicitud de micrófono inválida.' }); return;
          }
          if (body.action === 'cancel') {
            if (capture?.id === body.captureId) stopCapture();
            json(res, 200, state()); return;
          }
          if (body.action === 'reserve') {
            if (active || speech || capture) { json(res, 409, { error: 'Hay una voz, grabación o respuesta en curso. Deténla antes de grabar.' }); return; }
            const token = { id: body.captureId, stage: 'preparing', controller: new AbortController() };
            capture = token; token.timer = setTimeout(stopCapture, captureLeaseMs); token.timer.unref();
            let ready;
            try { ready = await stt.health(); }
            catch { ready = { ready: false, detail: 'No se pudo preparar el reconocimiento. Puedes escribir el mensaje.' }; }
            if (capture !== token || token.controller.signal.aborted) { json(res, 499, { error: 'Preparación de micrófono cancelada.' }); return; }
            if (!ready.ready) { stopCapture(); json(res, 503, { error: ready.detail }); return; }
            token.stage = 'reserved';
          } else {
            const expected = body.action === 'start' ? 'reserved' : 'recording';
            if (capture?.id !== body.captureId || capture.stage !== expected) {
              json(res, 409, { error: 'La grabación ya no está activa. Graba de nuevo.' }); return;
            }
            capture.stage = body.action === 'start' ? 'recording' : 'stopped'; revision++;
            if (body.action === 'start') {
              clearTimeout(capture.timer); capture.timer = setTimeout(stopCapture, captureLeaseMs); capture.timer.unref();
            }
          }
          json(res, 200, state()); return;
        }
        if (pathname === '/api/engines/warmup') {
          if (!body || Array.isArray(body) || Object.keys(body).length) { json(res, 400, { error: 'Envía un objeto vacío.' }); return; }
          if (active || speech || capture) { json(res, 409, { error: 'Detén la voz, grabación o respuesta antes de preparar motores.' }); return; }
          const token = { id: randomUUID(), controller: new AbortController() }; speech = token;
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; token.controller.abort(); }, 180000);
          const disconnected = () => { if (!res.writableEnded && speech === token) stopSpeech(); };
          res.on('close', disconnected);
          const result = {};
          try {
            for (const [name, engine] of [['stt', stt], ['tts', tts]]) {
              const started = performance.now();
              try { token.controller.signal.throwIfAborted(); await engine.warmup(token.controller.signal); result[name] = { ready: true, elapsedMs: Math.round(performance.now() - started) }; }
              catch { result[name] = { ready: false, elapsedMs: Math.round(performance.now() - started), detail: 'No se pudo preparar este motor. Revisa su instalación/configuración y vuelve a intentar.' }; }
            }
            if (!res.destroyed) json(res, timedOut ? 504 : token.controller.signal.aborted ? 499 : 200,
              timedOut ? { ...result, error: 'La preparación superó tres minutos. Reduce la carga del PC y vuelve a intentar.' } : result);
          } finally { clearTimeout(timer); res.off('close', disconnected); if (speech === token) stopSpeech(); }
          return;
        }
        if (pathname === '/api/tts/schedule') {
          if (!body || Object.keys(body).join(',') !== 'speechId' || !speech?.prepared || speech.id !== body.speechId) {
            json(res, 409, { error: 'La voz ya no está disponible.' }); return;
          }
          const token = speech;
          const disconnected = () => { if (!res.writableEnded && speech === token) stopSpeech(); };
          res.on('close', disconnected);
          try {
            const scheduled = await relay.schedule(body.speechId);
            if (speech !== token) throw new Error('Reproducción cancelada.');
            renewSpeech(); json(res, 200, scheduled);
          } catch (error) { if (speech === token) stopSpeech(); if (!res.destroyed) json(res, 409, { error: error.message }); }
          finally { res.off('close', disconnected); }
          return;
        }
        if (pathname === '/api/tts' || pathname === '/api/tts/playback') {
          const playback = pathname.endsWith('/playback');
          if (!body || Array.isArray(body) || typeof body.speechId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.speechId)
            || Object.keys(body).sort().join(',') !== (playback ? 'playing,speechId' : 'requestId,speechId')
            || (playback ? typeof body.playing !== 'boolean' : typeof body.requestId !== 'string')) {
            json(res, 400, { error: 'Solicitud de voz inválida.' }); return;
          }
          if (playback) {
            if (!body.playing) {
              if (speech?.id === body.speechId) stopSpeech();
              json(res, 200, state()); return;
            }
            if (active || speech?.id !== body.speechId || !speech?.prepared) {
              json(res, 409, { error: 'La voz ya no está disponible. Pulsa Escuchar de nuevo.' }); return;
            }
            speech.pcPlaying = true; startSpeechGesture(speech);
            if (!speech.playing) { speech.playing = true; revision++; }
            renewSpeech(); json(res, 200, state()); return;
          }
          if (active || speech || capture) { json(res, 409, { error: 'Hay otra voz, micrófono o respuesta en curso. Deténla antes de escuchar.' }); return; }
          const text = body.requestId === 'voice-test'
            ? 'Hola, soy Cortana. Esta es una prueba de voz en español.' : body.requestId === 'song'
              ? 'Canción local.' : completed.get(body.requestId)?.result.reply;
          if (!text || !speechText(text)) { json(res, 404, { error: 'Esta respuesta ya no está en la conversación. Envía un mensaje nuevo.' }); return; }
          const token = { id: body.speechId, controller: new AbortController(), playing: false, prepared: false, owner: 'pc', waveOnPlayback: completed.get(body.requestId)?.result.command === 'greet' };
          speech = token;
          const started = performance.now(); let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; token.controller.abort(); }, ttsTimeoutMs);
          const disconnected = () => { if (!res.writableEnded && speech === token) stopSpeech(); };
          res.on('close', disconnected);
          try {
            const audio = body.requestId === 'song' ? (await songs.read()).audio : await tts.synthesize(speechText(text), token.controller.signal);
            if (token.controller.signal.aborted || speech !== token) throw new Error('TTS_CANCELLED');
            token.prepared = true; relay.prepare(token.id, audio); renewSpeech();
            res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store',
              'X-Synthesis-Ms': String(Math.round(performance.now() - started)) });
            res.end(audio);
          } catch (error) {
            const cancelled = token.controller.signal.aborted;
            if (speech === token) stopSpeech();
            const missing = error.message === 'TTS_NOT_CONFIGURED', tooLong = error.message === 'TTS_TOO_LONG';
            if (!res.destroyed) json(res, timedOut ? 504 : cancelled ? 499 : tooLong ? 422 : missing ? 503 : 502,
              { error: body.requestId === 'song' ? 'No se pudo leer la canción. Carga de nuevo un WAV o MP3 en el PC.' : tooLong ? 'La lectura supera dos minutos. Pide una respuesta más breve; el texto sigue disponible.' : timedOut ? 'La voz tardó demasiado. El texto sigue disponible.' : missing
                ? 'Falta preparar la voz local seleccionada. Revisa la configuración del PC y reinicia el servidor.' : 'No se pudo generar la voz. El texto sigue disponible.' });
          } finally { clearTimeout(timer); res.off('close', disconnected); }
          return;
        }
        if (pathname === '/api/provider/check') {
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
            json(res, 400, { error: 'La comprobación usa el proveedor activo del PC. Envía un objeto vacío.' }); return;
          }
          if (active) { json(res, 409, { error: 'Espera o cancela la respuesta antes de comprobar la conexión.' }); return; }
          const checkedConfig = config, generation = chatGeneration, start = performance.now();
          const signal = AbortSignal.timeout(checkTimeoutMs);
          let checked;
          try { checked = await check(checkedConfig, signal); }
          catch { checked = { ready: false, verified: false, code: signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE', detail: 'No se pudo comprobar la conexión. Intenta de nuevo.' }; }
          // Otra pestaña puede haber cambiado el proveedor o completado un chat durante el GET.
          if (config !== checkedConfig || chatGeneration !== generation) {
            json(res, 409, { error: 'El proveedor o la conversación cambió durante la prueba. Vuelve a comprobar.' }); return;
          }
          json(res, 200, { provider: checkedConfig.provider, model: checkedConfig.model,
            health: { ready: Boolean(checked.ready), verified: Boolean(checked.verified), code: checked.code, detail: checked.detail },
            elapsedMs: Math.round(performance.now() - start) }); return;
        }
        if (pathname === '/api/provider') {
          if (active) { json(res, 409, { error: 'Espera o cancela la respuesta antes de cambiar de modelo.' }); return; }
          if (!body || !PROVIDERS.includes(body.provider) || !configs[body.provider]
            || typeof body.model !== 'string' || !body.model || body.model.length > 200
            || Object.keys(body).some(key => !['provider', 'model'].includes(key))) {
            json(res, 400, { error: 'Selecciona un proveedor y modelo disponibles.' }); return;
          }
          const selected = configs[body.provider];
          if (body.provider === 'ollama') {
            let installed;
            try { installed = await models(selected); }
            catch { json(res, 503, { error: 'Ollama no responde. Inicia el servicio local y actualiza los modelos.' }); return; }
            if (!installed.includes(body.model)) { json(res, 400, { error: 'El modelo no está instalado en Ollama. Actualiza la lista.' }); return; }
          } else if (body.model !== selected.model) {
            json(res, 400, { error: body.provider === 'gemini' ? 'El modelo Gemini se configura en GEMINI_MODEL del PC.' : body.provider === 'ollama-cloud'
              ? 'El modelo cloud se configura en OLLAMA_CLOUD_MODEL del PC.'
              : 'El modelo GPT se configura en OPENAI_MODEL del PC.' }); return;
          }
          // La consulta del catálogo puede coincidir con un envío de otra pestaña.
          if (active) { json(res, 409, { error: 'Hay una respuesta en curso. Espera o cancélala.' }); return; }
          config = { ...selected, model: body.model };
          stopSpeech(); stopCapture();
          history = []; completed.clear(); transcript = []; setPhase('idle');
          json(res, 200, { provider: config.provider, model: config.model, ...state() }); return;
        }
        if (pathname === '/api/animation') {
          if (!body || Object.keys(body).length !== 1 || !hasAnimation(body.animation)) { json(res, 400, { error: 'Animación no disponible.' }); return; }
          setAnimation(body.animation);
          json(res, 200, state()); return;
        }
        if (pathname === '/api/cancel') {
          if (active && active.requestId === body.requestId) { active.controller.abort(); active = null; setPhase('idle'); }
          if (speech?.requestId === body.requestId) stopSpeech();
          json(res, 200, state()); return;
        }
        if (pathname === '/api/reset') {
          if (active) { json(res, 409, { error: 'Cancela la respuesta antes de reiniciar.' }); return; }
          stopSpeech(); stopCapture(); history = []; completed.clear(); transcript = []; setPhase('idle'); json(res, 200, state()); return;
        }
        if (pathname !== '/api/chat') { json(res, 404, { error: 'Ruta no disponible.' }); return; }
        const { message, requestId } = validateChat(body);
        if (completed.has(requestId)) {
          const cached = completed.get(requestId);
          if (cached.message !== message) { json(res, 409, { error: 'El identificador ya corresponde a otro mensaje.' }); return; }
          json(res, 200, { ...cached.result, cached: true }); return;
        }
        if (active) { json(res, 409, { error: 'Hay una respuesta en curso. Espera o cancélala.' }); return; }
        stopSpeech(); stopCapture();
        recordUser(requestId, message, 'pc');
        const command = parseCommand(message);
        if (command) {
          try { json(res, 200, await runCommand(command, message, requestId, req, res)); }
          catch (error) { if (!res.destroyed) json(res, 422, { error: error.message }); }
          return;
        }
        const controller = new AbortController();
        const requestConfig = config;
        const token = { requestId, controller };
        active = token; chatGeneration++; setPhase('processing');
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        const disconnected = () => { if (!res.writableEnded && active === token) controller.abort(); };
        res.on('close', disconnected);
        const start = performance.now();
        try {
          const generated = await reply(requestConfig, history.slice(), message, controller.signal);
          if (controller.signal.aborted || active !== token) throw new Error('CANCELLED');
          history.push({ role: 'user', content: message }, { role: 'assistant', content: generated.text });
          history = history.slice(-12);
          setPhase('responded');
          const result = { reply: generated.text, truncated: generated.truncated, provider: requestConfig.provider, model: requestConfig.model, elapsedMs: Math.round(performance.now() - start), ...state() };
          recordAnswer(requestId, result);
          completed.set(requestId, { message, result });
          if (completed.size > 20) completed.delete(completed.keys().next().value);
          if (!res.destroyed) json(res, 200, result);
        } catch (error) {
          if (active === token) setPhase(controller.signal.aborted && !timedOut ? 'idle' : 'error');
          const cloud = requestConfig.provider === 'ollama-cloud';
          const gemini = requestConfig.provider === 'gemini';
          const providerError = gemini ? {
            PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta GEMINI_API_KEY. Guárdala en .env del PC y reinicia el servidor.'],
            PROVIDER_HTTP_400: [502, 'INVALID_REQUEST', 'Gemini rechazó la solicitud. Revisa GEMINI_API_KEY y GEMINI_MODEL en el PC.'],
            PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'Gemini rechazó la clave API. Comprueba GEMINI_API_KEY en el PC.'],
            PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'La clave o proyecto no tiene acceso a Gemini. Revisa permisos, restricciones y disponibilidad.'],
            PROVIDER_HTTP_404: [502, 'MODEL_UNAVAILABLE', 'El modelo Gemini no está disponible. Comprueba GEMINI_MODEL en el PC.'],
            PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'Gemini alcanzó un límite de solicitudes o cuota. Revisa tu cuenta e intenta más tarde.'],
            PROVIDER_BLOCKED_RESPONSE: [502, 'BLOCKED_RESPONSE', 'Gemini no pudo entregar esa respuesta. Reformula el mensaje; el visor continúa.'],
            PROVIDER_EMPTY_RESPONSE: [502, 'EMPTY_RESPONSE', 'Gemini no devolvió texto. Reformula el mensaje o revisa el modelo y vuelve a intentar.'],
          }[error.message] : cloud ? {
            PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta OLLAMA_API_KEY. Guárdala en .env del PC y reinicia el servidor.'],
            PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'Ollama Cloud rechazó la clave. Comprueba OLLAMA_API_KEY en el PC.'],
            PROVIDER_HTTP_402: [503, 'USAGE_LIMIT', 'Ollama Cloud requiere créditos o acceso adicional para este modelo. Revisa tu cuenta; no se activan pagos desde la aplicación.'],
            PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'Tu cuenta de Ollama Cloud no tiene acceso al modelo. Revisa sus permisos y el plan gratuito disponible.'],
            PROVIDER_HTTP_404: [502, 'MODEL_UNAVAILABLE', 'El modelo cloud no está disponible. Comprueba OLLAMA_CLOUD_MODEL con el catálogo de Ollama.'],
            PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'Ollama Cloud alcanzó un límite de uso o solicitudes. Revisa tu cuota e intenta más tarde.'],
          }[error.message] : {
            PROVIDER_NOT_CONFIGURED: [503, 'NOT_CONFIGURED', 'Falta la clave de GPT. Añade OPENAI_API_KEY al archivo .env del PC y reinicia el servidor.'],
            PROVIDER_HTTP_401: [502, 'AUTH_ERROR', 'GPT rechazó la clave API. Comprueba OPENAI_API_KEY en el PC.'],
            PROVIDER_HTTP_403: [502, 'ACCESS_ERROR', 'La cuenta API no tiene acceso al modelo seleccionado. Revisa su configuración en OpenAI Platform.'],
            PROVIDER_HTTP_429: [503, 'RATE_LIMIT', 'GPT alcanzó un límite de solicitudes o de saldo API. Revisa los límites de tu cuenta e intenta más tarde.'],
          }[error.message];
          const status = timedOut ? 504 : controller.signal.aborted ? 499 : providerError?.[0] || 502;
          const detail = timedOut ? `El modelo tardó más de ${Math.round(timeoutMs / 1000)} s. Puedes reintentar; el visor continúa.`
            : controller.signal.aborted ? 'Solicitud cancelada.' : providerError?.[2] || 'El proveedor no pudo responder. Revisa su configuración o disponibilidad.';
          if (!res.destroyed) json(res, status, { error: detail, code: timedOut ? 'TIMEOUT' : controller.signal.aborted ? 'CANCELLED' : providerError?.[1] || 'PROVIDER_ERROR' });
        } finally {
          clearTimeout(timer); res.off('close', disconnected);
          if (active === token) active = null;
        }
        return;
      }
      if (pathname.startsWith('/api/')) { json(res, 404, { error: 'Ruta no disponible.' }); return; }
      if (!['GET', 'HEAD'].includes(req.method)) { json(res, 405, { error: 'Método no permitido.' }); return; }
      if (!['/', '/control', '/hologram'].includes(pathname) && !pathname.startsWith('/assets/') && !pathname.startsWith('/models/')) {
        json(res, 404, { error: 'Archivo no disponible.' }); return;
      }
      const target = resolve(root, ['/', '/control', '/hologram'].includes(pathname) ? 'index.html' : `.${pathname}`);
      if (!target.startsWith(root + sep)) { json(res, 403, { error: 'Ruta no permitida.' }); return; }
      if (!(await stat(target)).isFile()) throw new Error('NOT_FOUND');
      // Leer antes de enviar 200: un fallo de disco debe cerrar la respuesta con error.
      const content = req.method === 'HEAD' ? undefined : await readAsset(target);
      res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(content);
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const clientError = pathname.startsWith('/api/');
      json(res, clientError ? 400 : 404, { error: clientError ? error.message : 'Archivo no disponible.' });
    }
  });
  server.on('close', () => { clearTimeout(animationTimer); active?.controller.abort(); stopSpeech(); stopCapture(); relay.close(); tts.close?.(); stt.close?.(); });
  return server;
}
