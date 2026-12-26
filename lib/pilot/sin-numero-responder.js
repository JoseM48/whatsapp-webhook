'use strict';

// POST /internal/sin-numero/responder {persona, texto}  (CASO-0819 t6; José Manuel, 2026-12-26: «Sí, contéstales»). Lo llama el PMS cuando Teo le
// contesta a mano a quien escribió sin mostrar su número. El PMS decide si se puede (24 horas, texto, repetidos); aquí solo se manda, UNA vez.
// Cuerpo de Meta: business-scoped-user-ids, leído 2026-12-26 (ejemplo oficial de type text con `recipient` y sin `to`).
//   X-PMS-Timestamp (ISO) + X-PMS-Signature = hex(HMAC-SHA256(PMS_LITE_WEBHOOK_SECRET, `sin-numero-responder.v1.${ts}.${cuerpo_crudo}`)), 5 min de
//   tolerancia y una firma ya vista no se acepta otra vez. Propósito propio: la firma de otra ruta no sirve aquí.
//   200 {message_id} = Meta lo aceptó (no prueba que llegó) · 422 {error, codigo} = Meta dijo que no · 502 {error:'incierto'} = no se sabe si salió.
//   Lo demás (400, 401, 409, 503) se responde antes de llamar a Meta: con seguridad no salió.
// Nunca van a logs: texto ni identificador.

const crypto = require('node:crypto');
const { GRAPH_VERSION } = require('./sin-numero');

const RUTA_RESPONDER = '/internal/sin-numero/responder';
const PROPOSITO = 'sin-numero-responder.v1.';
const MAX_DESFASE_MS = 5 * 60 * 1000;
const PERSONA = /^[A-Z]{2}\.[A-Za-z0-9.]{1,140}$/; // igual que el PMS
const MAX_TEXTO = 1000;

const firmar = (secret, timestamp, rawBody) => crypto.createHmac('sha256', secret).update(`${PROPOSITO}${timestamp}.${rawBody}`).digest('hex');
const iguales = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const cuerpoTexto = (persona, texto) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', recipient: persona, type: 'text',
  text: { preview_url: false, body: texto } });

// post: axios.post. -> {status, body}
function crearManejadorResponder({ post, token, phoneNumberId, secret = () => process.env.PMS_LITE_WEBHOOK_SECRET, now = () => Date.now(), logger = console }) {
  const vistas = new Map();
  const no = (status, error) => ({ status, body: { error } });
  return async function manejar({ headers = {}, rawBody, body }) {
    const s = String(secret() || '').trim();
    if (!s) return no(503, 'hmac_secret_not_configured');
    const ts = headers['x-pms-timestamp'], firma = headers['x-pms-signature'];
    if (!ts || !firma) return no(401, 'missing_signature_headers');
    const t = now();
    if (!(Math.abs(t - Date.parse(ts)) <= MAX_DESFASE_MS)) return no(401, 'stale_timestamp');
    const buena = firmar(s, ts, Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : '');
    if (!iguales(firma, buena)) return no(401, 'invalid_signature');
    for (const [f, ms] of vistas) if (t - ms > 2 * MAX_DESFASE_MS) vistas.delete(f);
    if (vistas.has(buena)) return no(409, 'replayed_signature');
    vistas.set(buena, t);
    const { persona, texto } = body || {};
    if (typeof persona !== 'string' || !PERSONA.test(persona)) return no(400, 'persona_invalida');
    if (typeof texto !== 'string' || !texto.trim() || texto.length > MAX_TEXTO) return no(400, 'texto_invalido');
    if (!token() || !phoneNumberId) return no(503, 'whatsapp_no_configurado');
    try {
      const r = await post(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, cuerpoTexto(persona, texto),
        { headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, timeout: 15000 });
      const id = r?.data?.messages?.[0]?.id;
      logger.info('[sin-numero] respuesta_a_mano', { aceptada: Boolean(id) });
      return id ? { status: 200, body: { message_id: id } } : no(502, 'incierto');
    } catch (error) {
      const status = Number(error?.response?.status) || null, codigo = Number(error?.response?.data?.error?.code) || null;
      logger.error('[sin-numero] respuesta_a_mano_fallo', { http_status: status, code: codigo || error?.code || 'error' });
      // Solo un 4xx con el error de Meta es un «no» seguro. Tiempo agotado, red caída o 5xx: pudo haber salido.
      return status >= 400 && status < 500 && codigo ? { status: 422, body: { error: 'meta_dijo_no', codigo } } : no(502, 'incierto');
    }
  };
}

module.exports = { crearManejadorResponder, cuerpoTexto, firmar, RUTA_RESPONDER };
