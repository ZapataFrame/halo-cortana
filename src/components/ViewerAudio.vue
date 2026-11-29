<script setup>
import { onMounted, onUnmounted, shallowRef, watch } from 'vue';
import { createViewerAudio } from '../services/viewer-audio.js';
import { createViewerWake } from '../services/viewer-wake.js';
const props = defineProps({ token: String, settingsOpen: Boolean });
const emit = defineEmits(['phase']);
const enabled = shallowRef(false), wakeEnabled = shallowRef(false), wakeError = shallowRef(false), wakePreparing = shallowRef(false);
const audioPhase = shallowRef('off'), wakePhase = shallowRef('off');
const status = shallowRef('Conectando voz y micrófono con el PC…');
const wakeDetail = shallowRef('');
let player, wake, disposed = false, suspended = false;

function syncPhase() {
  if (audioPhase.value === 'playing') emit('phase', 'speaking');
  else if (wakePhase.value === 'listening') emit('phase', 'listening');
  else if (wakePhase.value === 'processing') emit('phase', 'processing');
  else emit('phase', null);
}

function startAudio() {
  if (player) {
    if (['unlocking', 'ready', 'preparing', 'playing'].includes(audioPhase.value)) {
      return player.unlock().catch(error => { status.value = error.message; });
    }
    return player.enable();
  }
  player = createViewerAudio({ token: props.token, onState(value) {
    const wasPlaying = audioPhase.value === 'playing';
    audioPhase.value = value.phase;
    enabled.value = ['ready', 'preparing', 'playing'].includes(value.phase);
    status.value = value.detail;
    if (wasPlaying && value.phase !== 'playing') wake?.notifySpeechEnded();
    syncPhase();
  } });
  return player.enable();
}

function enable() { startAudio(); }

async function enableWake() {
  if (!props.token || disposed) return;
  wake?.stop(false); wakeError.value = false;
  wake = createViewerWake({
    token: props.token,
    isBusy: () => ['preparing', 'playing'].includes(audioPhase.value),
    onState(value) {
      wakePreparing.value = value.phase === 'preparing';
      wakeEnabled.value = ['standby', 'listening', 'processing'].includes(value.phase);
      wakeError.value = value.phase === 'error';
      wakeDetail.value = value.detail;
    },
    onPhase(phase) {
      wakePhase.value = phase || 'off';
      syncPhase();
    },
  });
  // Desbloquear audio y pedir micrófono dentro del mismo clic del usuario.
  if (!enabled.value) startAudio();
  const ready = await wake.enable();
  if (ready && !disposed && !enabled.value) startAudio();
}

function stopWake() { wake?.stop(); wakeEnabled.value = false; wakeError.value = false; wakePreparing.value = false; wakePhase.value = 'off'; syncPhase(); }
function stop() { stopWake(); player?.stop(); }
async function stopPerformance() {
  try {
    const response = await fetch('/api/voice/stop', { method: 'POST', headers: { Authorization: `Bearer ${props.token}`, 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) throw new Error();
    wakeDetail.value = 'Actuación detenida. Di «Hey Cortana» para continuar.';
  } catch { wakeDetail.value = 'No se pudo detener. Comprueba la conexión con el PC.'; }
}
watch(() => props.token, token => {
  stop(); player?.close(); player = undefined;
  if (token && !disposed) enableWake();
}, { immediate: true });
function suspend() { suspended = true; stop(); }
function resume() { if (suspended && props.token && !disposed) { suspended = false; enableWake(); } }
function unlockOnTouch(event) {
  if (!props.token || disposed || event.target?.closest('button, input, select, textarea, a')) return;
  if (wakeError.value && !wakePreparing.value) enableWake();
  else if (!enabled.value) startAudio();
}
onMounted(() => {
  window.addEventListener('pagehide', suspend); window.addEventListener('pageshow', resume);
  document.addEventListener('pointerdown', unlockOnTouch);
});
onUnmounted(() => { disposed = true; document.removeEventListener('pointerdown', unlockOnTouch); window.removeEventListener('pagehide', suspend); window.removeEventListener('pageshow', resume); wake?.stop(false); player?.close(); });
</script>

<template>
  <section v-show="settingsOpen" class="viewer-audio" aria-label="Sonido y voz del visor">
    <div class="viewer-actions">
      <button v-if="wakePreparing" @click="stopWake">Cancelar inicio del micrófono</button>
      <button v-else-if="!wakeEnabled" class="primary" :disabled="!token" @click="enableWake">Activar «Hey Cortana» (voz + mic)</button>
      <button v-else @click="stopWake">Desactivar «Hey Cortana»</button>
      <button v-if="!enabled" :disabled="!token" @click="enable">Solo activar sonido</button>
      <button v-else @click="stop">Desactivar sonido</button>
      <button v-if="enabled" @click="stopPerformance">Detener actuación</button>
    </div>
    <p role="status">{{ status }}</p>
    <p v-if="wakeDetail" role="status">{{ wakeDetail }}</p>
    <p>«Hey Cortana, baila», «baila la Macarena» o «canta». También reconoce «Ey Cortana».</p>
    <p v-if="!token">Conectando con el PC… La autorización del visor se obtiene automáticamente.</p>
  </section>
</template>

<style scoped>
.viewer-audio { width:100%; margin:20px 0; }
.viewer-actions { display:grid; gap:8px; }
p { margin:10px 0 0; overflow-wrap:anywhere; }
button { width:100%; }
</style>
