'use strict';

// MENSAJES QUE SE DESCARTAN SIN LEER (CASO-0819, José Manuel, 2026-12-16).
//
// Samuel (lead 552) escribió dos veces al número de Miu y nadie lo supo: un
// mensaje sin `from` se saltaba sin registro. Meta omite `from` (y `wa_id`)
// cuando la persona usa nombre de usuario y no hubo mensajes con ese número en
// 30 días; manda `from_user_id` (business-scoped-user-ids, leído 2026-12-16).
//
// Aquí se cuenta, para TODOS los números (Miu, A22, TenGo, demo, Equipos, marca
// y el 4425), lo que los lectores saltan. La regla es la misma función que usa el
// lector (motivoDescarte*), para que el conteo nunca se separe de lo que pasa.
// Cada descarte deja una línea de log y los mensajes de personas avisan al PMS,
// que crea el ítem en la cola de Teo. Nunca viajan ni se registran: texto,
// nombre, usuario, teléfono ni el identificador; solo huellas (sha256 recortado).

const crypto = require('crypto');

const RUTA_DESCARTES = '/api/supervised-pilot/closed-pilot/mensajes-descartados';
const ESTADOS_LEIDOS = new Set(['sent', 'delivered', 'read', 'failed']);
const MAX_ITEMS = 50;
const huella = (v) => (v ? crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 16) : null);
const corto = (v, max = 40) => String(v ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, max) || null;
const lista = (v) => (Array.isArray(v) ? v : []);

/** null = el mensaje se lee. Si no, por qué se salta. */
function motivoDescarteMensaje(message) {
  if (message?.from) return null;
  if (message?.type === 'system') return 'aviso_de_sistema'; // cambio de número o de identificador: no lo escribió nadie
  return message?.from_user_id ? 'sin_numero_con_identificador' : 'sin_remitente';
}

/** null = el acuse se lee. Si no, por qué se salta. */
function motivoDescarteEstado(status) {
  if (!status?.id) return 'sin_id';
  if (!status?.recipient_id) return status?.recipient_user_id ? 'sin_numero_con_identificador' : 'sin_destinatario';
  if (!ESTADOS_LEIDOS.has(String(status?.status || '').toLowerCase())) return 'estado_no_usado';
  if (!Number.isFinite(Number(status?.timestamp))) return 'sin_hora';
  return null;
}

/** Puro. Recorre el cuerpo de Meta y devuelve lo que los lectores van a saltar. */
function buscarDescartes(payload) {
  const out = [];
  for (const entry of lista(payload?.entry)) {
    for (const change of lista(entry?.changes)) {
      const value = change?.value || {};
      const phoneNumberId = String(value?.metadata?.phone_number_id ?? '').replace(/\D/g, '').slice(0, 30) || null;
      const base = { phone_number_id: phoneNumberId };
      for (const m of lista(value.messages)) {
        const motivo = motivoDescarteMensaje(m);
        if (!motivo) continue;
        const seg = Number(m?.timestamp);
        out.push({ ...base, clase: 'mensaje', motivo, tipo: corto(m?.type), mensaje: huella(m?.id), persona: huella(m?.from_user_id),
          occurred_at: Number.isFinite(seg) && seg > 0 ? new Date(seg * 1000).toISOString() : null });
      }
      for (const s of lista(value.statuses)) {
        const motivo = motivoDescarteEstado(s);
        if (motivo) out.push({ ...base, clase: 'estado', motivo, tipo: corto(s?.status) });
      }
      for (const e of lista(value.message_echoes)) {
        if (!e?.to) out.push({ ...base, clase: 'eco', motivo: e?.to_user_id ? 'sin_numero_con_identificador' : 'sin_destinatario', tipo: corto(e?.type) });
      }
    }
  }
  return out;
}

/** Conteo por número, clase, motivo y tipo: lo único que va a los logs. */
function resumirDescartes(items) {
  const grupos = new Map();
  for (const { phone_number_id, clase, motivo, tipo } of items) {
    const clave = [phone_number_id, clase, motivo, tipo].join('|');
    const g = grupos.get(clave) || { phone_number_id, clase, motivo, tipo, count: 0 };
    g.count += 1;
    grupos.set(clave, g);
  }
  return [...grupos.values()];
}

/**
 * Registra los descartes de un cuerpo ya verificado y avisa al PMS de los
 * mensajes de personas. Nunca lanza y nunca hace esperar a quien la llama más
 * de lo que tarde el aviso (index.js no la espera).
 * `joseId`: el 4425 son chats personales de José; queda el conteo en el log y no
 * se avisa.
 */
async function reportarDescartes(payload, { pms, pmsBaseUrl, joseId = null, logger = console, esperaMs = 5000 } = {}) {
  let avisar = [];
  try {
    const items = buscarDescartes(payload);
    if (!items.length) return { descartados: 0, avisados: 0 };
    for (const g of resumirDescartes(items)) logger.warn('[webhook] descartado', g);
    avisar = items.filter((i) => i.clase === 'mensaje' && i.motivo !== 'aviso_de_sistema' && i.phone_number_id !== String(joseId || ''));
    if (!avisar.length) return { descartados: items.length, avisados: 0 };
    const avisados = await enviarAvisos(avisar.map(({ clase: _clase, ...resto }) => resto), { pms, pmsBaseUrl, esperaMs });
    logger.info('[webhook] descarte_avisado', { count: avisados });
    return { descartados: items.length, avisados };
  } catch (error) {
    // Error, no warn: un mensaje de una persona se perdió y tampoco salió el aviso.
    logger.error('[webhook] descarte_sin_avisar', { count: avisar.length, http_status: error?.response?.status || null,
      code: error?.code || 'error' });
    return { descartados: null, avisados: 0 };
  }
}

async function enviarAvisos(items, { pms, pmsBaseUrl, esperaMs }) {
  const base = String(pmsBaseUrl || '').replace(/\/$/, '');
  let avisados = 0;
  for (let i = 0; i < items.length; i += MAX_ITEMS) {
    const lote = items.slice(i, i + MAX_ITEMS);
    // Meta ya no lo va a repetir: se insiste una vez. El PMS cuenta cada mensaje una sola vez por su huella.
    let cuerpo = lote;
    const enviar = () => pms.postUrl(`${base}${RUTA_DESCARTES}`, { items: cuerpo }, { timeoutMs: 15000 });
    try { await enviar(); } catch (primero) {
      // Un PMS que aún no conoce `remitente` lo rechaza (esquema estricto): se manda sin ese campo.
      if (primero?.response?.status === 422 && cuerpo.some((x) => x.remitente)) cuerpo = lote.map(({ remitente: _r, ...x }) => x);
      else await new Promise((ok) => { setTimeout(ok, esperaMs); });
      await enviar();
    }
    avisados += lote.length;
  }
  return avisados;
}

/**
 * Mensajes que el webhook deja de pedirle a Meta (CASO-0694 t54): van a la cola de Teo por la misma ruta.
 * Sin `persona`: cada mensaje es su propio ítem y no se mezcla con uno de «sin número». `remitente` es la
 * huella del número, para que el PMS busque de quién es (t54b). Un PMS que aún no conozca el motivo responde
 * 422: queda 'abandono_sin_avisar' y no se manda otro motivo. Nunca lanza.
 */
async function avisarAbandonados(payload, { pms, pmsBaseUrl, joseId = null, logger = console, esperaMs = 5000 } = {}) {
  const items = [];
  try {
    for (const entry of lista(payload?.entry)) for (const change of lista(entry?.changes)) {
      const value = change?.value || {};
      const phoneNumberId = String(value?.metadata?.phone_number_id ?? '').replace(/\D/g, '').slice(0, 30) || null;
      if (joseId && phoneNumberId === String(joseId)) continue;
      for (const m of lista(value.messages)) {
        if (!m?.id || m.type === 'reaction') continue;
        const seg = Number(m.timestamp);
        items.push({ phone_number_id: phoneNumberId, motivo: 'abandonado_tras_reintentos', tipo: corto(m.type),
          mensaje: huella(m.id), persona: null,
          occurred_at: Number.isFinite(seg) && seg > 0 && seg < 1e11 ? new Date(seg * 1000).toISOString() : null,
          ...(m.from ? { remitente: huella(m.from) } : {}) });
      }
    }
    if (!items.length) return;
    await enviarAvisos(items, { pms, pmsBaseUrl, esperaMs });
    logger.info('[webhook] abandono_avisado', { count: items.length });
  } catch (error) {
    logger.error('[webhook] abandono_sin_avisar', { count: items.length, http_status: error?.response?.status || null,
      code: error?.code || 'error' });
  }
}

module.exports = { avisarAbandonados, buscarDescartes, resumirDescartes, reportarDescartes,motivoDescarteMensaje, motivoDescarteEstado, RUTA_DESCARTES, MAX_ITEMS };
