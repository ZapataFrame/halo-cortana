# Arquitectura de Cortana

Decisión vigente, 2026-10-23: concentrar el prototipo en Cortana y migrar la interfaz a Vue. Sustituye los planes del simulador y la selección de avatares. Las pruebas físicas y humanas siguen aplazadas por el propietario.

## Responsabilidades

| Parte | Responsabilidad |
|---|---|
| `App.vue` | Componer control o visor según la ruta; compartir una instancia de presentación. |
| `AvatarView.vue` / `CalibrationPanel.vue` | Ciclo de vida del canvas, ajustes por navegador y controles de representación. |
| `ConversationPanel.vue` | Borrador, historial visible, coordinación de proveedor/voz y envío explícito. |
| `ProviderSettings.vue` | Catálogo, selección validada y diagnóstico. Su consulta inicial no bloquea enlaces ni voz. |
| `VoiceControls.vue` | Captura manual, preparación de motores, reproducción coordinada, volumen del PC y limpieza al salir. |
| `ViewerAudio.vue` | Enlace e inicio automático de voz/micrófono con permiso del navegador en un visor autorizado y estado de reproducción local. |
| `usePresentation` | Estado público, reconexión y preparación inicial acotada; sin reenvíos de chat. |
| `useConversation` | Peticiones, idempotencia, cancelación y descarte de entregas antiguas. |
| `src/services` | Servicios de red/audio independientes del render de Vue. |
| `src/scene` | Three.js, rig y proyección; no genera interfaz ni modifica la conversación. |
| `server` | Autoridad de conversación, selección de proveedor y reserva exclusiva de audio. |

Vue 3 + Composition API con SFC; se mantiene JavaScript ESM para reutilizar servicios probados. Dos rutas no requieren Router ni un almacén global. Three carga bajo demanda y sus instancias permanecen fuera de proxies reactivos. Las dependencias se fijan en `package.json`/`package-lock.json`; npm es el único gestor.

## Contratos que deben conservarse

- `GET /api/presentation`: solo `{sessionId,revision,phase,animation}`; público en LAN. Fases `idle|processing|responded|error|speaking|listening`; movimientos del catálogo cerrado compartido `src/services/animation-catalog.js`: `idle|wave|nod|shake_head|think|hands_on_hips|listen|explain|gangnam_style|hip_hop|macarena|twerk|shift_weight`. `animation` representa la selección manual; el visor deriva su postura automática de `phase` cuando vale `idle`. No publica conversación, audio ni claves. El audio del visor usa un canal autorizado independiente; no amplía estos cuatro campos.
- `POST /api/animation {animation}`: privado; catálogo cerrado, sin campos adicionales. Los gestos finitos expiran según su duración; posturas manuales, tras 8 s. `idle` libera la prioridad manual y el visor sigue la fase actual. Cada nueva solicitud sustituye el temporizador anterior; no se exige sincronía exacta de frames entre pantallas.
- Chat/proveedor/TTS/STT: loopback, Host y Origin local. Límite de entrada 2000 caracteres; seis pares de contexto; timeout LLM 60 s, cancelación e IDs idempotentes. Cambiar proveedor limpia historial y caché; no fallback automático.
- `GET /api/providers` enumera modelos permitidos. `POST /api/provider` valida contra ese catálogo; diagnóstico `POST /api/provider/check {}` no genera texto ni certifica cuota mediante un catálogo público.
- Dictado revisable: no envío automático. `listening` requiere captura confirmada; `speaking` requiere reproducción real. Las reservas excluyen micrófono y TTS entre controles.
- Polling: una consulta activa, timeout 2.5 s, siguiente lectura 1 s después (3 s en segundo plano). Se descartan revisiones antiguas; reinicio reconoce sesión nueva. Avisos fuera del visor cerrado.
- Calibración v1 mantiene su clave de almacenamiento, rangos y orientación. Recursos locales, materiales originales y fondo negro puro. Fullscreen/wake lock dependen del navegador.

El backend de desarrollo se monta como middleware de Vite y utiliza el mismo `createApp` que la entrega compilada. Las credenciales se cargan solo en el proceso Node; no se exponen a Vue. Producción sigue con `npm run demo` y servidor Node independiente.

## Gemini API · C-06, 2026-10-28

Se incorpora un adaptador REST nativo en `server/providers.js`, compartido por desarrollo y producción, sin dependencias nuevas. Usa `generateContent` con `systemInstruction` y contexto `user/model`; la clave viaja en `x-goog-api-key` al origen fijo de Google, con redirecciones desactivadas. No se aceptan URL ni credenciales desde Vue. El modelo configurable por backend aparece en el catálogo permitido del control.

La respuesta toma texto del primer candidato y descarta partes marcadas como pensamiento. Se conservan cancelación, timeout, idempotencia y limpieza del contexto al cambiar proveedor. Bloqueos, respuestas vacías, clave ausente, permisos, modelo y cuota producen errores en español sin exponer el cuerpo del proveedor. Piper, Whisper y el contrato público de presentación se mantienen.

El diagnóstico autenticado consulta `models.get`; confirma metadatos y soporte de `generateContent`, sin certificar cuota de generación. La configuración local por sí sola no acredita conexión. Referencias oficiales: [generación](https://ai.google.dev/api/generate-content), [metadatos](https://ai.google.dev/api/models), [claves](https://ai.google.dev/gemini-api/docs/api-key) y [modelo seleccionado](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite).

Verificación: 96 pruebas y build correctos. Las pruebas HTTP usan respuestas controladas de Google para validar contrato, errores, privacidad, cambios de proveedor, cancelación y recuperación; no acreditan generación real. Control renderizado en escritorio y 390×844, diagnóstico y envío sin clave comprobados: [escritorio](evidence/C-06-gemini-desktop.jpg), [vertical](evidence/C-06-gemini-vertical.jpg). Falta clave propia para probar conversación real con Gemini; la validación humana y física continúa aplazada.

## Voz Cortana · C-08, 2026-10-28

La petición explícita de integrar la muestra RVC añade `createTts` como selección de backend (`piper|rvc`). RVC compone el adaptador Piper existente y un worker Python con su propio entorno, sin incorporar paquetes al Python global. El segundo worker llama a la conversión sobre arrays en memoria; resamplea a PCM16 mono/22 050 Hz y valida duración/salida. Las rutas de pesos e índice se configuran solo en `.env`; no se exponen a Vue ni se aceptan desde peticiones.

El worker admite CPU o CUDA explícitos e índice opcional solo con tasa cero configurada. Verifica los hashes de HuBERT/RMVPE, usa carga restringida para los pesos de voz y no descarga recursos en ejecución. La exclusión TTS/STT, cancelación, descarte de resultados y cierre de procesos reutilizan el transporte existente. RVC amplía la preparación a 90 s por su coste CPU; el control acota su espera a 93 s. Un fallo conserva el texto y el control manual, sin fallback automático. Contratos, configuración y evidencia real en [voz PC](VOZ_PC.md).

## Movimiento corporal

`motion-player` mantiene un solo mixer con mezcla de 0.35 s y descarta finalizaciones de acciones que ya no son actuales. Escucha confirmada selecciona `listen`; espera de ≥0.6 s, `think`; reproducción real, `explain`. Un gesto manual tiene prioridad temporal y vuelve a la fase vigente al terminar. En reposo conversacional hay un cambio de apoyo tras 18 s. Asentimiento y negación son manuales; los cuatro bailes también aceptan comandos explícitos mediante la gramática cerrada de C-15; el LLM no elige acciones a partir de texto libre.

El 2026-11-19 se habilitan por petición del propietario los bailes manuales `gangnam_style` (7.8 s), `hip_hop` (15.77 s) y `macarena` (8.23 s) horneados en `cortana-motion.json` desde curvas Mixamo extraídas con retargeting de cuerpo completo y apoyo al suelo, además de `twerk` (15.2 s; clip `Twerking` original del GLB sin duplicar en el paquete horneado). Comparten mixer, prioridad y retorno; no entran en las fases automáticas ni alteran la envolvente de encuadre de los nueve clips conversacionales.

El generador adapta dos clips CC0 de torso de Quaternius, curvas Mixamo para el baile manual y añade curvas propias/IK sobre el rig existente. Se conservan el GLB, las texturas, la calibración y el fondo negro. Diagnóstico, catálogo, procedencia y límites de revisión: [animaciones](ANIMACIONES.md). El modelo no tiene morph targets faciales; sincronización labial y arte final siguen fuera de este incremento. Los LLM conversan; no reciben herramientas ni controlan dispositivos.

Referencias de implementación: [SFC de Vue](https://vuejs.org/guide/scaling-up/sfc.html), [composables](https://vuejs.org/guide/reusability/composables.html), [sistema de animación de Three](https://threejs.org/manual/en/animation-system.html).

## Voz en el visor · C-12, 2026-11-18

`server/voice-relay.js` conserva únicamente el WAV de la lectura activa. Un token por sesión, obtenido automáticamente por el visor con `POST /api/voice/join {}` (Origin exacto, Host de interfaz local/loopback y JSON vacío), autoriza sus rutas de tiempo, SSE, preparación y audio. No publica historial ni da control del chat al visor. Reiniciar invalida el token; detener elimina el WAV y cancela las salidas.

El PC y cada visor decodifican la misma lectura antes de programar una fecha común. La espera por participantes es acotada; conexiones nuevas no reanudan una lectura pasada. Web Audio estima el desfase con el servidor y programa `AudioBufferSourceNode`; una entrega demasiado tardía se descarta. `speaking` depende del inicio de reproducción, no de la síntesis ni del mero horario. No se garantiza sincronía acústica entre dispositivos distintos.

La preparación explícita evita cargar Whisper/RVC por primera vez en medio de la pregunta; conserva exclusión y cancelación. Los workers retienen modelos tres minutos. La lectura extensa se segmenta con límite por worker y se concatena como PCM, manteniendo las claves y modelos en el PC. Configuración, alternativas gratuitas, instalación y límites de medición: [voz PC](VOZ_PC.md).

## Manos libres «Ey Cortana» en visor · C-14, 2026-11-19

Desde C-16 (2026-11-29), `/hologram` obtiene autorización e intenta iniciar por defecto, sujeto al permiso/gesto del navegador, **«Ey Cortana» (voz + mic)**. Para usar micrófono desde otra laptop por Wi-Fi (contexto seguro requerido por los navegadores), `tools/setup-https.mjs` genera un certificado autofirmado local en `.certs/` y `server/index.js` expone HTTPS en `HTTPS_PORT` (3443) además de HTTP (3000), publicando los enlaces seguros en `GET /api/info` (`secureViewerUrls`).

`src/services/viewer-wake.js` mide nivel de voz (VAD local) en el navegador y se pausa automáticamente mientras Cortana prepara o reproduce voz (evitando eco). Al detectar habla, envía un fragmento corto a `POST /api/voice/wake` (autorizado con el token de sesión del visor y validación de origen `http://`/`https://` del mismo host). `server/wake-word.js` valida variantes de «Ey Cortana» al inicio de la frase: si solo se pronunció el llamado, activa un *lease* temporal de escucha (`POST /api/voice/state` / `wakeLeaseMs`), reproduce un *chime*, ilumina el avatar en `src/scene/viewer.js` (`phase === 'listening'`) y graba la pregunta para `POST /api/voice/ask` (STT → LLM → TTS sincronizado en los visores). Si la pregunta vino pegada al «Ey Cortana …», la envía directamente. El dictado manual en el PC conserva su contrato revisable con envío explícito.

## Activación y comandos locales · C-15, 2026-11-25

Se revisaron los tres commits posteriores a `a41ee0a` y se contrastó `origin/main`: la base actual es `431b6c3`. Se conservan los cuatro bailes y el flujo opcional de C-14. «Hey Cortana» y «Ey Cortana» despiertan desde standby con tono y escucha; la detección exige el llamado al principio. Se admiten «E/Ej Cortana» como transcripciones observadas de Whisper y se amplía su vocabulario inicial con los nombres de los bailes. La captura activa también se descarta si comienza audio mientras se graba, y una concesión tardía de micrófono no sustituye una sesión nueva.

`server/commands.js` interpreta únicamente órdenes completas de una gramática cerrada: despertar, bailar (Gangnam Style por defecto o uno de los cuatro nombres autorizados), cantar y detener. Tanto `POST /api/voice/ask` (token/origen del visor) como `POST /api/chat` (PC local) resuelven esas órdenes antes del LLM; mantienen historial acotado e idempotencia del chat. Una pregunta sobre bailar conserva su flujo conversacional. Los proveedores no reciben herramientas ni pueden ejecutar acciones o código.

`GET/POST /api/song` son privados del PC, con las mismas comprobaciones de loopback, Host y Origin. La carga binaria WAV/MP3 admite 20 MiB y cinco minutos, con reserva exclusiva, desconexión cancelable y plazo de 30 s. `server/song.js` comprueba firma y usa ffmpeg sin shell, con formato y protocolos fijos, un hilo, salida y tiempo acotados. Normaliza a PCM16 mono/22 050 Hz, igual que el canal de voz. Solo después de validar sustituye atómicamente `.cortana-media/song.wav` (directorio 0700, archivo 0600, ignorado por Git). No se admiten rutas ni URL del navegador y una carga inválida conserva la canción anterior.

«Canta» reutiliza el WAV guardado y la barrera de preparación/fecha común del relay. Requiere un visor conectado con sonido; no llama a TTS ni al LLM. «Probar canción» reutiliza el reproductor del PC y reproduce también en los visores. La canción bloquea micrófono/TTS hasta finalizar o detenerse. `POST /api/performance/stop {}` (PC) y `POST /api/voice/stop {}` (token/origen del visor) interrumpen audio/captura y liberan el gesto. No permiten al visor administrar archivos ni cambiar proveedor.

`POST /api/voice/playback` confirma el inicio y fin real del reproductor con `clientId`, `speechId` y `playing`, exigiendo cliente conectado y audio preparado/programado. Así `speaking` no se anuncia al sintetizar o programar. En las reproducciones iniciadas desde el visor, la finalización del último visor libera la reserva y una desconexión elimina su confirmación. En las iniciadas desde el PC se conserva la reserva mientras el reproductor del PC siga activo; cerrar un visor no corta esa salida. Se conserva el contrato público de cuatro campos, el fondo negro y los controles fuera de la presentación. No hay sincronización labial ni garantía de simultaneidad acústica.

Verificación de C-15: 143 pruebas correctas (incluyen conversión WAV/MP3 con ffmpeg real, origen/Host/token, exclusión, idempotencia, carga cancelada, visor sin confirmar audio, desconexiones y recuperación). Las peticiones conversacionales de esas pruebas usan proveedores controlados. La revisión del control se hizo en escritorio y 390×844: [escritorio](evidence/C-15-commands-desktop.png), [vertical](evidence/C-15-commands-vertical.png). Se corrigió la superposición de sonido/calibración agrupándolos en un panel desplazable, conservando la instancia del reproductor al abrir/cerrar ajustes: [visor vertical](evidence/C-15-viewer-settings.png). Se comprobó reproducción digital en PC y visor con un tono sintético, y detención desde el control; no equivale a aceptación acústica entre dos dispositivos físicos.

Whisper/Piper reales se midieron aparte con frases sintéticas en CPU/int8. Se amplió el vocabulario inicial y se añadieron los alias explícitos «baile coreano» → Gangnam Style y «perreo» → Twerk para facilitar su dictado. Los nombres ingleses todavía pueden transcribirse mal. Mediciones y límites en [voz PC](VOZ_PC.md); ensayo humano/físico y selección de la canción definitiva permanecen pendientes.

## Visor directo e inicio automático · C-16, 2026-11-29

El visor obtiene el token de sesión sin URL especial mediante `POST /api/voice/join {}` y renueva la autorización al detectar reinicio. La concesión requiere Origin exacto con el protocolo del socket, Host de loopback o de una interfaz del PC, JSON vacío y Fetch Metadata de mismo origen si está presente. No añade CORS ni abre las APIs privadas del control. Esto autoriza voz/órdenes desde cualquier visor que pueda acceder al servidor; no constituye autenticación individual de usuarios de LAN.

`ViewerAudio` intenta iniciar voz/micrófono al recibir el token. Primero solicita permiso de captura; el desbloqueo de Web Audio queda acotado a dos segundos si el navegador exige un gesto. Cancelar, salir o cambiar de sesión cierra pistas y descarta permisos tardíos; al regresar desde la caché de navegación se reintenta. HTTPS en LAN y permisos del navegador siguen siendo necesarios.

145 pruebas y build correctos. Incluyen Origin/Host/CSRF, concesión concurrente, recuperación tras rechazo, privacidad del control y cancelación durante permiso/resume. Revisión renderizada de `/hologram` sin fragmento: [escritorio](evidence/C-16-viewer-desktop.png) y [vertical](evidence/C-16-viewer-vertical.png), con solicitud automática de permiso observada. Las pruebas de captura usan permisos y motores simulados; no se declara aceptación humana/física.

C-17, 2026-11-29: el panel de voz se oculta con `v-show` mientras calibración está cerrada; conserva la instancia de audio/micrófono y suscripciones. Un toque en el fondo permite desbloquear audio o reintentar micrófono bloqueado, sin interceptar controles. No se muestran avisos flotantes sobre Cortana. 145 pruebas/build correctos y render en escritorio/390×844 comprobado ([visor limpio](evidence/C-17-visor-limpio.png)).

## Conversación del visor en el control · C-18, 2026-11-29

`GET /api/conversation` es privado: loopback, Host local y Origin como el chat. Devuelve `{sessionId,revision,messages}` con hasta 40 mensajes en memoria e IDs estables de solicitud, rol, texto, origen PC/visor y metadatos de respuesta. No amplía `/api/presentation` ni concede al token del visor acceso al historial. La pregunta se publica tras transcripción/aceptación, antes del LLM; la respuesta se publica antes de TTS y permanece si falla la voz. Las órdenes locales también se reflejan. Reintentos idempotentes no duplican turnos; cancelar descarta respuestas tardías. Reset, cambio de proveedor y reinicio limpian el registro.

El control actualiza la conversación al recibir revisiones de presentación y tras su propio envío. Descarta consultas abortadas/de otra sesión y revisiones antiguas, conserva su envío en curso y reintenta fallos transitorios con espera acotada. Sincronizar texto no dispara otra reproducción ni altera el visor limpio.

149 pruebas y build correctos; contratos cubren privacidad, turnos del visor/PC, TTS fallido, concurrencia, cancelación, recuperación, límite e invalidación. Revisión renderizada con un turno simulado del visor, sin LLM/micrófono real: [escritorio](evidence/C-18-control-desktop.png) y [vertical](evidence/C-18-control-vertical.png). No acredita aceptación humana ni conexión física.

## Recuperación del sonido del visor · C-19, 2026-11-29

El visor reutiliza el reproductor/contexto al tocar la pantalla o conceder micrófono: no destruye el contexto cuyo desbloqueo quedó pendiente. Autoplay bloqueado tiene plazo de dos segundos; se puede reintentar con gesto. Un error de sonido ya no aborta por sí mismo la petición del micrófono. En ajustes se muestran por separado ambos estados para que la escucha no oculte un fallo de reproducción; el visor cerrado sigue limpio. Se evita conectar repetidamente la ganancia al mismo destino.

La programación conserva la fecha compartida, pero si la orden llega tarde reproduce desde el tiempo transcurrido dentro del WAV. Una lectura completamente terminada o cancelada se descarta. Las respuestas del visor no anuncian `spoken:true` ni sintetizan si no hay receptor conectado; si se pierde durante la síntesis/programación, se informa fallo y se conserva el texto. No hay cambio automático de motor.

Verificación: suite de 154 pruebas y build correctos; incluye desbloqueo pendiente/reintento, un solo SSE/contexto, offset atrasado, caducidad y texto sin receptor. Prueba digital de `/api/voice/ask` con WAV de tono sintético y proveedor controlado: inicio/fin observados en navegador y confirmados por el canal. [Escritorio](evidence/C-19-viewer-playing-desktop.png) y [vertical](evidence/C-19-viewer-vertical.png). También terminó la prueba de voz RVC real iniciada desde el control antes del cambio. Estas pruebas no acreditan audición ni sincronía física en la otra computadora.

## Gestos por voz y texto · C-20, 2026-11-29

`server/commands.js` añade un mapa cerrado de frases exactas para `wave`, `nod`, `shake_head`, `think`, `hands_on_hips`, `listen`, `explain`, `shift_weight` e `idle`. Usa la normalización, llamado y cortesía existentes; no acepta nombres de animación arbitrarios ni busca coincidencias dentro de preguntas. «Sí»/«no» y «explica la gravedad» no se interpretan como órdenes. Frases y alias en README.

El resultado `command:gesture` usa `setAnimation`, prioridad y expiración ya existentes. No llama al LLM ni TTS, no cambia el micrófono y se refleja en el control como los bailes. Modo automático libera el gesto, sin forzar reposo mientras el estado de conversación sea otro. Se conservan origen/token, exclusión, historial e idempotencia de ambas rutas.

156 pruebas y build correctos: catálogo completo/alias y rechazos de preguntas, API visor/PC, repetición sin duplicados, origen inválido, retorno y recuperación conversacional. Los comandos HTTP usan fixtures; no acreditan reconocimiento auditivo humano.

Revisión renderizada de C-20 mediante un comando HTTP del visor simulado: `hands_on_hips` observado y retorno al estado actual sin paneles; [escritorio](evidence/C-20-gestos-desktop.png) y [vertical](evidence/C-20-gestos-vertical.png). No se usaron micrófono humano ni proveedores LLM reales.

## Saludo hablado con gesto · C-21, 2026-11-29

La gramática local admite «un saludo a/para», «salúdame a», «saluda a», «mándale un saludo a» y «envíale un saludo a», con llamado/cortesía existentes. Conserva mayúsculas/acentos de un destinatario de hasta 80 caracteres (letras, números, espacios, apóstrofo y guion); no acepta URL, marcas ni órdenes separadas por puntuación. Construye un saludo fijo, sin LLM, y lo guarda en el historial privado.

En el visor, `command:greet` reutiliza el flujo TTS sincronizado. En el control, el resultado local dispara la lectura explícita del saludo aunque la casilla de lectura automática esté desmarcada. El token de voz lleva `waveOnPlayback`: la confirmación real del PC o de un visor inicia `wave` una sola vez. Sintetizar/programar no mueve el brazo ni anuncia `speaking`. El gesto es finito y comparte los límites/manual priority existentes. Al detener voz se libera solo el gesto que pertenece a ese audio; otro movimiento seleccionado después se conserva. La simultaneidad visual está sujeta al polling y mezcla habituales; no se promete sincronía exacta de frames/acústica.

160 pruebas/build correctos: variantes/nombres y rechazo de entradas no admitidas, TTS sin LLM, gesto al confirmar reproducción, exclusión/origen, idempotencia, cancelación, protección de otro gesto y recuperación. Las pruebas HTTP usan WAV fixture y no acreditan dicción humana.

C-21 también se verificó en navegador con Piper base real seleccionado explícitamente en una instancia aislada, sin cambiar RVC del servidor principal: «un saludo para Ana y Sofía» generó voz y `wave`/`speaking` se observaron simultáneamente. [Escritorio](evidence/C-21-saludo-desktop.png) y [vertical](evidence/C-21-saludo-vertical.png). No hubo micrófono humano ni validación auditiva/acústica entre dispositivos.
