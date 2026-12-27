'use strict';

// NINGÚN MENSAJE SE PIERDE EN SILENCIO (CASO-0694 t54).
// 1. Un error antes de guardar el mensaje responde 503 para que Meta lo repita.
// 2. Después del 200, cada mensaje del lote va aislado.
// A logs solo va un código de error: nunca texto, nombre, teléfono ni identificador.

// Cuántas veces se le pide a Meta repetir el mismo mensaje. ESTIMADO de Teo. La cuenta vive en memoria:
// un reinicio la borra.
const TOPE_REINTENTOS = 8;
const MAX_RECORDADOS = 5000;
const intentos = new Map();
const lista = (v) => (Array.isArray(v) ? v : []);

function codigoDeError(error) {
  const code = String(error?.code || error?.name || 'error');
  return /^[a-z][a-z0-9_:.-]{0,79}$/i.test(code) && !/\d{7,}/.test(code) ? code : 'error';
}

function idsDeMensajes(body) {
  const ids = [];
  for (const entry of lista(body?.entry)) for (const change of lista(entry?.changes)) {
    for (const m of lista(change?.value?.messages)) if (m?.id) ids.push(String(m.id));
  }
  return ids;
}

/**
 * Estado HTTP cuando /webhook falla sin haber respondido. 200 si ya quedó guardado o si no trae mensajes
 * (estados, llamadas); 503 si trae mensajes sin guardar. Un mensaje que falla siempre deja de repetirse al
 * pasar el tope: sin guardar no hay deduplicación por id en el PMS que lo corte.
 */
function estadoTrasError(body, { guardado = false, logger = console, memoria = intentos, alAbandonar = null } = {}) {
  const ids = guardado ? [] : idsDeMensajes(body);
  if (!ids.length) return 200;
  if (memoria.size + ids.length > MAX_RECORDADOS) memoria.clear();
  let minimo = Infinity;
  for (const id of new Set(ids)) {
    const n = (memoria.get(id) || 0) + 1;
    memoria.set(id, n);
    minimo = Math.min(minimo, n);
  }
  if (minimo <= TOPE_REINTENTOS) return 503;
  logger.error('[webhook] mensaje_abandonado', { mensajes: ids.length, reintentos: TOPE_REINTENTOS });
  if (alAbandonar) alAbandonar(body);
  return 200;
}

/** Atiende los mensajes uno por uno: el fallo de uno se le entrega a `alFallar` y los demás siguen. */
async function cadaUno(items, atender, alFallar) {
  for (const item of items) {
    const avance = { procesado: false };
    try {
      await atender(item, avance);
    } catch (error) {
      try { await alFallar(item, error, avance); } catch { /* el registro no puede cortar el lote */ }
    }
  }
}

module.exports = { estadoTrasError, cadaUno, codigoDeError, TOPE_REINTENTOS };
