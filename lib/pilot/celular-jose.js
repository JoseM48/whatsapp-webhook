'use strict';

// CONTENIDO DEL WHATSAPP PERSONAL DE JOSÉ (4425) EN LA NUBE (CASO-0622, fase 1; PMS migración 2410).
// Decisión: DECISIONES_LOG 2026-12-02 "WhatsApp de José (4425): se guarda el contenido en la nube con retención por tipo…".
//
// Lo que llega al 4425 (y el eco de lo que José envía desde su teléfono) se manda al PMS SOLO si el PMS dice que ese
// contacto no es privado (y la política celular_jose_contenido_v1 está encendida). La pregunta va ANTES de bajar nada:
// de un contacto privado nunca se baja, transcribe ni analiza nada.
//   - texto            -> el texto;
//   - audio            -> se baja de Meta con el token de José y se transcribe (el mismo transcriptor de las notas de voz
//                         del equipo); el audio no se guarda;
//   - foto / documento -> se bajan (tope 10 MB) y viajan en base64 al PMS, que los guarda cifrados y los resume;
//   - video            -> se baja a memoria, se transcribe su audio y se DESCARTA aquí mismo: los bytes nunca salen del
//                         proceso (José ve el video en su WhatsApp);
//   - ubicación / contacto compartido -> un texto corto; reacciones, stickers, ediciones y sistema -> nada.
// Nunca lanza y nunca frena a Miu (index.js lo llama sin esperar). Los logs solo llevan conteos y códigos: nunca texto,
// nombres, teléfonos ni ids de medios.

const RUTA_CONSULTA = '/api/supervised-pilot/closed-pilot/numero-jose/contenido/consulta';
const RUTA_CONTENIDO = '/api/supervised-pilot/closed-pilot/numero-jose/contenido';
const VIDEO_MAX_BYTES = 25 * 1024 * 1024; // tope de la transcripción

// GRUPOS (fase 1b): en el laboratorio (20-30 nov) no llegó ningún mensaje de grupo; si Meta los manda, traen el id del
// grupo en el mensaje. Se marcan para que sus videos no se bajen ni se evalúen.
const esDeGrupo = (m, value) => Boolean(m?.group_id || m?.context?.group_id || m?.group?.id || value?.group_id);

/** De los cambios del 4425: mensajes entrantes y ecos, con el contacto (el otro lado) y su nombre de perfil. Puro. */
function itemsDeCambio(change) {
  const value = change?.value || {};
  const field = change?.field == null ? 'messages' : String(change.field);
  const nombres = new Map((Array.isArray(value.contacts) ? value.contacts : [])
    .map((c) => [String(c?.wa_id || '').replace(/\D/g, ''), c?.profile?.name ? String(c.profile.name) : null]));
  const out = [];
  if (field === 'messages' && Array.isArray(value.messages)) {
    for (const m of value.messages) {
      const contacto = String(m?.from || '').replace(/\D/g, '');
      if (contacto) out.push({ direccion: 'entrante', contacto, nombre: nombres.get(contacto) || null, message: m, grupo: esDeGrupo(m, value) });
    }
  }
  if (field === 'smb_message_echoes' && Array.isArray(value.message_echoes)) {
    for (const m of value.message_echoes) {
      const contacto = String(m?.to || '').replace(/\D/g, '');
      if (contacto) out.push({ direccion: 'saliente', contacto, nombre: null, message: m, grupo: esDeGrupo(m, value) });
    }
  }
  return out;
}

const segAIso = (ts) => { const s = Number(ts); return Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null; };

function textoUbicacion(l) {
  const partes = [l?.name, l?.address].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 200));
  return `Ubicación compartida${partes.length ? `: ${partes.join(', ')}` : ''}`;
}
function textoContactos(cs) {
  const nombres = (Array.isArray(cs) ? cs : []).map((c) => c?.name?.formatted_name).filter((x) => typeof x === 'string' && x.trim()).slice(0, 5);
  return `Contacto compartido${nombres.length ? `: ${nombres.join(', ').slice(0, 300)}` : ''}`;
}

/**
 * VIDEO (fase 1b; DECISIONES_LOG 2026-12-02 "4425: los videos se ven…"). Se baja UNA vez a memoria y se descarta:
 *   - de grupo: no se baja ni se evalúa (solo queda que llegó, con su texto si trae);
 *   - del equipo (el PMS lo dice en la consulta): un solo cuadro, sin audio ni análisis (el PMS lo archiva hasta el check-out);
 *   - los demás: audio transcrito + n cuadros para que el PMS los analice con visión.
 * Los bytes del video nunca viajan: solo JPEG de cuadros.
 */
async function cuerpoVideo(item, base, { bajarVideo, transcribirBuffer, cuadros, logger, contacto = {}, video = {} }) {
  const media = item.message?.video || {};
  const comun = { ...base, tipo: 'video', ...(media.caption ? { caption: String(media.caption).slice(0, 3000) } : {}),
    ...(media.mime_type ? { mime_type: String(media.mime_type).slice(0, 200) } : {}) };
  if (base.grupo) return { ...comun, sin_archivo_motivo: 'grupo_no_se_evalua' };
  if (!media.id || !bajarVideo) return { ...comun, sin_archivo_motivo: media.id ? 'descarga_apagada' : 'sin_media' };
  let b = await bajarVideo({ tipo: 'video', id: String(media.id), mimeType: media.mime_type || null }, { maxBytes: VIDEO_MAX_BYTES });
  if (!b?.buffer) return { ...comun, sin_archivo_motivo: String(b?.error || 'no_descargado').slice(0, 60) };
  try {
    const equipo = contacto.equipo === true;
    let texto = null, motivo = null, fotos = [];
    if (!equipo && transcribirBuffer) {
      try { texto = String(await transcribirBuffer(b.buffer, b.mimeType) || '') || null; }
      catch (error) { motivo = 'transcripcion_fallo'; logger.warn('[celular-jose] transcripcion_fallo', { tipo: 'video', code: String(error?.code || error?.message || 'error').slice(0, 60) }); }
    }
    if (cuadros && video.cuadros === true) {
      const r = await cuadros(b.buffer, { mime: b.mimeType || 'video/mp4', n: equipo ? 1 : Math.min(5, Math.max(3, Number(video.n_cuadros) || 4)), logger });
      fotos = (r?.cuadros || []).slice(0, 5);
    }
    return { ...comun, ...(texto ? { texto } : {}), ...(equipo ? { video_equipo: true } : {}), ...(fotos.length ? { cuadros: fotos } : {}),
      ...(motivo || (!fotos.length && video.cuadros === true) ? { sin_archivo_motivo: motivo || 'sin_cuadros' } : {}) };
  } finally {
    b = null; // el Buffer del video queda libre aquí mismo
  }
}

/**
 * Arma el cuerpo para el PMS (baja lo que haga falta). null = este tipo no se guarda.
 * deps: { descargar(media) -> adjunto (InboundMediaDownloader con el token de José), transcribir(mediaId, {maxBytes}) -> texto,
 *         bajarVideo(media,{maxBytes}) -> {buffer,mimeType}, transcribirBuffer(buffer,mime), cuadros(buffer,{mime,n}) }
 */
async function cuerpoDe(item, { descargar, transcribir, bajarVideo = null, transcribirBuffer = null, cuadros = null, logger, contacto = {}, video = {} }) {
  const m = item.message || {};
  const tipoMeta = String(m.type || '').toLowerCase();
  const base = { contacto: item.contacto, direccion: item.direccion, message_id: String(m.id || ''), occurred_at: segAIso(m.timestamp),
    ...(item.nombre ? { nombre: String(item.nombre).slice(0, 100) } : {}) };
  if (!base.message_id) return null;
  // `grupo` solo viaja a un PMS de la fase 1b (la consulta trae `video`): el esquema de la fase 1 es estricto y lo rechazaría.
  if (item.grupo && video && Object.keys(video).length) base.grupo = true;
  if (tipoMeta === 'text') return m.text?.body ? { ...base, tipo: 'texto', texto: String(m.text.body) } : null;
  if (tipoMeta === 'location') return { ...base, tipo: 'ubicacion', texto: textoUbicacion(m.location) };
  if (tipoMeta === 'contacts') return { ...base, tipo: 'contacto', texto: textoContactos(m.contacts) };
  if (tipoMeta === 'video' && (bajarVideo || base.grupo)) return cuerpoVideo(item, base, { bajarVideo, transcribirBuffer, cuadros, logger, contacto, video });
  if (tipoMeta === 'audio' || tipoMeta === 'video') {
    const media = m[tipoMeta] || {};
    const caption = media.caption ? String(media.caption).slice(0, 3000) : null;
    let texto = null, motivo = null;
    if (media.id && transcribir) {
      try { texto = String(await transcribir(String(media.id), { maxBytes: tipoMeta === 'video' ? VIDEO_MAX_BYTES : null }) || '') || null; }
      catch (error) { motivo = 'transcripcion_fallo'; logger.warn('[celular-jose] transcripcion_fallo', { tipo: tipoMeta, code: String(error?.code || error?.message || 'error').slice(0, 60) }); }
    } else motivo = media.id ? 'transcripcion_apagada' : 'sin_media';
    return { ...base, tipo: tipoMeta, ...(texto ? { texto } : {}), ...(caption ? { caption } : {}),
      ...(media.mime_type ? { mime_type: String(media.mime_type).slice(0, 200) } : {}), ...(motivo ? { sin_archivo_motivo: motivo } : {}) };
  }
  if (tipoMeta === 'image' || tipoMeta === 'document') {
    const media = m[tipoMeta] || {};
    const tipo = tipoMeta === 'image' ? 'imagen' : 'documento';
    const cuerpo = { ...base, tipo, ...(media.caption ? { caption: String(media.caption).slice(0, 3000) } : {}),
      ...(media.filename ? { filename: String(media.filename).slice(0, 255) } : {}), ...(media.mime_type ? { mime_type: String(media.mime_type).slice(0, 200) } : {}) };
    if (!media.id || !descargar) return { ...cuerpo, sin_archivo_motivo: media.id ? 'descarga_apagada' : 'sin_media' };
    const a = await descargar({ tipo: tipoMeta, id: String(media.id), mimeType: media.mime_type || null, filename: media.filename || null, caption: null });
    if (a?.estado === 'guardado' && a.contenido_base64) return { ...cuerpo, mime_type: a.mime_type || cuerpo.mime_type, archivo: { contenido_base64: a.contenido_base64, sha256: a.sha256 } };
    return { ...cuerpo, sin_archivo_motivo: String(a?.estado || 'no_descargado').slice(0, 60) };
  }
  return null; // reacción, sticker, edición, revocado, sistema, interactivo, no soportado
}

/**
 * items: lo que devuelve separarPorNumero en `joseContenido`.
 * deps: { pms: {postUrl}, pmsBaseUrl, phoneNumberId, descargar, transcribir, bajarVideo, transcribirBuffer, cuadros, logger }
 * -> {consultados, enviados, omitidos, fallidos}
 */
async function atenderContenidoJose(items, { pms, pmsBaseUrl, phoneNumberId, descargar = null, transcribir = null, bajarVideo = null,
  transcribirBuffer = null, cuadros = null, logger = console } = {}) {
  const r = { consultados: 0, enviados: 0, omitidos: 0, fallidos: 0 };
  try {
    const lista = (Array.isArray(items) ? items : []).filter((i) => i?.contacto && i?.message);
    if (!lista.length || !pmsBaseUrl || !phoneNumberId) return r;
    const base = String(pmsBaseUrl).replace(/\/$/, '');
    const contactos = [...new Set(lista.map((i) => i.contacto))];
    r.consultados = contactos.length;
    const resp = await pms.postUrl(`${base}${RUTA_CONSULTA}`, { phone_number_id: String(phoneNumberId), contactos }, { timeoutMs: 5000 });
    const decision = Array.isArray(resp?.contactos) ? resp.contactos : [];
    // Fail-closed: un PMS viejo (sin la ruta) o una respuesta rara = no se guarda nada.
    const guardar = new Set(contactos.filter((_, k) => decision[k]?.guardar === true));
    const porContacto = new Map(contactos.map((c, k) => [c, decision[k] || {}]));
    // Video (fase 1b): el PMS dice si saca cuadros; un PMS de la fase 1 no lo dice y el video sigue solo con su audio.
    const video = resp?.video && typeof resp.video === 'object' ? resp.video : {};
    for (const item of lista) {
      if (!guardar.has(item.contacto)) { r.omitidos += 1; continue; }
      try {
        const cuerpo = await cuerpoDe(item, { descargar, transcribir, logger, contacto: porContacto.get(item.contacto),
          video, ...(video.cuadros === true ? { bajarVideo, transcribirBuffer, cuadros } : {}) });
        if (!cuerpo) { r.omitidos += 1; continue; }
        const payload = { phone_number_id: String(phoneNumberId), ...cuerpo };
        try {
          await pms.postUrl(`${base}${RUTA_CONTENIDO}`, payload, { timeoutMs: payload.archivo || payload.cuadros ? 30000 : 10000 });
        } catch (error) {
          if (!payload.archivo && !payload.cuadros) throw error;
          // Con el archivo (o los cuadros) rechazado, el mensaje igual queda (sin bytes).
          const { archivo: _omitido, cuadros: _c, ...sin } = payload;
          await pms.postUrl(`${base}${RUTA_CONTENIDO}`, { ...sin, sin_archivo_motivo: `captura_rechazada_${String(error?.response?.status || error?.code || 'error').slice(0, 30)}` }, { timeoutMs: 10000 });
        }
        r.enviados += 1;
      } catch (error) {
        r.fallidos += 1;
        logger.warn('[celular-jose] pieza_no_enviada', { code: String(error?.code || error?.response?.status || 'error').slice(0, 40) });
      }
    }
  } catch (error) {
    logger.warn('[celular-jose] consulta_fallo', { code: String(error?.code || error?.response?.status || 'error').slice(0, 40) });
  }
  if (r.consultados) logger.info('[celular-jose] lote', r);
  return r;
}

// COLA EN EL PROCESO (revisión independiente, P2): un lote a la vez y como mucho COLA_MAX piezas esperando. Un video
// (25 MB) o una foto en base64 ocupan memoria del mismo proceso que atiende a Miu y a portería: así nunca hay dos a la
// vez y una avalancha se descarta (solo el conteo queda en el log) en lugar de agotar la memoria.
const COLA_MAX = 20;
function crearCola({ max = COLA_MAX, atender = atenderContenidoJose } = {}) {
  let cadena = Promise.resolve();
  let pendientes = 0;
  return function encolar(items, deps = {}) {
    const lista = Array.isArray(items) ? items : [];
    const libres = Math.max(0, max - pendientes);
    const toma = lista.slice(0, libres);
    const descartadas = lista.length - toma.length;
    if (descartadas) (deps.logger || console).warn('[celular-jose] cola_llena', { descartadas });
    if (!toma.length) return Promise.resolve({ consultados: 0, enviados: 0, omitidos: 0, fallidos: 0, descartadas });
    pendientes += toma.length;
    const p = cadena.then(() => atender(toma, deps)).catch(() => null).finally(() => { pendientes -= toma.length; });
    cadena = p;
    return p.then((r) => ({ ...(r || {}), descartadas }));
  };
}
const encolarContenidoJose = crearCola();

module.exports = { atenderContenidoJose, encolarContenidoJose, crearCola, itemsDeCambio, cuerpoDe, RUTA_CONSULTA, RUTA_CONTENIDO, VIDEO_MAX_BYTES, COLA_MAX };
