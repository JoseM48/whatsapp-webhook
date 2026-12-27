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

// LA CAPTURA DE CADA MENSAJE (CASO-0694 t54b). Tres clases de fallo al guardar:
//  'rechazo': el PMS dice que ESTE mensaje no vale (400, 409, 413, 415, 422). Cuenta para el tope.
//  'caido': el PMS no responde, está en despliegue o rechaza todo (sin respuesta, 401, 403, 404, 408, 429,
//           502, 503, 504). Solo cuenta si se guardó OTRO mensaje desde el fallo anterior de este.
//  'dudoso': el resto (500 o un error del propio código). Igual, y además tiene un límite largo por tiempo.
// Lo no rechazado se abandona solo con el tope pasado Y 15 minutos contando. Los tiempos son ESTIMADOS de Teo.
const ESPERA_MINIMA_MS = 15 * 60e3;
const LIMITE_DUDOSO_MS = 6 * 3600e3;
// Mientras puede ser pasajero, lo que sigue del mismo cliente espera, para no contestarlo al revés.
const FALLOS_QUE_DETIENEN = 3;
const RED = /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ERR_NETWORK|ERR_CANCELED)/;

function claseDeFallo(error) {
  const status = Number(error?.response?.status);
  if ([400, 409, 413, 415, 422].includes(status)) return 'rechazo';
  if ([401, 403, 404, 408, 429, 502, 503, 504].includes(status)) return 'caido';
  if (!status && (RED.test(String(error?.code || '')) || error?.isAxiosError || error?.request)) return 'caido';
  return 'dudoso';
}

/** La cuenta vive en memoria, como la de arriba: un reinicio la borra. */
function cuentaDeCapturas({ ahora = () => Date.now() } = {}) {
  const fallos = new Map();
  let turno = 0;
  let ultimoGuardado = { turno: 0, id: null };
  return {
    guardado(id) {
      fallos.delete(id);
      ultimoGuardado = { turno: ++turno, id };
    },
    /** -> {clase, abandonar, avisar, detenerCliente} */
    fallo(id, error) {
      const clase = claseDeFallo(error);
      if (fallos.size >= MAX_RECORDADOS && !fallos.has(id)) fallos.clear();
      const f = fallos.get(id) || { total: 0, contados: 0, desde: ahora(), contadoDesde: null, turno: 0, avisado: false };
      const vivo = f.total > 0 && ultimoGuardado.id !== id && ultimoGuardado.turno > f.turno;
      f.total += 1;
      f.turno = ++turno;
      if (clase === 'rechazo' || vivo) {
        f.contados += 1;
        f.contadoDesde ??= ahora();
      }
      const abandonar = (f.contados > TOPE_REINTENTOS && (clase === 'rechazo' || ahora() - f.contadoDesde >= ESPERA_MINIMA_MS))
        || (clase === 'dudoso' && f.total > TOPE_REINTENTOS && ahora() - f.desde >= LIMITE_DUDOSO_MS);
      const avisar = abandonar && !f.avisado;
      if (abandonar) f.avisado = true;
      fallos.set(id, f);
      return { clase, abandonar, avisar, detenerCliente: !abandonar && clase !== 'rechazo' && f.contados < FALLOS_QUE_DETIENEN };
    }
  };
}

/** El cuerpo de Meta con solo ese mensaje: de él sale el aviso de abandono. */
function soloElMensaje(body, id) {
  return { entry: lista(body?.entry).map((entry) => ({ changes: lista(entry?.changes).map((change) => ({
    value: { metadata: change?.value?.metadata, messages: lista(change?.value?.messages).filter((m) => m?.id === id) } })) })) };
}

/**
 * Estado HTTP cuando /webhook falla sin haber respondido. 200 si ya quedó guardado o si no trae mensajes
 * (estados, llamadas); 503 si trae mensajes sin guardar. Un mensaje que falla siempre deja de repetirse al
 * pasar el tope: sin guardar no hay deduplicación por id en el PMS que lo corte.
 */
function estadoTrasError(body, { guardado = false, logger = console, memoria = intentos, alAbandonar = null, error = null } = {}) {
  const ids = guardado ? [] : idsDeMensajes(body);
  if (!ids.length) return 200;
  // t54b: con el PMS caído no se cuenta, para no abandonar mensajes buenos durante un despliegue.
  if (claseDeFallo(error) === 'caido') return 503;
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

module.exports = { estadoTrasError, cadaUno, codigoDeError, claseDeFallo, cuentaDeCapturas, soloElMensaje, TOPE_REINTENTOS };
