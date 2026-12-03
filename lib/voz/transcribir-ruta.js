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
// ~2 min de audio de un navegador (opus/aac) caben en bastante menos de 4 MB.
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_CUERPO_BYTES = 6 * 1024 * 1024;
const MIMES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave']);

function firmar(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${PROPOSITO}${timestamp}.${rawBody}`).digest('hex');
}
function iguales(a, b) {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
const mimeBase = (m) => String(m || '').split(';')[0].trim().toLowerCase();

function crearManejadorTranscribir({ transcribirBuffer, habilitada = () => false, secret = () => process.env.PMS_LITE_WEBHOOK_SECRET, now = () => Date.now() }) {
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

module.exports = { crearManejadorTranscribir, firmar, MAX_AUDIO_BYTES, MAX_CUERPO_BYTES, MIMES };
