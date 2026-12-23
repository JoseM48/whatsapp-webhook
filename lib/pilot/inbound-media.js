'use strict';

// Fase 3 (2026-09-28): adjuntos entrantes (imagen, documento, video, sticker).
//
// Hasta hoy el webhook solo conservaba el media id del audio (para
// transcribirlo); cualquier otro archivo se convertia en el texto
// "[M0_UNSUPPORTED_INBOUND:<tipo>]" y se perdia. Ahora se descarga AL RECIBIRLO,
// porque la URL que entrega Meta dura solo unos minutos y el archivo no se
// conserva en Meta indefinidamente, y viaja a pms-lite en la misma captura. El
// texto del mensaje sigue siendo la marca de siempre: el resto del flujo (Cami,
// comprobantes de pago) no cambia.
//
// Descarga en dos pasos, igual que inbound-audio.js: GET /{media-id} para la
// URL temporal y los metadatos, y GET a esa URL para el binario, ambos con el
// token del negocio. Tope de tamano ANTES (file_size de Meta) y DURANTE la
// descarga (maxContentLength). Nunca lanza: un fallo se describe en el propio
// adjunto (estado + motivo) y pms-lite lo registra sin contenido, para que ni
// el CEM ni Cami prometan un archivo que no existe.

const crypto = require('node:crypto');

const GRAPH_API_BASE = 'https://graph.facebook.com/v20.0';
const ADJUNTO_MAX_BYTES = 10 * 1024 * 1024;
const TIPOS_ADJUNTO = new Set(['image', 'document', 'video', 'sticker']);
// CASO-0857: el motivo dice el tope en MB, la verdad que lee una persona («supera 10 MB»).
const motivoTope = (maxBytes) => `supera ${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`;

function mediaDeMensaje(message) {
  const tipo = String(message?.type || '').toLowerCase();
  if (!TIPOS_ADJUNTO.has(tipo)) return null;
  const media = message?.[tipo];
  if (!media?.id) return null;
  return {
    tipo,
    id: String(media.id),
    mimeType: media.mime_type ? String(media.mime_type).slice(0, 200) : null,
    filename: media.filename ? String(media.filename).slice(0, 255) : null,
    caption: media.caption ? String(media.caption).slice(0, 3000) : null
  };
}

class InboundMediaDownloader {
  // `timeoutMs` es el plazo TOTAL de las dos llamadas (el timeout de axios solo
  // mide inactividad del socket: una descarga lenta podia pasarse). Meta espera
  // la respuesta del webhook, que sale despues de capturar.
  constructor({ http, accessToken, maxBytes = ADJUNTO_MAX_BYTES, timeoutMs = 20000 } = {}) {
    if (!http) throw new Error('inbound_media_http_required');
    this.http = http;
    this.accessToken = accessToken;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
  }

  // BYTES EN MEMORIA (CASO-0622 fase 1b, video del 4425): el video se baja a un Buffer para sacarle cuadros y audio y
  // se descarta; nunca viaja en base64 ni toca el disco. -> {buffer, mimeType} | {error}. Nunca lanza.
  async buffer(media, { maxBytes: tope = null } = {}) {
    const maxBytes = Number(tope) > 0 ? Number(tope) : this.maxBytes;
    if (!this.accessToken) return { error: 'sin_token' };
    const auth = { Authorization: `Bearer ${this.accessToken}` };
    const signal = AbortSignal.timeout(this.timeoutMs * 2);
    try {
      const meta = (await this.http.get(`${GRAPH_API_BASE}/${media.id}`, { headers: auth, timeout: this.timeoutMs, signal }))?.data || {};
      if (Number(meta.file_size) > maxBytes) return { error: 'demasiado_grande' };
      if (!meta.url) return { error: 'sin_url' };
      const r = await this.http.get(meta.url, { headers: auth, responseType: 'arraybuffer', timeout: this.timeoutMs * 2, signal, maxContentLength: maxBytes, maxBodyLength: maxBytes });
      const buffer = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data); // sin copia extra
      if (!buffer.length) return { error: 'vacio' };
      return { buffer, mimeType: meta.mime_type ? String(meta.mime_type).slice(0, 200) : media.mimeType || null };
    } catch (error) {
      return { error: /maxContentLength|content length/i.test(String(error?.message || '')) ? 'demasiado_grande' : `descarga_${String(error?.response?.status || error?.code || 'error').slice(0, 30)}` };
    }
  }

  // Devuelve siempre el objeto `adjunto` que espera pms-lite
  // (inbound-attachments.js, adjuntoSchema).
  // maxBytes: tope de ESTA descarga (2026-11-12, MANDE: el video del daño al número de marca llega hasta 16 MB).
  async adjunto(media, { maxBytes: tope = null } = {}) {
    const maxBytes = Number(tope) > 0 ? Number(tope) : this.maxBytes;
    const base = {
      tipo: media.tipo, meta_media_id: media.id, mime_type: media.mimeType,
      filename: media.filename, caption: media.caption
    };
    if (!this.accessToken) return { ...base, estado: 'no_descargado', motivo: 'token de Meta no configurado' };
    const auth = { Authorization: `Bearer ${this.accessToken}` };
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      const meta = (await this.http.get(`${GRAPH_API_BASE}/${media.id}`, { headers: auth, timeout: this.timeoutMs, signal }))?.data || {};
      const declarado = Number(meta.file_size);
      const mimeType = meta.mime_type ? String(meta.mime_type).slice(0, 200) : media.mimeType;
      if (Number.isFinite(declarado) && declarado > maxBytes) {
        return { ...base, mime_type: mimeType, estado: 'demasiado_grande', motivo: motivoTope(maxBytes), size_bytes: declarado };
      }
      if (!meta.url) return { ...base, mime_type: mimeType, estado: 'no_descargado', motivo: 'Meta no entregó la URL de descarga' };
      const respuesta = await this.http.get(meta.url, {
        headers: auth, responseType: 'arraybuffer', timeout: this.timeoutMs, signal,
        maxContentLength: maxBytes, maxBodyLength: maxBytes
      });
      const buffer = Buffer.from(respuesta.data);
      if (!buffer.length) return { ...base, mime_type: mimeType, estado: 'no_descargado', motivo: 'el archivo llegó vacío' };
      if (buffer.length > maxBytes) {
        return { ...base, mime_type: mimeType, estado: 'demasiado_grande', motivo: motivoTope(maxBytes), size_bytes: buffer.length };
      }
      return {
        ...base, mime_type: mimeType, estado: 'guardado', size_bytes: buffer.length,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        contenido_base64: buffer.toString('base64')
      };
    } catch (error) {
      const excedido = /maxContentLength|content length/i.test(String(error?.message || ''));
      return excedido
        ? { ...base, estado: 'demasiado_grande', motivo: motivoTope(maxBytes) }
        : { ...base, estado: 'no_descargado', motivo: `descarga fallida (${String(error?.response?.status || error?.code || 'error').slice(0, 40)})` };
    }
  }
}

// NOTA DE VOZ DEL EQUIPO (2026-11-03): el audio no es un adjunto (se transcribe y
// sigue como texto), asi que su archivo nunca se bajaba. Solo se baja si el PMS
// dice que el telefono es de una persona del equipo con acceso: a un huesped no se
// le guarda el audio. Viaja aparte (`audio_equipo`), para que ningun flujo lo tome
// por una foto. Nunca lanza: si algo falla, el mensaje sigue sin el archivo.
// El tope es de la pregunta, que pasa por todo audio entrante (tambien de huespedes):
// no se apoya en el timeout de axios, que solo mide inactividad. La descarga solo
// ocurre para el equipo y conserva su propio plazo (InboundMediaDownloader).
const TOPE_PREGUNTA_AUDIO_MS = 3000;
function conTope(promesa, topeMs) {
  let timer;
  const tope = new Promise((_, rechazar) => {
    timer = setTimeout(() => rechazar(Object.assign(new Error('audio_equipo_tope'), { code: 'audio_equipo_tope' })), topeMs);
  });
  return Promise.race([promesa, tope]).finally(() => clearTimeout(timer));
}

async function audioDelEquipo({ audio, from, esEquipo, descargar, logger = console, topeMs = TOPE_PREGUNTA_AUDIO_MS }) {
  if (!audio?.id) return null;
  try {
    if (await conTope(Promise.resolve().then(() => esEquipo(from)), topeMs) !== true) return null;
    return await descargar({ tipo: 'audio', id: String(audio.id), mimeType: audio.mimeType || null, filename: null, caption: null });
  } catch (error) {
    logger.error('[m0-media] audio_equipo_fallo', { status: error?.response?.status || null, code: error?.code || null });
    return null;
  }
}

// VIDEO DEL EQUIPO HASTA 25 MB (CASO-0203, José Manuel 2026-11-19). Los videos de alistamiento de
// Karina (12 a 24 MB) se perdían con el tope de 10 MB. Primero se intenta como siempre (10 MB); solo
// si un VIDEO pasa de 10 MB y no declara más de 25 MB se pregunta al PMS si el teléfono es del equipo
// (la misma consulta de la nota de voz, con su tope de 3 s), y entonces se baja con 25 MB. Un huésped
// sigue en 10 MB. Un video de más de 25 MB llega al PMS como 'demasiado_grande' y el PMS le dice a la
// persona que grabe videos más cortos (política adjuntos_equipo_v1). Nunca lanza.
// CONTENCIÓN CASO-0857 (2026-12-23): un video de 21,7 MB del equipo tumbó la base 38 veces (17-22 dic, falta
// de memoria). El tope vuelve a 10 MB, como antes del 19-nov, mientras llega su Bloque (El Alma, principio 9).
// Con el tope igual al general, el video grande queda 'demasiado_grande' sin segunda descarga ni pregunta al PMS.
// Revertir: volver a 25 * 1024 * 1024.
const VIDEO_EQUIPO_MAX_BYTES = 10 * 1024 * 1024;
async function adjuntoConTopeEquipo({ media, from, esEquipo, descargar, logger = console, topeMs = TOPE_PREGUNTA_AUDIO_MS }) {
  const adjunto = await descargar(media);
  if (media?.tipo !== 'video' || adjunto?.estado !== 'demasiado_grande') return adjunto;
  if (VIDEO_EQUIPO_MAX_BYTES <= ADJUNTO_MAX_BYTES) return adjunto;
  const declarado = Number(adjunto.size_bytes);
  if (Number.isFinite(declarado) && declarado > VIDEO_EQUIPO_MAX_BYTES) return adjunto;
  try {
    if (await conTope(Promise.resolve().then(() => esEquipo(from)), topeMs) !== true) return adjunto;
    return await descargar(media, { maxBytes: VIDEO_EQUIPO_MAX_BYTES });
  } catch (error) {
    logger.error('[m0-media] video_equipo_fallo', { status: error?.response?.status || null, code: error?.code || null });
    return adjunto;
  }
}

// Si pms-lite rechaza la captura CON el archivo (cuerpo demasiado grande,
// version anterior, fallo transitorio), se reintenta una vez SIN el contenido:
// el mensaje nunca se pierde por culpa del adjunto. Queda registrado como no
// descargado, y Cami y el CEM lo dicen asi.
async function capturarConRespaldo(capture, payload, logger = console) {
  try {
    return await capture(payload);
  } catch (error) {
    // El payload llega antes del orquestador: el audio va como `audioEquipo` y el
    // orquestador lo vuelve `audio_equipo` para el PMS.
    const campo = payload?.adjunto?.contenido_base64 ? 'adjunto' : payload?.audioEquipo?.contenido_base64 ? 'audioEquipo' : null;
    if (!campo) throw error;
    logger.error('[m0-media] capture_with_file_failed', { status: error?.response?.status || null, code: error?.code || null });
    const { contenido_base64: _omitido, sha256: _huella, ...resto } = payload[campo];
    return capture({ ...payload, [campo]: { ...resto, estado: 'no_descargado',
      motivo: `captura del archivo rechazada (${String(error?.response?.status || error?.code || 'error').slice(0, 40)})` } });
  }
}

module.exports = { InboundMediaDownloader, mediaDeMensaje, capturarConRespaldo, audioDelEquipo, adjuntoConTopeEquipo, ADJUNTO_MAX_BYTES, VIDEO_EQUIPO_MAX_BYTES };
