'use strict';

// QUIEN ESCRIBE SIN NÚMERO VISIBLE QUEDA ATENDIDO (CASO-0819 t2; José Manuel, 2026-12-16). Solo el número de Miu.
//
// Meta omite `from` cuando la persona usa nombre de usuario; manda `from_user_id`
// (business-scoped-user-ids, leído 2026-12-16). Antes de repartir el cuerpo:
//   1. Se le pasa el mensaje al PMS, que lo guarda cifrado y dice qué hacer.
//   2. Si el PMS ya conoce su teléfono, se le pone `from` al mensaje y sigue el camino de siempre.
//   3. Si no, se le pide el número con el botón oficial (request_contact_info). El mensaje
//      sigue sin `from`: descartes.js deja el aviso a Teo, como en la tarea 1.
//   4. Cuando toca el botón llega un mensaje `contacts` con origin `contact_request`. Se cambia
//      por los mensajes que el PMS tenía guardados, ya con `from`: Cami contesta lo que preguntó.
// Los mensajes guardados toman la hora del mensaje que los destrabó: la persona acaba de
// escribir y la ventana de 24 horas cuenta desde ahí.
// Nunca van a logs: texto, nombre, teléfono ni identificador.

const RUTA_SIN_NUMERO = '/api/supervised-pilot/closed-pilot/mensajes-sin-numero';
// `recipient` (sin `to`) no tiene versión mínima escrita por Meta: se usa la vigente (v27.0, 4-nov-2026), no la v20 de los demás envíos.
const GRAPH_VERSION = 'v27.0';
const MAX_RECORDADAS = 5000;
const lista = (v) => (Array.isArray(v) ? v : []);
const digitos = (v) => String(v ?? '').replace(/\D/g, '');

function* cambiosDeMiu(payload, miuId) {
  if (!miuId) return;
  for (const entry of lista(payload?.entry)) for (const change of lista(entry?.changes)) {
    const value = change?.value;
    if (value && String(value?.metadata?.phone_number_id ?? '') === String(miuId) && Array.isArray(value.messages)) yield value;
  }
}
const esSinNumero = (m) => Boolean(m && !m.from && m.from_user_id && m.id && m.type !== 'system');

/** Teléfono que la persona compartió CON EL BOTÓN. Una tarjeta mandada a mano (origin other) puede ser de otra persona: no cuenta. */
function telefonoCompartido(message) {
  if (message?.type !== 'contacts') return null;
  const pedidos = lista(message.contacts).filter((c) => c?.origin === 'contact_request');
  if (pedidos.length !== 1) return null;
  const tels = new Set(lista(pedidos[0].phones).map((p) => digitos(p?.wa_id)).filter((t) => /^\d{10,15}$/.test(t)));
  return tels.size === 1 ? [...tels][0] : null;
}
const esContactoPedido = (m) => m?.type === 'contacts' && lista(m.contacts).some((c) => c?.origin === 'contact_request');

/** Cuerpo exacto de Meta para pedir el número: `recipient` con el identificador y sin `to`. */
function cuerpoPedirNumero(persona, texto) {
  return { messaging_product: 'whatsapp', recipient_type: 'individual', recipient: persona, type: 'interactive',
    interactive: { type: 'request_contact_info', body: { text: texto }, action: { name: 'request_contact_info' } } };
}

function aplicar(value, porMensaje) {
  const salida = [];
  for (const m of value.messages) {
    const r = esSinNumero(m) ? porMensaje.get(m.id) : null;
    if (!r?.telefono) { salida.push(m); continue; }
    const nombre = lista(value.contacts).find((c) => c?.user_id === m.from_user_id)?.profile?.name;
    const con = (crudo) => ({ ...crudo, from: r.telefono, timestamp: m.timestamp });
    const guardados = lista(r.liberados);
    for (const g of guardados) if (g?.crudo?.id !== m.id) salida.push(con(g.crudo));
    // El toque del botón no es una pregunta: lo reemplazan sus mensajes guardados.
    if (r.accion === 'conocido') salida.push(con(m));
    const visible = nombre || guardados.find((g) => g?.nombre)?.nombre;
    value.contacts = [...lista(value.contacts), { wa_id: r.telefono, ...(visible ? { profile: { name: visible } } : {}) }];
  }
  value.messages = salida;
}

/**
 * Completa el cuerpo en su sitio. -> {reintentar}: el PMS no contestó y en el cuerpo no venía nada más; con un 503, Meta lo repite.
 * Nunca lanza. Un cuerpo normal sale de inmediato, sin llamar a nadie.
 */
async function resolverSinNumero(payload, { pms, pmsBaseUrl, miuId, pedirNumero, isInternal = () => false, logger = console } = {}) {
  const nada = { reintentar: false, pedidos: 0, entraron: 0 };
  let fase = 'leer';
  try {
    const valores = [...cambiosDeMiu(payload, miuId)].filter((v) => v.messages.some(esSinNumero));
    if (!valores.length) return nada;
    const url = `${String(pmsBaseUrl || '').replace(/\/$/, '')}${RUTA_SIN_NUMERO}`;
    const mensajes = [];
    for (const v of valores) for (const m of v.messages.filter(esSinNumero)) {
      const tel = telefonoCompartido(m);
      const contacto = esContactoPedido(m);
      // El número interno tiene poderes en el PMS: nunca entra por una tarjeta (el PMS también lo rechaza).
      if (contacto && (!tel || isInternal(tel))) { logger.warn('[sin-numero] contacto_no_usable', { interno: Boolean(tel) }); continue; }
      const nombre = lista(v.contacts).find((c) => c?.user_id === m.from_user_id)?.profile?.name;
      mensajes.push({ clase: contacto ? 'contacto' : 'mensaje', persona: String(m.from_user_id),
        nombre: typeof nombre === 'string' ? nombre.slice(0, 200) : null, telefono: contacto ? tel : null, crudo: m });
    }
    if (!mensajes.length) return nada;
    fase = 'pms';
    const r = await pms.postUrl(url, { mensajes: mensajes.slice(0, 50) }, { timeoutMs: 15000 });
    if (r?.activo !== true) return nada;
    fase = 'aplicar';
    const resultados = lista(r.resultados);
    const porMensaje = new Map(resultados.map((x) => [x.mensaje, x]));
    for (const v of valores) aplicar(v, porMensaje);
    const entraron = resultados.filter((x) => x.telefono).length;
    let pedidos = 0;
    for (const x of resultados.filter((y) => y.accion === 'pedir')) {
      const persona = mensajes.find((m) => m.crudo.id === x.mensaje)?.persona;
      let ok = true;
      try { await pedirNumero(persona, x.texto); pedidos += 1; } catch (error) {
        ok = false;
        logger.error('[sin-numero] peticion_fallo', { http_status: error?.response?.status || null,
          code: error?.response?.data?.error?.code || error?.code || 'error' });
      }
      // Si esta marca no llega, el PMS deja volver a pedirlo a los 2 minutos.
      await pms.postUrl(url, { pedidas: [{ persona, ok }] }, { timeoutMs: 8000 })
        .catch((error) => logger.error('[sin-numero] marca_fallo', { code: error?.code || 'error' }));
    }
    logger.info('[sin-numero] atendido', { mensajes: mensajes.length, pedidos, entraron,
      acciones: resultados.map((x) => x.accion) });
    return { reintentar: false, pedidos, entraron };
  } catch (error) {
    logger.error('[sin-numero] fallo', { fase, http_status: error?.response?.status || null, code: error?.code || 'error' });
    // Un 4xx no se arregla repitiendo; queda el aviso a Teo de descartes.js.
    const status = Number(error?.response?.status) || 0;
    return { ...nada, reintentar: fase === 'pms' && (status === 0 || status >= 500) && soloSinNumero(payload) };
  }
}

/** ¿El cuerpo trae solo mensajes sin número? Si trae algo más, un reintento de Meta lo repetiría. */
function soloSinNumero(payload) {
  let hay = false;
  for (const entry of lista(payload?.entry)) for (const change of lista(entry?.changes)) {
    const v = change?.value || {};
    if (change?.field !== 'messages' || lista(v.statuses).length || lista(v.message_echoes).length) return false;
    for (const m of lista(v.messages)) { if (!esSinNumero(m)) return false; hay = true; }
  }
  return hay;
}

const recordadas = new Set();
/** Meta manda el identificador junto al número en los mensajes normales: se guarda la pareja para no tener que pedirlo después. Sin esperar. */
async function recordarParejas(payload, { pms, pmsBaseUrl, miuId, logger = console, memoria = recordadas } = {}) {
  const nuevas = new Map();
  try {
    for (const v of cambiosDeMiu(payload, miuId)) for (const m of v.messages) {
      const telefono = digitos(m?.from);
      if (!m?.from_user_id || !/^\d{10,15}$/.test(telefono)) continue;
      const clave = `${m.from_user_id}|${telefono}`;
      if (!memoria.has(clave)) nuevas.set(clave, { persona: String(m.from_user_id), telefono });
    }
    if (!nuevas.size) return 0;
    if (memoria.size + nuevas.size > MAX_RECORDADAS) memoria.clear();
    for (const k of nuevas.keys()) memoria.add(k);
    await pms.postUrl(`${String(pmsBaseUrl || '').replace(/\/$/, '')}${RUTA_SIN_NUMERO}`, { parejas: [...nuevas.values()].slice(0, 50) }, { timeoutMs: 15000 });
    return nuevas.size;
  } catch (error) {
    for (const k of nuevas.keys()) memoria.delete(k); // el mensaje siguiente lo vuelve a intentar
    logger.warn('[sin-numero] pareja_fallo', { http_status: error?.response?.status || null, code: error?.code || 'error' });
    return 0;
  }
}

/** Petición con axios: un solo intento; el PMS decide si se vuelve a pedir. */
function crearPedirNumero({ post, token, phoneNumberId }) {
  return async (persona, texto) => {
    const r = await post(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, cuerpoPedirNumero(persona, texto),
      { headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    const id = r?.data?.messages?.[0]?.id;
    if (!id) throw Object.assign(new Error('sin_id_de_mensaje'), { code: 'sin_id_de_mensaje' });
    return id;
  };
}

module.exports = { resolverSinNumero, recordarParejas, crearPedirNumero, cuerpoPedirNumero, telefonoCompartido, RUTA_SIN_NUMERO, GRAPH_VERSION };
