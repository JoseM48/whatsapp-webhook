'use strict';

// PORTERÍA DESDE EL NÚMERO DE JOSÉ (José Manuel, 2026-11-26).
//
// Recepción La Frontera dejó de recibir los mensajes del número de Miu (outbox 9540 y 9586: "sent", nunca
// "delivered"). José conectó su WhatsApp Business (4425, "José Manuel | Mio La Frontera") por Coexistence:
// WABA 2630453717223341, portafolio VERSADAA, app TengoCamello. El PMS decide qué fila sale por ese número
// (checkin_en_linea_v1.porteria.canal_salida, migración 1995) y la entrega con `phone_number_id` de José.
//
// Variables de entorno (las crea José en Render, servicio whatsapp-webhook):
//   WHATSAPP_TOKEN_JOSE_COEXISTENCE   token permanente del usuario del sistema "TengoCamello Coexistence".
//                                     Sin ella: el webhook NO declara `numero_jose` y el PMS sigue mandando por Miu.
//   JOSE_COEXISTENCE_PHONE_NUMBER_ID  opcional; por defecto el id del 4425 (no es secreto).
// Nunca se imprime el token.

const TOKEN_ENV = 'WHATSAPP_TOKEN_JOSE_COEXISTENCE';
const ID_ENV = 'JOSE_COEXISTENCE_PHONE_NUMBER_ID';
const ID_POR_DEFECTO = '3117139491678774';
const CAPACIDAD = 'numero_jose';
const RUTA_ENTRADA = '/api/supervised-pilot/closed-pilot/numero-jose/entrada';

function configNumeroJose(env = process.env, { miuId = env.PHONE_NUMBER_ID, tengoId = env.TENGOCAMELLO_PHONE_NUMBER_ID } = {}) {
  const token = String(env[TOKEN_ENV] || '').trim();
  const id = String(env[ID_ENV] || ID_POR_DEFECTO).trim();
  const idValido = /^\d{6,30}$/.test(id);
  const choca = id === String(miuId || '').trim() || id === String(tengoId || '').trim();
  const motivo = !token ? 'sin_token' : !idValido ? 'id_invalido' : choca ? 'id_igual_a_otro_numero' : null;
  return { activo: !motivo, motivo, phoneNumberId: idValido && !choca ? id : null, token: motivo ? null : token };
}

// Map phone_number_id -> token para crearSalidaPorNumero (vacío sin token).
function numerosPropios(cfg) {
  return cfg?.activo ? new Map([[cfg.phoneNumberId, cfg.token]]) : new Map();
}

// Capacidades extra de X-M0-Accepts: `numero_jose` solo si el token existe.
function capacidades(cfg) {
  return cfg?.activo ? [CAPACIDAD] : [];
}

// Reporta al PMS quién le escribió al número de José (abre la ventana de 24 h de portería con ese número). Sin
// texto. El PMS solo registra si el remitente es de portería; un fallo solo deja el log (nunca frena a Miu).
async function reportarEntradas(entradas, { pms, pmsBaseUrl, phoneNumberId, logger = console } = {}) {
  const vistos = new Set();
  let ok = 0;
  for (const e of Array.isArray(entradas) ? entradas : []) {
    if (!e?.from || vistos.has(e.from)) continue;
    vistos.add(e.from);
    try {
      await pms.postUrl(`${String(pmsBaseUrl).replace(/\/$/, '')}${RUTA_ENTRADA}`, { phone_number_id: phoneNumberId, from: e.from,
        ...(e.occurred_at ? { occurred_at: e.occurred_at } : {}) });
      ok += 1;
    } catch (error) {
      logger.warn('[numero-jose] entrada_no_reportada', { code: error?.code || error?.status || 'error' });
    }
  }
  return ok;
}

// ---- CASO-0622 fase 2: Cami y los desconocidos del 4425 (PMS migración 3040; todo APAGADO hasta que José lo encienda) ----
const RUTA_ECO = '/api/supervised-pilot/closed-pilot/numero-jose/eco';
const RUTA_CALIDAD = '/api/supervised-pilot/closed-pilot/numero-jose/calidad';
const RUTA_ATENDIDOS = '/api/supervised-pilot/closed-pilot/numero-jose/desconocidos/numeros';
const RUTA_A_CAMI = '/api/supervised-pilot/closed-pilot/numero-jose/desconocidos/mensaje';
const WABA_ENV = 'JOSE_COEXISTENCE_WABA_ID';
const WABA_POR_DEFECTO = '2630453717223341'; // WABA del 4425 (no es secreto; comentario de portería 2026-11-26)
const wabaJose = (env = process.env) => { const w = String(env[WABA_ENV] || WABA_POR_DEFECTO).trim(); return /^\d{6,30}$/.test(w) ? w : null; };
const urlPms = (base, ruta) => `${String(base).replace(/\/$/, '')}${ruta}`;

// Ecos de José: quién y cuándo, sin texto. Es la llave de seguridad del flujo (si José respondió, Cami se calla): va por su
// propia ruta, uno por uno, y un fallo se reintenta una vez. Nunca frena a Miu.
async function reportarEcos(ecos, { pms, pmsBaseUrl, phoneNumberId, logger = console } = {}) {
  let ok = 0, fallidos = 0;
  for (const e of Array.isArray(ecos) ? ecos : []) {
    if (!e?.to) continue;
    const cuerpo = { phone_number_id: phoneNumberId, to: e.to, ...(e.occurred_at ? { occurred_at: e.occurred_at } : {}), ...(e.message_id ? { message_id: e.message_id } : {}) };
    let hecho = false;
    for (let intento = 0; intento < 2 && !hecho; intento += 1) {
      try { await pms.postUrl(urlPms(pmsBaseUrl, RUTA_ECO), cuerpo); hecho = true; } catch (error) {
        if (intento === 1) logger.error('[numero-jose] eco_no_reportado', { code: error?.code || error?.response?.status || 'error' });
      }
    }
    if (hecho) ok += 1; else fallidos += 1;
  }
  return { ok, fallidos };
}

// Calidad o restricción de la WABA de José -> PMS (apagado automático 1).
async function reportarCalidad(avisos, { pms, pmsBaseUrl, phoneNumberId, logger = console } = {}) {
  let ok = 0;
  for (const a of Array.isArray(avisos) ? avisos : []) {
    try { await pms.postUrl(urlPms(pmsBaseUrl, RUTA_CALIDAD), { phone_number_id: phoneNumberId, evento: String(a.evento || 'desconocido').slice(0, 60),
      ...(a.valor ? { valor: String(a.valor).slice(0, 60) } : {}) }); ok += 1; }
    catch (error) { logger.error('[numero-jose] calidad_no_reportada', { code: error?.code || error?.response?.status || 'error' }); }
  }
  return ok;
}

// Lista de números que hoy atiende Cami en el 4425 (del PMS), con caché de 60 s. Si falla la lectura: lista VACÍA (falla
// cerrada: con la lista vacía el 4425 se comporta exactamente como antes).
function crearCacheAtendidos({ cargar, ttlMs = 60000, logger = console } = {}) {
  let ids = new Set(), leidoAt = 0, enCurso = null;
  async function refrescar() {
    try { const r = await cargar(); ids = new Set((Array.isArray(r) ? r : []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean)); }
    catch (error) { ids = new Set(); logger.warn('[numero-jose] atendidos_no_leidos', { code: error?.code || error?.response?.status || 'error' }); }
    leidoAt = Date.now();
    return ids;
  }
  return {
    ids: () => ids,
    refrescarSiVencio() { if (Date.now() - leidoAt < ttlMs) return Promise.resolve(ids); enCurso ||= refrescar().finally(() => { enCurso = null; }); return enCurso; },
  };
}
function cargarAtendidos({ pms, pmsBaseUrl, phoneNumberId }) {
  return async () => {
    if (!pmsBaseUrl || !phoneNumberId) return [];
    const r = await pms.postUrl(urlPms(pmsBaseUrl, RUTA_ATENDIDOS), { phone_number_id: phoneNumberId });
    return Array.isArray(r?.numeros) ? r.numeros : Array.isArray(r?.data?.numeros) ? r.data.numeros : [];
  };
}

// Cada candidato del 4425 se confirma con el PMS ANTES de entrar al camino de Miu (registra el id del mensaje: así la respuesta
// de Cami sale por el 4425). Lo que el PMS niega, o si falla la llamada, NO pasa (falla cerrada). -> [change]
async function confirmarACami(candidatos, { pms, pmsBaseUrl, phoneNumberId, logger = console } = {}) {
  const pasan = [];
  for (const c of Array.isArray(candidatos) ? candidatos : []) {
    try {
      const r = await pms.postUrl(urlPms(pmsBaseUrl, RUTA_A_CAMI), { phone_number_id: phoneNumberId, from: c.from, message_id: c.message_id,
        ...(c.occurred_at ? { occurred_at: c.occurred_at } : {}) });
      const d = r?.data ?? r;
      if (d?.atender === true) pasan.push(c.change);
    } catch (error) { logger.error('[numero-jose] a_cami_no_confirmado', { code: error?.code || error?.response?.status || 'error' }); }
  }
  return pasan;
}

// ---- Consumidor de desconocidos/reclamar (CASO-0622 fase 2) ----------------------------------------------------------------
// El PMS entrega los turnos que Cami debe atender (vacío mientras la política siga apagada). Por cada uno:
//   1) la presentación (una vez por número, de por vida: la decide el PMS) y el aviso de número (opción A) salen por el 4425
//      con el token de José (enviarTexto la hace el index con ese token);
//   2) los primeros mensajes del cliente (con su id de Meta original) entran al camino comercial de Miu (inyectar), como si
//      hubieran llegado a Miu: el PMS ya registró esos ids, así que la respuesta de Cami sale por el 4425 con la llave del turno;
//   3) el resultado vuelve al PMS: las huellas de lo enviado (su eco no calla a Cami) o la falla (Cami se calla: falla cerrada).
// Si la presentación no sale, NO se pasa nada a Cami.
const RUTA_RECLAMAR = '/api/supervised-pilot/closed-pilot/numero-jose/desconocidos/reclamar';
const RUTA_ENTREGA = '/api/supervised-pilot/closed-pilot/numero-jose/desconocidos/entrega';

// Ids de Meta que este proceso envió por el 4425 (presentación y aviso), para no reportar su eco como "José escribió"
// mientras el PMS aún no tiene la huella. En memoria, con tope y vencimiento.
function crearEnviadosPropios({ ttlMs = 15 * 60000, max = 500 } = {}) {
  const ids = new Map();
  const limpiar = (ahora) => { for (const [k, t] of ids) if (ahora - t > ttlMs || ids.size > max) ids.delete(k); else break; };
  return {
    agregar(id) { if (!id) return; limpiar(Date.now()); ids.set(String(id), Date.now()); },
    tiene(id) { limpiar(Date.now()); return Boolean(id) && ids.has(String(id)); },
  };
}

// Cuerpo con forma de webhook de Meta, con el phone_number_id de Miu, para el camino comercial de siempre.
function cuerpoParaMiu(entrega, { miuId }) {
  const to = String(entrega?.to || '').replace(/\D/g, '');
  const mensajes = (Array.isArray(entrega?.mensajes) ? entrega.mensajes : []).filter((m) => m?.message_id && typeof m.text === 'string' && m.text.trim());
  if (!to || !miuId || !mensajes.length) return null;
  const seg = (v) => { const t = new Date(v || Date.now()).getTime(); return String(Math.floor((Number.isFinite(t) ? t : Date.now()) / 1000)); };
  return { object: 'whatsapp_business_account', entry: [{ id: 'numero-jose-cami', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: String(miuId) }, contacts: [{ wa_id: to, profile: { name: '' } }],
    messages: mensajes.map((m) => ({ from: to, id: String(m.message_id), timestamp: seg(m.occurred_at), type: 'text', text: { body: m.text } })) } }] }] };
}

async function atenderEntregasDesconocidos({ pms, pmsBaseUrl, phoneNumberId, miuId, enviarTexto, inyectar, enviados = null, limite = 5, logger = console } = {}) {
  const r = { entregas: 0, presentaciones: 0, inyectadas: 0, fallidas: 0 };
  if (!pms || !pmsBaseUrl || !phoneNumberId || typeof enviarTexto !== 'function' || typeof inyectar !== 'function') return r;
  let entregas;
  try {
    const resp = await pms.postUrl(urlPms(pmsBaseUrl, RUTA_RECLAMAR), { phone_number_id: phoneNumberId, limite });
    entregas = resp?.data?.entregas ?? resp?.entregas ?? [];
  } catch (error) {
    logger.error('[numero-jose] reclamar_fallo', { code: error?.code || error?.response?.status || 'error' });
    return r;
  }
  const resultado = async (cuerpo) => {
    for (let intento = 0; intento < 2; intento += 1) {
      try { await pms.postUrl(urlPms(pmsBaseUrl, RUTA_ENTREGA), { phone_number_id: phoneNumberId, ...cuerpo }); return true; } catch (error) {
        if (intento === 1) logger.error('[numero-jose] entrega_resultado_no_reportado', { turno_id: cuerpo.turno_id, code: error?.code || error?.response?.status || 'error' });
      }
    }
    return false;
  };
  for (const e of Array.isArray(entregas) ? entregas : []) {
    const turnoId = Number(e?.turno_id);
    if (!Number.isInteger(turnoId) || turnoId <= 0 || !e?.to) continue;
    r.entregas += 1;
    const ids = [];
    let paso = 'presentacion';
    try {
      for (const texto of [e.presentacion, e.aviso].filter((t) => typeof t === 'string' && t.trim())) {
        const id = await enviarTexto(e.to, texto);
        if (!id) throw Object.assign(new Error('sin_id'), { code: 'sin_id' });
        ids.push(String(id)); enviados?.agregar(id);
        if (texto === e.presentacion) r.presentaciones += 1;
      }
      paso = 'inyectar';
      const cuerpo = cuerpoParaMiu(e, { miuId });
      if (cuerpo) { await inyectar(cuerpo); r.inyectadas += cuerpo.entry[0].changes[0].value.messages.length; }
      await resultado({ turno_id: turnoId, ok: true, ...(ids.length ? { message_ids: ids } : {}) });
      logger.info('[numero-jose] desconocido_entregado', { turno_id: turnoId, presentacion: Boolean(e.presentacion), mensajes: cuerpo ? cuerpo.entry[0].changes[0].value.messages.length : 0 });
    } catch (error) {
      r.fallidas += 1;
      logger.error('[numero-jose] desconocido_no_entregado', { turno_id: turnoId, paso, code: error?.code || error?.response?.status || 'error' });
      await resultado({ turno_id: turnoId, ok: false, motivo: paso, ...(ids.length ? { message_ids: ids } : {}) });
    }
  }
  return r;
}

module.exports = { configNumeroJose, numerosPropios, capacidades, reportarEntradas, TOKEN_ENV, ID_ENV, CAPACIDAD, RUTA_ENTRADA, ID_POR_DEFECTO,
  reportarEcos, reportarCalidad, crearCacheAtendidos, cargarAtendidos, confirmarACami, wabaJose, RUTA_ECO, RUTA_CALIDAD, RUTA_ATENDIDOS, RUTA_A_CAMI, WABA_ENV,
  crearEnviadosPropios, cuerpoParaMiu, atenderEntregasDesconocidos, RUTA_RECLAMAR, RUTA_ENTREGA };
