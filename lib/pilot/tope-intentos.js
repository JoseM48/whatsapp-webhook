'use strict';

// TOPE DE INTENTOS POR MENSAJE ENTRANTE (CASO-0857, prevención de fondo; José Manuel, 23-dic:
// "usar el cupo libre para construir en ramas").
//
// Qué pasó: un video de 21,7 MB tumbaba la base del PMS; el webhook respondía 503, Meta
// reenviaba el MISMO mensaje (mismo `message.id`), la base volvía a caer. Así 4,5 días.
// El 503 existe para que un mensaje no se pierda si el PMS está caído un rato, pero sin
// tope convierte un mensaje venenoso en un ciclo sin fin.
//
// La regla: si el mismo `message.id` de Meta recibe N respuestas 5xx del webhook, la
// N-ésima se responde 200 (Meta deja de reenviarlo), el mensaje queda en CUARENTENA con
// su motivo y sale UN aviso a la cola de Teo (por el PMS, ruta de mensajes descartados,
// motivo `cuarentena_reintentos`). Si el aviso falla (la base está caída, que es justo el
// caso), queda pendiente y se reintenta en los pedidos siguientes: nunca se pierde callado.
//
// - Un 2xx/4xx limpia el conteo de esos mensajes (se atendieron o se rechazaron a propósito).
// - Un cuerpo con varios mensajes solo se vuelve 200 si TODOS están en cuarentena; si no,
//   sigue el 503 y en la próxima entrega el venenoso sale del cuerpo en la puerta.
// - Lo que ya está en cuarentena se quita del cuerpo en la puerta (antes del handler).
// - Memoria acotada (`maxEntradas`) y con vencimiento (`ventanaMs`). Se guarda solo
//   huellas (sha256 recortado), nunca texto, teléfono ni el identificador de Meta.
// - Configuración: WEBHOOK_TOPE_INTENTOS (N; 0 = apagado; por defecto 5),
//   WEBHOOK_TOPE_INTENTOS_VENTANA_H (por defecto 168 = 7 días, lo que Meta insiste).
// Límite conocido: el conteo vive en memoria; un reinicio del webhook lo pone en cero
// (N intentos más). Con N=5 eso acota el daño a 5 caídas por reinicio, no a 4,5 días.

const crypto = require('crypto');

const DEFAULT_MAX = 5;
const DEFAULT_VENTANA_MS = 168 * 3600 * 1000;
const DEFAULT_MAX_ENTRADAS = 5000;
const MAX_PENDIENTES = 200;
const huella = (v) => (v ? crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 16) : null);
const lista = (v) => (Array.isArray(v) ? v : []);
const corto = (v, max = 40) => String(v ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, max) || null;

function configDesdeEnv(env = process.env) {
  const n = Number(env.WEBHOOK_TOPE_INTENTOS ?? DEFAULT_MAX);
  const h = Number(env.WEBHOOK_TOPE_INTENTOS_VENTANA_H ?? 168);
  return {
    maxIntentos: Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX,
    ventanaMs: Number.isFinite(h) && h > 0 ? h * 3600 * 1000 : DEFAULT_VENTANA_MS
  };
}

/** Puro. Los mensajes de un cuerpo de Meta: [{id, from, tipo, phone_number_id, timestamp}]. */
function mensajesDelCuerpo(payload) {
  const out = [];
  for (const entry of lista(payload?.entry)) {
    for (const change of lista(entry?.changes)) {
      const value = change?.value || {};
      const phoneNumberId = String(value?.metadata?.phone_number_id ?? '').replace(/\D/g, '').slice(0, 30) || null;
      for (const m of lista(value.messages)) {
        if (m?.id) out.push({ id: String(m.id), from: m.from ?? m.from_user_id ?? null, tipo: corto(m.type), phone_number_id: phoneNumberId, timestamp: m.timestamp });
      }
    }
  }
  return out;
}

/** Puro. Copia del cuerpo sin los mensajes cuyo id cumple `quitar(id)`. -> {body, quitados}. */
function quitarMensajes(payload, quitar) {
  let quitados = 0;
  if (!payload || !Array.isArray(payload.entry)) return { body: payload, quitados };
  const entry = payload.entry.map((e) => ({
    ...e,
    changes: lista(e?.changes).map((c) => {
      const value = c?.value;
      if (!value || !Array.isArray(value.messages)) return c;
      const messages = value.messages.filter((m) => { const fuera = m?.id && quitar(String(m.id)); if (fuera) quitados += 1; return !fuera; });
      if (messages.length === value.messages.length) return c;
      const nuevo = { ...value };
      if (messages.length) nuevo.messages = messages; else delete nuevo.messages;
      return { ...c, value: nuevo };
    })
  }));
  return { body: { ...payload, entry }, quitados };
}

/** ¿Al cuerpo le queda algo que leer (mensajes, acuses, ecos, llamadas u otro campo)? */
function cuerpoConContenido(payload) {
  for (const entry of lista(payload?.entry)) {
    for (const change of lista(entry?.changes)) {
      const value = change?.value || {};
      if (Object.keys(value).some((k) => k !== 'metadata' && k !== 'messaging_product' && k !== 'contacts')) return true;
    }
  }
  return false;
}

/**
 * crearTopeIntentos({ maxIntentos, ventanaMs, avisar, logger, ahora })
 * `avisar(items)` -> Promise: manda los avisos al PMS (lanza si falló; queda pendiente).
 */
function crearTopeIntentos({ maxIntentos = DEFAULT_MAX, ventanaMs = DEFAULT_VENTANA_MS, maxEntradas = DEFAULT_MAX_ENTRADAS,
  avisar = null, logger = console, ahora = () => Date.now() } = {}) {
  const intentos = new Map(); // huella(id) -> {fallas, primera, ultima, motivo}
  const cuarentena = new Map(); // huella(id) -> {mensaje, persona, tipo, phone_number_id, motivo, intentos, desde, occurred_at}
  let pendientes = []; // avisos que no salieron
  let avisando = null;
  const activo = maxIntentos > 0;

  function podar() {
    const t = ahora();
    for (const [k, v] of intentos) if (t - v.ultima > ventanaMs) intentos.delete(k);
    for (const [k, v] of cuarentena) if (t - v.desde > ventanaMs) cuarentena.delete(k);
    while (intentos.size > maxEntradas) intentos.delete(intentos.keys().next().value);
    while (cuarentena.size > maxEntradas) cuarentena.delete(cuarentena.keys().next().value);
  }

  const enCuarentena = (id) => cuarentena.has(huella(id));

  /** Reintenta los avisos pendientes. Nunca lanza; uno a la vez. */
  function vaciarPendientes() {
    if (!avisar || !pendientes.length || avisando) return avisando;
    const lote = pendientes.slice(0, 50);
    avisando = Promise.resolve().then(() => avisar(lote)).then(() => {
      pendientes = pendientes.slice(lote.length);
      logger.info('[webhook] cuarentena_avisada', { count: lote.length });
    }, (error) => {
      logger.error('[webhook] cuarentena_sin_avisar', { count: pendientes.length, http_status: error?.response?.status || null, code: error?.code || 'error' });
    }).finally(() => { avisando = null; });
    return avisando;
  }

  /** Cuenta una respuesta 5xx de un cuerpo. -> {aislar: bool, nuevos: [...]} (aislar = todo el cuerpo ya está en cuarentena). */
  function registrarFalla(mensajes, motivo) {
    if (!activo || !mensajes.length) return { aislar: false, nuevos: [] };
    podar();
    const t = ahora();
    const nuevos = [];
    for (const m of mensajes) {
      const k = huella(m.id);
      if (cuarentena.has(k)) continue;
      const prev = intentos.get(k) || { fallas: 0, primera: t };
      const reg = { ...prev, fallas: prev.fallas + 1, ultima: t, motivo };
      intentos.delete(k); intentos.set(k, reg);
      if (reg.fallas >= maxIntentos) {
        const seg = Number(m.timestamp);
        const item = { mensaje: k, persona: huella(m.from), tipo: m.tipo, phone_number_id: m.phone_number_id, motivo: 'cuarentena_reintentos',
          causa: corto(motivo), intentos: reg.fallas, occurred_at: Number.isFinite(seg) && seg > 0 ? new Date(seg * 1000).toISOString() : null };
        cuarentena.set(k, { ...item, desde: t });
        intentos.delete(k);
        nuevos.push(item);
        logger.error('[webhook] mensaje_en_cuarentena', { mensaje: k, tipo: m.tipo, phone_number_id: m.phone_number_id, causa: item.causa, intentos: reg.fallas });
      }
    }
    if (nuevos.length) { pendientes = [...pendientes, ...nuevos].slice(-MAX_PENDIENTES); void vaciarPendientes(); }
    return { aislar: mensajes.every((m) => cuarentena.has(huella(m.id))), nuevos };
  }

  function registrarExito(mensajes) {
    for (const m of mensajes) intentos.delete(huella(m.id));
  }

  /**
   * Middleware de Express para POST /webhook. En la puerta quita lo que ya está en
   * cuarentena; a la salida cuenta los 5xx y vuelve 200 el que cumple el tope.
   * El handler puede dejar `res.locals.motivoFalla` (p. ej. 'pms_caido') para el aviso.
   */
  function middleware() {
    return (req, res, next) => {
      if (!activo) return next();
      try {
        void vaciarPendientes();
        const originales = mensajesDelCuerpo(req.body);
        if (!originales.length) return next();
        const { body, quitados } = quitarMensajes(req.body, enCuarentena);
        if (quitados) {
          logger.warn('[webhook] cuarentena_en_puerta', { count: quitados });
          if (!mensajesDelCuerpo(body).length && !cuerpoConContenido(body)) return res.sendStatus(200);
          req.body = body;
        }
        const vivos = mensajesDelCuerpo(req.body);
        const writeHead = res.writeHead;
        res.writeHead = function writeHeadConTope(statusCode, ...resto) {
          let code = statusCode;
          try {
            if (code >= 500) {
              const r = registrarFalla(vivos, res.locals?.motivoFalla || `http_${code}`);
              if (r.aislar) { code = 200; res.statusCode = 200; res.statusMessage = 'OK'; }
            } else {
              registrarExito(vivos);
            }
          } catch (error) {
            logger.error('[webhook] tope_intentos_error', { code: error?.code || 'error' });
          }
          return writeHead.call(this, code, ...resto);
        };
      } catch (error) {
        // El tope nunca puede ser la causa de perder un mensaje: si falla, sigue sin él.
        logger.error('[webhook] tope_intentos_error', { code: error?.code || 'error' });
      }
      return next();
    };
  }

  return {
    middleware, registrarFalla, registrarExito, enCuarentena, vaciarPendientes,
    listarCuarentena: () => [...cuarentena.values()],
    pendientes: () => pendientes.slice(),
    config: { maxIntentos, ventanaMs, activo }
  };
}

module.exports = { crearTopeIntentos, configDesdeEnv, mensajesDelCuerpo, quitarMensajes, cuerpoConContenido, huella, DEFAULT_MAX };
