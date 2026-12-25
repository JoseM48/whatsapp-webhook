'use strict';

// POST /internal/archivo/bajar {media_id, bytes}  (paso 13, P3, CASO-0858). Lo llama el reloj del PMS cuando un archivo no llegó a la bodega:
// este servicio (el único con el token de Meta) lo vuelve a bajar y responde los bytes crudos. No guarda nada ni lo escribe en registros.
//   X-PMS-Timestamp (ISO) + X-PMS-Signature = hex(HMAC-SHA256(PMS_LITE_WEBHOOK_SECRET, `archivo-bajar.v1.${ts}.${cuerpo_crudo}`)), 5 min de
//   tolerancia y una firma ya vista no se acepta otra vez. Propósito propio: la firma de otra ruta no sirve aquí.
//   422 = Meta de verdad no lo entrega (vencido, vacío, muy grande). 503 = ahora no se puede: el PMS insiste sin gastar intentos.

const crypto = require('node:crypto');

const PROPOSITO = 'archivo-bajar.v1.';
const MAX_DESFASE_MS = 5 * 60 * 1000;
const MAX_BYTES = 25 * 1024 * 1024; // el tope de la subida simple del cajón

const firmar = (secret, timestamp, rawBody) => crypto.createHmac('sha256', secret).update(`${PROPOSITO}${timestamp}.${rawBody}`).digest('hex');
const iguales = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
// 401, 403, 408 y 429 son del permiso o de la carga, no del archivo.
const META_DIJO_NO = /^(descarga_4(?!01|03|08|29)\d\d|sin_url|vacio|demasiado_grande)$/;

// descargar: InboundMediaDownloader.buffer. -> {status, buffer} | {status, error}
function crearManejadorBajar({ descargar, secret = () => process.env.PMS_LITE_WEBHOOK_SECRET, now = () => Date.now() }) {
  const vistas = new Map();
  let ocupado = false;
  return async function manejar({ headers = {}, rawBody, body }) {
    const s = String(secret() || '').trim();
    if (!s) return { status: 503, error: 'hmac_secret_not_configured' };
    const ts = headers['x-pms-timestamp'];
    const firma = headers['x-pms-signature'];
    if (!ts || !firma) return { status: 401, error: 'missing_signature_headers' };
    const t = now();
    const desfase = Math.abs(t - Date.parse(ts));
    if (!(desfase <= MAX_DESFASE_MS)) return { status: 401, error: 'stale_timestamp' };
    const buena = firmar(s, ts, Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : '');
    if (!iguales(firma, buena)) return { status: 401, error: 'invalid_signature' };
    for (const [f, ms] of vistas) if (t - ms > 2 * MAX_DESFASE_MS) vistas.delete(f);
    if (vistas.has(buena)) return { status: 409, error: 'replayed_signature' };
    vistas.set(buena, t);
    // Sin barras ni puntos: el id va dentro de la dirección de Meta.
    if (!/^[\w-]{1,200}$/.test(String(body?.media_id || ''))) return { status: 400, error: 'media_id_invalido' };
    const bytes = Number(body.bytes);
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES) return { status: 400, error: 'bytes_invalidos' };
    if (ocupado) return { status: 503, error: 'ocupado' }; // uno a la vez: la memoria es de los huéspedes
    ocupado = true;
    try {
      const r = await descargar({ id: String(body.media_id) }, { maxBytes: bytes });
      if (r?.buffer) return { status: 200, buffer: r.buffer };
      const error = String(r?.error || 'descarga_error');
      return { status: META_DIJO_NO.test(error) ? 422 : 503, error };
    } finally {
      ocupado = false;
    }
  };
}

module.exports = { crearManejadorBajar, firmar };
