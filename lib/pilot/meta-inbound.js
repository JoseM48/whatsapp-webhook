'use strict';

const { mediaDeMensaje } = require('./inbound-media');
const { motivoDescarteMensaje, motivoDescarteEstado } = require('./descartes');

// Revision de conversaciones 2026-10-05 (V5): un mensaje de tipo `order` (el
// huesped toco "enviar al negocio" en el catalogo que muestra un anuncio) no
// trae texto y llegaba como "[M0_UNSUPPORTED_INBOUND:order]"; Cami contestaba
// "No logré entender tu pedido" (lead 113). Es una intencion de cotizar: se
// convierte en una solicitud de informacion explicita, con la nota que el
// huesped haya escrito en el carrito si existe. No se inventa ningun dato de
// estadia (fechas, personas): Cami los pide como en cualquier primer contacto.
// El prefijo entre corchetes deja visible la procedencia (no lo escribio el huesped).
const TEXTO_PEDIDO_CATALOGO = '[Pedido desde el catálogo de WhatsApp] Quiero información sobre los apartamentos disponibles.';
function textoDePedido(order) {
  const nota = typeof order?.text === 'string' ? order.text.trim().slice(0, 500) : '';
  return nota ? `${TEXTO_PEDIDO_CATALOGO} ${nota}` : TEXTO_PEDIDO_CATALOGO;
}

// REVENUE R2 (2026-10-12): botones de respuesta rapida de las plantillas del
// rescate de cotizaciones (pms-lite, revenue-engine/rescate-cotizaciones.service.js:
// BOTONES_DIA3 y BOTONES_DIA7). Meta los entrega como type 'button'. Solo estos
// textos exactos llegan como texto: el PMS los reconoce y responde; los demas
// botones de plantillas de huesped siguen como antes (revision 2026-10-06).
const BOTONES_RESCATE = new Set(['Sí, avísame', 'No, gracias', 'Ya reservé en otro lugar', 'Se sale de mi presupuesto',
  'Cambiaron mis planes', 'Busco algo diferente', 'Aún lo estoy decidiendo']);

function textForMessage(message) {
  if (message?.text?.body) return message.text.body.trim();
  if (message?.type === 'order') return textoDePedido(message.order);
  // AVISO LEIDO (2026-10-21): el boton "✅ Leído" de un aviso interno trae su id
  // ("aviso_leido:<id>"); se entrega como "LEÍDO <id>" para que el PMS no
  // dependa del mensaje citado. Los demas botones siguen entregando su titulo.
  // AVISOS CON BOTONES (2026-11-10): el toque de un boton o de una fila de la
  // lista de un aviso trae "aviso:<decision>:<opcion>[:si|:no]"; se entrega como
  // "BOTON AVISO <decision> <opcion> [SI|NO]" para que el PMS resuelva ESA
  // decision exacta (sin depender del titulo ni del mensaje citado).
  const idInteractivo = String(message?.interactive?.button_reply?.id || message?.interactive?.list_reply?.id || '');
  const botonAviso = idInteractivo.match(/^aviso:(\d{1,12}):(\d{1,2})(?::(si|no))?$/);
  if (botonAviso) return `BOTON AVISO ${botonAviso[1]} ${botonAviso[2]}${botonAviso[3] ? ` ${botonAviso[3].toUpperCase()}` : ''}`;
  // CELULAR DE JOSÉ (CASO-0622 fase 1b): botones "Cami responde / Teo propone / Privado" de una tarjeta de contacto que
  // José compartió al interno: "celular_trato:<lote>:<trato>" -> "TRATO CELULAR <lote> <trato>" (el PMS aplica ESA tarjeta).
  const tratoCelular = idInteractivo.match(/^celular_trato:(\d{1,12}):(responde|propone|privado)$/);
  if (tratoCelular) return `TRATO CELULAR ${tratoCelular[1]} ${tratoCelular[2].toUpperCase()}`;
  const avisoLeido = String(message?.interactive?.button_reply?.id || '').match(/^aviso_leido:(\d{1,12})$/);
  if (avisoLeido) return `LEÍDO ${avisoLeido[1]}`;
  if (message?.interactive?.button_reply?.title) return message.interactive.button_reply.title.trim();
  if (message?.interactive?.list_reply?.title) return message.interactive.list_reply.title.trim();
  // Boton de respuesta rapida "Ver detalle" de la plantilla corta del aviso
  // interno (2026-10-06): Meta lo entrega como type 'button', no como
  // interactive. Solo ese boton: los botones de plantillas de huesped siguen
  // llegando como antes (revision independiente 2026-10-06).
  if (message?.type === 'button' && /^ver detalle$/i.test(String(message?.button?.text || '').trim())) {
    return 'Ver detalle';
  }
  // AVISOS CON BOTONES (2026-11-10): boton "Ver opciones" de la plantilla
  // propuesta para avisos fuera de la ventana; el PMS los reenvia con botones.
  if (message?.type === 'button' && /^ver opciones$/i.test(String(message?.button?.text || '').trim())) {
    return 'Ver opciones';
  }
  if (message?.type === 'button') {
    const boton = String(message?.button?.text || '').normalize('NFC').trim();
    if (BOTONES_RESCATE.has(boton)) return boton;
  }
  return null;
}

// ALISTAMIENTO V2 (José Manuel, 2026-10-21): un mensaje de WhatsApp tipo
// `location` llega al PMS con sus coordenadas, para verificar la llegada y la
// salida del proveedor de limpieza en el edificio. Forma que valida el PMS
// (pms-lite, whatsapp-inbound.service.js): {latitud, longitud, nombre?,
// direccion?} con latitud en [-90, 90], longitud en [-180, 180], nombre <= 200
// y direccion <= 300. Si las coordenadas no son validas se devuelve null (el
// PMS lo trata como ubicacion no legible por el texto marcador) en vez de
// mandar algo que su esquema rechazaria junto con el mensaje entero.
// El PMS la quita antes del camino de huesped (no guarda coordenadas de
// huespedes); aqui nunca se registran en logs.
function textoAcotado(value, max) {
  if (typeof value !== 'string') return null;
  const limpio = value.trim().slice(0, max);
  return limpio || null;
}

function ubicacionDeMensaje(message) {
  if (message?.type !== 'location' || !message?.location || typeof message.location !== 'object') return null;
  const loc = message.location;
  const coordenada = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
  if (!coordenada(loc.latitude) || !coordenada(loc.longitude)) return null;
  const latitud = Number(loc.latitude);
  const longitud = Number(loc.longitude);
  if (!Number.isFinite(latitud) || !Number.isFinite(longitud) || Math.abs(latitud) > 90 || Math.abs(longitud) > 180) return null;
  return { latitud, longitud, nombre: textoAcotado(loc.name, 200), direccion: textoAcotado(loc.address, 300) };
}

// TENGO CAMELLO EQUIPOS (2026-11-01): tarjeta de contacto compartida. Solo la lee
// el camino de Equipos; en Miu y TenGo estos campos se ignoran y el texto sigue
// siendo el marcador de siempre. Nunca va a logs.
function contactosDeMensaje(message) {
  if (message?.type !== 'contacts' || !Array.isArray(message.contacts)) return null;
  const salida = [];
  for (const c of message.contacts.slice(0, 20)) {
    const telefonos = (Array.isArray(c?.phones) ? c.phones : []).slice(0, 10)
      .map((t) => ({ telefono: textoAcotado(t?.phone, 40), wa_id: textoAcotado(t?.wa_id, 40) }))
      .filter((t) => t.telefono || t.wa_id);
    salida.push({ nombre: textoAcotado(c?.name?.formatted_name, 200) || textoAcotado(c?.name?.first_name, 200), telefonos });
  }
  return salida.length ? salida : null;
}

// Canal interno (José Manuel, 2026-11-06): la tarjeta de contacto que manda el
// interno se vuelve texto para que llegue a Teo como instrucción. Solo se usa
// para el número interno; los huéspedes siguen con el marcador de siempre.
function textoDeContactos(contactos) {
  const lineas = (Array.isArray(contactos) ? contactos : []).map((c) => {
    // El wa_id de Meta (número completo con indicativo) va primero: el de la agenda puede venir sin indicativo (CASO-0622 1b).
    const tels = (c?.telefonos || []).map((t) => (t.wa_id ? `+${t.wa_id}` : null) || t.telefono).filter(Boolean);
    return `${c?.nombre || 'Sin nombre'}: ${tels.length ? tels.join(', ') : 'sin teléfono'}`;
  });
  return lineas.length ? `[Tarjeta de contacto] ${lineas.join(' | ')}` : null;
}

// UBICACION Y CONTACTO DE UN HUESPED COMO TEXTO PARA CAMI (José Manuel, 2026-12-02).
// Antes llegaban como "[M0_UNSUPPORTED_INBOUND:location]" / ":contacts" y Cami no
// los entendia. Solo cambia el texto que ve el modelo en ESE turno: lo que se
// captura en el PMS sigue siendo el marcador (el PMS no guarda coordenadas de
// huespedes, ver ubicacionDeMensaje). Coordenadas a 4 decimales (~11 m); del
// telefono de un contacto solo quedan los ultimos 4 digitos. Nunca va a logs.
const MARCADOR_UBICACION = '[M0_UNSUPPORTED_INBOUND:location]';
const MARCADOR_CONTACTOS = '[M0_UNSUPPORTED_INBOUND:contacts]';

function textoDeUbicacion(ubicacion) {
  if (!ubicacion || !Number.isFinite(ubicacion.latitud) || !Number.isFinite(ubicacion.longitud)) return null;
  const partes = [`coordenadas ${ubicacion.latitud.toFixed(4)}, ${ubicacion.longitud.toFixed(4)}`];
  if (ubicacion.nombre) partes.unshift(`lugar "${ubicacion.nombre}"`);
  if (ubicacion.direccion) partes.push(`dirección "${ubicacion.direccion}"`);
  return `[El cliente compartió una ubicación de WhatsApp: ${partes.join('; ')}]`;
}

function textoDeContactosHuesped(contactos) {
  const lineas = (Array.isArray(contactos) ? contactos : []).slice(0, 5).map((c) => {
    const tels = (c?.telefonos || []).map((t) => String(t.wa_id || t.telefono || '').replace(/\D/g, ''))
      .filter((d) => d.length >= 4).map((d) => `teléfono terminado en ${d.slice(-4)}`);
    return `${c?.nombre || 'sin nombre'} (${tels.length ? tels.join(', ') : 'sin teléfono'})`;
  });
  return lineas.length ? `[El cliente compartió un contacto de WhatsApp: ${lineas.join('; ')}. Su número completo no se muestra.]` : null;
}

// Texto del turno de Cami para un mensaje de huesped: el marcador se cambia solo
// si es de ubicacion o contactos y hay datos validos; si no, el texto de siempre.
function textoParaCami(incoming, raw, { activo = true } = {}) {
  if (!activo) return raw; // palanca: el PMS (leer_ubicacion_contacto) no la pidio -> el marcador de siempre
  if (raw === MARCADOR_UBICACION) return textoDeUbicacion(incoming?.ubicacion) || raw;
  if (raw === MARCADOR_CONTACTOS) return textoDeContactosHuesped(incoming?.contactos) || raw;
  return raw;
}

// Lo que el canal interno no sabe leer se le avisa a quien lo mandó.
function avisoNoLeido(tipo) {
  const t = String(tipo || 'desconocido');
  return `No pude leer ese mensaje (tipo ${t}). Mándalo como texto, foto o PDF, por favor.`;
}

function safeMessageType(message) {
  const value = String(message?.type || 'unsupported').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);
  return value || 'unsupported';
}

// Objetivo persistente "atribucion click-to-WhatsApp" (2026-09-10/11),
// pedido por Marketing: Meta adjunta este objeto SOLO en el primer mensaje
// de una conversacion iniciada desde un anuncio "click to WhatsApp" -- se
// pasa tal cual (forma libre, ver migracion 072 en pms-lite), nunca se
// reinterpreta aqui. null cuando esta ausente, mismo patron ya usado para
// audio/flow.
function safeReferral(message) {
  const referral = message?.referral;
  return referral && typeof referral === 'object' ? referral : null;
}

// Objetivo persistente "atribucion landing -> WhatsApp" (2026-09-10/11),
// pedido por Marketing: el landing (landing-la-frontera/index.html) ahora
// embebe un codigo [ref:utm_source:utm_medium:utm_campaign] al final del
// texto precargado del enlace wa.me (unico parametro que wa.me realmente
// respeta). Se extrae y se QUITA del texto aqui, antes de que llegue a la
// interpretacion de Cami -- el huesped nunca debe ver ni que Cami mencione
// un codigo de correlacion interno. Formato siempre parseable (3 segmentos
// exactos, "sin_dato" cuando el landing no tenia ese UTM) -- si no calza
// exactamente, se ignora sin tocar el texto (mejor no atribuir que romper
// un mensaje real por un codigo mal formado).
const LANDING_REF_PATTERN = /\s*\[ref:([^:\]]+):([^:\]]+):([^:\]]+)\]\s*$/;

function extractLandingRef(text) {
  if (!text) return { text, landingRef: null };
  const match = LANDING_REF_PATTERN.exec(text);
  if (!match) return { text, landingRef: null };
  return {
    text: text.slice(0, match.index).trim() || null,
    landingRef: { utm_source: match[1], utm_medium: match[2], utm_campaign: match[3] }
  };
}

// `propiedadIds` (Cami multipropiedad, P5): si el cambio llegó a un número de
// propiedad (A22), cada mensaje lleva `phoneNumberId`. Los de Miu NO llevan la
// clave (ni siquiera null): su objeto queda idéntico al de siempre.
function extractMetaMessages(payload, { propiedadIds = null } = {}) {
  const result = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};
      const idRecibe = value?.metadata?.phone_number_id == null ? '' : String(value.metadata.phone_number_id);
      const numeroPropiedad = idRecibe && propiedadIds?.has(idRecibe) ? idRecibe : null;
      const names = new Map((value.contacts || []).map((contact) => [String(contact?.wa_id || ''), contact?.profile?.name]));
      for (const message of value.messages || []) {
        // Lo que se salta aquí lo cuenta y lo avisa descartes.js con esta misma regla (CASO-0819).
        if (motivoDescarteMensaje(message)) continue;
        const from = String(message.from);
        const seconds = Number(message.timestamp);
        const { text: cleanText, landingRef } = extractLandingRef(textForMessage(message));
        result.push({
          from,
          text: cleanText,
          messageId: message?.id ? String(message.id) : null,
          timestamp: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString(),
          name: names.get(from) || undefined,
          messageType: safeMessageType(message),
          audio: message?.type === 'audio' && message?.audio?.id ? {
            id: String(message.audio.id),
            mimeType: message.audio.mime_type ? String(message.audio.mime_type) : null
          } : null,
          // Fase 3 (2026-09-28): imagen, documento, video o sticker. Se
          // descarga en index.js antes de capturar (ver inbound-media.js).
          media: mediaDeMensaje(message),
          flow: message?.type === 'interactive' && message?.interactive?.type === 'nfm_reply' ? {
            name: message.interactive.nfm_reply?.name ? String(message.interactive.nfm_reply.name) : null,
            responseJson: message.interactive.nfm_reply?.response_json || null
          } : null,
          referral: safeReferral(message),
          landingRef,
          // Fase 3 de avisos (2026-10-06): id del mensaje CITADO al responder
          // (deslizar -> Responder). Permite que "1" resuelva exactamente el
          // aviso citado. null si no se cito nada.
          replyTo: message?.context?.id ? String(message.context.id).slice(0, 300) : null,
          // MANDE, agenda del técnico (2026-11-19): mensaje reenviado (p. ej. una asignación de otra empresa).
          reenviado: message?.context?.forwarded === true || message?.context?.frequently_forwarded === true,
          // Alistamiento v2 (2026-10-21): coordenadas de un mensaje `location`.
          // `text` sigue en null: el PMS recibe el marcador
          // "[M0_UNSUPPORTED_INBOUND:location]" como mensaje (m0CommercialText).
          ubicacion: ubicacionDeMensaje(message),
          // Equipos (2026-11-01): id del botón tocado y contacto compartido.
          botonId: message?.interactive?.button_reply?.id ? String(message.interactive.button_reply.id).slice(0, 200) : null,
          // Números de marca (Pipa y Mima, 2026-11-12): fila elegida de una lista interactiva. Campo aparte para
          // no cambiar botonId (Miu y Equipos lo leen tal como está).
          listaId: message?.interactive?.list_reply?.id ? String(message.interactive.list_reply.id).slice(0, 200) : null,
          contactos: contactosDeMensaje(message),
          ...(numeroPropiedad ? { phoneNumberId: numeroPropiedad } : {})
        });
      }
    }
  }
  return result;
}

function extractMetaStatuses(payload) {
  const result = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      for (const status of change?.value?.statuses || []) {
        // Lo que se salta aquí lo cuenta descartes.js con esta misma regla (CASO-0819).
        if (motivoDescarteEstado(status)) continue;
        const providerReference = String(status.id);
        const recipientId = String(status.recipient_id);
        const providerStatus = String(status?.status || '').toLowerCase();
        const seconds = Number(status?.timestamp);
        const rawCode = status?.errors?.[0]?.code;
        const errorCode = rawCode == null ? null : String(rawCode).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80) || null;
        result.push({
          providerReference,
          recipientId,
          status: providerStatus,
          timestamp: new Date(seconds * 1000).toISOString(),
          errorCode
        });
      }
    }
  }
  return result;
}

function m0CommercialText(message) {
  return message.text || `[M0_UNSUPPORTED_INBOUND:${message.messageType}]`;
}

module.exports = {
  extractMetaMessages, extractMetaStatuses, m0CommercialText, textForMessage, textoDeContactos, textoDeUbicacion, textoDeContactosHuesped, textoParaCami, avisoNoLeido, safeMessageType, ubicacionDeMensaje, TEXTO_PEDIDO_CATALOGO, BOTONES_RESCATE
};

