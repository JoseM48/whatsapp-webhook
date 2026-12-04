'use strict';

// POST /internal/voz/transcribir {audio_base64, mime_type}  (CASO-0648: dictado del Contexto en «Mi celular»)
// Lo llama el PMS. Devuelve SOLO el texto: {ok:true, texto}. El audio vive en memoria lo que dura la llamada: no se guarda
// y ni el audio ni el texto salen a los logs (solo estado y tamaño). Mismo esquema de firma que llamada-emergencia, con otro
// propósito para que una firma de una ruta no sirva en la otra:
//   X-PMS-Timestamp (ISO) + X-PMS-Signature = hex(HMAC-SHA256(PMS_LITE_WEBHOOK_SECRET, `transcribir.v1.${ts}.${cuerpo_crudo}`)),
//   5 min de tolerancia; una firma ya vista no se acepta otra vez. Sin secreto: 503. Transcripción apagada
//   (M0_AUDIO_TRANSCRIPTION_ENABLED): 503 transcripcion_apagada. Sin variables de entorno nuevas.

const crypto = require('crypto');

const MAX_DESFASE_MS = 5 * 60 * 1000;
const PROPOSITO = 'transcribir.v1.';
// ~2 min de audio de un navegador (opus/aac) caben en bastante menos de 3 MB (el PMS corta en 3 MB).
const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
// base64 (x4/3) + el JSON alrededor. Antes 6 MB; revisión del auditor (3-dic, pedido 1).
const MAX_CUERPO_BYTES = Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 64 * 1024;
const MAX_CONCURRENTES = 2;
// Tiempo máximo para recibir el cuerpo completo (auditor 4-dic, junta CASO-0648 pedido 3). Antes valía el de Node (5 min):
// una firma falsa con cuerpo que nunca termina retenía un cupo 5 minutos. 4,3 MB en 25 s pide ~1,4 Mbit/s, de sobra entre
// Render y Render. Al vencer: se libera el cupo, se responde 408 y se corta la conexión. No cubre la transcripción.
const MAX_LECTURA_MS = 25 * 1000;
const MIMES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave']);

function firmar(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${PROPOSITO}${timestamp}.${rawBody}`).digest('hex');
}
function iguales(a, b) {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
const FIRMA_HEX = /^[0-9a-fA-F]{64}$/;
const mimeBase = (m) => String(m || '').split(';')[0].trim().toLowerCase();

// Puerta ANTES de leer el cuerpo (pedido 1 del auditor, 3-dic): sin leer ni un byte del cuerpo se rechaza lo que no trae
// secreto, cabeceras de firma bien formadas, hora dentro de la ventana o un Content-Length mayor al tope; y solo
// `maxConcurrentes` peticiones (2) pueden estar leyendo/transcribiendo a la vez; las demás reciben 429. Así, quien no tenga
// la firma no hace que el servicio (que atiende a los huéspedes) copie cuerpos grandes. La firma completa sigue
// verificándose sobre el cuerpo crudo en el manejador. Límite conocido: quien conozca el formato puede ocupar los 2
// cupos con cabeceras bien formadas pero firma falsa; solo se cae el dictado (reintenta), nunca Cami. Desde el 4-dic cada
// cupo así se retiene como mucho MAX_LECTURA_MS (25 s), no los 5 min de Node.
// Express: app.post(ruta, puerta, express.json({limit}), handler). Libera el cupo al cerrarse la respuesta.
function crearPuertaTranscribir({ secret = () => process.env.PMS_LITE_WEBHOOK_SECRET, now = () => Date.now(), maxConcurrentes = MAX_CONCURRENTES, maxCuerpo = MAX_CUERPO_BYTES, maxLecturaMs = MAX_LECTURA_MS } = {}) {
  let activas = 0;
  return function puerta(req, res, next) {
    const rechazar = (status, error) => { res.set('Cache-Control', 'no-store'); res.status(status).json({ ok: false, error }); };
    if (!String(secret() || '').trim()) return rechazar(503, 'hmac_secret_not_configured');
    const ts = req.headers['x-pms-timestamp'];
    const firma = req.headers['x-pms-signature'];
    if (!ts || !firma) return rechazar(401, 'missing_signature_headers');
    const tsMs = Date.parse(ts);
    if (!Number.isFinite(tsMs)) return rechazar(401, 'invalid_timestamp');
    if (Math.abs(now() - tsMs) > MAX_DESFASE_MS) return rechazar(401, 'stale_timestamp');
    if (!FIRMA_HEX.test(String(firma))) return rechazar(401, 'invalid_signature');
    const largo = Number(req.headers['content-length']);
    if (Number.isFinite(largo) && largo > maxCuerpo) return rechazar(413, 'audio_muy_grande');
    if (activas >= maxConcurrentes) { res.set('Retry-After', '5'); return rechazar(429, 'transcribir_ocupado'); }
    activas += 1;
    let liberada = false;
    let reloj = null;
    const liberar = () => { if (reloj) { clearTimeout(reloj); reloj = null; } if (!liberada) { liberada = true; activas -= 1; } };
    res.on('close', liberar);
    res.on('finish', liberar);
    // Lectura del cuerpo con tiempo máximo: al terminar de llegar ('end') se apaga el reloj; si vence antes, 408 y se corta.
    reloj = setTimeout(() => {
      reloj = null;
      if (req.complete || res.headersSent) return;
      liberar();
      console.warn('[transcribir] cuerpo_lento', { ms: maxLecturaMs });
      res.set('Connection', 'close');
      res.once('finish', () => { try { req.destroy(); } catch { /* ya cerrada */ } });
      rechazar(408, 'cuerpo_lento');
    }, maxLecturaMs);
    if (typeof reloj.unref === 'function') reloj.unref();
    req.once('end', () => { if (reloj) { clearTimeout(reloj); reloj = null; } });
    return next();
  };
}

function crearManejadorTranscribir({ transcribirBuffer, habilitada = () => false, secret = () => process.env.PMS_LITE_WEBHOOK_SECRET, now = () => Date.now() }) {
  // Anti-repetición POR PROCESO (en memoria): no sobrevive a un reinicio ni se comparte entre instancias. Aceptado (auditor,
  // hallazgo 5): repetir una petición firmada solo da otra transcripción de un audio que quien la capturó ya tiene.
  const vistas = new Map();
  return async function manejar({ headers = {}, rawBody, body }) {
    const s = String(secret() || '').trim();
    if (!s) return { status: 503, body: { ok: false, error: 'hmac_secret_not_configured' } };
    const ts = headers['x-pms-timestamp'];
    const firma = headers['x-pms-signature'];
    if (!ts || !firma) return { status: 401, body: { ok: false, error: 'missing_signature_headers' } };
    const t = now();
    const tsMs = Date.parse(ts);
    if (!Number.isFinite(tsMs)) return { status: 401, body: { ok: false, error: 'invalid_timestamp' } };
    if (Math.abs(t - tsMs) > MAX_DESFASE_MS) return { status: 401, body: { ok: false, error: 'stale_timestamp' } };
    const crudo = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    if (!iguales(firma, firmar(s, ts, crudo))) return { status: 401, body: { ok: false, error: 'invalid_signature' } };
    for (const [f, ms] of vistas) if (t - ms > 2 * MAX_DESFASE_MS) vistas.delete(f);
    const clave = String(firma).toLowerCase();
    if (vistas.has(clave)) return { status: 409, body: { ok: false, error: 'replayed_signature' } };
    vistas.set(clave, t);
    if (!habilitada()) return { status: 503, body: { ok: false, error: 'transcripcion_apagada' } };
    const mime = mimeBase(body?.mime_type);
    if (!MIMES.has(mime)) return { status: 415, body: { ok: false, error: 'tipo_no_audio' } };
    const b64 = typeof body?.audio_base64 === 'string' ? body.audio_base64 : '';
    if (!b64) return { status: 400, body: { ok: false, error: 'audio_vacio' } };
    if (b64.length > Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 8) return { status: 413, body: { ok: false, error: 'audio_muy_grande' } };
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { status: 400, body: { ok: false, error: 'audio_vacio' } };
    if (buf.length > MAX_AUDIO_BYTES) return { status: 413, body: { ok: false, error: 'audio_muy_grande' } };
    try {
      const texto = await transcribirBuffer(buf, mime);
      console.info('[transcribir] ok', { bytes: buf.length });
      return { status: 200, body: { ok: true, texto: String(texto || '').trim() } };
    } catch (e) {
      // Sin texto ni audio en el log: solo el tipo de falla.
      const vacio = String(e?.message || '') === 'inbound_audio_transcription_empty';
      console.warn('[transcribir] fallo', { motivo: vacio ? 'sin_texto' : 'proveedor' });
      return vacio ? { status: 422, body: { ok: false, error: 'sin_texto' } } : { status: 502, body: { ok: false, error: 'transcripcion_fallo' } };
    }
  };
}

module.exports = { crearManejadorTranscribir, crearPuertaTranscribir, MAX_CONCURRENTES, MAX_LECTURA_MS, firmar, MAX_AUDIO_BYTES, MAX_CUERPO_BYTES, MIMES };
