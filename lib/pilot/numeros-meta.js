'use strict';

// CASO-0694 (RC-008, Bloque 2): el webhook LEE el estado de cada numero de WhatsApp que ya conoce y se lo reporta al PMS por su canal firmado.
// Diseño: docs 00_INDICE/CAUSAS/BLOQUES/DISENO_SONDA_ESTADO_NUMEROS_META_20261217.md; orden de Teo 13 (17-dic 3:09 p. m.): el webhook ya tiene los
// tokens, asi que la lectura corre aqui y el PMS guarda el resultado y la sonda numeros_meta lo lee (dato de mas de 30 min = rojo).
// SOLO LECTURA: un GET a Graph por numero (GET /{phone_number_id}?fields=...), sin WABA y sin pedir variables nuevas. Nunca imprime un token.
// Numeros que el webhook conoce por su configuracion (los mismos que ya usa para enviar):
//   miu           PHONE_NUMBER_ID                       token ACCESS_TOKEN
//   tengocamello  TENGOCAMELLO_PHONE_NUMBER_ID          token ACCESS_TOKEN
//   jose          JOSE_COEXISTENCE_PHONE_NUMBER_ID (o el 4425 por defecto) token WHATSAPP_TOKEN_JOSE_COEXISTENCE
// (Los numeros del PMS en equipos_numeros/propiedad_numeros no estan en la configuracion del webhook: no se inventan aqui.)

const GRAPH = 'https://graph.facebook.com/v20.0';
const CAMPOS = 'id,status,quality_rating,name_status,platform_type,health_status,is_on_biz_app';
const RUTA_LECTURA = '/api/supervised-pilot/closed-pilot/numeros-meta/lectura';
const ID_JOSE_POR_DEFECTO = '3117139491678774';
const esId = (v) => /^\d{6,30}$/.test(String(v || '').trim());

/** Pura. -> [{phone_number_id, rol, token}] sin repetir ids y sin numeros sin token. El token solo viaja en memoria. */
function numerosConocidos(env = process.env) {
  const out = []; const vistos = new Set();
  const agrega = (rol, id, token) => {
    const i = String(id || '').trim(); const t = String(token || '').trim();
    if (!esId(i) || !t || vistos.has(i)) return;
    vistos.add(i); out.push({ phone_number_id: i, rol, token: t });
  };
  agrega('miu', env.PHONE_NUMBER_ID, env.ACCESS_TOKEN);
  agrega('tengocamello', env.TENGOCAMELLO_PHONE_NUMBER_ID, env.ACCESS_TOKEN);
  agrega('jose', env.JOSE_COEXISTENCE_PHONE_NUMBER_ID || ID_JOSE_POR_DEFECTO, env.WHATSAPP_TOKEN_JOSE_COEXISTENCE);
  return out;
}

const limpia = (v, n = 40) => (typeof v === 'string' ? v.slice(0, n) : null);

/** Pura. Deja solo lo que el PMS necesita (sin telefono visible, sin nombre). */
function resumenDeLectura(rol, id, r) {
  const h = r?.health_status ?? {};
  return { phone_number_id: String(id), rol, ok: true, status: limpia(r?.status), quality_rating: limpia(r?.quality_rating), name_status: limpia(r?.name_status),
    platform_type: limpia(r?.platform_type), is_on_biz_app: typeof r?.is_on_biz_app === 'boolean' ? r.is_on_biz_app : null,
    can_send_message: limpia(h.can_send_message) };
}

/** Lee UN numero. fetchFn(url, {headers}) -> {ok, status, json()}. Nunca lanza y nunca deja el token en el error. */
async function leerEstadoNumero({ phone_number_id, rol, token }, { fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}) {
  try {
    const r = await fetchFn(`${GRAPH}/${phone_number_id}?fields=${CAMPOS}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) return { phone_number_id: String(phone_number_id), rol, ok: false, error: `graph_${r.status}` };
    return resumenDeLectura(rol, phone_number_id, j);
  } catch (e) {
    return { phone_number_id: String(phone_number_id), rol, ok: false, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.code || 'error').slice(0, 40) };
  }
}

/** Lee todos y los reporta al PMS en UN envio. Un fallo del PMS solo deja el log (nunca frena a Miu). -> {lecturas, reportado} */
async function leerYReportar({ env = process.env, pms, pmsBaseUrl, fetchFn, logger = console, ahora = () => new Date() } = {}) {
  const numeros = numerosConocidos(env);
  const lecturas = [];
  for (const n of numeros) lecturas.push(await leerEstadoNumero(n, { fetchFn }));
  const cuerpo = { leido_at: ahora().toISOString(), lecturas };
  let reportado = false;
  if (pms && pmsBaseUrl && lecturas.length) {
    try { await pms.postUrl(`${String(pmsBaseUrl).replace(/\/$/, '')}${RUTA_LECTURA}`, cuerpo, { timeoutMs: 10000 }); reportado = true; }
    catch (e) { logger.warn('[numeros-meta] no_reportado', { code: e?.code || e?.status || 'error' }); }
  }
  return { lecturas, reportado };
}

/** Programa la lectura: una vez al arrancar (tras `retrasoMs`) y cada `cadaMs`. Devuelve la funcion para pararla. */
function programar(deps, { cadaMs = 15 * 60 * 1000, retrasoMs = 60 * 1000, setT = setTimeout, setI = setInterval, clearI = clearInterval, clearT = clearTimeout } = {}) {
  const corre = () => leerYReportar(deps).catch((e) => (deps.logger || console).warn('[numeros-meta] fallo', { code: e?.code || 'error' }));
  const t = setT(corre, retrasoMs); const i = setI(corre, cadaMs);
  if (t?.unref) t.unref(); if (i?.unref) i.unref();
  return () => { clearT(t); clearI(i); };
}

module.exports = { numerosConocidos, leerEstadoNumero, leerYReportar, programar, resumenDeLectura, RUTA_LECTURA, CAMPOS };
