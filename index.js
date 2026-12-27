// index.js (INTEGRADO CON MOTOR WEB)
// ===============================
// Dependencias y carga de ENV
// ===============================
require('dotenv').config();
const fs = require('fs');
const path = require('path');
// Red de seguridad (2026-09-30): ninguna promesa sin manejar debe tumbar la
// recepcion de WhatsApp. El 27-sep un 503 del PMS sin catch mato el proceso en
// bucle y Meta reentrego mensajes hasta 28 h tarde. Se registra y se sigue; los
// fallos reales quedan visibles en el log y en el watchdog externo.
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandled_rejection', {
    code: reason?.code || reason?.message || String(reason).slice(0, 200),
    status: reason?.response?.status ?? null
  });
});
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const { FEATURES, enabledList } = require('./config/features.js');
const { google } = require('googleapis');
const { OpenAI } = require('openai');
const { PmsPilotClient } = require('./lib/pilot/pms-client');
const { PilotAi } = require('./lib/pilot/ai');
const { PilotOrchestrator } = require('./lib/pilot/orchestrator');
const { runStartupPreflight } = require('./lib/pilot/startup-preflight');
const {
  parseAllowlist,
  isAllowlisted,
  validateMetaSignature,
  maskPhone: maskPilotPhone
} = require('./lib/pilot/security');
const { selectWebhookRoute } = require('./lib/pilot/webhook-routing');
const { estadoTrasError, cadaUno, codigoDeError, cuentaDeCapturas, soloElMensaje } = require('./lib/pilot/entrada-segura');
const capturas = cuentaDeCapturas();
// CASO-0694 t65: lo que /health cuenta sobre si los mensajes se están guardando.
const saludCaptura = require('./lib/pilot/salud-captura').saludDeCaptura();
const { createPhase2cPhoneTestCapture } = require('./lib/pilot/phase2c-phone-test');
const { createPmsWarmup } = require('./lib/pilot/pms-warmup');
const { createTypingIndicator } = require('./lib/pilot/typing-indicator');
const { createWaitAck } = require('./lib/pilot/wait-ack');
const { resolvePmsIngress } = require('./lib/pilot/controlled-ingress');
const { notifyBusinessEvent } = require('./lib/pilot/ntfy-notify');
const { CONSENT_NOTICE_HASH, CONSENT_NOTICE_VERSION, decideM0Response } = require('./lib/pilot/m0-ingress');
const { SupervisedOutboundAdapter } = require('./lib/pilot/supervised-outbound-adapter');
const { runSupervisedReservationConfirmationRelay } = require('./lib/pilot/supervised-outbound-relay');
const { observeM0 } = require('./lib/pilot/m0-observer');
const { sendGovernedM0 } = require('./lib/pilot/m0-governed-outbound');
const { startM0ObservationLoop } = require('./lib/pilot/m0-observation-loop');
const { resolveM0ControlCommand } = require('./lib/pilot/m0-kill-switch-command');
const { createM0ClosedPilotDispatcher } = require('./lib/pilot/m0-closed-pilot');
const { documentMessagePayload } = require('./lib/pilot/guest-documents');
const { createM0CommercialResponder } = require('./lib/pilot/m0-commercial-responder');
const { createInterpretationRouter } = require('./lib/pilot/llm/interpretation-router');
const { OpenAiProvider, conversationalEffort } = require('./lib/pilot/llm/provider');
const { readGateConfig } = require('./lib/pilot/llm/route-gate');
const { interpretManagerMessage, commandForAction, offerAvailableActions,
  isLiteralCommand } = require('./lib/pilot/llm/manager-intent');
const { createM0DeliveryReceiptHandler } = require('./lib/pilot/m0-delivery-receipts');
const { reportarDescartes, avisarAbandonados } = require('./lib/pilot/descartes');
const { resolverSinNumero, crearPedirNumero } = require('./lib/pilot/sin-numero');
const { crearManejadorResponder, RUTA_RESPONDER } = require('./lib/pilot/sin-numero-responder');
const { extractMetaMessages, extractMetaStatuses, m0CommercialText, textoDeContactos, textoParaCami, avisoNoLeido } = require('./lib/pilot/meta-inbound');
const { crearCacheNumerosPropiedad, crearSalidaPorNumero, cargarDesdePms, rutaControlM0 } = require('./lib/pilot/numero-propiedad');
const { configNumeroJose, numerosPropios: numerosPropiosJose, capacidades: capacidadesJose, reportarEntradas: reportarEntradasJose } = require('./lib/pilot/numero-jose');
const { separarPorNumero, atenderTengoCamello, despacharSalidasTengoCamello, atenderTengoCamelloDemo, despacharSalidasTengoCamelloDemo,
  demoIdEfectivo,
  whatsappMessagesUrl, RUTA_PMS_TC_ESTADOS, clasificarFalloEnvio } = require('./lib/pilot/numero-entrante');
const { leerConfigReenvio, configReenvioParaLog, despacharReenvios, crearPostAxios } = require('./lib/pilot/reenvio-numeros');
// QUEDÓ BIEN / NÚMEROS DE MARCA (GO José Manuel 2026-11-11; PMS migraciones 1201-1207).
const VIDEO_MARCA_MAX_BYTES = 16 * 1024 * 1024;
const { atenderMarca, separarMarca, crearCacheNumerosMarca, crearMemoriaRemitentesMarca, cuerpoSalidaMarca, despacharSalidasMarca, debeEsperarMarca, crearSubirMedia } = require('./lib/pilot/numero-marca');
const { atenderEquipos, crearCacheNumeros, cuerpoInteractivo, cuerpoSalidaEquipos, debeReintentar, debeEsperarEquipos, crearMemoriaRemitentes, RUTA_RECLAMAR: RUTA_EQUIPOS_RECLAMAR, rutaResultado: rutaEquiposResultado } = require('./lib/pilot/numero-equipos');
const { InboundAudioTranscriber } = require('./lib/pilot/inbound-audio');
const { InboundMediaDownloader, audioDelEquipo, adjuntoConTopeEquipo } = require('./lib/pilot/inbound-media');
const { crearCapturaConCajon } = require('./lib/pilot/cajon-archivos');
const { crearManejadorBajar } = require('./lib/pilot/cajon-bajar');
const { InboundImageReader, createImageBurst, prepararTurnoImagen, iniciarLectura, registrarTextoEnRafaga, registrarEntrega, turnoSinNombre } = require('./lib/pilot/inbound-image-reader');
const { parseFlowResponse, flowResponseToText } = require('./lib/pilot/flow-response');
const { toFile } = require('openai');
const WebSocket = require('ws');
const { readVozConfig, vozConfigParaLog } = require('./lib/voz/config');
const { createVozCallManager } = require('./lib/voz/call-manager');
const { extractMetaCalls, isCallsOnlyPayload } = require('./lib/voz/call-events');
const { createLlamadaEmergencia } = require('./lib/voz/llamada-saliente');
const { crearManejadorLlamadaEmergencia } = require('./lib/voz/llamada-emergencia-ruta');
const { crearManejadorTranscribir, crearPuertaTranscribir, MAX_CUERPO_BYTES: TRANSCRIBIR_MAX_CUERPO } = require('./lib/voz/transcribir-ruta');

// Logs de variables críticas (sin exponer valores)
console.log('ENV CHECK →', {
  ACCESS_TOKEN: process.env.ACCESS_TOKEN ? '✔️' : '❌',
  VERIFY_TOKEN: process.env.VERIFY_TOKEN ? '✔️' : '❌',
  PHONE_NUMBER_ID: process.env.PHONE_NUMBER_ID ? '✔️' : '❌',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY ? '✔️' : '❌',
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ? '✔️' : '❌',
  SPREADSHEET_ID: process.env.SPREADSHEET_ID ? '✔️' : '❌',
  ADMIN_WA_NUMBER: process.env.ADMIN_WA_NUMBER ? '✔️' : '❌',
  POLITICA_URL: process.env.POLITICA_URL ? '✔️' : '❌',
  GOOGLE_FORMS_ENCUESTA: process.env.GOOGLE_FORMS_ENCUESTA ? '✔️' : '❌',
  BOOKING_BASE_URL: process.env.BOOKING_BASE_URL ? '✔️' : '❌',
  GPS_LAT: process.env.GPS_LAT ? '✔️' : '❌',
  GPS_LNG: process.env.GPS_LNG ? '✔️' : '❌',
  GPS_NAME: process.env.GPS_NAME ? '✔️' : '❌',
});

// ===============================
// Carga robusta de credenciales Google
// ===============================
function loadGoogleCreds() {
  const fromEnvPath = (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (fromEnvPath && fs.existsSync(fromEnvPath)) {
    console.log('[google-creds] usando ruta GOOGLE_APPLICATION_CREDENTIALS:', fromEnvPath);
    try { return JSON.parse(fs.readFileSync(fromEnvPath, 'utf8')); }
    catch { throw new Error('google_creds_parse_error_from_env_path'); }
  }
  const fromEnvJson = (process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim();
  if (fromEnvJson) {
    console.log('[google-creds] usando JSON inline GOOGLE_APPLICATION_CREDENTIALS_JSON');
    try { return JSON.parse(fromEnvJson); }
    catch { throw new Error('google_creds_parse_error_from_env_json'); }
  }
  const altPath = path.resolve(__dirname, 'secrets/google-creds.json');
  if (fs.existsSync(altPath)) {
    console.log('[google-creds] usando archivo local:', altPath);
    try { return JSON.parse(fs.readFileSync(altPath, 'utf8')); }
    catch { throw new Error('google_creds_parse_error_from_local_file'); }
  }
  const localPath = path.resolve(__dirname, 'google-creds.json');
  if (fs.existsSync(localPath)) {
    console.log('[google-creds] usando archivo local:', localPath);
    try { return JSON.parse(fs.readFileSync(localPath, 'utf8')); }
    catch { throw new Error('google_creds_parse_error_from_local_file'); }
  }
  throw new Error('google_creds_missing');
}
const GOOGLE_CREDS = loadGoogleCreds();

// ===============================
// OpenAI (fallback IA)
// ===============================
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// F-AUDIO-001: transcribe notas de voz entrantes antes de que entren al
// mismo camino que un mensaje de texto (ver m0CommercialText). Apagado por
// defecto - cada transcripcion es una llamada real y paga a OpenAI.
const M0_AUDIO_TRANSCRIPTION_ENABLED = String(process.env.M0_AUDIO_TRANSCRIPTION_ENABLED || 'false').toLowerCase() === 'true';
// Lista de prueba: mientras esta lista no este vacia, solo estos telefonos
// activan transcripcion, sin importar M0_AUDIO_TRANSCRIPTION_ENABLED - asi
// se puede probar con un numero real antes de abrirlo a todos los huespedes.
const M0_AUDIO_TRANSCRIPTION_ALLOWLIST_PHONES = parseAllowlist(process.env.M0_AUDIO_TRANSCRIPTION_ALLOWLIST_PHONES || '');
const inboundAudioTranscriber = new InboundAudioTranscriber({
  http: axios, openai, toFile, accessToken: process.env.ACCESS_TOKEN
});

// Fase 3 (2026-09-28): adjuntos entrantes del huesped (imagen, documento,
// video, sticker). Encendido por defecto: la descarga no tiene costo y sin ella
// el archivo se pierde. M0_INBOUND_MEDIA_ENABLED=false lo apaga sin desplegar.
const M0_INBOUND_MEDIA_ENABLED = String(process.env.M0_INBOUND_MEDIA_ENABLED || 'true').toLowerCase() !== 'false';
const inboundMediaDownloader = new InboundMediaDownloader({ http: axios, accessToken: process.env.ACCESS_TOKEN });
// CASO-0622 (4425 de José): sus medios se bajan con SU token (WABA de José); mismo descargador y mismo transcriptor.
const { encolarContenidoJose } = require('./lib/pilot/celular-jose');
// Fase 1b: cuadros de los videos con el Chrome de puppeteer (.puppeteerrc.cjs). Al arrancar se dice si hay con qué.
const { sacarCuadros: sacarCuadrosVideo, metodoDisponible: metodoCuadrosVideo } = require('./lib/pilot/video-cuadros');
metodoCuadrosVideo().then((metodo) => console.info('[celular-jose] cuadros_video_metodo', { metodo: metodo || 'ninguno' })).catch(() => {});

// ===============================
// Motor de reservas (adapter Puppeteer) – carga tolerante
let checkAvailability, createReservation, selectAndCheckout;
try {
  ({ checkAvailability, createReservation, selectAndCheckout } =
    require('./services/bookingAdapter'));
  console.log('[booking] Adapter Puppeteer cargado ✔️');
} catch (e) {
  console.warn('[booking] Adapter no encontrado:', e?.message || e);
}


// ===============================
// Config general
// ===============================
const app = express();
// CASO-0648: dictado del Contexto de «Mi celular». Va ANTES del parser general (tope de 1 MB): esta ruta admite el audio en base64.
// Responde solo el texto; no guarda ni registra el audio ni el texto. Apagada si la transcripción de audio está apagada.
const manejarTranscribir = crearManejadorTranscribir({
  transcribirBuffer: (buf, mime) => inboundAudioTranscriber.transcribeBuffer(buf, mime),
  habilitada: () => M0_AUDIO_TRANSCRIPTION_ENABLED
});
app.post('/internal/voz/transcribir', crearPuertaTranscribir(), express.json({ limit: TRANSCRIBIR_MAX_CUERPO, verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await manejarTranscribir({ headers: req.headers, rawBody: req.rawBody, body: req.body });
    res.status(r.status).json(r.body);
  } catch (e) {
    console.error('[transcribir] ruta_error', String(e?.message || e).slice(0, 80));
    res.status(500).json({ ok: false, error: 'internal_error' });
  }
});
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); }
}));
// CAJÓN DE ARCHIVOS (paso 13, CASO-0858): el PMS pide volver a bajar de Meta un archivo que no llegó a la bodega (lib/pilot/cajon-bajar.js).
const manejarBajar = crearManejadorBajar({ descargar: (media, opciones) => inboundMediaDownloader.buffer(media, opciones) });
app.post('/internal/archivo/bajar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await manejarBajar({ headers: req.headers, rawBody: req.rawBody, body: req.body });
    if (r.buffer) return res.status(200).type('application/octet-stream').send(r.buffer);
    return res.status(r.status).json({ error: r.error });
  } catch (e) {
    console.error('[archivo-cajon] bajar_error', { code: e?.code || e?.name || 'error' });
    return res.status(503).json({ error: 'internal_error' });
  }
});
// CASO-0819 t6: Teo le contesta a mano, desde el PMS, a quien escribió sin mostrar su número (lib/pilot/sin-numero-responder.js).
const manejarResponderSinNumero = crearManejadorResponder({ post: (...a) => axios.post(...a), token: () => process.env.ACCESS_TOKEN,
  phoneNumberId: process.env.PHONE_NUMBER_ID });
app.post(RUTA_RESPONDER, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await manejarResponderSinNumero({ headers: req.headers, rawBody: req.rawBody, body: req.body });
    return res.status(r.status).json(r.body);
  } catch (e) {
    console.error('[sin-numero] responder_error', { code: e?.code || e?.name || 'error' });
    return res.status(502).json({ error: 'incierto' });
  }
});
// Public, unauthenticated static hosting for apartment photos the M0 pilot
// attaches to WhatsApp messages (Meta's image API needs a plain public link).
app.use('/media/photos', express.static(path.join(__dirname, 'public', 'photos'), { maxAge: '7d' }));
app.use('/media/videos', express.static(path.join(__dirname, 'public', 'videos'), { maxAge: '7d' }));
// CONFIANZA PRIMERO (2026-11-22): foto del anfitrión para la presentación (lib/pilot/host-photos.js).
app.use('/media/anfitrion', express.static(path.join(__dirname, 'public', 'anfitrion'), { maxAge: '7d' }));

// ===============================
// Helpers comunes
// ===============================
function onlyDigits(s = '') { return (s || '').replace(/[^\d]/g, ''); }
function normalizePhone(raw, defaultCc = '57') {
  const digits = onlyDigits(raw);
  if (!digits) return null;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  if (digits.length === 10) return defaultCc + digits;
  return digits;
}
function buildSearchUrl({ checkin, checkout, people = 2 }) {
  const base = process.env.BOOKING_BASE_URL || 'https://www.miolafrontera.com/bv3/search';
  const url = new URL(base);
  const payload = {
    checkin_date: checkin,
    checkout_date: checkout,
    day_count: Math.max(1, Math.round((new Date(checkout) - new Date(checkin)) / 86400000)),
    room_count: 1,
    total_adult: people,
    total_child: 0,
    rooms: [{ adult_count: people, guest_count: people, child_count: 0, child_ages: [] }],
    guest_rooms: { "0": { adult_count: people, guest_count: people, child_count: 0, child_ages: [] } }
  };
  url.searchParams.set('search', JSON.stringify(payload));
  return url.toString();
}
const fmtCOP = new Intl.NumberFormat('es-CO');
function formatCOP(n) { return (n == null) ? '' : fmtCOP.format(n); }
function parseAptoFromText(t) {
  const m = String(t || '').match(/\b(\d{3,4})\b/);
  return m ? m[1] : null;
}

// ===============================
// WhatsApp helpers
// ===============================
const WHATSAPP_API_URL = `https://graph.facebook.com/v20.0/${process.env.PHONE_NUMBER_ID}/messages`;
// CAMI MULTIPROPIEDAD (P5, A22): números de otras propiedades que atiende la misma
// Cami. Son datos del PMS (propiedad_numeros), sin variable de entorno.
// Cargador conectado (feat/a22-cargador): lee POST /api/supervised-pilot/propiedades/numeros
// (ruta viva desde P2). Se lee al arrancar y luego con caché de 60 s; un 404 o una
// lista vacía dejan todo como hoy (el 7379 se descarta). Solo atiende un número con
// activo=true y modo distinto de 'apagada' (con 'prueba' el PMS decide por remitente).
// pmsPilotClient y PMS_LITE_BASE_URL se declaran más abajo: el cargador los lee al
// invocarse (nunca durante la carga del módulo).
const cacheNumerosPropiedad = crearCacheNumerosPropiedad({
  cargar: () => cargarDesdePms({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL })(),
  miuId: process.env.PHONE_NUMBER_ID });
// Cada envío a Meta pide su URL aquí: dentro de una fila de una propiedad sale por
// su número; fuera (Miu, siempre hasta hoy) es exactamente WHATSAPP_API_URL.
// PORTERÍA DESDE EL NÚMERO DE JOSÉ (2026-11-26; lib/pilot/numero-jose.js): con WHATSAPP_TOKEN_JOSE_COEXISTENCE
// las filas que el PMS entrega con el phone_number_id de José salen por su número y con su token.
const NUMERO_JOSE = configNumeroJose(process.env);
// CASO-0622: descargador y transcriptor con el token del 4425 (se crean al primer uso; sin token no se usan).
let mediosJoseCache = null;
const mediosJose = () => (mediosJoseCache ||= {
  descargador: new InboundMediaDownloader({ http: axios, accessToken: NUMERO_JOSE.token }),
  transcriptor: new InboundAudioTranscriber({ http: axios, openai, toFile, accessToken: NUMERO_JOSE.token })
});
console.log('[numero-jose] config', { activo: NUMERO_JOSE.activo, motivo: NUMERO_JOSE.motivo });
const salidaPorNumero = crearSalidaPorNumero({ miuId: process.env.PHONE_NUMBER_ID, numerosPropiedad: cacheNumerosPropiedad,
  numerosPropios: numerosPropiosJose(NUMERO_JOSE) });
const whatsappApiUrl = () => salidaPorNumero.url();
// Token de la fila en curso: el del número propio (José) o el de siempre.
const whatsappToken = () => salidaPorNumero.token() || process.env.ACCESS_TOKEN;
// SEGUNDO NÚMERO (TenGo Camello, 2026-10-28): sin la variable, todo lo que no
// sea de Miu se ignora (fail-closed). El envío de Miu (arriba) no cambia.
const TENGOCAMELLO_PHONE_NUMBER_ID = (process.env.TENGOCAMELLO_PHONE_NUMBER_ID || '').trim();
// NÚMERO DEMO compartido de TenGo Camello (beta, PMS migración 1060): sin la
// variable, ese número se ignora (fail-closed). Sus respuestas salen desde él.
// Fail-closed con la misma regla del ruteo (numero-entrante.js, demoIdEfectivo): si
// coincide con PHONE_NUMBER_ID o con TENGOCAMELLO_PHONE_NUMBER_ID queda vacío, y con
// él el envío y el sondeo del demo.
const DEMO_ID_RESUELTO = demoIdEfectivo({ miuId: process.env.PHONE_NUMBER_ID, tengoId: TENGOCAMELLO_PHONE_NUMBER_ID,
  demoId: process.env.TENGOCAMELLO_DEMO_PHONE_NUMBER_ID });
const TENGOCAMELLO_DEMO_PHONE_NUMBER_ID = DEMO_ID_RESUELTO.id;
if (DEMO_ID_RESUELTO.motivo && DEMO_ID_RESUELTO.motivo !== 'sin_variable') {
  console.error('[tengocamello-demo] variable_invalida_demo_apagado', { motivo: DEMO_ID_RESUELTO.motivo });
}
// REENVÍO DE NÚMEROS (2026-11-07, "fincas demo" de TenGo): los cambios de los números de
// REENVIO_NUMEROS_JSON se reenvían firmados a su servicio y no se procesan aquí. Sin
// configuración válida queda apagado y nada cambia (lib/pilot/reenvio-numeros.js).
const REENVIO = leerConfigReenvio(process.env, { protegidos: [process.env.PHONE_NUMBER_ID, TENGOCAMELLO_PHONE_NUMBER_ID,
  TENGOCAMELLO_DEMO_PHONE_NUMBER_ID] });
if (REENVIO.activo || REENVIO.motivo !== 'sin_variable') console.log('[reenvio] config', configReenvioParaLog(REENVIO));
const postReenvio = crearPostAxios(axios);

// Envío de texto parametrizado por el número que ENVÍA (solo el camino TenGo).
async function sendWhatsAppTextFrom(phoneNumberId, to, body) {
  const phone = normalizePhone(to);
  if (!phone || !phoneNumberId) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappMessagesUrl(phoneNumberId), {
    messaging_product: 'whatsapp', to: phone, text: { body }
  }, {
    headers: { Authorization: `Bearer ${process.env.ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}
// Equipos (2026-11-01): texto o botones reales, desde el número que recibió.
async function enviarEquipos(phoneNumberId, to, { texto, botones }) {
  if (!botones?.length) return sendWhatsAppTextFrom(phoneNumberId, to, String(texto || ''));
  const phone = normalizePhone(to);
  if (!phone || !phoneNumberId) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappMessagesUrl(phoneNumberId), cuerpoInteractivo(phone, { texto, botones }), {
    headers: { Authorization: `Bearer ${process.env.ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 15000 });
  return response.data?.messages?.[0]?.id || null;
}
// Marca (Quedó Bien, 2026-11-11): texto, botones o imagen, desde el número de marca que recibió.
async function enviarMarca(phoneNumberId, to, salida) {
  const phone = normalizePhone(to);
  if (!phone || !phoneNumberId) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappMessagesUrl(phoneNumberId), cuerpoSalidaMarca(phone, salida || {}), {
    headers: { Authorization: `Bearer ${process.env.ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 15000 });
  return response.data?.messages?.[0]?.id || null;
}
// Fotos de la cola qb_outbox: se suben a Meta desde el número de marca (multipart) y salen por media id.
const subirMediaMarca = (phoneNumberId, foto) => crearSubirMedia({ post: (u, d, o) => axios.post(u, d, o), token: process.env.ACCESS_TOKEN })(phoneNumberId, foto);
// Equipos, cola equipos_outbox: plantilla (fuera de 24 h) o texto, desde el número de la salida.
async function enviarSalidaEquipos(phoneNumberId, to, salida) {
  const phone = normalizePhone(to);
  if (!phone || !phoneNumberId) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappMessagesUrl(phoneNumberId), cuerpoSalidaEquipos(phone, salida || {}), {
    headers: { Authorization: `Bearer ${process.env.ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 15000 });
  return response.data?.messages?.[0]?.id || null;
}
const BRAIN_URL = process.env.BRAIN_URL || 'http://localhost:3010';
const PMS_LITE_ENABLED = String(process.env.PMS_LITE_ENABLED || 'false').toLowerCase() === 'true';
const PMS_LITE_INBOUND_URL = (process.env.PMS_LITE_INBOUND_URL || '').trim();
const PMS_LITE_WEBHOOK_SECRET = (process.env.PMS_LITE_WEBHOOK_SECRET || '').trim();
const PMS_LITE_TIMEOUT_MS = Number(process.env.PMS_LITE_TIMEOUT_MS || 1500);
const PMS_LITE_ALLOWLIST_PHONES = (process.env.PMS_LITE_ALLOWLIST_PHONES || '')
  .split(',')
  .map((phone) => normalizePhone(phone.trim()))
  .filter(Boolean);
const PMS_LITE_CONTROLLED_INGRESS_ENABLED = String(
  process.env.PMS_LITE_CONTROLLED_INGRESS_ENABLED || 'false'
).toLowerCase() === 'true';
const PMS_LITE_M0_ENABLED = String(process.env.PMS_LITE_M0_ENABLED || 'false').toLowerCase() === 'true';
if (PMS_LITE_M0_ENABLED && (!PMS_LITE_ENABLED || !PMS_LITE_CONTROLLED_INGRESS_ENABLED)) {
  throw new Error('PMS_LITE_M0_ENABLED requires PMS_LITE_ENABLED and PMS_LITE_CONTROLLED_INGRESS_ENABLED');
}
const MVP_LA_FRONTERA_ENABLED = String(process.env.MVP_LA_FRONTERA_ENABLED || 'false').toLowerCase() === 'true';
const MVP_LA_FRONTERA_MEDIA_ENABLED = String(process.env.MVP_LA_FRONTERA_MEDIA_ENABLED || 'true').toLowerCase() === 'true';
const MVP_LA_FRONTERA_ALLOWLIST_PHONES = parseAllowlist(
  process.env.MVP_LA_FRONTERA_ALLOWLIST_PHONES || process.env.PMS_LITE_ALLOWLIST_PHONES || ''
);
const META_SIGNATURE_REQUIRED = String(process.env.META_SIGNATURE_REQUIRED || 'false').toLowerCase() === 'true';
if (PMS_LITE_M0_ENABLED && (!META_SIGNATURE_REQUIRED || !(process.env.META_APP_SECRET || '').trim())) {
  throw new Error('PMS_LITE_M0_ENABLED requires META_SIGNATURE_REQUIRED=true and META_APP_SECRET');
}
const M0_CLOSED_PILOT_ENABLED = String(process.env.M0_CLOSED_PILOT_ENABLED || 'false').toLowerCase() === 'true';
const M0_CLOSED_PILOT_GUEST_PHONE = normalizePhone(process.env.M0_CLOSED_PILOT_GUEST_PHONE || '');
const M0_CLOSED_PILOT_INTERNAL_PHONE = normalizePhone(process.env.M0_CLOSED_PILOT_INTERNAL_PHONE || '');
const M0_CLOSED_PILOT_RECEIPTS_ENABLED = String(process.env.M0_CLOSED_PILOT_RECEIPTS_ENABLED || 'false').toLowerCase() === 'true';
const M0_CLOSED_PILOT_INTERNAL_TEMPLATE_NAME = String(process.env.M0_CLOSED_PILOT_INTERNAL_TEMPLATE_NAME || '').trim();
const M0_CLOSED_PILOT_INTERNAL_TEMPLATE_LANGUAGE = String(process.env.M0_CLOSED_PILOT_INTERNAL_TEMPLATE_LANGUAGE || 'es_CO').trim();
// Calendar + duration WhatsApp Flow (check-in date + 1/3/6/12 month tier),
// sent instead of a plain-text question when M0 needs those specific fields.
// Empty by default: until Meta assigns a real Flow id after publishing,
// M0_CLOSED_PILOT_FLOW_ENABLED must stay false and the pipeline falls back
// to the pre-existing plain-text question.
const M0_CLOSED_PILOT_FLOW_ENABLED = String(process.env.M0_CLOSED_PILOT_FLOW_ENABLED || 'false').toLowerCase() === 'true';
const M0_CLOSED_PILOT_FLOW_ID = String(process.env.M0_CLOSED_PILOT_FLOW_ID || '').trim();
const M0_CLOSED_PILOT_FLOW_FIRST_SCREEN = String(process.env.M0_CLOSED_PILOT_FLOW_FIRST_SCREEN || 'CHECKIN_SCREEN').trim();
// Meta only ever resolves a published Flow when it is actually sent to a
// guest -- there is no API-level "draft" mode. While rolling this out,
// restrict who can receive it to the authorized test phones regardless of
// publish state; turn this off once the Flow has proven itself.
const M0_CLOSED_PILOT_FLOW_RESTRICT_TO_TEST_PHONES = String(
  process.env.M0_CLOSED_PILOT_FLOW_RESTRICT_TO_TEST_PHONES || 'true'
).toLowerCase() === 'true';
const M0_CLOSED_PILOT_FLOW_TEST_ALLOWLIST_PHONES = parseAllowlist(process.env.M0_CLOSED_PILOT_FLOW_TEST_ALLOWLIST_PHONES || '');
// Incremento D3.3 (2026-09-03): bandera de "naturalidad conversacional
// protegida" -- default seguro OFF, y OFF si la variable no existe (mismo
// patron que las demas banderas de esta sección). Con esto en 'false'
// (el estado al cerrar D3.3, sin excepción para huéspedes reales),
// deliver() nunca llama a PilotAi.redact() ni al validador de D3.2 -- el
// texto enviado es exactamente el mismo que sin esta bandera.
const M0_NATURAL_PRESENTATION_ENABLED = String(
  process.env.M0_NATURAL_PRESENTATION_ENABLED || 'false'
).toLowerCase() === 'true';
// Canary (2026-09-04): mismo patron que el Flow (RESTRICT_TO_TEST_PHONES/
// TEST_ALLOWLIST_PHONES arriba) -- sin esto, encender la bandera maestra
// activaba redaccion IA para cualquier huesped real de inmediato. Default
// seguro: restringido, hasta que se decida ampliarlo.
const M0_NATURAL_PRESENTATION_RESTRICT_TO_TEST_PHONES = String(
  process.env.M0_NATURAL_PRESENTATION_RESTRICT_TO_TEST_PHONES || 'true'
).toLowerCase() === 'true';
const M0_NATURAL_PRESENTATION_TEST_ALLOWLIST_PHONES = parseAllowlist(process.env.M0_NATURAL_PRESENTATION_TEST_ALLOWLIST_PHONES || '');
const DEBUG_ENDPOINTS_ENABLED = String(process.env.DEBUG_ENDPOINTS_ENABLED || 'false').toLowerCase() === 'true';
const BOOKING_ENDPOINTS_ENABLED = String(process.env.BOOKING_ENDPOINTS_ENABLED || 'false').toLowerCase() === 'true';
const PHASE2C_PHONE_TEST_ENABLED = String(process.env.PHASE2C_PHONE_TEST_ENABLED || 'false').toLowerCase() === 'true';
const PMS_LITE_STARTUP_PREFLIGHT_ENABLED = String(
  process.env.PMS_LITE_STARTUP_PREFLIGHT_ENABLED || 'false'
).toLowerCase() === 'true';
const PILOT_ANTHROPIC_MODEL = (process.env.PILOT_ANTHROPIC_MODEL || 'claude-sonnet-5').trim();
const PILOT_ORGANIZATION_KEY = (process.env.PILOT_ORGANIZATION_KEY || 'versadaa').trim();
const PILOT_VERTICAL_KEY = (process.env.PILOT_VERTICAL_KEY || 'alojamientos_la_frontera').trim();
const PILOT_CHANNEL_ACCOUNT_KEY = (process.env.PILOT_CHANNEL_ACCOUNT_KEY || process.env.PHONE_NUMBER_ID || '').trim();
const PMS_LITE_BASE_URL = (process.env.PMS_LITE_BASE_URL || (() => {
  try { return new URL(PMS_LITE_INBOUND_URL).origin; } catch { return ''; }
})()).replace(/\/$/, '');
const PMS_LITE_PUBLIC_BASE_URL = (process.env.PMS_LITE_PUBLIC_BASE_URL || PMS_LITE_BASE_URL).replace(/\/$/, '');
const M0_OPERATOR_PROPOSAL_RELAY_VERSION = (process.env.M0_OPERATOR_PROPOSAL_RELAY_VERSION || '').trim();
const M0_OPERATOR_AVAILABILITY_CERTIFICATION_VERSION = (process.env.M0_OPERATOR_AVAILABILITY_CERTIFICATION_VERSION || '').trim();
const M0_OPERATOR_PRERESERVATION_RELAY_VERSION = (process.env.M0_OPERATOR_PRERESERVATION_RELAY_VERSION || '').trim();
const M0_OPERATOR_SUPERVISED_OUTBOUND_RELAY_VERSION = (process.env.M0_OPERATOR_SUPERVISED_OUTBOUND_RELAY_VERSION || '').trim();
const M0_OPERATOR_RUNTIME_REACTIVATION_VERSION = (process.env.M0_OPERATOR_RUNTIME_REACTIVATION_VERSION || '').trim();
const phase2cPhoneTestCapture = createPhase2cPhoneTestCapture({
  enabled: PHASE2C_PHONE_TEST_ENABLED,
  runtimeSafe: !PMS_LITE_ENABLED && !MVP_LA_FRONTERA_ENABLED,
  allowlist: PMS_LITE_ALLOWLIST_PHONES,
  managerPhone: process.env.ADMIN_WA_NUMBER
});

function maskPhone(raw) {
  const phone = normalizePhone(raw);
  if (!phone) return null;
  return `***${phone.slice(-4)}`;
}

function getPmsLiteUrlPath() {
  if (!PMS_LITE_INBOUND_URL) return null;
  try {
    return new URL(PMS_LITE_INBOUND_URL).pathname;
  } catch {
    return 'invalid_url';
  }
}

console.log('[pms-lite] config', {
  enabled: PMS_LITE_ENABLED,
  inbound_url_present: Boolean(PMS_LITE_INBOUND_URL),
  inbound_url_path: getPmsLiteUrlPath(),
  webhook_secret_present: Boolean(PMS_LITE_WEBHOOK_SECRET),
  allowlist_count: PMS_LITE_ALLOWLIST_PHONES.length,
  controlled_ingress_enabled: PMS_LITE_CONTROLLED_INGRESS_ENABLED,
  m0_enabled: PMS_LITE_M0_ENABLED,
  timeout_ms: PMS_LITE_TIMEOUT_MS
});

console.log('[pilot-la-frontera] config', {
  enabled: MVP_LA_FRONTERA_ENABLED,
  ready: Boolean(PMS_LITE_ENABLED && PMS_LITE_BASE_URL && PMS_LITE_INBOUND_URL && PMS_LITE_WEBHOOK_SECRET && MVP_LA_FRONTERA_ALLOWLIST_PHONES.length),
  allowlist_count: MVP_LA_FRONTERA_ALLOWLIST_PHONES.length,
  media_enabled: MVP_LA_FRONTERA_MEDIA_ENABLED,
  meta_signature_required: META_SIGNATURE_REQUIRED,
  model: PILOT_ANTHROPIC_MODEL,
  debug_endpoints_enabled: DEBUG_ENDPOINTS_ENABLED,
  booking_endpoints_enabled: BOOKING_ENDPOINTS_ENABLED
});

console.log('[phase2c-phone-test] config', phase2cPhoneTestCapture.status());

const pmsPilotClient = new PmsPilotClient({
  http: axios,
  baseUrl: PMS_LITE_BASE_URL,
  inboundUrl: PMS_LITE_INBOUND_URL,
  secret: PMS_LITE_WEBHOOK_SECRET,
  timeoutMs: Number(process.env.MVP_LA_FRONTERA_TIMEOUT_MS || 8000),
  publicBaseUrl: PMS_LITE_PUBLIC_BASE_URL,
  mediaSigningSecret: process.env.PILOT_MEDIA_SIGNING_SECRET || PMS_LITE_WEBHOOK_SECRET,
  // BLOQUE C: puente de read tools. Si la variable no existe -- que es el
  // estado de hoy -- el cliente devuelve `not_authorized` en vez de lanzar, y
  // como la ruta nueva esta apagada nadie lo invoca.
  capacidadesExtra: capacidadesJose(NUMERO_JOSE),
  conversationalToolsToken: process.env.PMS_LITE_CONVERSATIONAL_TOOLS_TOKEN || '',
  conversationalToolsTimeoutMs: Number(process.env.PMS_LITE_CONVERSATIONAL_TOOLS_TIMEOUT_MS || 6000)
});

// CASO-0694 (RC-008): lee el estado de los numeros de WhatsApp que este webhook ya conoce (solo lectura, Graph) y se lo reporta al PMS
// cada 15 min (la primera vez a los 60 s de arrancar). Sin PMS_LITE_ENABLED o sin base del PMS no hace nada. Nunca frena el webhook.
if (PMS_LITE_ENABLED && PMS_LITE_BASE_URL) {
  try {
    require('./lib/pilot/numeros-meta').programar({ env: process.env, pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, fetchFn: (u, o) => fetch(u, o), logger: console });
  } catch (error) { console.warn('[numeros-meta] no_programado', { code: error?.code || 'error' }); }
}

const pmsWarmup = createPmsWarmup({
  enabled: M0_CLOSED_PILOT_ENABLED ||
    String(process.env.PMS_LITE_WARMUP_ENABLED || 'false').toLowerCase() === 'true',
  cooldownMs: Number(process.env.PMS_LITE_WARMUP_COOLDOWN_MS || 60_000),
  readyTtlMs: Number(process.env.PMS_LITE_WARMUP_READY_TTL_MS || 600_000),
  maxWaitMs: Number(process.env.PMS_LITE_WARMUP_MAX_WAIT_MS || 85_000),
  retryDelayMs: Number(process.env.PMS_LITE_WARMUP_RETRY_DELAY_MS || 5_000),
  requestTimeoutMs: Number(process.env.PMS_LITE_WARMUP_REQUEST_TIMEOUT_MS || 15_000),
  warm: (timeoutMs) => pmsPilotClient.warmup(timeoutMs),
});

const pilotTypingIndicator = createTypingIndicator({
  enabled: String(process.env.PILOT_TYPING_INDICATOR_ENABLED || 'false').toLowerCase() === 'true',
  // P5: el "escribiendo" sale por el número que recibió el mensaje (A22) o por Miu.
  send: (payload, { phoneNumberId = null } = {}) => axios.post(salidaPorNumero.urlParaEntrante(phoneNumberId), payload, {
    headers: { Authorization: `Bearer ${process.env.ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    timeout: 15_000,
  }),
});

const pilotWaitAck = createWaitAck({
  enabled: String(process.env.PILOT_WAIT_ACK_ENABLED || 'false').toLowerCase() === 'true',
  send: async (recipient, text) => {
    const phone = normalizePhone(recipient);
    if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
    await axios.post(whatsappApiUrl(), {
      messaging_product: 'whatsapp', to: phone, text: { body: text },
    }, {
      headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
      timeout: 5_000,
    });
  },
});

const pilotAi = new PilotAi({
  apiKey: process.env.ANTHROPIC_API_KEY,
  model: PILOT_ANTHROPIC_MODEL,
  safetySalt: process.env.PILOT_SAFETY_SALT || PMS_LITE_WEBHOOK_SECRET
});

// CAMI LEE IMÁGENES (José Manuel, 2026-10-23; DECISIONES_LOG "Cami lee
// imágenes"). Mismo cliente y modelo de Anthropic que PilotAi: ninguna
// credencial nueva. El interruptor NO vive aqui: el PMS pide leer cada imagen
// (`leer_imagen` al iniciar el turno) solo con la politica lectura_imagenes_v1
// encendida y el caso en etapa de venta. Apagarlo = config.habilitada=false en
// esa fila de commercial_policies, sin desplegar.
const inboundImageReader = new InboundImageReader({
  client: pilotAi.hasCredentials ? pilotAi.client : null,
  model: PILOT_ANTHROPIC_MODEL,
  timeoutMs: Number(process.env.M0_IMAGE_READING_TIMEOUT_MS || 15000)
});
const imageBurst = createImageBurst();

// LLAMADAS DE WHATSAPP CON CAMI POR VOZ (GO José Manuel 2026-10-19). Apagado
// salvo VOZ_LLAMADAS_HABILITADAS=true. Ver lib/voz/call-manager.js.
const vozConfig = readVozConfig();
console.log('[voz] config', vozConfigParaLog(vozConfig));
if (vozConfigParaLog(vozConfig).costo_max_llamada_excede_pms) {
  console.error('[voz] config_invalida: VOZ_DURACION_MAX_MIN x VOZ_COSTO_USD_MINUTO supera el maximo que acepta el PMS; '
    + 'el PMS rechazara el registro y no se aceptaran llamadas');
}
const llamadaEmergencia = createLlamadaEmergencia({ WebSocketImpl: WebSocket });
const manejarLlamadaEmergencia = crearManejadorLlamadaEmergencia({ llamada: llamadaEmergencia });
console.log('[voz] llamada_emergencia', llamadaEmergencia.estado());
const vozCalls = createVozCallManager({
  config: vozConfig,
  http: axios,
  WebSocketImpl: WebSocket,
  pms: pmsPilotClient,
  executePmsTool: (name, args, context) => pmsPilotClient.conversationalTool(name, args, context),
  sendText: (to, body) => sendPilotWhatsAppText(to, body),
  // Fotos durante la llamada a quien no tiene conversacion en el PMS (texto y
  // fotos fijos del catalogo aprobado); con conversacion van por el outbox y
  // se entregan de inmediato con el mismo poller de siempre.
  sendImage: (to, link, caption) => sendM0ApartmentPhoto(to, link, caption),
  sendVideo: (to, link, caption) => sendM0ApartmentVideo(to, link, caption),
  entregarAhora: () => m0ClosedPilot.pollPendingInternalOutbox(),
  // CAMI DE VOZ DE TENGO (2026-10-30): los textos de una llamada al 7355 salen
  // DESDE el 7355, nunca desde Miu. Sin la variable no se envia nada.
  sendTextTengo: TENGOCAMELLO_PHONE_NUMBER_ID ? (to, body) => sendWhatsAppTextFrom(TENGOCAMELLO_PHONE_NUMBER_ID, to, body) : null,
  // EQUIPOS (2026-11-01): la lista de números es dato del PMS; la línea sale desde el número llamado.
  numerosEquipos: { ids: () => cacheNumerosEquipos.ids(), refrescarSiVencio: () => cacheNumerosEquipos.refrescarSiVencio() },
  sendTextEquipos: (phoneNumberId, to, body) => sendWhatsAppTextFrom(phoneNumberId, to, body),
  // MARCA (Quedó Bien, 2026-11-11): lista de números del PMS; la línea sale desde el número llamado.
  numerosMarca: { ids: () => cacheNumerosMarca.ids(), refrescarSiVencio: () => cacheNumerosMarca.refrescarSiVencio(), cargada: () => cacheNumerosMarca.cargada() },
  sendTextMarca: (phoneNumberId, to, body) => sendWhatsAppTextFrom(phoneNumberId, to, body),
  // CAMI MULTIPROPIEDAD (P5, I2): una llamada a un número de propiedad (A22) se
  // rechaza en la fase 1. Sin la cabecera del número llamado, como hoy.
  numerosPropiedad: { todosIds: () => cacheNumerosPropiedad.todosIds(), refrescarSiVencio: () => cacheNumerosPropiedad.refrescarSiVencio(),
    propiedadDe: (id) => cacheNumerosPropiedad.propiedadDe(id) },
});
// Llamadas que quedaron abiertas tras un reinicio: al arrancar y cada 10 min.
if (vozConfig.habilitada) {
  const barrerVoz = () => vozCalls.barrerHuerfanas().catch((error) =>
    console.error('[voz] barrido_fallo', { code: error?.code || 'unknown' }));
  setTimeout(barrerVoz, 30_000).unref();
  setInterval(barrerVoz, 10 * 60_000).unref();
}

async function sendPilotWhatsAppText(to, body) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, text: { body }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function sendPilotWhatsAppImage(to, link) {
  if (!MVP_LA_FRONTERA_MEDIA_ENABLED) return null;
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'image', image: { link }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 20000
  });
  return response.data?.messages?.[0]?.id || null;
}

// Independent of the legacy MVP_LA_FRONTERA_MEDIA_ENABLED flag above -- this
// is the M0 closed pilot's own apartment-photo delivery, unrelated feature.
// caption (2026-10-13): pie corto opcional ("LF-510 · 1/6"), solo lo usan las
// fotos del canal de Desarrollos; desde el 2026-10-17 tambien las de Cami (codigo de la unidad).
// Video del catalogo (2026-11-04): misma llamada a Meta que las fotos.
async function sendM0ApartmentVideo(to, link, caption = null) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'video',
    video: caption ? { link, caption: String(caption).slice(0, 1024) } : { link }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 20000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function sendM0ApartmentPhoto(to, link, caption = null) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  // Without an explicit type, Meta defaults to expecting a text message and
  // rejects the request with "(#100) Invalid parameter: the parameter 'text'
  // cannot be null" -- confirmed against a real 400 response, not guessed.
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'image',
    image: caption ? { link, caption: String(caption).slice(0, 1024) } : { link }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 20000
  });
  return response.data?.messages?.[0]?.id || null;
}

// GUIA DEL HUESPED (2026-10-07): documento (PDF) al huesped por Meta Cloud API.
// Solo lo pide el PMS para una reserva confirmada y dentro de la ventana de
// 24 h; el enlace lo manda el PMS y se valida contra la lista cerrada de
// guest-documents.js.
async function sendM0GuestDocument(to, { link, filename, caption }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), documentMessagePayload(phone, { link, filename, caption }), {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 20000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function sendM0ClosedInternalTemplate(to, { name, language, parameters }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  // 2026-10-06: la plantilla corta del aviso interno (mio_aviso_interno_v2)
  // lleva 4 parametros; la de siempre, 5. Se acepta de 0 a 10 (2026-10-12, R2:
  // las plantillas al huesped sin variables van sin componente de cuerpo).
  if (!name || !language || !Array.isArray(parameters) || parameters.length > 10) {
    throw Object.assign(new Error('invalid_internal_template'), { code: 'invalid_internal_template' });
  }
  const components = parameters.length
    ? [{ type: 'body', parameters: parameters.map((text) => ({ type: 'text', text })) }] : [];
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'template',
    template: { name, language: { code: language }, ...(components.length ? { components } : {}) }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function sendPilotWhatsAppFlow(to, { flowId, flowToken, firstScreen, ctaText, bodyText }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  if (!flowId) throw Object.assign(new Error('invalid_flow_id'), { code: 'invalid_flow_id' });
  // Meta's send-message API only resolves published Flows -- there is no
  // "send a draft" parameter here (confirmed live: both "mode" and
  // "flow_mode" were rejected with 400 "Unexpected key ... parameters").
  // Testing an unpublished Flow is only possible from WhatsApp Manager's own
  // preview. Whoever is allowed to receive this Flow while it is new is
  // controlled entirely by the caller's restrictToTestPhones/testAllowlist
  // gate, not by anything sent to Meta.
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: bodyText },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3', flow_token: flowToken, flow_id: flowId,
          flow_cta: ctaText, flow_action: 'navigate',
          // flow_action_payload.data is optional, but Meta rejects it as an
          // invalid parameter when present as an empty object -- omit it
          // entirely rather than sending {} when there is nothing to
          // pre-populate on the first screen.
          flow_action_payload: { screen: firstScreen }
        }
      }
    }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

// CONTACTO CON UNA PERSONA (2026-10-14): mensaje con botones de respuesta rapida
// (interactive "button"). Al tocarlo, Meta devuelve interactive.button_reply con
// el titulo, que meta-inbound.js ya convierte en el texto del huesped.
async function sendPilotWhatsAppButtons(to, { bodyText, buttons }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: String(bodyText || '').slice(0, 1024) },
      action: { buttons: buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) }
    }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

// AVISOS CON BOTONES (José Manuel, 2026-11-10): lista de opciones (interactive
// "list") para los avisos internos con mas de 3 respuestas. Al tocar una fila,
// Meta devuelve interactive.list_reply con su id ("aviso:<decision>:<n>"), que
// meta-inbound.js convierte en "BOTON AVISO <decision> <n>".
async function sendPilotWhatsAppList(to, { bodyText, buttonText, rows }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', to: phone, type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: String(bodyText || '').slice(0, 1024) },
      action: { button: buttonText, sections: [{ title: 'Respuestas', rows: rows.map((r) => ({ id: r.id, title: r.title,
        ...(r.description ? { description: r.description } : {}) })) }] }
    }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

// REACCION ✅ AL AVISO LEIDO (José Manuel, 2026-10-23, instruccion 54): WhatsApp
// no deja borrar un mensaje enviado; si deja reaccionar a uno del chat (Cloud
// API, type 'reaction' con el message_id del mensaje y el emoji). Se usa para
// marcar con ✅ el aviso que José Manuel ya dio por leido.
async function sendPilotWhatsAppReaction(to, { messageId, emoji }) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'reaction',
    reaction: { message_id: messageId, emoji }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function sendPilotWhatsAppTemplate(to, templateName, parameters, documentProviderReference = null) {
  const phone = normalizePhone(to);
  if (!phone) throw Object.assign(new Error('invalid_recipient'), { code: 'invalid_recipient' });
  const components = [];
  if (documentProviderReference) {
    components.push({ type: 'header', parameters: [{ type: 'document', document: { id: documentProviderReference } }] });
  }
  components.push({
    type: 'body',
    parameters: parameters.map((value) => ({ type: 'text', text: String(value) }))
  });
  const response = await axios.post(whatsappApiUrl(), {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'template',
    template: { name: templateName, language: { code: 'es_CO' }, components }
  }, {
    headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data?.messages?.[0]?.id || null;
}

async function syncPilotLeadToBrain(lead) {
  const headers = {};
  if (process.env.BRAIN_SERVICE_TOKEN) headers['X-Brain-Service-Token'] = process.env.BRAIN_SERVICE_TOKEN;
  await axios.post(`${BRAIN_URL}/lead/upsert`, lead, { timeout: 10000, headers });
}

const pilotOrchestrator = new PilotOrchestrator({
  pms: pmsPilotClient,
  ai: pilotAi,
  brainSync: syncPilotLeadToBrain,
  sendText: sendPilotWhatsAppText,
  sendImage: sendPilotWhatsAppImage,
  context: {
    organizationKey: PILOT_ORGANIZATION_KEY,
    verticalKey: PILOT_VERTICAL_KEY,
    channelKey: 'whatsapp',
    channelAccountKey: PILOT_CHANNEL_ACCOUNT_KEY || null,
    conversationKey: (phone) => `whatsapp:${crypto.createHmac(
      'sha256',
      process.env.PILOT_CONVERSATION_SALT || process.env.PILOT_SAFETY_SALT || PMS_LITE_WEBHOOK_SECRET
    ).update(String(phone)).digest('hex')}`
  },
  logger: console
});

// EXPERIMENTO "el LLM escribe" (2026-09-24): el proveedor conversacional se
// construye AQUI, antes del dispatcher, porque el dispatcher lo necesita para
// redactar. Es el mismo objeto que usa la ruta de interpretacion mas abajo.
const conversationalProvider = new OpenAiProvider({
  apiKey: process.env.OPENAI_API_KEY,
  model: process.env.NEW_LLM_CONVERSATIONAL_MODEL || 'gpt-5.6-luna',
  effort: conversationalEffort(process.env),
  http: axios
});

// Gerente interno (D1.2): mismo modelo, sin esfuerzo fijado (no entró en el examen).
const managerProvider = new OpenAiProvider({
  apiKey: process.env.OPENAI_API_KEY,
  model: conversationalProvider.model,
  http: axios
});

const m0ClosedPilot = createM0ClosedPilotDispatcher({
  config: {
    enabled: M0_CLOSED_PILOT_ENABLED,
    guestPhone: M0_CLOSED_PILOT_GUEST_PHONE,
    internalPhone: M0_CLOSED_PILOT_INTERNAL_PHONE,
    allowlist: PMS_LITE_ALLOWLIST_PHONES,
    metaSignatureRequired: META_SIGNATURE_REQUIRED,
    pmsM0Enabled: PMS_LITE_M0_ENABLED,
    controlledIngressEnabled: PMS_LITE_CONTROLLED_INGRESS_ENABLED,
    pmsConfigured: Boolean(PMS_LITE_ENABLED && PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET),
    receiptsEnabled: M0_CLOSED_PILOT_RECEIPTS_ENABLED,
    internalTemplateName: M0_CLOSED_PILOT_INTERNAL_TEMPLATE_NAME,
    internalTemplateLanguage: M0_CLOSED_PILOT_INTERNAL_TEMPLATE_LANGUAGE,
    flow: { enabled: M0_CLOSED_PILOT_FLOW_ENABLED, flowId: M0_CLOSED_PILOT_FLOW_ID,
      firstScreen: M0_CLOSED_PILOT_FLOW_FIRST_SCREEN,
      restrictToTestPhones: M0_CLOSED_PILOT_FLOW_RESTRICT_TO_TEST_PHONES,
      testAllowlist: M0_CLOSED_PILOT_FLOW_TEST_ALLOWLIST_PHONES },
    // Incremento D3.3: default seguro OFF -- ver definición arriba.
    naturalPresentationEnabled: M0_NATURAL_PRESENTATION_ENABLED,
    naturalPresentationRestrictToTestPhones: M0_NATURAL_PRESENTATION_RESTRICT_TO_TEST_PHONES,
    naturalPresentationTestAllowlist: M0_NATURAL_PRESENTATION_TEST_ALLOWLIST_PHONES
  },
  pms: pmsPilotClient,
  // P5 (A22): cada fila sale por el número de su propiedad; sin número, por Miu.
  numeroSalida: salidaPorNumero,
  sendText: sendPilotWhatsAppText,
  sendTemplate: sendM0ClosedInternalTemplate,
  sendFlow: sendPilotWhatsAppFlow,
  sendButtons: sendPilotWhatsAppButtons,
  sendList: sendPilotWhatsAppList,
  sendReaction: sendPilotWhatsAppReaction,
  sendPhoto: sendM0ApartmentPhoto,
  sendVideo: sendM0ApartmentVideo,
  sendDocument: sendM0GuestDocument,
  // Incremento D3.3: misma instancia de PilotAi ya usada por interpret()/
  // present() -- redact() solo se invoca si naturalPresentationEnabled es
  // true (ver deliver() en m0-closed-pilot.js).
  redactionAi: pilotAi,
  // Experimento (2026-09-24): el redactor. Solo actua con paquete v2 y solo
  // si la ruta conversacional esta encendida -- misma compuerta que la
  // interpretacion, para que no haya un turno entendido por legacy y escrito
  // por el modelo nuevo.
  writerProvider: () => (readGateConfig(process.env).enabled ? conversationalProvider : null),
  writerTimeoutMs: Number(process.env.NEW_LLM_CONVERSATIONAL_TIMEOUT_MS || 20000),
  logger: console
});

const m0DeliveryReceipts = createM0DeliveryReceiptHandler({
  config: { enabled: M0_CLOSED_PILOT_RECEIPTS_ENABLED,
    guestPhone: M0_CLOSED_PILOT_GUEST_PHONE, internalPhone: M0_CLOSED_PILOT_INTERNAL_PHONE,
    allowlist: PMS_LITE_ALLOWLIST_PHONES, metaSignatureRequired: META_SIGNATURE_REQUIRED,
    pmsConfigured: Boolean(PMS_LITE_ENABLED && PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET) },
  pms: pmsPilotClient,
  logger: console
});

// BLOQUE C: ruta conversacional nueva.
//
// OpenAI es el proveedor PRINCIPAL de esta ruta. Anthropic sigue intacto donde
// hoy corresponde -- present(), redact() y la propia interpretacion legacy --
// y el audio sigue con el transcriptor de OpenAI que ya existia. No se
// reconstruye nada de eso.
//
// El proveedor se construye SIEMPRE, incluso con la ruta apagada: si falta la
// clave se descubre aqui, al arrancar, y no en el primer turno de un huesped.
// Compuerta propia de D1.2, independiente de la del huesped: son dos
// superficies distintas y una no debe encender la otra. Fail closed -- solo el
// literal "true".
function managerRouteEnabled() {
  return String(process.env.NEW_LLM_MANAGER_ROUTE_ENABLED || '').trim() === 'true';
}

// Cuando el caso no queda inequivoco se PREGUNTA, y se pregunta con lo que el
// PMS sabe: los candidatos reales, nombrados por apartamento para que el
// gerente los distinga sin tener que leer una clave. Nunca se elige por el.
function preguntaPorCaso(respuesta) {
  const candidatos = respuesta?.candidates || [];
  if (candidatos.length > 1) {
    const lista = candidatos.slice(0, 5)
      .map((c) => `${c.case_key}${c.apartment_code ? ` (${c.apartment_code})` : ''}`)
      .join('; ');
    return `Hay varios casos que encajan y no quiero equivocarme: ${lista}. ¿Cuál de ellos?`;
  }
  if (respuesta?.reason === 'reference_not_found') {
    return 'No encuentro ningún caso abierto que encaje con esa referencia. ¿Me das la clave del caso?';
  }
  if (respuesta?.status === 'not_authorized') return 'No puedo atender esa petición ahora mismo.';
  return 'No tengo claro de qué caso hablas. Dime la clave del caso o el apartamento, por favor.';
}

const newRouteGate = readGateConfig(process.env);
// (conversationalProvider se construye arriba, antes del dispatcher.)
console.log('LLM ROUTE >', {
  enabled: newRouteGate.enabled,
  allowlist_size: newRouteGate.phones.length,
  model: process.env.NEW_LLM_CONVERSATIONAL_MODEL || 'gpt-5.6-luna',
  effort: conversationalProvider.effort,
  openai_key: process.env.OPENAI_API_KEY ? 'presente' : 'AUSENTE'
});

// El enrutador recibe la instancia legacy y cae a ella ante cualquier duda.
// Con la ruta apagada su unico efecto es una comparacion de cadena por turno.
const m0InterpretationAi = createInterpretationRouter({
  legacyAi: pilotAi,
  provider: conversationalProvider,
  pmsClient: pmsPilotClient,
  logger: console,
  timeoutMs: Number(process.env.NEW_LLM_CONVERSATIONAL_TIMEOUT_MS || 20000)
});

// Con el cajón apagado es capturarConRespaldo, igual que siempre (lib/pilot/cajon-archivos.js).
const capturarConCajon = crearCapturaConCajon({ pms: pmsPilotClient, http: axios });
const m0CommercialResponder = createM0CommercialResponder({
  capture: (payload) => capturarConCajon((p) => pmsWarmup.run(() => pilotOrchestrator.capture(p)), payload),
  ai: m0InterpretationAi,
  closedPilot: m0ClosedPilot,
  pms: pmsPilotClient,
  logger: console,
  // Cami multipropiedad (P6): propiedad del número que recibió el mensaje.
  propiedadDeNumero: (id) => cacheNumerosPropiedad.propiedadDe(id)
});

let m0AttestationFreshUntil = 0;
let m0AttestationPromise = null;
async function ensureM0RuntimeAttestation() {
  if (!PMS_LITE_M0_ENABLED) return null;
  if (Date.now() < m0AttestationFreshUntil) return { status: 'fresh' };
  if (m0AttestationPromise) return m0AttestationPromise;
  m0AttestationPromise = pmsPilotClient.attestM0({
    component: 'whatsapp_webhook',
    m0_enabled: true,
    controlled_ingress_enabled: PMS_LITE_CONTROLLED_INGRESS_ENABLED,
    meta_signature_required: META_SIGNATURE_REQUIRED,
    notice_version: CONSENT_NOTICE_VERSION,
    notice_text_hash: CONSENT_NOTICE_HASH
  }).then(async (result) => {
    await pmsPilotClient.registerOwnerAuthority({
      identity_reference: 'jose_manuel_gomez',
      apartment_codes: ['LF-210', 'LF-404', 'LF-1208']
    });
    m0AttestationFreshUntil = Date.now() + 5 * 60_000;
    return result;
  }).finally(() => { m0AttestationPromise = null; });
  return m0AttestationPromise;
}

async function runM0OperatorProposalRelay() {
  // Deliberately inert unless the operator supplies the short-lived v2 trigger.
  // This prevents any legacy environment values from repeating a request at restart.
  if (M0_OPERATOR_PROPOSAL_RELAY_VERSION !== 'v2') return null;
  if (!PMS_LITE_M0_ENABLED || !PMS_LITE_BASE_URL || !PMS_LITE_WEBHOOK_SECRET) {
    throw new Error('m0_operator_proposal_not_ready');
  }
  const requestId = (process.env.M0_OPERATOR_PROPOSAL_REQUEST_ID || '').trim();
  const checkIn = (process.env.M0_OPERATOR_PROPOSAL_CHECK_IN || '').trim();
  const checkOut = (process.env.M0_OPERATOR_PROPOSAL_CHECK_OUT || '').trim();
  const guests = Number(process.env.M0_OPERATOR_PROPOSAL_GUESTS || 0);
  const apartmentCode = (process.env.M0_OPERATOR_PROPOSAL_APARTMENT_CODE || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{8,120}$/.test(requestId)
    || !/^\d{4}-\d{2}-\d{2}$/.test(checkIn)
    || !/^\d{4}-\d{2}-\d{2}$/.test(checkOut)
    || !Number.isInteger(guests) || guests < 1 || guests > 12
    || !['LF-210', 'LF-404', 'LF-1208'].includes(apartmentCode)) {
    throw new Error('m0_operator_proposal_invalid_request');
  }
  const result = await pmsPilotClient.requestLatestSupervisedProposals({
    request_id: requestId, check_in: checkIn, check_out: checkOut, guests, apartment_code: apartmentCode
  });
  console.log('[m0-operator-proposal] completed', {
    action: result?.action || null,
    proposal_count: Array.isArray(result?.proposals) ? result.proposals.length : null,
    apartment_codes: Array.isArray(result?.proposals) ? result.proposals.map((item) => item.apartment_code) : [],
    calendar_sync: result?.calendar_sync || null,
    messages_sent: result?.messages_sent ?? null
  });
  return result;
}

async function runM0OperatorAvailabilityCertificationRelay() {
  // A one-shot, versioned operator gate: it cannot run accidentally from legacy values.
  if (M0_OPERATOR_AVAILABILITY_CERTIFICATION_VERSION !== 'v1') return null;
  if (!PMS_LITE_M0_ENABLED || !PMS_LITE_BASE_URL || !PMS_LITE_WEBHOOK_SECRET) {
    throw new Error('m0_operator_availability_certification_not_ready');
  }
  const requestId = (process.env.M0_OPERATOR_AVAILABILITY_CERTIFICATION_REQUEST_ID || '').trim();
  const start = (process.env.M0_OPERATOR_AVAILABILITY_CERTIFICATION_START || '').trim();
  const endExclusive = (process.env.M0_OPERATOR_AVAILABILITY_CERTIFICATION_END_EXCLUSIVE || '').trim();
  const sourceReference = (process.env.M0_OPERATOR_AVAILABILITY_CERTIFICATION_SOURCE_REFERENCE || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{8,120}$/.test(requestId)
    || !/^\d{4}-\d{2}-\d{2}$/.test(start)
    || !/^\d{4}-\d{2}-\d{2}$/.test(endExclusive)
    || sourceReference.length < 10 || sourceReference.length > 200) {
    throw new Error('m0_operator_availability_certification_invalid_request');
  }
  const result = await pmsPilotClient.registerOperationalAvailabilityCertification({
    request_id: requestId,
    window: { start, end_exclusive: endExclusive },
    source_reference: sourceReference,
    certified_by: 'jose_manuel',
    certified_by_role: 'administrador',
    units: ['LF-210', 'LF-404', 'LF-1208'].map((apartment_code) => ({ apartment_code, zero_blocks_confirmed: true }))
  });
  console.log('[m0-operator-availability-certification] completed', {
    window: result?.window || null,
    scope: result?.scope || [],
    certification_count: Array.isArray(result?.results) ? result.results.length : null,
    messages_sent: result?.messages_sent ?? null,
    external_calls_performed: result?.external_calls_performed ?? null
  });
  return result;
}

async function runM0OperatorPreReservationRelay() {
  // This one-shot gate creates only an internal pre-reservation.  The PMS
  // keeps owner notification held and requires later Airbnb verification.
  if (M0_OPERATOR_PRERESERVATION_RELAY_VERSION !== 'v1') return null;
  if (!PMS_LITE_M0_ENABLED || !PMS_LITE_BASE_URL || !PMS_LITE_WEBHOOK_SECRET) {
    throw new Error('m0_operator_pre_reservation_not_ready');
  }
  const requestId = (process.env.M0_OPERATOR_PRERESERVATION_REQUEST_ID || '').trim();
  const apartmentCode = (process.env.M0_OPERATOR_PRERESERVATION_APARTMENT_CODE || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{8,120}$/.test(requestId) || !['LF-210', 'LF-404', 'LF-1208'].includes(apartmentCode)) {
    throw new Error('m0_operator_pre_reservation_invalid_request');
  }
  const result = await pmsPilotClient.createLatestSupervisedPreReservation({
    request_id: requestId, apartment_code: apartmentCode
  });
  console.log('[m0-operator-pre-reservation] completed', {
    pre_reservation_id: result?.pre_reservation_id || null,
    state: result?.state || null,
    airbnb_verification_required: result?.airbnb_verification_required ?? null,
    owner_notification_held: result?.owner_notification_held ?? null,
    messages_sent: result?.messages_sent ?? null,
    external_calls_performed: result?.external_calls_performed ?? null
  });
  return result;
}

const supervisedOutboundAdapter = new SupervisedOutboundAdapter({
  pms: pmsPilotClient,
  sendSessionText: sendPilotWhatsAppText,
  sendTemplate: sendPilotWhatsAppTemplate,
  logger: console
});
app.locals.supervisedOutboundAdapter = supervisedOutboundAdapter;

async function runM0OperatorSupervisedOutboundRelay() {
  return runSupervisedReservationConfirmationRelay({
    gateVersion: M0_OPERATOR_SUPERVISED_OUTBOUND_RELAY_VERSION,
    m0Enabled: PMS_LITE_M0_ENABLED,
    pms: pmsPilotClient,
    adapter: supervisedOutboundAdapter,
    allowlist: PMS_LITE_ALLOWLIST_PHONES,
    logger: console
  });
}

async function runM0OperatorRuntimeReactivationRelay() {
  // Explicit, one-shot, operator-gated recovery after a fail-closed deploy.
  // It only changes the M0 runtime control plane; it cannot send a guest
  // message and it leaves the reservation-confirmation relay independently off.
  if (M0_OPERATOR_RUNTIME_REACTIVATION_VERSION !== 'v1') return null;
  if (!PMS_LITE_M0_ENABLED || !PMS_LITE_BASE_URL || !PMS_LITE_WEBHOOK_SECRET) {
    throw new Error('m0_operator_runtime_reactivation_not_ready');
  }
  const commandId = `m0-reactivate-${Date.now()}`;
  const sourceEventHash = crypto.createHash('sha256')
    .update(`F-ALO-001:${commandId}:operator_api`).digest('hex').toUpperCase();
  const result = await pmsPilotClient.setM0RuntimeControl({
    command_id: commandId,
    source_event_hash: sourceEventHash,
    source_type: 'operator_api',
    state: 'active',
    reason_code: 'M0_CONTROLLED_TEST_RESUME',
    occurred_at: new Date().toISOString()
  });
  console.log('[m0-operator-runtime-reactivation] completed', {
    state: result?.state || null,
    status: result?.status || null,
    messages_sent: 0,
    external_calls_performed: 0
  });
  return result;
}

function observeM0Soon(reason) {
  if (!PMS_LITE_M0_ENABLED) return;
  setImmediate(() => { void observeM0({ enabled: true, pms: pmsPilotClient, reason, logger: console }); });
}

// `[m0-monitor] unavailable 503` permanente (diagnosticado 2026-09-25): el
// panel del PMS exige una atestacion del webhook vigente (TTL 15 min), pero
// el webhook solo atestiguaba al atender un mensaje, con 5 min de frescura.
// Sin trafico, la atestacion caducaba y el observador fallaba cada minuto.
// Ahora renueva la atestacion antes de observar: como esta cacheada 5 min,
// cuesta una llamada al PMS cada 5 min, no una por minuto.
startM0ObservationLoop({ enabled: PMS_LITE_M0_ENABLED, observe: async (reason) => {
  await ensureM0RuntimeAttestation().catch((error) => {
    console.warn('[m0-monitor] attestation_failed', { code: error?.code || error?.message || 'unknown' });
  });
  await observeM0({ enabled: true, pms: pmsPilotClient, reason, logger: console, salud: saludCaptura });
} });

// Objetivo persistente "conectar aviso interno sin evento entrante"
// (2026-09-13), pedido directo de Jose Manuel tras el caso real de Felipe
// Brand: reutiliza el mismo loop generico (startM0ObservationLoop) ya
// probado, con su propio intervalo -- esta corrida NUNCA toca ni depende del
// observador de arriba (procesos independientes, un fallo en uno no afecta
// al otro). Cierra el hueco real: hasta hoy, la UNICA forma de entregar un
// mensaje interno (porteria/operaciones) era de forma sincronica dentro del
// mismo mensaje de WhatsApp entrante que lo genero -- si alguno quedara
// 'pending' sin un evento nuevo del mismo caso, nunca se reintentaria.
startM0ObservationLoop({ enabled: PMS_LITE_M0_ENABLED, intervalMs: 60_000, name: 'internal_outbox_poll', observe: async () => {
  const results = await m0ClosedPilot.pollPendingInternalOutbox();
  if (results.length) console.log('[m0-closed] internal_outbox_poll', { count: results.length, results });
} });

// TEO ESCRIBE DESDE EL NÚMERO DE TENGO (PMS migración 1052): cada 20 s se
// reclama la cola propia del PMS y se envía desde TENGOCAMELLO_PHONE_NUMBER_ID.
// Sin la variable o sin PMS configurado, no corre.
// Lista de números de Equipos (datos en el PMS): caché de 60 s, sin variable nueva.
const memoriaRemitentesEquipos = crearMemoriaRemitentes();
const cacheNumerosEquipos = crearCacheNumeros({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL });
if (PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET) cacheNumerosEquipos.refrescarSiVencio().catch(() => {});
// Números de marca (Quedó Bien): misma caché de 60 s, su propia lista en el PMS, sin variable nueva.
const memoriaRemitentesMarca = crearMemoriaRemitentesMarca();
const cacheNumerosMarca = crearCacheNumerosMarca({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL });
if (PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET) cacheNumerosMarca.refrescarSiVencio().catch(() => {});

startM0ObservationLoop({ enabled: Boolean(TENGOCAMELLO_PHONE_NUMBER_ID && PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET), intervalMs: 20_000,
  name: 'tengocamello_outbox_poll', observe: async () => {
    const r = await despacharSalidasTengoCamello({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
      enviarTexto: (to, body) => sendWhatsAppTextFrom(TENGOCAMELLO_PHONE_NUMBER_ID, to, body) });
    if (r.enviados || r.fallidos || r.inciertos) console.log('[tengocamello] outbox_poll', r);
  } });

// RESPUESTAS DE TEO A CONSULTAS DEL NÚMERO DEMO (PMS migración 1060): cada 20 s
// se reclama la cola del demo y se envía desde TENGOCAMELLO_DEMO_PHONE_NUMBER_ID.
startM0ObservationLoop({ enabled: Boolean(TENGOCAMELLO_DEMO_PHONE_NUMBER_ID && PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET), intervalMs: 20_000,
  name: 'tengocamello_demo_outbox_poll', observe: async () => {
    const r = await despacharSalidasTengoCamelloDemo({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
      enviarTexto: (to, body) => sendWhatsAppTextFrom(TENGOCAMELLO_DEMO_PHONE_NUMBER_ID, to, body) });
    if (r.enviados || r.fallidos || r.inciertos) console.log('[tengocamello-demo] outbox_poll', r);
  } });

// TENGO CAMELLO EQUIPOS (PMS migración 1088): aviso al dueño y respuestas de Teo.
startM0ObservationLoop({ enabled: Boolean(PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET), intervalMs: 20_000,
  name: 'equipos_outbox_poll', observe: async () => {
    const r = await despacharSalidasTengoCamello({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, rutaReclamar: RUTA_EQUIPOS_RECLAMAR, rutaResultado: rutaEquiposResultado, etiqueta: '[equipos]',
      // Fuera de 24 h el PMS entrega {plantilla} (migración 1380): sale como plantilla de Meta.
      enviarTexto: (to, body, salida) => (salida?.plantilla ? enviarSalidaEquipos(salida.phone_number_id, to, salida) : sendWhatsAppTextFrom(salida.phone_number_id, to, body)) });
    if (r.enviados || r.fallidos || r.inciertos) console.log('[equipos] outbox_poll', r);
  } });

// QUEDÓ BIEN (cola qb_outbox, PMS migración 1205): avisos al cliente y al equipo, desde el número de marca.
startM0ObservationLoop({ enabled: Boolean(PMS_LITE_BASE_URL && PMS_LITE_WEBHOOK_SECRET), intervalMs: 20_000,
  name: 'marca_outbox_poll', observe: async () => {
    await cacheNumerosMarca.refrescarSiVencio();
    const r = await despacharSalidasMarca({ pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, enviar: enviarMarca, numerosMarca: cacheNumerosMarca,
      clasificarFallo: clasificarFalloEnvio, subirMedia: subirMediaMarca });
    if (r.enviados || r.fallidos || r.inciertos) console.log('[marca] outbox_poll', r);
  } });

async function enviarWhatsApp(to, body) {
  const phone = normalizePhone(to);
  if (!phone) { console.error('enviarWhatsApp → número inválido:', to); return { sent: false, providerReference: null }; }
  try {
    const response = await axios.post(whatsappApiUrl(), {
      messaging_product: 'whatsapp',
      to: phone,
      text: { body }
    }, {
      headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
      timeout: 15000
    });
    const providerReference = response?.data?.messages?.[0]?.id || null;
    return { sent: Boolean(providerReference), providerReference };
  } catch (error) {
    console.error('Error enviando WhatsApp:', error?.response?.data || error.message);
    return { sent: false, providerReference: null };
  }
}

async function consultarBrain({ from, text, payload }) {
  try {
    const r = await axios.post(`${BRAIN_URL}/answer`, {
      question: text,
      Telefono: from,
      payload
    }, {
      timeout: 15000
    });
    
    return r.data?.reply_text || null;
  } catch (error) {
    console.error('[brain] Error consultando Brain:', error?.response?.data || error.message);
    return null;
  }
}

function getPmsLiteMessageId(payload) {
  return payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id || null;
}

function getPmsLiteTimestamp(payload) {
  const ts = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.timestamp;
  if (!ts) return new Date().toISOString();
  const seconds = Number(ts);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString();
}

function getPmsLiteContactName(payload) {
  return payload?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.profile?.name || undefined;
}

function signPmsLitePayload(timestamp, body) {
  if (!PMS_LITE_WEBHOOK_SECRET) return null;
  return crypto
    .createHmac('sha256', PMS_LITE_WEBHOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

async function enviarPmsLiteInbound({ from, text, payload }) {
  const startedAt = Date.now();
  const phoneMasked = maskPhone(from);
  const messageId = getPmsLiteMessageId(payload);
  const ingress=resolvePmsIngress({phone:normalizePhone(from),allowlist:PMS_LITE_ALLOWLIST_PHONES,
    controlledEnabled:PMS_LITE_CONTROLLED_INGRESS_ENABLED,preferControlled:PMS_LITE_M0_ENABLED});

  if (!PMS_LITE_ENABLED) {
    console.log('[pms-lite] skipped_disabled', {
      phone: phoneMasked
    });
    return { captured: false, ingressMode: ingress.mode, reason: 'disabled' };
  }
  if (!PMS_LITE_INBOUND_URL || !PMS_LITE_WEBHOOK_SECRET) {
    console.log('[pms-lite] missing_config', {
      inbound_url_present: Boolean(PMS_LITE_INBOUND_URL),
      webhook_secret_present: Boolean(PMS_LITE_WEBHOOK_SECRET),
      phone: phoneMasked
    });
    return { captured: false, ingressMode: ingress.mode, reason: 'missing_config' };
  }
  if (!ingress.allowed) {
    console.log('[pms-lite] skipped_not_allowlisted', {
      phone: phoneMasked,
      allowlist_count: PMS_LITE_ALLOWLIST_PHONES.length
    });
    return { captured: false, ingressMode: ingress.mode, reason: 'not_allowed' };
  }

  const timestamp = new Date().toISOString();
  const body = {
    telefono: normalizePhone(from),
    nombre: getPmsLiteContactName(payload),
    mensaje: text,
    timestamp: getPmsLiteTimestamp(payload),
    external_message_id: messageId || `wa-${normalizePhone(from)}-${Date.now()}`,
    origen: ingress.origin
  };
  const rawBody = JSON.stringify(body);
  const signature = signPmsLitePayload(timestamp, rawBody);

  try {
    await ensureM0RuntimeAttestation();
    console.log('[pms-lite] posting', {
      phone: phoneMasked,
      message_id_present: Boolean(messageId),
      inbound_url_path: getPmsLiteUrlPath(),
      timeout_ms: PMS_LITE_TIMEOUT_MS,
      ingress_mode: ingress.mode
    });
    const response = await axios.post(PMS_LITE_INBOUND_URL, body, {
      headers: {
        'Content-Type': 'application/json',
        'X-PMS-Timestamp': timestamp,
        'X-PMS-Signature': signature
      },
      timeout: PMS_LITE_TIMEOUT_MS
    });
    console.log('[pms-lite] inbound_ok', {
      status: response?.status,
      duration_ms: Date.now() - startedAt
    });
    return {
      captured: true,
      ingressMode: ingress.mode,
      deduplicated: response?.data?.data?.deduplicated === true,
      newlyEnrolled: response?.data?.data?.newly_enrolled === true,
      leadId: response?.data?.data?.lead?.id || null,
      interactionId: response?.data?.data?.interaction?.id || null,
      consentNotice: response?.data?.data?.consent_notice || null,
      consentActive: response?.data?.data?.consent_active === true
    };
  } catch (error) {
    const timedOut = error?.code === 'ECONNABORTED' || String(error?.message || '').toLowerCase().includes('timeout');
    if (timedOut) {
      console.log('[pms-lite] inbound_timeout', {
        code: error?.code,
        duration_ms: Date.now() - startedAt
      });
      return { captured: false, ingressMode: ingress.mode, reason: 'timeout' };
    }
    if (error?.response) {
      if(error.response.status===409&&ingress.mode==='controlled_cohort') {
        console.log('[pms-lite] controlled_cap_reached',{duration_ms:Date.now()-startedAt});
        return { captured: false, ingressMode: ingress.mode, reason: 'cap_reached' };
      }
      console.log('[pms-lite] inbound_http_error', {
        status: error.response.status,
        code: error?.code,
        remote_code: error?.response?.data?.error?.code || error?.response?.data?.error || null,
        duration_ms: Date.now() - startedAt
      });
      return { captured: false, ingressMode: ingress.mode, reason: 'http_error' };
    }
    console.log('[pms-lite] inbound_error', {
      code: error?.code,
      duration_ms: Date.now() - startedAt
    });
    return { captured: false, ingressMode: ingress.mode, reason: 'network_error' };
  }
}

async function enviarUbicacion(to, lat, lng, name, address = '') {
  const phone = normalizePhone(to);
  if (!phone) return;
  try {
    await axios.post(whatsappApiUrl(), {
      messaging_product: 'whatsapp',
      to: phone,
      location: {
        latitude: String(lat),
        longitude: String(lng),
        name,
        address
      }
    }, {
      headers: { Authorization: `Bearer ${whatsappToken()}`, 'Content-Type': 'application/json' },
      timeout: 15000
    });
  } catch (error) {
    console.error('Error enviando ubicación:', error?.response?.data || error.message);
  }
}

async function consultarChatGPT(pregunta) {
  if (!process.env.OPENAI_API_KEY) return 'Gracias por tu mensaje.';
  const r = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'Eres el asistente de Miu La Frontera (Medellín). Responde claro, amable y breve. Si no sabes la respuesta, di que lo consultarás con el equipo humano.' },
      { role: 'user', content: pregunta }
    ],
    temperature: 0.4,
    max_tokens: 300
  });
  return r.choices[0]?.message?.content?.trim() || 'Gracias por tu mensaje.';
}

// ===============================
// Google Sheets helpers
// ===============================
async function getSheetsClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: GOOGLE_CREDS,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
  });
  return google.sheets({ version: 'v4', auth });
}

/** Lee la fila de un apartamento y la devuelve como objeto {header: value} */
async function obtenerFilaPorApartamento(apto) {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SPREADSHEET_ID,
    range: process.env.SHEETS_RANGE || 'Caracteristicas!A:Z'
  });
  const rows = res.data.values || [];
  if (rows.length < 2) return null;

  const headers = rows[0].map(h => String(h || '').trim());
  // Asumimos columna A = Apto, columna B = Estado (si existe)
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = row[idx]; });
    const numero = String(row[0] || '').trim();
    const estado = String(row[1] || '').trim().toLowerCase();
    if (numero === String(apto).trim() && (!estado || estado === 'activo')) {
      return obj;
    }
  }
  return null;
}

function extractWifi(row) {
  const ssid = row?.SSID || row?.Red || row?.red || row?.WifiRed || row?.WIFI_RED || '';
  const password = row?.WiFi || row?.wifi || row?.ClaveWiFi || row?.CLAVE_WIFI || row?.Password || '';
  return { ssid, password };
}

function extractHowTo(row) {
  return {
    calentador: row?.Calentador || row?.calentador || '',
    ducha: row?.Ducha || '',
    cocina: row?.Cocina || '',
    tv: row?.TV || row?.Televisor || '',
    otros: row?.Notas || row?.Instrucciones || ''
  };
}

// ===============================
// Webhook verification (GET /webhook)
// ===============================
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'dev-verify-token';
// Webhook de OpenAI (realtime.call.incoming). Firma Standard Webhooks con
// VOZ_OPENAI_WEBHOOK_SECRET; responde 404 mientras la funcion este apagada.
app.post('/voz/openai/webhook', (req, res) => {
  const r = vozCalls.handleWebhook({ rawBody: req.rawBody, headers: req.headers, body: req.body });
  res.status(r.status).json(r.body);
});

// LLAMADA DE EMERGENCIA A JOSÉ (2026-11-10): la pide el PMS con firma HMAC.
// 404 mientras LLAMADA_EMERGENCIA_ON no sea 1. Ver lib/voz/LLAMADA_EMERGENCIA.md.
app.post('/internal/voz/llamada-emergencia', async (req, res) => {
  try {
    const r = await manejarLlamadaEmergencia({ headers: req.headers, rawBody: req.rawBody, body: req.body });
    res.status(r.status).json(r.body);
  } catch (e) {
    console.error('[voz] llamada_emergencia_ruta_error', String(e?.message || e).slice(0, 120));
    res.status(500).json({ ok: false, error: 'internal_error' });
  }
});

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

// ===============================
// Extraer texto de distintos tipos
// ===============================
function getIncomingText(payload) {
  const msg = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!msg) return { from: null, text: null };
  const from = msg.from;

  if (msg.text?.body) return { from, text: msg.text.body.trim() };
  if (msg.interactive?.button_reply?.title) return { from, text: msg.interactive.button_reply.title.trim() };
  if (msg.interactive?.list_reply?.title) return { from, text: msg.interactive.list_reply.title.trim() };
  return { from, text: null };
}

// ===============================
// Menú (1–9)
// ===============================
const MENU_TXT = [
  '1) Reservas, disponibilidad y tarifas',
  '2) Reconfirmar reserva, pago anticipo, formas de pago',
  '3) Horarios Check In / Out',
  '4) Ubicación GPS e Indicaciones para Ingreso',
  '5) Reglas de la casa',
  '6) Clave Wifi',
  '7) Funcionamiento apartamento',
  '8) Encuesta Satisfacción',
  '9) Otras Preguntas'
].join('\n');

async function enviarMenu(to) {
  await enviarWhatsApp(to, [
    '¡Hola! 👋 Soy el asistente de Miu La Frontera.',
    'Elige una opción:',
    MENU_TXT
  ].join('\n'));
}

// ===============================
// Opción 1: Flujo de reserva
// ===============================
const DATE_RE = /^(\d{4}-\d{2}-\d{2})$/;

const sessions = new Map(); // key: from => { step, draft }
function getSession(id) { if (!sessions.has(id)) sessions.set(id, { step: 'idle', draft: {} }); return sessions.get(id); }
function resetSession(id) { sessions.set(id, { step: 'idle', draft: {} }); }

async function startBookingFlow(from) {
  const s = getSession(from);
  s.step = 'ask_checkin';
  s.draft = {};
  await enviarWhatsApp(from, 'Perfecto 🗓️\nIndícame la fecha de *check-in* en formato YYYY-MM-DD (ej: 2025-09-03)');
}

async function handleBookingFlow(from, text) {
  const s = getSession(from);
  const t = (text || '').trim();

  if (s.step === 'ask_checkin') {
    if (!DATE_RE.test(t)) return enviarWhatsApp(from, 'Formato inválido. Usa YYYY-MM-DD. Ej: 2025-09-03');
    s.draft.checkin = t;
    s.step = 'ask_checkout';
    return enviarWhatsApp(from, 'Gracias. Ahora la fecha de *check-out* (YYYY-MM-DD)');
  }

  if (s.step === 'ask_checkout') {
    if (!DATE_RE.test(t)) return enviarWhatsApp(from, 'Formato inválido. Usa YYYY-MM-DD. Ej: 2025-09-06');
    if (new Date(t) <= new Date(s.draft.checkin)) return enviarWhatsApp(from, 'El check-out debe ser posterior al check-in. Intenta nuevamente.');
    s.draft.checkout = t;
    s.step = 'ask_people';
    return enviarWhatsApp(from, '¿Para cuántas personas? (ej: 1, 2, 3...)');
  }

  if (s.step === 'ask_people') {
    const n = parseInt(t.replace(/[^\d]/g, ''), 10);
    if (!n || n < 1 || n > 6) return enviarWhatsApp(from, 'Indica un número entre 1 y 6, por favor.');
    s.draft.people = n;

    // Buscar disponibilidad y ENVIAR LINK + OPCIONES
    s.step = 'await_apto_or_done';
    await enviarWhatsApp(from, 'Un momento, verifico disponibilidad y tarifas...');
    const r = await checkAvailabilityAndRate(s.draft);

    const sample = (r.options || []).slice(0, 3).map(o =>
      `• ${o.apto} — ${o.title} — ${o.from ? `desde ${formatCOP(o.from)} ${o.currency}` : 'precio en pantalla'}`
    ).join('\n');

    const msg = [
      r.available ? '¡Tenemos disponibilidad! ✅' : 'Por ahora no vemos disponibilidad en nuestras pruebas.',
      `Fechas: ${s.draft.checkin} → ${s.draft.checkout} (x${s.draft.people})`,
      '',
      'Puedes ver y reservar aquí:',
      r.search_url,
      sample ? `\nOpciones:\n${sample}` : '',
      '',
      'Si prefieres que yo la haga, dime el número del apartamento (por ejemplo “1208”).'
    ].filter(Boolean).join('\n');

    return enviarWhatsApp(from, msg);
  }

  // Esperamos que el huésped diga "1208" o que indique que reserva por el link
  if (s.step === 'await_apto_or_done') {
    const apto = parseAptoFromText(t);

    // Si dice que la hace por el link
    if (/reserv(ar|o|é)|link|yo lo hago/i.test(t) && !apto) {
      resetSession(from);
      await enviarWhatsApp(from, 'Perfecto. Si necesitas ayuda con el proceso, estoy aquí. 😉');
      return enviarMenu(from);
    }

    if (!apto) {
      return enviarWhatsApp(from, 'Dime el número del apartamento para reservar (ej: “1208”).');
    }

    // Tenemos apto → pedir datos
    s.draft.apto = apto;
    s.step = 'ask_name';
    return enviarWhatsApp(from, `Perfecto, reservaré el ${apto}.\nPor favor, envíame tu *Nombre* (solo nombres).`);
  }

  if (s.step === 'ask_name') {
    s.draft.name = t.slice(0, 60);
    s.step = 'ask_lastname';
    return enviarWhatsApp(from, 'Ahora tu *Apellido*:');
  }

  if (s.step === 'ask_lastname') {
    s.draft.lastname = t.slice(0, 60);
    s.step = 'ask_country';
    return enviarWhatsApp(from, '¿País? (ej: Colombia)');
  }

  if (s.step === 'ask_country') {
    s.draft.country = t.slice(0, 80);
    s.step = 'ask_phone';
    return enviarWhatsApp(from, '¿Teléfono (con indicativo si es fuera de Colombia)?');
  }

  if (s.step === 'ask_phone') {
    const digits = t.replace(/[^\d]/g, '');
    if (digits.length < 7) return enviarWhatsApp(from, 'Teléfono inválido. Intenta nuevamente.');
    s.draft.phone = digits;
    s.step = 'ask_email';
    return enviarWhatsApp(from, '¿Correo electrónico?');
  }

  if (s.step === 'ask_email') {
    const email = t.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return enviarWhatsApp(from, 'Correo inválido. Intenta nuevamente.');
    s.draft.email = email;

    // Reservar: seleccionar apto → continuar → completar checkout
    try {
      await enviarWhatsApp(from, 'Procesando tu reserva… un momento por favor.');
      if (typeof selectAndCheckout !== 'function' || typeof createReservation !== 'function') {
        // Sin adapter → comparte link
        await enviarWhatsApp(from, buildSearchUrl({ checkin: s.draft.checkin, checkout: s.draft.checkout, people: s.draft.people }));
        resetSession(from);
        return enviarMenu(from);
      }

      const sel = await selectAndCheckout({
        checkin: s.draft.checkin,
        checkout: s.draft.checkout,
        people: s.draft.people,
        apto: s.draft.apto
      });
      if (!sel?.ok || !sel?.checkout_url) {
        await enviarWhatsApp(from, 'No pude abrir el checkout automáticamente. Te comparto el link con las opciones por si deseas completar desde allí:');
        await enviarWhatsApp(from, buildSearchUrl({ checkin: s.draft.checkin, checkout: s.draft.checkout, people: s.draft.people }));
        resetSession(from);
        return enviarMenu(from);
      }

      const r = await createReservation({
        checkout_url: sel.checkout_url,
        name: s.draft.name,
        lastname: s.draft.lastname,
        country: s.draft.country || 'Colombia',
        email: s.draft.email,
        phone: s.draft.phone,
        payment_method: 'Transferencia'
      });

      await enviarWhatsApp(from, '¡Listo! Tu reserva fue completada ✅\nTe debió llegar un correo de confirmación.');
      resetSession(from);
      return enviarMenu(from);

    } catch (err) {
      await enviarWhatsApp(from, 'Tuvimos un inconveniente completando la reserva. Te comparto el link para que puedas finalizarla directamente:');
      await enviarWhatsApp(from, buildSearchUrl({ checkin: s.draft.checkin, checkout: s.draft.checkout, people: s.draft.people }));
      await escalateToHuman(from, { motivo: 'reserva_fallida', draft: s.draft, error: err?.message });
      resetSession(from);
      return enviarMenu(from);
    }
  }
}

// === Integración real con el motor web ===
async function checkAvailabilityAndRate({ checkin, checkout, people }) {
  if (typeof checkAvailability === 'function') {
    try {
      const r = await checkAvailability({ checkin, checkout, people });
      return {
        available: !!r?.available,
        nightly_rate: r?.nightly_rate ?? null,
        total: r?.total ?? null,
        currency: r?.currency ?? 'COP',
        room_name: r?.room_name ?? '',
        search_url: r?.search_url ?? buildSearchUrl({ checkin, checkout, people }),
        options: r?.options ?? []
      };
    } catch {
      // Falla interna → devolvemos link para que el bot pueda seguir
      return {
        available: false,
        nightly_rate: null,
        total: null,
        currency: 'COP',
        room_name: '',
        search_url: buildSearchUrl({ checkin, checkout, people }),
        options: []
      };
    }
  }
  // Fallback mock si no hay adapter
  console.warn('[booking] usando mock de disponibilidad');
  return {
    available: true,
    nightly_rate: 180000,
    total: 540000,
    currency: 'COP',
    room_name: '',
    search_url: buildSearchUrl({ checkin, checkout, people }),
    options: []
  };
}

// ===============================
// Otras opciones (2–9)
// ===============================
async function manejarOpcion(from, n, textoCrudo) {
  // Chequeo de banderas aquí también por consistencia
  if (!FEATURES[String(n)]) {
    await enviarWhatsApp(from, `Esa opción está en construcción. Activas: ${enabledList()}.`);
    return enviarMenu(from);
  }

  switch (n) {
    case 1:
      return startBookingFlow(from);

    case 2:
      return enviarWhatsApp(from,
        '🧾 *Reconfirmar / Anticipo / Formas de pago*\n' +
        '— Para reconfirmar tu reserva responde con tu número de reserva.\n' +
        '— Anticipo: 30–50% según fecha; saldo al check-in.\n' +
        '— Formas de pago: transferencia, tarjeta (link), efectivo.\n' +
        '¿Deseas que te envíe el link de pago?');

    case 3:
      return enviarWhatsApp(from,
        '⏰ *Horarios*\n' +
        'Check-in: 15:00 — 22:00\n' +
        'Check-out: hasta 11:00\n' +
        'Ingresos fuera de horario: avísanos para coordinar.');

    case 4: {
      if (process.env.GPS_LAT && process.env.GPS_LNG && process.env.GPS_NAME) {
        await enviarUbicacion(from, process.env.GPS_LAT, process.env.GPS_LNG, process.env.GPS_NAME, 'Ingreso principal');
        return enviarWhatsApp(from,
          '📍 *Indicaciones de ingreso*\n' +
          'Al llegar, sigue la señalización hacia recepción / portería y menciona tu reserva.');
      } else {
        return enviarWhatsApp(from,
          '📍 *Ubicación e ingreso*\n' +
          'Estamos en La Frontera, El Poblado. Si necesitas el pin GPS exacto, avísame y te envío el link.');
      }
    }

    case 5:
      return enviarWhatsApp(from,
        '📘 *Reglas de la casa*\n' +
        '— No fumar dentro del apartamento.\n' +
        '— No fiestas.\n' +
        '— Respeta horarios de silencio.\n' +
        `Política de datos: ${process.env.POLITICA_URL}`);

    case 6: { // Clave WiFi
      const m = textoCrudo.match(/^6(?:\s*[-–>→]?\s*(\d{2,4}))?$/);
      if (!m || !m[1]) return enviarWhatsApp(from, 'Dime el número de apartamento (ej: 109)');
      const apto = m[1];
      const row = await obtenerFilaPorApartamento(apto);
      if (!row) return enviarWhatsApp(from, `No encontré el apto ${apto}. ¿Puedes confirmarlo?`);
      const { ssid, password } = extractWifi(row);
      return enviarWhatsApp(from,
        `🔐 *WiFi Apto ${apto}*\n` +
        (ssid ? `• Red: ${ssid}\n` : '') +
        (password ? `• Clave: ${password}\n` : ''));
    }

    case 7: { // Funcionamiento apartamento
      const m = textoCrudo.match(/^7(?:\s*[-–>→]?\s*(\d{2,4}))?$/);
      if (!m || !m[1]) return enviarWhatsApp(from, 'Dime el número de apartamento (ej: 109)');
      const apto = m[1];
      const row = await obtenerFilaPorApartamento(apto);
      if (!row) return enviarWhatsApp(from, `No encontré el apto ${apto}.`);
      const how = extractHowTo(row);

      const msgs = [`🛠️ *Funcionamiento Apto ${apto}*`];
      if (how.calentador) msgs.push(`• Calentador: ${how.calentador}`);
      if (how.ducha) msgs.push(`• Ducha: ${how.ducha}`);
      if (how.cocina) msgs.push(`• Cocina: ${how.cocina}`);
      if (how.tv) msgs.push(`• TV: ${how.tv}`);
      if (how.otros) msgs.push(`• Otros: ${how.otros}`);
      return enviarWhatsApp(from, msgs.join('\n'));
    }

    case 8:
      return enviarWhatsApp(from, `📝 *Encuesta de Satisfacción*\nNos ayudas 1 minuto: ${process.env.GOOGLE_FORMS_ENCUESTA}`);

    case 9:
      return enviarWhatsApp(from, 'Cuéntame tu pregunta en texto o audio. Intentaré ayudarte; si es necesario, te conecto con un humano.');
  }
}

async function escalateToHuman(from, payload) {
  const admin = process.env.ADMIN_WA_NUMBER;
  if (!admin) return;
  const msg = `Escalado desde ${from}:\n${typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)}`;
  await enviarWhatsApp(admin, msg);
}

// ===============================
// Webhook listener (POST /webhook)
// ===============================
app.post('/webhook', async (req, res) => {
  // CASO-0694 t54: lo que el catch final necesita para no perder un mensaje.
  let porGuardar = req.body;
  let guardado = false;
  try {
    const metaAuth = validateMetaSignature({
      rawBody: req.rawBody,
      signatureHeader: req.get('X-Hub-Signature-256'),
      appSecret: process.env.META_APP_SECRET,
      required: META_SIGNATURE_REQUIRED
    });
    if (!metaAuth.ok) {
      console.warn('[webhook] meta_signature_rejected', { code: metaAuth.error });
      return res.status(metaAuth.status).json({ error: metaAuth.error });
    }

    // SEGUNDO NÚMERO (2026-10-28): se enruta por metadata.phone_number_id ANTES
    // de todo lo demás. Lo de Miu (o sin metadata) sigue tal cual; lo de TenGo
    // Camello va al PMS por su endpoint y sale desde su número; lo demás se
    // ignora. Ver lib/pilot/numero-entrante.js.
    // REENVÍO (2026-11-07): ya verificada la firma de Meta, los cambios de un número
    // reenviado salen a su servicio SIN esperar y desaparecen de lo que sigue.
    const reenvio = despacharReenvios(req.body, REENVIO, { post: postReenvio });
    if (reenvio.reenviados && !reenvio.body) return res.sendStatus(200);
    const cuerpoEntrante = reenvio.body;
    porGuardar = cuerpoEntrante;
    // CASO-0819 t2: a quien escribe a Miu sin número visible se le pide, y lo que escribió entra cuando lo comparte o escribe con su número.
    const depsSinNumero = { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, miuId: process.env.PHONE_NUMBER_ID };
    const sinNumero = await resolverSinNumero(cuerpoEntrante, { ...depsSinNumero, isInternal: (tel) => m0ClosedPilot.isInternal(tel),
      pedirNumero: crearPedirNumero({ post: (...a) => axios.post(...a), token: () => process.env.ACCESS_TOKEN, phoneNumberId: process.env.PHONE_NUMBER_ID }) });
    // CASO-0819: lo que ningún camino va a leer (p. ej. un mensaje sin número visible) deja log y aviso a Teo. Sin esperar.
    void reportarDescartes(cuerpoEntrante, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, joseId: NUMERO_JOSE.phoneNumberId });
    // El PMS no contestó: Meta lo repite y no se pierde (el aviso de arriba cuenta cada mensaje una vez).
    if (sinNumero.reintentar) return res.sendStatus(503);
    const opcionesRuteo = { miuId: process.env.PHONE_NUMBER_ID, tengoId: TENGOCAMELLO_PHONE_NUMBER_ID, demoId: TENGOCAMELLO_DEMO_PHONE_NUMBER_ID,
      // Número de José (Coexistence): solo sus acuses de entrega y la ventana de portería; nunca sus chats.
      joseId: NUMERO_JOSE.activo ? NUMERO_JOSE.phoneNumberId : null };
    // MARCA (Quedó Bien, 2026-11-11): sus números salen primero del cuerpo; el resto sigue el ruteo de siempre.
    const reservadosMarca = [opcionesRuteo.miuId, opcionesRuteo.tengoId, opcionesRuteo.demoId];
    // CAMI MULTIPROPIEDAD (P5): los números de propiedad (A22) solo entran con la Cami
    // del piloto cerrado encendida; si no, se descartan como hoy.
    const rutear = (marcaIds, equiposIds, propiedadIds) => {
      const m = separarMarca(cuerpoEntrante, { marcaIds, reservados: reservadosMarca });
      const pids = M0_CLOSED_PILOT_ENABLED && propiedadIds?.size ? propiedadIds : null;
      const r = m.body ? separarPorNumero(m.body, { ...opcionesRuteo, equiposIds, propiedadIds: pids })
        : { miuBody: null, tengoChanges: [], demoChanges: [], equiposChanges: [], desconocidos: 0, idsDesconocidos: [], propiedadChanges: 0 };
      return { ...r, marcaChanges: m.marcaChanges, propiedadIds: pids };
    };
    let ruteo = rutear(cacheNumerosMarca.ids(), cacheNumerosEquipos.ids(), cacheNumerosPropiedad.ids());
    // Solo un número desconocido espera a leer las listas de Equipos, de marca y de propiedades: Miu nunca espera.
    if (ruteo.desconocidos) {
      const [marcaIds, equiposIds, propiedadIds] = await Promise.all([cacheNumerosMarca.refrescarSiVencio(),
        cacheNumerosEquipos.refrescarSiVencio(), cacheNumerosPropiedad.refrescarSiVencio()]);
      ruteo = rutear(marcaIds, equiposIds, propiedadIds);
    }
    if (ruteo.propiedadChanges) console.info('[propiedad] mensaje_entrante', { count: ruteo.propiedadChanges });
    if (ruteo.joseEntradas?.length || ruteo.joseEstados || ruteo.joseDescartados) {
      console.info('[numero-jose] entrante', { entradas: ruteo.joseEntradas?.length || 0, estados: ruteo.joseEstados || 0, descartados: ruteo.joseDescartados || 0 });
      if (ruteo.joseEntradas?.length) reportarEntradasJose(ruteo.joseEntradas, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
        phoneNumberId: NUMERO_JOSE.phoneNumberId }).catch(() => {});
      // CASO-0622: contenido del 4425 a la nube (solo contactos no privados; el PMS decide). Sin esperar: Miu nunca espera.
      if (ruteo.joseContenido?.length && NUMERO_JOSE.activo) encolarContenidoJose(ruteo.joseContenido, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
        phoneNumberId: NUMERO_JOSE.phoneNumberId, descargar: (media) => mediosJose().descargador.adjunto(media),
        transcribir: M0_AUDIO_TRANSCRIPTION_ENABLED ? (mediaId, op) => mediosJose().transcriptor.transcribe(mediaId, op) : null,
        // Fase 1b: el video se baja una vez a memoria (cuadros + audio) y se descarta.
        bajarVideo: (media, op) => mediosJose().descargador.buffer(media, op),
        transcribirBuffer: M0_AUDIO_TRANSCRIPTION_ENABLED ? (buf, mime) => mediosJose().transcriptor.transcribeBuffer(buf, mime) : null,
        cuadros: sacarCuadrosVideo }).catch(() => {});
    }
    if (ruteo.desconocidos) console.warn('[webhook] numero_desconocido_ignorado', { count: ruteo.desconocidos, phone_number_ids: ruteo.idsDesconocidos });
    if (ruteo.tengoChanges.length) {
      try {
        await atenderTengoCamello(ruteo.tengoChanges, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
          enviarTexto: (to, body) => sendWhatsAppTextFrom(TENGOCAMELLO_PHONE_NUMBER_ID, to, body), extractMetaMessages,
          // Notas de voz al 7355 (2026-10-30): el mismo transcriptor de Miu; si falla, el PMS recibe texto vacío.
          transcribirAudio: M0_AUDIO_TRANSCRIPTION_ENABLED ? (mediaId) => inboundAudioTranscriber.transcribe(mediaId) : null,
          // Archivos al 7355 (2026-11-01): el mismo descargador de Miu.
          descargarAdjunto: (media) => inboundMediaDownloader.adjunto(media),
          // Avisos de entrega del 7355 (2026-11-01).
          rutaEstados: RUTA_PMS_TC_ESTADOS });
      } catch (error) {
        console.error('[tengocamello] fallo', { code: error?.code || 'unknown' });
      }
    }
    if (ruteo.demoChanges.length) {
      try {
        await atenderTengoCamelloDemo(ruteo.demoChanges, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL,
          enviarTexto: (to, body) => sendWhatsAppTextFrom(TENGOCAMELLO_DEMO_PHONE_NUMBER_ID, to, body), extractMetaMessages,
          transcribirAudio: M0_AUDIO_TRANSCRIPTION_ENABLED ? (mediaId) => inboundAudioTranscriber.transcribe(mediaId) : null });
      } catch (error) {
        console.error('[tengocamello-demo] fallo', { code: error?.code || 'unknown' });
      }
    }
    // Equipos: se espera como el 7355, salvo que el cuerpo traiga algo más: la IA de
    // Equipos no retrasa a Miu. Lo que se pierde deja traza.
    if (ruteo.equiposChanges.length) {
      const atencion = atenderEquipos(ruteo.equiposChanges, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, enviar: enviarEquipos, extractMetaMessages, memoria: memoriaRemitentesEquipos,
        transcribirAudio: M0_AUDIO_TRANSCRIPTION_ENABLED ? (mediaId) => inboundAudioTranscriber.transcribe(mediaId) : null,
        descargarAdjunto: (media) => inboundMediaDownloader.adjunto(media) })
        .catch((error) => console.error('[equipos] fallo', { code: error?.code || 'unknown' }));
      if (debeEsperarEquipos(ruteo) && !ruteo.marcaChanges.length) await atencion;
    }
    // MARCA (Quedó Bien): bloque aislado. Nada de Miu, del 7355, del 7354 ni de Equipos.
    if (ruteo.marcaChanges.length) {
      const atencionMarca = atenderMarca(ruteo.marcaChanges, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, enviar: enviarMarca, extractMetaMessages, memoria: memoriaRemitentesMarca,
        transcribirAudio: M0_AUDIO_TRANSCRIPTION_ENABLED ? (mediaId) => inboundAudioTranscriber.transcribe(mediaId) : null,
        // MANDE (2026-11-12): el video del daño llega hasta 16 MB (tope de WhatsApp); lo demás, el tope de siempre.
        descargarAdjunto: (media) => inboundMediaDownloader.adjunto(media, media?.tipo === 'video' ? { maxBytes: VIDEO_MARCA_MAX_BYTES } : {}) })
        .catch((error) => console.error('[marca] fallo', { code: error?.code || 'unknown' }));
      if (debeEsperarMarca(ruteo)) await atencionMarca;
    }
    // Lista de marcas nunca leída y un número ajeno: pudo ser de una marca. Meta lo reintenta
    // (503) solo si en ese cuerpo no venía nada más que ya se atendió.
    if (ruteo.desconocidos && !cacheNumerosMarca.cargada()) {
      console.error('[marca] lista_no_disponible_mensaje_sin_atender', { count: ruteo.desconocidos, phone_number_ids: ruteo.idsDesconocidos });
      if (!ruteo.miuBody && !ruteo.tengoChanges.length && !ruteo.demoChanges.length && !ruteo.equiposChanges.length && !ruteo.marcaChanges.length) return res.sendStatus(503);
    }
    // Lista nunca leída y un número ajeno: pudo ser de Equipos. No se pierde en silencio.
    if (ruteo.desconocidos && !cacheNumerosEquipos.cargada()) {
      console.error('[equipos] lista_no_disponible_mensaje_sin_atender', { count: ruteo.desconocidos, phone_number_ids: ruteo.idsDesconocidos });
      // Si el cuerpo trajo algo de marca ya se atendió: un reintento de Meta lo repetiría.
      if (debeReintentar(ruteo, cacheNumerosEquipos) && !ruteo.marcaChanges.length) return res.sendStatus(503);
    }
    if (!ruteo.miuBody) return res.sendStatus(200);
    req.body = porGuardar = ruteo.miuBody;

    // Campo `calls` (llamadas de WhatsApp): solo se registra; el audio va por
    // SIP directo a OpenAI. Un cuerpo que solo trae llamadas termina aqui.
    const metaCalls = extractMetaCalls(req.body);
    if (metaCalls.length) {
      vozCalls.registrarEventosMeta(metaCalls).catch((error) =>
        console.error('[voz] meta_call_event_failed', { code: error?.code || 'unknown' }));
    }
    if (isCallsOnlyPayload(req.body)) return res.sendStatus(200);

    const metaStatuses = extractMetaStatuses(req.body);
    if (metaStatuses.length) {
      try {
        const receipts = await m0DeliveryReceipts.capture(metaStatuses);
        if (receipts.processed || receipts.quarantined) console.info('[m0-delivery] receipts_persisted', {
          processed: receipts.processed, quarantined: receipts.quarantined,
          statuses: receipts.results.map((item) => item.provider_status),
          outcomes: receipts.results.map((item) => item.reason_code)
        });
      } catch (error) {
        console.error('[m0-delivery] receipt_persistence_failed', { code: error?.code || 'm0_delivery_receipt_failed' });
        return res.sendStatus(503);
      }
    }

    // P5: un mensaje que llegó a un número de propiedad lleva `phoneNumberId`; los de Miu no.
    const metaMessages = ruteo.propiedadChanges ? extractMetaMessages(req.body, { propiedadIds: ruteo.propiedadIds })
      : extractMetaMessages(req.body);
    if (M0_CLOSED_PILOT_ENABLED) {
      if (!metaMessages.length) return res.sendStatus(200);
      const pendingCommercial = [];
      // CASO-0694 t54: si un mensaje del lote no queda guardado se responde 503, pero los ya guardados se atienden
      // ahora: al repetir Meta antes de 2 minutos el PMS no los vuelve a reclamar y quedaban sin respuesta.
      let sinGuardar = false;
      // t54b: clientes con un mensaje que falló y puede pasar al repetir; lo que sigue de ellos espera.
      const detenidos = new Set();
      try {
        await pmsWarmup.waitUntilReady();
        for (const incoming of metaMessages) {
          const cliente = incoming.from ? `${incoming.phoneNumberId || ''}:${incoming.from}` : null;
          if (cliente && detenidos.has(cliente)) { sinGuardar = true; continue; }
          // t54b: cada mensaje va aislado; el que no se deja guardar no frena a los demás.
          try {
          if (M0_AUDIO_TRANSCRIPTION_ENABLED && incoming.messageType === 'audio' && incoming.audio?.id && !incoming.text
            // Lista vacia = todos los huespedes (decision de José Manuel: abierto a
            // todos, ESTADO_ACTUAL_ECOSISTEMA). Antes una lista vacia dejaba a
            // TODOS sin transcripcion (lead 128, 2026-10-08).
            && (M0_AUDIO_TRANSCRIPTION_ALLOWLIST_PHONES.length === 0
              || isAllowlisted(incoming.from, M0_AUDIO_TRANSCRIPTION_ALLOWLIST_PHONES))) {
            try {
              incoming.text = await inboundAudioTranscriber.transcribe(incoming.audio.id);
              console.info('[m0-audio] transcribed', { phone: maskPilotPhone(incoming.from), chars: incoming.text.length });
            } catch (error) {
              console.error('[m0-audio] transcription_failed', { phone: maskPilotPhone(incoming.from), code: error?.message || 'unknown' });
            }
          }
          if (incoming.flow?.responseJson && !incoming.text) {
            try {
              incoming.text = flowResponseToText(parseFlowResponse(incoming.flow.responseJson));
              console.info('[m0-flow] completed', { phone: maskPilotPhone(incoming.from) });
            } catch (error) {
              console.error('[m0-flow] response_invalid', { phone: maskPilotPhone(incoming.from), code: error?.message || 'unknown' });
            }
          }
          // TARJETAS DE CONTACTO DEL INTERNO (José Manuel, 2026-11-06): antes se
          // apartaban sin leer y el número se perdía (dos tarjetas del 5-nov).
          // Se vuelven texto y siguen el camino de siempre (instrucción a Teo).
          if (!incoming.phoneNumberId && !incoming.text && incoming.contactos && m0ClosedPilot.isInternal(incoming.from)) {
            incoming.text = textoDeContactos(incoming.contactos);
          }
          const raw = m0CommercialText(incoming);

          // Fase 4 de avisos (2026-10-06): la Contadora (hoy el numero interno)
          // devuelve la factura como PDF o imagen. Antes todo archivo del
          // interno se descartaba aqui abajo.
          // P5: lo que llega a un número de propiedad (A22) nunca entra a las funciones
          // internas de Miu (factura de la Contadora, gerente conversacional).
          if (!incoming.phoneNumberId && M0_INBOUND_MEDIA_ENABLED && incoming.media && !incoming.text && m0ClosedPilot.isInternal(incoming.from)) {
            try {
              const adjunto = await inboundMediaDownloader.adjunto(incoming.media);
              const doc = await m0ClosedPilot.internalDocument({ phone: incoming.from, messageId: incoming.messageId,
                occurredAt: incoming.timestamp, caption: incoming.media.caption || null, replyTo: incoming.replyTo || null, adjunto });
              console.info('[m0-factura] internal_document', { estado: adjunto.estado, action: doc.result?.action || null,
                deliveries: doc.deliveries?.map((item) => item.status) || [] });
            } catch (error) {
              console.error('[m0-factura] internal_document_failed', { code: error?.code || error?.message || 'unknown',
                http_status: error?.response?.status || null });
              await sendPilotWhatsAppText(incoming.from, 'No pude registrar ese archivo. Si es una factura, reenvíala con el número del lead en la descripción.').catch(() => {});
            }
            continue;
          }

          // D1.2 -- GERENTE CONVERSACIONAL INTERNO.
          //
          // Solo para el numero interno, solo con la bandera encendida, y solo
          // cuando el texto NO es ya un comando literal: quien escriba
          // "TOMAR CASO X" sigue pasando por el camino de siempre, intacto.
          //
          // El modelo no compone comandos. Pide al PMS el contexto y las
          // acciones permitidas, elige UNA por su id, y lo que se ejecuta es
          // el `command` que trajo esa accion -- resuelto por el PMS. Despues
          // se envia por el MISMO camino de siempre, asi que la autoridad, la
          // validacion de rol y la auditoria no cambian.
          if (!incoming.phoneNumberId && managerRouteEnabled() && m0ClosedPilot.isInternal(incoming.from)
            && raw && !isLiteralCommand(raw)) {
            try {
              // FASE 1 -- LEER. Una lectura puede apoyarse en el cursor: leer
              // no le escribe a nadie. Se pasa el texto crudo para que el PMS
              // -- no el modelo -- extraiga la clave o el apartamento.
              const contexto = await pmsPilotClient.conversationalTool('get_manager_case_context',
                { texto: raw, proposito: 'read', source_message_id: incoming.messageId }, {});
              if (contexto?.status !== 'ok') {
                await sendPilotWhatsAppText(incoming.from, preguntaPorCaso(contexto));
                console.warn('[manager-route] contexto_no_disponible', { reason: contexto?.reason || null });
                continue;
              }
              const intent = await interpretManagerMessage({ text: raw, context: contexto.data },
                // El examen del 11-dic no midió esta llamada: sigue sin esfuerzo fijado.
                { provider: managerProvider, timeoutMs: Number(process.env.NEW_LLM_CONVERSATIONAL_TIMEOUT_MS || 20000) });

              console.info('[manager-route] turn', { kind: intent.kind,
                action: intent.action?.id || null, rejected: intent.rejected_reason || null,
                referencia: intent.case_reference?.kind || 'none',
                case_key: contexto.data?.case?.case_key || null });

              if (intent.kind === 'action') {
                // FASE 2 -- ACTUAR. Aqui la regla es mas dura, y por eso se
                // vuelve a resolver: una accion NO puede apoyarse solo en el
                // cursor heredado, que lo reescribe cualquier huesped que abra
                // un caso nuevo. Si el caso no queda inequivoco se pregunta y
                // no se ejecuta nada. Es la leccion del 2026-09-23: el cursor
                // apuntaba al caso de un tercero real.
                const ref = intent.case_reference || { kind: 'none', value: null };
                const confirmado = await pmsPilotClient.conversationalTool('get_manager_case_context', {
                  texto: raw, proposito: 'action', source_message_id: incoming.messageId,
                  case_key: ref.kind === 'case_key' ? ref.value : null,
                  apartamento: ref.kind === 'apartment' ? ref.value : null,
                  nombre: ref.kind === 'name' ? ref.value : null
                }, {});

                if (confirmado?.status !== 'ok') {
                  console.warn('[manager-route] accion_sin_caso_inequivoco',
                    { reason: confirmado?.reason || null, candidatos: confirmado?.candidates?.length ?? 0 });
                  await sendPilotWhatsAppText(incoming.from, preguntaPorCaso(confirmado));
                  continue;
                }
                // La accion se re-deriva del caso CONFIRMADO, no del de la fase
                // de lectura: si no coinciden, manda el confirmado.
                const accion = (confirmado.data.allowed_actions || [])
                  .find((item) => item.id === intent.action.id);
                if (!accion) {
                  await sendPilotWhatsAppText(incoming.from,
                    `Sobre el caso ${confirmado.data.case.case_key} no puedo hacer eso. ` +
                    offerAvailableActions(confirmado.data));
                  continue;
                }
                const comando = commandForAction(accion, intent.reply_text);
                // BLOQUE B: la ruta DECLARA bajo que rol actua, en vez de
                // heredar en silencio el del cursor. El PMS lo valida contra
                // admin_role_grants; si no esta concedido, no ejecuta nada.
                const ejecutado = await m0ClosedPilot.process({ phone: incoming.from, text: comando,
                  messageId: incoming.messageId, occurredAt: incoming.timestamp,
                  authority: { requested_role: 'gerente', capability: accion.id, source: 'manager_llm' } });
                console.info('[manager-route] ejecutado', { action: accion.id,
                  case_key: confirmado.data.case.case_key,
                  executed_as_role: 'gerente',
                  state: ejecutado.result?.state || null });
                continue;
              }
              // read o unclear: se responde al gerente y NO se ejecuta nada.
              const cola = intent.kind === 'unclear' ? ` ${offerAvailableActions(contexto.data)}` : '';
              await sendPilotWhatsAppText(incoming.from, `${intent.answer}${cola}`.trim());
              continue;
            } catch (error) {
              console.error('[manager-route] fallo', { message: String(error?.message || '').slice(0, 200) });
              await sendPilotWhatsAppText(incoming.from,
                'No pude procesar eso. Puedes usar los comandos de siempre.');
              continue;
            }
          }

          // TEO-COLA #827: lo que llega a un número de propiedad (A22) nunca va por el camino de control.
          const rutaControl = rutaControlM0({ phoneNumberId: incoming.phoneNumberId || null, text: incoming.text,
            raw, from: incoming.from, m0: m0ClosedPilot });
          if (rutaControl === 'cuarentena') {
            console.warn('[m0-closed] internal_unsupported_quarantined', {
              phone: maskPilotPhone(incoming.from), message_type: incoming.messageType
            });
            // Nunca en silencio: quien lo mandó sabe que no llegó.
            // Reacciones y stickers no llevan contenido: no se avisan.
            if (m0ClosedPilot.isInternal(incoming.from) && !['reaction', 'sticker'].includes(incoming.messageType)) {
              await sendPilotWhatsAppText(incoming.from, avisoNoLeido(incoming.messageType)).catch(() => {});
            }
            continue;
          }
          if (rutaControl === 'control') {
            try {
              const closed = await m0ClosedPilot.process({ phone: incoming.from, text: raw,
                messageId: incoming.messageId, occurredAt: incoming.timestamp, replyTo: incoming.replyTo || null,
                ...(incoming.phoneNumberId ? { phoneNumberId: incoming.phoneNumberId } : {}) });
              if (closed.quarantined) console.warn('[m0-closed] phone_quarantined', { phone: maskPilotPhone(incoming.from) });
              else console.info('[m0-closed] control_processed', { case_key: closed.result?.case_key || null,
                state: closed.result?.state || null, deduplicated: closed.result?.deduplicated === true,
                deliveries: closed.deliveries?.map((item) => item.status) || [] });
            } catch (error) {
              // Incremento 062: nunca en silencio -- registra, alerta y
              // responde de forma segura antes de continuar; solo si ni
              // siquiera eso se pudo completar, se relanza (5xx real).
              const outcome = await m0CommercialResponder.handleAdmissionError({
                from: incoming.from, messageId: incoming.messageId, timestamp: incoming.timestamp, error
              });
              if (!outcome.handled) throw error;
            }
            capturas.guardado(incoming.messageId);
            continue;
          }
          if (!incoming.messageId) {
            console.error('[m0-commercial] capture_not_ready', { message_id_present: false,
              phone: maskPilotPhone(incoming.from) });
            sinGuardar = true;
            continue;
          }
          // Solo mensajes de huesped: el numero interno ya salio arriba (salvo si escribe a un numero de propiedad, teo-cola #827: ahi es huesped de esa propiedad).
          let adjunto = null;
          if (M0_INBOUND_MEDIA_ENABLED && incoming.media) {
            // CASO-0203: un video del equipo puede pesar hasta 25 MB (adjuntoConTopeEquipo).
            adjunto = await adjuntoConTopeEquipo({ media: incoming.media, from: normalizePhone(incoming.from),
              esEquipo: (telefono) => pmsPilotClient.telefonoEsEquipo(telefono),
              descargar: (media, opciones) => inboundMediaDownloader.adjunto(media, opciones) });
            console.info('[m0-media] inbound', { phone: maskPilotPhone(incoming.from), tipo: adjunto.tipo,
              estado: adjunto.estado, bytes: adjunto.size_bytes ?? null, motivo: adjunto.motivo ?? null });
          }
          const audioEquipo = M0_INBOUND_MEDIA_ENABLED && incoming.messageType === 'audio'
            ? await audioDelEquipo({ audio: incoming.audio, from: normalizePhone(incoming.from),
              esEquipo: (telefono) => pmsPilotClient.telefonoEsEquipo(telefono),
              descargar: (media) => inboundMediaDownloader.adjunto(media) })
            : null;
          const closed = await m0CommercialResponder.captureAndAcknowledge({
            from: normalizePhone(incoming.from), text: raw, messageId: incoming.messageId,
            timestamp: incoming.timestamp, name: incoming.name, referral: incoming.referral,
            landingRef: incoming.landingRef, adjunto, ubicacion: incoming.ubicacion || null, audioEquipo,
            ...(incoming.phoneNumberId ? { phoneNumberId: incoming.phoneNumberId } : {})
          });
          capturas.guardado(incoming.messageId);
          if (closed.captured !== false) saludCaptura.capturaBien();
          console.info('[m0-commercial] inbound_captured', {
            deduplicated: closed.capture_result?.deduplicated === true,
            processing_claimed: closed.processing_claimed,
            acknowledgement_queued: closed.acknowledgement_outboxes.length,
            capture_ms: closed.timings.capture_ms,
            acknowledge_ms: closed.timings.acknowledge_ms,
            error_code: closed.error_code || null
          });
          // Objetivo persistente "Torre de Control" (2026-09-09): aviso push
          // solo cuando created_lead=true (contacto realmente nuevo, no un
          // segundo mensaje de un lead ya existente) -- created_lead viene
          // directo de whatsapp-inbound.service.js, nunca inferido aqui.
          if (closed.capture_result?.created_lead) {
            notifyBusinessEvent('lead', {
              title: 'Nuevo lead',
              message: `Nuevo contacto real por WhatsApp (tel. ${maskPilotPhone(incoming.from)}).`,
              tags: 'bust_in_silhouette'
            }).catch(() => {});
          }
          // CAMI LEE IMÁGENES: la lectura arranca ya (en paralelo para toda la
          // rafaga) y queda en orden de llegada junto con los textos que la
          // llevaran; el turno la espera en prepararTurnoImagen.
          const entradaImagen = iniciarLectura({ reader: inboundImageReader, burst: imageBurst,
            phone: normalizePhone(incoming.from), raw, adjunto, begin: closed.begin?.result });
          const entradaTexto = entradaImagen ? null : registrarTextoEnRafaga({ burst: imageBurst,
            phone: normalizePhone(incoming.from), raw, begin: closed.begin?.result, claimed: closed.processing_claimed });
          pendingCommercial.push({ incoming, raw, closed, entradaImagen, entradaTexto });
          } catch (error) {
            const r = capturas.fallo(incoming.messageId, error);
            saludCaptura.capturaMal(error);
            console.error('[m0-closed] processing_failed', { code: codigoDeError(error), clase: r.clase,
              http_status: error?.response?.status || null });
            if (!r.abandonar || !incoming.messageId) {
              sinGuardar = true;
              if (cliente && r.detenerCliente) detenidos.add(cliente);
            } else if (r.avisar) {
              console.error('[webhook] mensaje_abandonado', { mensajes: 1, clase: r.clase });
              void avisarAbandonados(soloElMensaje(req.body, incoming.messageId),
                { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, joseId: NUMERO_JOSE.phoneNumberId });
            }
          }
        }
      } catch (error) {
        console.error('[m0-closed] processing_failed', { code: error?.code || 'm0_closed_processing_failed',
          status: error?.response?.status || null });
        sinGuardar = true;
      }
        res.sendStatus(sinGuardar ? 503 : 200);
        setImmediate(() => cadaUno(pendingCommercial, async ({ incoming, raw, closed, entradaImagen, entradaTexto }, avance) => {
          const today = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit'
          }).format(new Date());
            // Un acuse que falla no deja sin respuesta a este mensaje ni a los demás.
            try {
              const acknowledgementDeliveries = await m0CommercialResponder
                .deliverAcknowledgement(closed.acknowledgement_outboxes, closed.begin?.result || null);
              console.info('[m0-commercial] acknowledgement_completed', {
                deliveries: acknowledgementDeliveries.map((item) => item.status)
              });
            } catch (error) {
              console.error('[m0-commercial] acknowledgement_failed', { code: codigoDeError(error) });
            }
            const guestPhone = normalizePhone(incoming.from);
            // CAMI LEE IMÁGENES (2026-10-23): texto del turno con lo leido en las
            // imagenes de venta de la rafaga. Ante cualquier fallo, el turno de
            // siempre. Nunca se registra en logs el texto leido.
            const sinCambioImagen = { text: raw, lecturaImagen: null, superadoPorRafaga: null, incluidas: [] };
            const turno = closed.processing_claimed
              ? await prepararTurnoImagen({ burst: imageBurst, phone: guestPhone, raw, caption: incoming.media?.caption || null,
                entrada: entradaImagen, entradaTexto, avisarLlamada: (tel, lectura) => vozCalls.avisarImagenEnChat(tel, lectura) })
                .catch((error) => {
                  console.error('[m0-imagen] turno_fallido', { code: error?.code || error?.name || 'error' });
                  return sinCambioImagen;
                })
              : sinCambioImagen;
            if (turno.lecturaImagen || turno.text !== raw) console.info('[m0-imagen] turno', {
              categoria: turno.lecturaImagen?.categoria || null, con_lecturas: turno.text !== raw,
              imagenes: turno.incluidas.length, superable: Boolean(turno.superadoPorRafaga) });
            // UBICACION / CONTACTO del huesped (2026-12-02): Cami los lee como texto; el PMS sigue recibiendo el marcador.
            const textoTurno = !m0ClosedPilot.isInternal(incoming.from) && turno.text === raw ? textoParaCami(incoming, raw, { activo: closed.begin?.result?.leer_ubicacion_contacto === true }) : turno.text;
            const processed = await m0CommercialResponder.processCaptured({
              from: guestPhone, text: textoTurno, messageId: incoming.messageId, today,
              context: closed.context, processingClaimed: closed.processing_claimed,
              lecturaImagen: turno.lecturaImagen, superadoPorRafaga: turno.superadoPorRafaga,
              // Un nombre de tarjeta de contacto o de ubicacion tampoco es el del huesped (RC-007, revision 2-dic pedido 5).
              sinNombreDeImagen: turnoSinNombre(turno, raw) || textoTurno !== raw,
              // USO ACEPTABLE (2026-10-24): la nota de voz transcrita es un turno de texto.
              canal: incoming.messageType === 'audio' ? 'nota_voz' : 'chat'
            });
            avance.procesado = true;
            registrarEntrega(imageBurst, turno.incluidas, processed.completed?.deliveries);
            console.info('[m0-commercial] processing_completed', {
              ok: processed.ok, skipped: processed.skipped || null, fallback: processed.fallback === true,
              action: processed.completed?.result?.action || null,
              response_ms: processed.timings?.response_ms || null,
              code: processed.code || null
            });
            // Objetivo persistente "Torre de Control" (2026-09-09): aviso
            // push cuando un caso real pasa a state='confirmed' -- el mismo
            // momento en que m0-closed-pilot.service.js crea la fila real
            // en `reservas` (comando CONFIRMAR), nunca inferido aqui.
            if (processed.completed?.result?.state === 'confirmed') {
              notifyBusinessEvent('reserva', {
                title: 'Reserva confirmada',
                message: `Caso ${processed.completed.result.case_key || 'sin numero'} confirmado.`,
                tags: 'tada'
              }).catch(() => {});
            }
        }, async ({ incoming, closed }, error, avance) => {
          const code = codigoDeError(error);
          console.error('[m0-commercial] mensaje_fallido', { code });
          // El mensaje ya está guardado: el PMS lo vuelve a poner en la cola de reintento.
          if (closed.processing_claimed && !avance.procesado) {
            await pmsPilotClient.processingFailure({ external_message_id: incoming.messageId, error_code: code, retryable: true })
              .catch((fallo) => console.error('[m0-commercial] processing_failure_persistence_failed', { code: codigoDeError(fallo) }));
          }
        }));
        return;
    }

    const { from, text } = metaMessages[0] || getIncomingText(req.body) || {};
    if (!from) return res.sendStatus(200);

    // Normaliza input de texto
    const raw = (text || '').trim();
    if (!raw) return res.sendStatus(200);

    const m0Control = resolveM0ControlCommand({ enabled: PMS_LITE_M0_ENABLED, phone: from,
      managerPhone: process.env.ADMIN_WA_NUMBER, text: raw, messageId: getPmsLiteMessageId(req.body),
      occurredAt: getPmsLiteTimestamp(req.body) });
    if (m0Control) {
      try {
        const result = await pmsPilotClient.setM0RuntimeControl(m0Control);
        console.warn('[m0-control] operator_stop_processed', {
          state: result?.state || m0Control.state,
          command_id: m0Control.command_id,
          status: result?.status || null,
          deduplicated: result?.deduplicated === true
        });
        observeM0Soon('m0_control_changed');
        return res.sendStatus(200);
      } catch (error) {
        console.error('[m0-control] operator_stop_persistence_failed', {
          command_id: m0Control.command_id,
          status: error?.response?.status || null,
          code: error?.code || 'm0_control_persistence_failed'
        });
        return res.sendStatus(503);
      }
    }

    const webhookRoute = selectWebhookRoute({
      phone: from,
      pmsEnabled: PMS_LITE_ENABLED,
      mvpEnabled: MVP_LA_FRONTERA_ENABLED,
      m0Enabled: PMS_LITE_M0_ENABLED,
      quarantineAllowlist: PMS_LITE_ALLOWLIST_PHONES,
      pilotAllowlist: MVP_LA_FRONTERA_ALLOWLIST_PHONES
    });

    if (webhookRoute.action === 'quarantine') {
      if (PHASE2C_PHONE_TEST_ENABLED) {
        const capture = phase2cPhoneTestCapture.capture({
          phone: from,
          text: raw,
          messageId: getPmsLiteMessageId(req.body)
        });
        const log = {
          captured: capture.captured,
          reason: capture.reason || null,
          role: capture.role || null,
          command: capture.command || null,
          state: capture.state,
          message_id_fingerprint: capture.message_id_fingerprint || null
        };
        if (capture.captured) console.info('[phase2c-phone-test] command_received', log);
        else console.warn('[phase2c-phone-test] command_rejected', log);
      }
      console.info('[pilot] quarantined_disabled', {
        phone: maskPilotPhone(from),
        message_id_present: Boolean(getPmsLiteMessageId(req.body))
      });
      return res.sendStatus(webhookRoute.status);
    }

    if (webhookRoute.action === 'pilot') {
      const ready = PMS_LITE_ENABLED && PMS_LITE_BASE_URL && PMS_LITE_INBOUND_URL
        && PMS_LITE_WEBHOOK_SECRET && MVP_LA_FRONTERA_ALLOWLIST_PHONES.length > 0;
      const messageId = getPmsLiteMessageId(req.body);
      if (!ready || !messageId) {
        console.error('[pilot] capture_not_ready', {
          ready: Boolean(ready), message_id_present: Boolean(messageId), phone: maskPilotPhone(from)
        });
        return res.sendStatus(503);
      }
      pmsWarmup.trigger();
      void pilotTypingIndicator.show(messageId);
      let captureResult;
      try {
        captureResult = await pilotOrchestrator.capture({
          from: normalizePhone(from), text: raw, messageId,
          timestamp: getPmsLiteTimestamp(req.body), name: getPmsLiteContactName(req.body)
        });
      } catch (error) {
        console.error('[pilot] durable_capture_failed', {
          status: error?.response?.status || null,
          code: error?.code || 'capture_failed',
          phone: maskPilotPhone(from)
        });
        return res.sendStatus(503);
      }

      res.sendStatus(200);
      setImmediate(async () => {
        // ACK deshabilitado (2026-09-15): eliminamos respuesta intermedia de "estoy revisando"
        // await pilotWaitAck.afterCapture({ captureResult, recipient: normalizePhone(from) });
        const today = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
        await pilotOrchestrator.processCaptured({
          from: normalizePhone(from), text: raw, messageId, today
        }).catch((error) => console.error('[pilot] processing_failed', { code: codigoDeError(error) }));
      });
      return;
    }

    const pmsCapture = await enviarPmsLiteInbound({
      from,
      text: raw,
      payload: req.body
    });
    guardado = Boolean(pmsCapture?.captured);
    if (pmsCapture?.captured) observeM0Soon('inbound_captured');
    const m0 = decideM0Response({
      enabled: PMS_LITE_M0_ENABLED,
      ingressMode: pmsCapture?.ingressMode,
      captured: pmsCapture?.captured,
      deduplicated: pmsCapture?.deduplicated,
      newlyEnrolled: pmsCapture?.newlyEnrolled,
      noticePending: pmsCapture?.consentNotice?.status === 'pending',
      consentActive: pmsCapture?.consentActive === true,
      text: raw
    });
    if (m0.handled) {
      if (m0.response) {
        if (!pmsCapture?.interactionId || !m0.responseKind) {
          console.error('[m0] governed_outbound_context_missing');
          return res.sendStatus(503);
        }
        const delivery = await sendGovernedM0({ pms: pmsPilotClient,
          interactionId: pmsCapture.interactionId, responseKind: m0.responseKind,
          response: m0.response, recipient: from, sendText: sendPilotWhatsAppText,
          observe: observeM0Soon, logger: console });
        if (!delivery.sent) {
          console.error('[m0] human_fallback_required', {
            interaction_id: pmsCapture.interactionId,
            outbound_status: delivery.status || 'unknown'
          });
        }
        if (!delivery.sent && delivery.status !== 'failed' && delivery.status !== 'submission_unknown') {
          return res.sendStatus(503);
        }
      }
      return res.sendStatus(200);
    }
    const brainReply = await consultarBrain({
      from,
      text: raw,
      payload: req.body
    });

    if (brainReply) {
      await enviarWhatsApp(from, brainReply);
      return res.sendStatus(200);
    }
    const t = raw;
    const tl = t.toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // quita tildes
    const s = getSession(from); // { step: 'idle' | ... }

    // 1) Flujo en curso: prioriza manejo de estado
    if (s.step && s.step !== 'idle') {
      await handleBookingFlow(from, t);
      return res.sendStatus(200);
    }

    // 2) Saludos o pedido de menú → siempre muestra menú (sin cambiar estado)
    const isGreeting = /^(hola|buenas|buenos dias|buenas tardes|buenas noches|hi|hello)\b/.test(tl);
    if (isGreeting || tl === 'menu' || tl === 'menú') {
      await enviarMenu(from);
      return res.sendStatus(200);
    }

    // 3) Router NUMÉRICO determinista (permite "6 109" o "6->109")
    const m = tl.match(/^([1-9])(?:\s*[-–>→]?\s*(\d{2,4}))?$/);
    if (m) {
      const option = parseInt(m[1], 10);
      if (!FEATURES[String(option)]) {
        await enviarWhatsApp(from, `Esa opción está en construcción. Activas: ${enabledList()}.`);
        await enviarMenu(from);
        return res.sendStatus(200);
      }
      await manejarOpcion(from, option, t);
      return res.sendStatus(200);
    }

    // 4) Fallback controlado: ayuda + menú (ANTES de LLM)
    await enviarWhatsApp(from, 'No reconocí tu mensaje. Escribe "menu" para ver las opciones.');
    await enviarMenu(from);

    // 5) (Opcional) LLM como último recurso — comentado por seguridad de flujo
    /*
    try {
      const reply = await consultarChatGPT(t);
      if (reply && typeof reply === 'string' && reply.trim()) {
        await enviarWhatsApp(from, reply.trim());
      }
    } catch (e) {
      console.error('Error consultando GPT:', e?.response?.data || e.message);
      await enviarWhatsApp(from, 'Te conecto con un humano en breve.');
      await escalateToHuman(from, { motivo: 'gpt_fallback_error', text: t });
    }
    */

    return res.sendStatus(200);
  } catch (err) {
    console.error('Error en /webhook:', { code: err?.code || 'webhook_error', status: err?.response?.status || null });
    if (res.headersSent) return undefined;
    // 503 solo si hay un mensaje sin guardar (Meta lo repite); con tope (lib/pilot/entrada-segura.js).
    // Al abandonar, aviso a Teo por el PMS. Sin esperar: la respuesta a Meta no se demora.
    return res.sendStatus(estadoTrasError(porGuardar, { guardado, error: err, alAbandonar: (cuerpo) => {
      void avisarAbandonados(cuerpo, { pms: pmsPilotClient, pmsBaseUrl: PMS_LITE_BASE_URL, joseId: NUMERO_JOSE.phoneNumberId });
    } }));
  }
});

// ===============================
// Health & debug
// ===============================
// Hora de arranque del proceso: el watchdog externo la compara entre chequeos
// para detectar reinicios (caidas en bucle del 2026-09-27).
const WEBHOOK_STARTED_AT = new Date().toISOString();
app.get('/health', (_req, res) => res.json({
  ok: true,
  service: 'whatsapp-webhook',
  started_at: WEBHOOK_STARTED_AT,
  // Siempre 200 (Render puede reiniciar con otra cosa). El vigilante lee este campo (CASO-0694 t65).
  captura: saludCaptura.estado(),
  pilot_la_frontera: {
    enabled: MVP_LA_FRONTERA_ENABLED,
    allowlist_count: MVP_LA_FRONTERA_ALLOWLIST_PHONES.length,
    controlled_ingress_enabled: PMS_LITE_CONTROLLED_INGRESS_ENABLED,
    m0_enabled: PMS_LITE_M0_ENABLED,
    m0_closed_pilot: m0ClosedPilot.status(),
    m0_delivery_receipts: m0DeliveryReceipts.status(),
    m0_manual_commercial_actions: true,
    durable_capture_enabled: PMS_LITE_ENABLED,
    media_enabled: MVP_LA_FRONTERA_MEDIA_ENABLED,
    meta_signature_required: META_SIGNATURE_REQUIRED,
    supervised_outbound_adapter: {
      installed: Boolean(app.locals.supervisedOutboundAdapter),
      active: M0_OPERATOR_SUPERVISED_OUTBOUND_RELAY_VERSION === 'v1',
      automatic_retry_on_unknown: false,
      document_header_fail_closed: true
    }
  },
  phase2c_phone_test: {
    ...phase2cPhoneTestCapture.status()
  }
}));

app.use('/debug', (req, res, next) => {
  if (!DEBUG_ENDPOINTS_ENABLED) return res.status(404).json({ error: 'not_found' });
  return next();
});

app.use('/booking', (req, res, next) => {
  if (!BOOKING_ENDPOINTS_ENABLED) return res.status(404).json({ error: 'not_found' });
  return next();
});

app.get('/debug/sheets', async (req, res) => {
  try {
    const apto = String(req.query.apto || '').trim();
    if (!apto) return res.status(400).json({ ok: false, error: 'apto_required' });
    const row = await obtenerFilaPorApartamento(apto);
    return res.json({
      ok: true,
      apto,
      row,
      spreadsheetId: process.env.SPREADSHEET_ID,
      range: process.env.SHEETS_RANGE || 'Caracteristicas!A:Z'
    });
  } catch (e) {
    console.error('[debug/sheets] error:', e?.response?.data || e?.message || e);
    return res.status(500).json({ ok: false, error: 'sheets_failed' });
  }
});

// === Rutas de prueba Booking ===
app.get('/debug/booking/search', async (req, res) => {
  try {
    const { checkin, checkout, people = '2' } = req.query;
    if (typeof checkAvailability !== 'function') {
      return res.json({ ok: true, r: { available: true, search_url: buildSearchUrl({ checkin, checkout, people: parseInt(people, 10) }) } });
    }
    const r = await checkAvailability({
      checkin,
      checkout,
      people: parseInt(people, 10)
    });
    return res.json({ ok: true, r });
  } catch (e) {
    console.error('[search] error', e);
    const { checkin, checkout, people = '2' } = req.query;
    return res.json({ ok: true, r: { available: false, search_url: buildSearchUrl({ checkin, checkout, people: parseInt(people, 10) }) } });
  }
});

// Debug disponibilidad (motor web)
app.get('/debug/booking/availability', async (req, res) => {
  try {
    const { checkin, checkout, people = 2 } = req.query;
    if (!checkin || !checkout) return res.status(400).json({ ok: false, error: 'checkin_checkout_required' });
    const r = await checkAvailabilityAndRate({ checkin, checkout, people: parseInt(people, 10) || 2 });
    return res.json({ ok: true, r });
  } catch (e) {
    console.error('[debug/booking/availability]', e?.stack || e?.message || e);
    const { checkin, checkout, people = 2 } = req.query;
    return res.json({ ok: true, r: { available: false, search_url: buildSearchUrl({ checkin, checkout, people: parseInt(people, 10) || 2 }) } });
  }
});

// Confirmar reserva automática si el adapter lo soporta
app.post('/booking/confirm', async (req, res) => {
  try {
    if (typeof createReservation !== 'function') {
      return res.status(501).json({ ok: false, error: 'adapter_not_installed' });
    }
    const {
      checkout_url,
      name,
      lastname,
      country = 'Colombia',
      email,
      phone,
      payment_method = 'Transferencia'
    } = req.body || {};
    const r = await createReservation({ checkout_url, name, lastname, country, email, phone, payment_method });
    return res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[booking/confirm]', e?.message || e);
    return res.status(500).json({ ok: false, error: 'booking_failed' });
  }
});

// Reservar por número de apto (flujo asistido)
app.post('/debug/booking/reserve', async (req, res) => {
  try {
    const {
      checkin, checkout, people = 2, apto,
      name, lastname, country = 'Colombia', email, phone, payment_method = 'Transferencia'
    } = req.body || {};
    if (!apto) return res.status(400).json({ ok: false, error: 'apto_required' });
    if (!name || !lastname || !email || !phone) {
      return res.status(400).json({ ok: false, error: 'missing_fields', needed: ['name', 'lastname', 'email', 'phone'] });
    }

    if (typeof selectAndCheckout !== 'function' || typeof createReservation !== 'function') {
      return res.json({ ok: false, error: 'adapter_not_installed', search_url: buildSearchUrl({ checkin, checkout, people }) });
    }

    const sel = await selectAndCheckout({ checkin, checkout, people, apto });
    if (!sel.ok || !sel.checkout_url) {
      return res.status(400).json({ ok: false, error: sel?.error || 'select_failed', search_url: sel?.search_url || buildSearchUrl({ checkin, checkout, people }) });
    }

    const r = await createReservation({
      checkout_url: sel.checkout_url,
      name, lastname, country, email, phone, payment_method
    });

    return res.json({ ok: true, r, checkout_url: sel.checkout_url });
  } catch (e) {
    console.error('[reserve] error', e);
    return res.status(500).json({ ok: false, error: 'reserve_failed', message: e?.message });
  }
});

// ===============================
// Start server (Render: 0.0.0.0 + $PORT)
// ===============================
let pilotRecoveryRunning = false;
async function recoverPilotQueues() {
  if (pilotRecoveryRunning || !PMS_LITE_ENABLED ||
    (!MVP_LA_FRONTERA_ENABLED && !M0_CLOSED_PILOT_ENABLED)) return;
  pilotRecoveryRunning = true;
  try {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    if (M0_CLOSED_PILOT_ENABLED) {
      const processing = await pmsPilotClient.retryableClosedPilotCommercial(5);
      for (const record of processing || []) {
        const begin = await m0ClosedPilot.beginCommercial({
          phone: record.telefono,
          messageId: record.external_message_id,
          occurredAt: new Date(record.occurred_at).toISOString(),
          // P5: el PMS devuelve el número de la propiedad en los registros de A22.
          ...(record.phone_number_id ? { phoneNumberId: String(record.phone_number_id) } : {})
        });
        await m0CommercialResponder.processCaptured({
          from: record.telefono, text: record.mensaje, messageId: record.external_message_id,
          today, context: begin.result?.context || {},
          processingClaimed: begin.result?.processing_claimed === true
        });
      }
    }
    if (MVP_LA_FRONTERA_ENABLED) {
      const [processing, outbound] = await Promise.all([
        pmsPilotClient.retryableProcessing(5),
        pmsPilotClient.retryableOutbound(5)
      ]);
      for (const record of processing || []) {
        await pilotOrchestrator.processCaptured({
          from: record.telefono, text: record.mensaje,
          messageId: record.external_message_id, today
        });
      }
      for (const record of outbound || []) {
        await pilotOrchestrator.deliverClaimed({
          outboxId: record.outbox_id, recipient: record.recipient_phone
        });
      }
    }
  } catch (error) {
    console.error('[pilot] recovery_poll_failed', {
      status: error?.response?.status || null,
      code: error?.code || 'recovery_failed'
    });
  } finally {
    pilotRecoveryRunning = false;
  }
}

if (MVP_LA_FRONTERA_ENABLED || PMS_LITE_M0_ENABLED) {
  const recoveryTimer = setInterval(recoverPilotQueues, Number(process.env.MVP_RECOVERY_INTERVAL_MS || 60000));
  recoveryTimer.unref();
}

const PORT = process.env.PORT || 3021;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor iniciado en el puerto ${PORT}`);
  // CAMI MULTIPROPIEDAD (feat/a22-cargador): lectura inicial de los números de propiedad, en segundo plano.
  // Si falla, la caché queda vacía (como hoy) y se reintenta en el siguiente mensaje de un número desconocido.
  if (M0_CLOSED_PILOT_ENABLED) setImmediate(() => {
    cacheNumerosPropiedad.refrescarSiVencio()
      .then((ids) => console.info('[propiedad] numeros_cargados', { atienden: ids.size, conocidos: cacheNumerosPropiedad.todosIds().size }))
      .catch(() => { /* el fallo ya lo registra la caché */ });
  });
  if (PMS_LITE_M0_ENABLED || PMS_LITE_STARTUP_PREFLIGHT_ENABLED) {
    setImmediate(async () => {
      try {
        if (M0_CLOSED_PILOT_ENABLED) await pmsWarmup.waitUntilReady({ force: true });
        await ensureM0RuntimeAttestation();
        await runM0OperatorAvailabilityCertificationRelay();
        await runM0OperatorProposalRelay();
        await runM0OperatorPreReservationRelay();
        await runM0OperatorRuntimeReactivationRelay();
        await runM0OperatorSupervisedOutboundRelay();
        observeM0Soon('startup_relays_completed');
        if (PMS_LITE_STARTUP_PREFLIGHT_ENABLED) {
          const result = await runStartupPreflight({
            http: axios,
            pms: pmsPilotClient,
            baseUrl: PMS_LITE_BASE_URL
          });
          console.info('[pms-preflight] result', result);
        }
      } catch (error) {
        console.error('[pms-preflight] failed', {
          status: error?.response?.status || null,
          code: error?.code || 'preflight_failed',
          remote_code: error?.response?.data?.error?.code || error?.response?.data?.error || null
        });
      }
    });
  }
});
