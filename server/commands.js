import { matchWakeWord } from './wake-word.js';

// Gramática cerrada: el LLM nunca decide ni ejecuta estas acciones.
const dances = new Map([
  ['gangnam style', 'gangnam_style'], ['gangnam', 'gangnam_style'],
  ['baile coreano', 'gangnam_style'],
  ['hip hop', 'hip_hop'], ['hip-hop', 'hip_hop'], ['hiphop', 'hip_hop'],
  ['macarena', 'macarena'], ['la macarena', 'macarena'],
  ['twerk', 'twerk'], ['twerking', 'twerk'],
  ['perreo', 'twerk'],
]);

const gestures = new Map([
  ['saluda', 'wave'], ['saludame', 'wave'],
  ['asiente', 'nod'], ['di que si', 'nod'],
  ['niega con la cabeza', 'shake_head'], ['di que no', 'shake_head'],
  ['piensa', 'think'], ['haz el gesto de pensar', 'think'],
  ['pon las manos en la cadera', 'hands_on_hips'], ['manos en la cadera', 'hands_on_hips'],
  ['escucha', 'listen'], ['ponte en pose de escucha', 'listen'],
  ['haz el gesto de explicar', 'explain'], ['ponte en pose de explicar', 'explain'],
  ['cambia de postura', 'shift_weight'], ['cambia de posicion', 'shift_weight'],
  ['vuelve al modo automatico', 'idle'], ['modo automatico', 'idle'],
]);

export function greetingReply(command) {
  return `¡Hola, ${command.recipient}! Soy Cortana. ¡Te mando un gran saludo!`;
}

function parseGreeting(value) {
  const text = value.normalize('NFC').trim().replace(/^[¡!]+/, '').replace(/[.!]+$/, '')
    .replace(/,?\s+por favor$/i, '').trim();
  const match = /^(?:un saludo|(?:quiero|dame|hazme) un saludo|sal[uú]dame|saluda|m[aá]nda(?:le)? (?:un )?saludo|env[ií]a(?:le)? (?:un )?saludo|dale un saludo)\s+(?:a|para)\s+(.+)$/iu.exec(text);
  if (!match) return null;
  const recipient = match[1].trim().replace(/ +/g, ' ');
  if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '’\-]{0,79}$/u.test(recipient)) return null;
  return { type: 'greet', recipient };
}

export function parseCommand(message) {
  const wake = matchWakeWord(message);
  const original = wake.matched ? wake.command : message;
  const greeting = parseGreeting(original);
  if (greeting) return greeting;
  let text = original.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  text = text.replace(/[.,!¡;:]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^por favor /, '').replace(/ por favor$/, '');
  if (wake.matched && !text) return { type: 'wake' };
  const gesture = gestures.get(text);
  if (gesture) return { type: 'gesture', animation: gesture };
  if (/^(?:para|detente|deten (?:el baile|la cancion|la musica|la actuacion)|deja de (?:bailar|cantar))$/.test(text)) return { type: 'stop' };
  if (/^(?:canta|cantar|canta una cancion|pon la cancion|reproduce la cancion)$/.test(text)) return { type: 'sing' };
  const dance = /^(?:baila|bailar|ponte a bailar)(?: (.+))?$/.exec(text);
  if (!dance) return null;
  if (!dance[1] || dance[1] === 'un baile') return { type: 'dance', animation: 'gangnam_style' };
  const animation = dances.get(dance[1].replace(/^(?:el baile de |el |la )/, ''));
  return animation ? { type: 'dance', animation } : { type: 'unknown-dance' };
}
