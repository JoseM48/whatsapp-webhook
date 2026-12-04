'use strict';

// SEGUNDO NÚMERO DE WHATSAPP: TenGo Camello (2026-10-28; PMS migración 1050).
//
// Enrutamiento por el número que RECIBE el mensaje
// (entry[].changes[].value.metadata.phone_number_id), fail-closed:
//   - igual a PHONE_NUMBER_ID, o ausente      -> Miu, camino de siempre, intacto;
//   - igual a TENGOCAMELLO_PHONE_NUMBER_ID    -> TenGo Camello (si la variable existe);
//   - igual a TENGOCAMELLO_DEMO_PHONE_NUMBER_ID -> TenGo Camello DEMO, número compartido
//     de la beta (si la variable existe; PMS migración 1060);
//   - cualquier otro                          -> log sin datos personales; no se responde.
// Si todos los cambios son de Miu, el cuerpo original se devuelve TAL CUAL
// (misma referencia): el camino de Miu no ve ninguna diferencia.
//
// Camino TenGo: solo mensajes. Cada mensaje se reenvía al PMS
// (POST /api/tengocamello/whatsapp/inbound, misma firma HMAC que el resto) y lo
// que el PMS devuelve se envía DESDE el número de TenGo. Llamadas (`calls`) y
// estados (`statuses`) de ese número se ignoran con log: nunca llegan a Cami de
// Miu ni a sus recibos de entrega.

const { capturarConRespaldo } = require('./inbound-media');
const { itemsDeCambio: itemsCelularJose } = require('./celular-jose');
const RUTA_PMS_TENGOCAMELLO = '/api/tengocamello/whatsapp/inbound';
const RUTA_PMS_TC_ESTADOS = '/api/tengocamello/whatsapp/estados';
// Número DEMO compartido (PMS migración 1060): mismo camino, otra ruta y otro emisor.
const RUTA_PMS_TC_DEMO = '/api/tengocamello/demo/inbound';
const RUTA_PMS_TC_DEMO_RECLAMAR = '/api/tengocamello/demo/outbox/reclamar';
const rutaPmsTcDemoResultado = (id) => `/api/tengocamello/demo/outbox/${encodeURIComponent(id)}/resultado`;
// Cola de mensajes de Teo que salen desde el número de TenGo (PMS migración 1052).
const RUTA_PMS_TC_RECLAMAR = '/api/tengocamello/whatsapp/outbox/reclamar';
const rutaPmsTcResultado = (id) => `/api/tengocamello/whatsapp/outbox/${encodeURIComponent(id)}/resultado`;

function idDe(change) {
  const v = change?.value?.metadata?.phone_number_id;
  return v == null || v === '' ? null : String(v);
}

// Número demo EFECTIVO: vacío si falta o si coincide con Miu o con el 7355 (error
// de configuración). La misma regla gobierna el ruteo, el envío y el sondeo de la
// cola del demo (fail-closed): esos caminos nunca cambian.
function demoIdEfectivo({ miuId, tengoId, demoId } = {}) {
  const demo = String(demoId || '').trim();
  if (!demo) return { id: '', motivo: 'sin_variable' };
  if (demo === String(miuId || '').trim()) return { id: '', motivo: 'igual_a_miu' };
  if (demo === String(tengoId || '').trim()) return { id: '', motivo: 'igual_a_tengocamello' };
  return { id: demo, motivo: null };
}

// `equiposIds` (Equipos, PMS migración 1088): lista que viene del PMS. Miu, 7355 y
// 7354 se evalúan antes: un dato mal cargado nunca les quita un mensaje.
// `propiedadIds` (Cami multipropiedad, P5): números de otra propiedad (A22) que
// atiende la misma Cami. Sus cambios SIGUEN en el cuerpo de Miu (mismo camino) y
// se cuentan en `propiedadChanges`; quien extrae los mensajes les marca el número
// (meta-inbound.js, extractMetaMessages con `propiedadIds`). Lista vacía = como hoy.
// `joseId` (portería desde el número de José, 2026-11-26): el 4425 de José por Coexistence. De ese número solo
// interesan (a) los avisos de entrega de lo que el sistema le mandó a portería, que siguen por el camino de Miu
// (se registran por el id del mensaje, igual que los de Miu), y (b) QUIÉN le escribió y cuándo, para la ventana de
// 24 h de portería con ese número (`joseEntradas`, sin texto). Sus mensajes NUNCA llegan a Cami: son los chats
// personales de José. Todo lo demás de ese número (historial) se descarta.
// CASO-0622 (2026-12-02): además, `joseContenido` lleva en memoria los mensajes entrantes y los ecos (lo que José envía
// desde su teléfono) para que celular-jose.js pregunte al PMS si se guardan. Nunca se loguean.
// CASO-0622 fase 2 (Cami y los desconocidos del 4425; PMS migración 3200). Todo es nuevo y no cambia nada con las listas vacías:
//   - `joseEcos`: cada eco de José (smb_message_echoes: lo que él escribe desde su teléfono) como {to, occurred_at, message_id},
//     sin texto. Va al PMS por su propia ruta (numero-jose/eco) y NO por la cola de contenido, que descarta si se llena.
//   - `joseCalidad`: avisos de Meta de calidad o restricciones de la WABA de José (phone_number_quality_update / account_update
//     con entry.id === joseWabaId). Se apartan del cuerpo de Miu y van al PMS (apagado automático 1).
//   - `joseACami`: mensajes de un remitente que está en `atendidosJose` (lista del PMS: números que hoy atiende Cami en el 4425).
//     Solo se APARTAN como candidatos; index.js los confirma uno a uno con el PMS antes de pasarlos al camino de Miu.
const CAMPOS_CALIDAD = new Set(['phone_number_quality_update', 'account_update']);
function separarPorNumero(body, { miuId, tengoId, demoId, equiposIds = null, propiedadIds = null, joseId = null, joseWabaId = null, atendidosJose = null } = {}) {
  const miu = String(miuId || '').trim();
  const tengo = String(tengoId || '').trim();
  const demo = demoIdEfectivo({ miuId, tengoId, demoId }).id;
  const tengoChanges = [];
  const demoChanges = [];
  const equiposChanges = [];
  let desconocidos = 0;
  let propiedadChanges = 0;
  const jose = String(joseId || '').trim();
  const joseEntradas = [];
  const joseContenido = [];
  let joseEstados = 0;
  let joseDescartados = 0;
  const joseEcos = [];
  const joseCalidad = [];
  const joseACami = [];
  const waba = String(joseWabaId || '').trim();
  // phone_number_id que no es de Miu ni de TenGo (no es dato personal): se
  // loguea para detectar si Miu se descarta por un id que no coincide.
  const idsDesconocidos = [];
  let filtrado = false;
  const entries = [];
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    const changes = [];
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (waba && String(entry?.id || '') === waba && CAMPOS_CALIDAD.has(String(change?.field || ''))) {
        filtrado = true;
        const v = change?.value || {};
        joseCalidad.push({ evento: String(v.event || v.ban_info?.waba_ban_state || v.restriction_info?.[0]?.restriction_type || change.field).slice(0, 60),
          valor: v.current_limit != null ? String(v.current_limit).slice(0, 60) : (v.quality_rating ? String(v.quality_rating).slice(0, 60) : null),
          campo: String(change.field) });
        continue;
      }
      const id = idDe(change);
      if (id == null || id === miu) { changes.push(change); continue; }
      if (jose && id === jose && id !== tengo && id !== demo) {
        filtrado = true;
        const value = change?.value || {};
        const esMensajes = change?.field == null || change.field === 'messages';
        if (esMensajes && Array.isArray(value.statuses) && value.statuses.length) {
          changes.push({ field: 'messages', value: { messaging_product: value.messaging_product || 'whatsapp', metadata: value.metadata, statuses: value.statuses } });
          joseEstados += value.statuses.length;
        }
        if (esMensajes && Array.isArray(value.messages)) {
          for (const m of value.messages) {
            const from = String(m?.from || '').replace(/\D/g, '');
            const seg = Number(m?.timestamp);
            const occurred_at = Number.isFinite(seg) ? new Date(seg * 1000).toISOString() : null;
            if (from) joseEntradas.push({ from, occurred_at });
            if (from && m?.id && atendidosJose?.size && atendidosJose.has(from)) {
              joseACami.push({ from, message_id: String(m.id), occurred_at,
                change: { field: 'messages', value: { messaging_product: value.messaging_product || 'whatsapp',
                  metadata: { ...(value.metadata || {}), phone_number_id: miu }, contacts: (value.contacts || []).filter((c) => String(c?.wa_id || '').replace(/\D/g, '') === from),
                  messages: [m] } } });
            }
          }
        }
        if (change?.field === 'smb_message_echoes' && Array.isArray(value.message_echoes)) {
          for (const m of value.message_echoes) {
            const to = String(m?.to || '').replace(/\D/g, '');
            const seg = Number(m?.timestamp);
            if (to) joseEcos.push({ to, occurred_at: Number.isFinite(seg) ? new Date(seg * 1000).toISOString() : null, message_id: m?.id ? String(m.id) : null });
          }
        }
        for (const it of itemsCelularJose(change)) joseContenido.push(it);
        if (!esMensajes) joseDescartados += 1;
        continue;
      }
      // Propiedad (A22): mismo camino que Miu. Va después de Miu y antes de las
      // demás listas no por prioridad sino porque no se filtra: solo se marca.
      if (propiedadIds?.has(id) && id !== tengo && id !== demo && !equiposIds?.has(id)) {
        changes.push(change); propiedadChanges += 1; continue;
      }
      filtrado = true;
      if (tengo && id === tengo) tengoChanges.push(change);
      else if (demo && id === demo) demoChanges.push(change);
      else if (equiposIds?.has(id)) equiposChanges.push(change);
      else { desconocidos += 1; if (!idsDesconocidos.includes(id)) idsDesconocidos.push(id.slice(0, 40)); }
    }
    if (changes.length) entries.push(changes.length === (entry.changes || []).length ? entry : { ...entry, changes });
  }
  const deJose = { joseEntradas, joseEstados, joseDescartados, joseContenido, joseEcos, joseCalidad, joseACami };
  if (!filtrado) return { miuBody: body, tengoChanges, demoChanges, equiposChanges, desconocidos, idsDesconocidos, propiedadChanges, ...deJose };
  return { miuBody: entries.length ? { ...body, entry: entries } : null, tengoChanges, demoChanges, equiposChanges, desconocidos, idsDesconocidos, propiedadChanges, ...deJose };
}

function whatsappMessagesUrl(phoneNumberId) {
  return `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`;
}

// ORIGEN DEL ANUNCIO (Click-to-WhatsApp) en 7355 y 7354 (José Manuel, 2026-10-29;
// PMS migración 1074). Meta adjunta `referral` al primer mensaje que llega desde
// un anuncio. Se reenvía al PMS solo con los campos conocidos y acotados (el PMS
// vuelve a validar). Sin referral, o si no es un objeto con algún campo útil,
// el cuerpo al PMS queda exactamente igual que antes (sin la clave).
const CAMPOS_REFERRAL = { source_id: 64, source_type: 40, source_url: 500, headline: 300, body: 1000, ctwa_clid: 512, media_type: 20 };
function referralParaPms(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
  const out = {};
  for (const [campo, max] of Object.entries(CAMPOS_REFERRAL)) {
    const v = ref[campo];
    if ((typeof v === 'string' && v.trim()) || (typeof v === 'number' && Number.isFinite(v))) out[campo] = String(v).trim().slice(0, max);
  }
  return Object.keys(out).length ? out : null;
}

function mascara(telefono) {
  const d = String(telefono || '').replace(/\D/g, '');
  return d ? `***${d.slice(-4)}` : null;
}

/**
 * Atiende los cambios del número de TenGo Camello.
 * deps: { pms: { postUrl(url, body) }, pmsBaseUrl, enviarTexto(to, body), extractMetaMessages, logger,
 *         transcribirAudio?, descargarAdjunto?, rutaEstados? }
 * rutaEstados (2026-11-01): a dónde mandar los avisos de entrega de Meta. Sin ella
 * (hoy, el 7354) se ignoran como antes. Si falla, solo queda el log.
 * descargarAdjunto (2026-11-01): foto, PDF o Excel al 7355. Se descarga aquí porque
 * la URL de Meta dura minutos y viaja al PMS en el mismo mensaje. Sin esta
 * dependencia (hoy, el 7354) el archivo sigue sin guardarse. Los stickers no cuentan.
 * transcribirAudio (2026-10-30): las notas de voz al 7355 llegaban al PMS con
 * texto vacío. Si viene (en index.js, el mismo transcriptor de Miu), un audio
 * sin texto se transcribe antes de reenviarlo; si falla, sigue con texto vacío
 * (el log nunca lleva el texto). message_type va como siempre.
 */
async function atenderTengoCamello(changes, { pms, pmsBaseUrl, enviarTexto, extractMetaMessages, logger = console,
  transcribirAudio = null, descargarAdjunto = null, rutaEstados = null, ruta = RUTA_PMS_TENGOCAMELLO, etiqueta = '[tengocamello]' }) {
  const resultado = { mensajes: 0, enviados: 0, ignorados: 0 };
  for (const change of changes) {
    const field = String(change?.field || '');
    if (field === 'calls' || (change?.value?.calls || []).length) {
      resultado.ignorados += 1;
      logger.warn(`${etiqueta} llamada_ignorada`, { field });
    }
    if ((change?.value?.statuses || []).length) {
      resultado.ignorados += 1;
      logger.info(`${etiqueta} statuses_ignorados`, { count: change.value.statuses.length });
    }
    if (rutaEstados && pmsBaseUrl && (change?.value?.statuses || []).length) {
      try {
        await pms.postUrl(`${String(pmsBaseUrl).replace(/\/$/, '')}${rutaEstados}`, { statuses: change.value.statuses.map((s) => ({
          id: s?.id, status: s?.status, timestamp: s?.timestamp, recipient_id: s?.recipient_id,
          ...(s?.errors ? { errors: s.errors.map((e) => ({ code: e?.code, title: e?.title })) } : {}) })) });
      } catch (error) {
        logger.error(`${etiqueta} estados_fallo`, { http_status: error?.response?.status || null, code: error?.code || null });
      }
    }
    const mensajes = extractMetaMessages({ entry: [{ changes: [change] }] });
    for (const m of mensajes) {
      resultado.mensajes += 1;
      if (!pmsBaseUrl) { logger.error(`${etiqueta} pms_no_configurado`); continue; }
      let texto = m.text || '';
      if (!texto && transcribirAudio && m.messageType === 'audio' && m.audio?.id) {
        try {
          texto = String(await transcribirAudio(m.audio.id) || '');
          logger.info(`${etiqueta} audio_transcrito`, { phone: mascara(m.from), chars: texto.length });
        } catch (error) {
          texto = '';
          logger.error(`${etiqueta} audio_transcripcion_fallo`, { phone: mascara(m.from), code: error?.code || error?.message || null });
        }
      }
      try {
        const referral = referralParaPms(m.referral);
        const adjunto = descargarAdjunto && m.media && m.media.tipo !== 'sticker' ? await descargarAdjunto(m.media) : null;
        if (adjunto) logger.info(`${etiqueta} archivo`, { phone: mascara(m.from), tipo: adjunto.tipo, estado: adjunto.estado, bytes: adjunto.size_bytes ?? null });
        const payload = { from: m.from, text: texto, message_id: m.messageId, occurred_at: m.timestamp,
          contact_name: m.name || null, message_type: m.messageType || null,
          ...(referral ? { referral } : {}), ...(adjunto ? { adjunto } : {}) };
        const url = `${String(pmsBaseUrl).replace(/\/$/, '')}${ruta}`;
        // Si el PMS rechaza el archivo, se reintenta sin el contenido: el mensaje no se pierde.
        const data = await capturarConRespaldo((cuerpo) => pms.postUrl(url, cuerpo, cuerpo.adjunto?.contenido_base64 ? { timeoutMs: 30000 } : undefined), payload, logger);
        const salida = data?.responder === true && Array.isArray(data.mensajes) ? data.mensajes : [];
        for (const texto of salida) {
          if (!String(texto || '').trim()) continue;
          await enviarTexto(m.from, String(texto));
          resultado.enviados += 1;
        }
        logger.info(`${etiqueta} mensaje`, { phone: mascara(m.from), action: data?.action || null, enviados: salida.length });
      } catch (error) {
        logger.error(`${etiqueta} mensaje_fallo`, { phone: mascara(m.from), code: error?.code || null,
          http_status: error?.response?.status || null });
      }
    }
  }
  return resultado;
}

// Clasifica un fallo de envío (revisión 2026-10-28): solo un error EXPLÍCITO de
// Meta (respuesta HTTP 4xx/5xx) es 'error' y se puede reintentar; un timeout,
// un corte de red o cualquier fallo sin respuesta es 'incierto' (Meta pudo
// haberlo entregado) y NUNCA se reintenta.
function clasificarFalloEnvio(e) {
  const status = Number(e?.response?.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return { resultado: 'error', error: String(e?.response?.data?.error?.code || `http_${status}`).slice(0, 80) };
  }
  return { resultado: 'incierto', error: String(e?.code || 'sin_respuesta').slice(0, 80) };
}

/**
 * Reclama los mensajes que Teo dejó en la cola de TenGo y los envía DESDE el
 * número de TenGo (enviarTexto ya va atado a TENGOCAMELLO_PHONE_NUMBER_ID).
 * Nunca toca el outbox de Miu. Reporta cada resultado al PMS:
 * {resultado: 'enviado' | 'error' | 'incierto'}.
 */
async function despacharSalidasTengoCamello({ pms, pmsBaseUrl, enviarTexto, logger = console,
  rutaReclamar = RUTA_PMS_TC_RECLAMAR, rutaResultado = rutaPmsTcResultado, etiqueta = '[tengocamello]' }) {
  const base = String(pmsBaseUrl || '').replace(/\/$/, '');
  if (!base) return { enviados: 0, fallidos: 0, inciertos: 0 };
  const data = await pms.postUrl(`${base}${rutaReclamar}`, { limite: 10 });
  const salidas = Array.isArray(data?.salidas) ? data.salidas : [];
  let enviados = 0, fallidos = 0, inciertos = 0;
  for (const s of salidas) {
    let cuerpo;
    try {
      const providerReference = await enviarTexto(s.to, String(s.texto || ''), s);
      cuerpo = { resultado: 'enviado', provider_reference: providerReference || null };
    } catch (e) {
      // Un error permanente (p. ej. plantilla mal formada) no se envió: 'error', nunca 'incierto'.
      cuerpo = e?.permanente ? { resultado: 'error', error: String(e.code || 'permanente').slice(0, 80) } : clasificarFalloEnvio(e);
    }
    try {
      await pms.postUrl(`${base}${rutaResultado(s.id)}`, cuerpo);
    } catch (e) {
      // Si el reporte se pierde, el PMS la marca 'incierto' a los 5 min: no se reenvía.
      logger.error(`${etiqueta} resultado_fallo`, { id: s.id, code: e?.code || null });
    }
    if (cuerpo.resultado === 'enviado') enviados += 1; else if (cuerpo.resultado === 'error') fallidos += 1; else inciertos += 1;
    logger.info(`${etiqueta} salida_teo`, { id: s.id, phone: mascara(s.to), resultado: cuerpo.resultado });
  }
  return { enviados, fallidos, inciertos };
}

// Camino DEMO (número compartido de la beta): el mismo del 7355 con su ruta del
// PMS; enviarTexto debe ir atado a TENGOCAMELLO_DEMO_PHONE_NUMBER_ID. Llamadas y
// estados del número demo se ignoran con log.
const atenderTengoCamelloDemo = (changes, deps) => atenderTengoCamello(changes, { ...deps, ruta: RUTA_PMS_TC_DEMO, etiqueta: '[tengocamello-demo]' });
const despacharSalidasTengoCamelloDemo = (deps) => despacharSalidasTengoCamello({ ...deps, rutaReclamar: RUTA_PMS_TC_DEMO_RECLAMAR,
  rutaResultado: rutaPmsTcDemoResultado, etiqueta: '[tengocamello-demo]' });

module.exports = { atenderTengoCamelloDemo, despacharSalidasTengoCamelloDemo, demoIdEfectivo, RUTA_PMS_TC_DEMO, RUTA_PMS_TC_DEMO_RECLAMAR,
  separarPorNumero, atenderTengoCamello, despacharSalidasTengoCamello, clasificarFalloEnvio, whatsappMessagesUrl, RUTA_PMS_TENGOCAMELLO, RUTA_PMS_TC_ESTADOS,
  RUTA_PMS_TC_RECLAMAR, referralParaPms };
