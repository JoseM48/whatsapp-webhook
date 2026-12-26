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
// CON NÚMERO VISIBLE (2026-12-25): después de la petición, Meta manda el toque del botón y lo que la persona escriba YA CON `from`.
//   5. El toque con `from` vale lo mismo que el del paso 4: lo reemplazan sus mensajes guardados.
//   6. Si escribe con su número en vez de tocar el botón, sus guardados recientes entran antes de ese mensaje (clase con_numero).
//      Un PMS anterior no conoce esa clase (422): se guarda la pareja como antes y el mensaje sigue normal.
// Los mensajes guardados toman la hora del mensaje que los destrabó: la persona acaba de
// escribir y la ventana de 24 horas cuenta desde ahí.
// Nunca van a logs: texto, nombre, teléfono ni identificador.

const RUTA_SIN_NUMERO = '/api/supervised-pilot/closed-pilot/mensajes-sin-numero';
// `recipient` (sin `to`) no tiene versión mínima escrita por Meta: se usa la vigente (v27.0, 4-nov-2026), no la v20 de los demás envíos.
const GRAPH_VERSION = 'v27.0';
const MAX_RECORDADAS = 5000;
// Un mensaje normal no espera a un PMS que no contesta (auditor 26-dic, pedido 3). Los dos valores son ESTIMADOS de Teo.
const ESPERA_GUARDADOS_MS = 2000; // lo más que espera un mensaje normal
const FRENO_GUARDADOS_MS = 3 * 60 * 1000; // tras un fallo, un cuelgue o la función apagada, cuánto se deja de preguntar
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
const TELEFONO = /^\d{10,15}$/;
/** El `from` de un mensaje que además trae el identificador: la pareja la dice Meta, no la persona. */
const conNumero = (m) => (m?.from_user_id && m.id && TELEFONO.test(digitos(m.from)) ? digitos(m.from) : null);

/** Teléfono que la persona compartió CON EL BOTÓN. Una tarjeta mandada a mano (origin other) puede ser de otra persona: no cuenta. */
function telefonoCompartido(message) {
  if (message?.type !== 'contacts') return null;
  const pedidos = lista(message.contacts).filter((c) => c?.origin === 'contact_request');
  if (pedidos.length !== 1) return null;
  const tels = new Set(lista(pedidos[0].phones).map((p) => digitos(p?.wa_id)).filter((t) => /^\d{10,15}$/.test(t)));
  return tels.size === 1 ? [...tels][0] : null;
}
const esContactoPedido = (m) => m?.type === 'contacts' && lista(m.contacts).some((c) => c?.origin === 'contact_request');
/** El número del toque: el `from` de Meta si vino; si además la tarjeta trae otro distinto, no se usa. */
function telefonoDelToque(m) {
  const tarjeta = telefonoCompartido(m), de = conNumero(m);
  return de && tarjeta && de !== tarjeta ? null : de || tarjeta;
}
/** Lo que se le lleva al PMS para resolver: lo que no trae `from` y el toque del botón, lo traiga o no. */
const porResolver = (m) => esSinNumero(m) || Boolean(conNumero(m) && esContactoPedido(m));
/** Escribió con su número. Una tarjeta mandada a mano (origin other) y los avisos de sistema no destraban nada. */
const escribeConNumero = (m) => Boolean(conNumero(m) && m.type !== 'system' && m.type !== 'contacts');

/** Cuerpo exacto de Meta para pedir el número: `recipient` con el identificador y sin `to`. */
function cuerpoPedirNumero(persona, texto) {
  return { messaging_product: 'whatsapp', recipient_type: 'individual', recipient: persona, type: 'interactive',
    interactive: { type: 'request_contact_info', body: { text: texto }, action: { name: 'request_contact_info' } } };
}

/** Pone los mensajes guardados antes del que los destrabó. `puestos`: un guardado entra una sola vez por cuerpo. */
function aplicar(value, porMensaje, puestos) {
  const salida = [];
  const poner = (m) => { salida.push(m); if (m?.id) puestos.add(m.id); };
  for (const m of value.messages) {
    const r = m?.id ? porMensaje.get(m.id) : null;
    if (!r?.telefono || !(porResolver(m) || escribeConNumero(m))) { poner(m); continue; }
    const contactos = lista(value.contacts);
    const nombre = contactos.find((c) => c?.user_id === m.from_user_id)?.profile?.name;
    const con = (crudo) => ({ ...crudo, from: r.telefono, timestamp: m.timestamp });
    const guardados = lista(r.liberados);
    for (const g of guardados) if (g?.crudo?.id !== m.id && !puestos.has(g?.crudo?.id)) poner(con(g.crudo));
    // El toque del botón no es una pregunta: lo reemplazan sus mensajes guardados. Solo si el PMS dice que no había ninguno que
    // contestar entra el toque: es preferible un saludo a dejar a la persona sin respuesta.
    if (r.accion !== 'compartido' || r.nada_guardado === true) poner(con(m));
    if (contactos.some((c) => c?.wa_id === r.telefono && c?.profile?.name)) continue;
    const visible = nombre || guardados.find((g) => g?.nombre)?.nombre;
    value.contacts = [...contactos, { wa_id: r.telefono, ...(visible ? { profile: { name: visible } } : {}) }];
  }
  value.messages = salida;
}

const recordadas = new Set();
function recordar(memoria, claves) {
  if (memoria.size + claves.length > MAX_RECORDADAS) memoria.clear();
  for (const k of claves) memoria.add(k);
}

const frenoComun = { hasta: 0 };
/** Como `promesa`, pero nunca tarda más de `ms`, aunque el cliente HTTP no corte. */
function conTope(promesa, ms) {
  let reloj;
  const tope = new Promise((_ok, falla) => { reloj = setTimeout(() => falla(Object.assign(new Error('tope'), { code: 'tope_espera' })), ms); });
  return Promise.race([promesa, tope]).finally(() => clearTimeout(reloj));
}

/**
 * Quien escribe con número: ¿tenía mensajes guardados? -> Map id del mensaje -> {accion:'con_numero', telefono, liberados}.
 * Se pregunta hasta que el PMS diga que no queda ninguno; después, esa persona no espera más. Un fallo nunca frena el mensaje normal:
 * no se liga la pareja y, pasado el freno, el mensaje siguiente lo vuelve a intentar.
 */
async function pedirGuardados(payload, valores, { pms, pmsBaseUrl, url, miuId, isInternal, logger, memoria, freno }) {
  const salida = new Map(), pedidos = new Map();
  const parejas = (vale) => { void recordarParejas(payload, { pms, pmsBaseUrl, miuId, logger, memoria, vale }); };
  for (const v of valores) for (const m of v.messages.filter(escribeConNumero)) {
    const telefono = conNumero(m), clave = `${m.from_user_id}|${telefono}`;
    if (memoria.has(clave) || pedidos.has(clave) || isInternal(telefono)) continue;
    pedidos.set(clave, { clase: 'con_numero', persona: String(m.from_user_id), telefono, crudo: { id: m.id, timestamp: m.timestamp ?? 0 } });
  }
  // El número interno nunca destraba nada: solo se guarda su pareja, como siempre.
  parejas((m, telefono) => escribeConNumero(m) && isInternal(telefono));
  if (!pedidos.size || Date.now() < freno.hasta) return salida;
  const frenar = () => { freno.hasta = Date.now() + FRENO_GUARDADOS_MS; };
  try {
    const r = await conTope(pms.postUrl(url, { mensajes: [...pedidos.values()].slice(0, 50) }, { timeoutMs: ESPERA_GUARDADOS_MS }), ESPERA_GUARDADOS_MS);
    if (r?.activo !== true) { frenar(); return salida; }
    const respuestas = new Map(lista(r.resultados).map((x) => [x.mensaje, x]));
    const listas = [];
    for (const [clave, m] of pedidos) {
      const x = respuestas.get(m.crudo.id);
      if (lista(x?.liberados).length) salida.set(m.crudo.id, x); else if (x) listas.push(clave);
    }
    recordar(memoria, listas);
    if (salida.size) logger.info('[sin-numero] guardados_entran', { personas: salida.size });
  } catch (error) {
    const status = Number(error?.response?.status) || null;
    if (status === 422) parejas((m, telefono) => escribeConNumero(m) && !isInternal(telefono)); // PMS anterior
    else { frenar(); logger.warn('[sin-numero] guardados_fallo', { http_status: status, code: error?.code || 'error' }); }
  }
  return salida;
}

/**
 * Completa el cuerpo en su sitio. -> {reintentar}: el PMS no contestó y en el cuerpo no venía nada más; con un 503, Meta lo repite.
 * Nunca lanza. Un mensaje sin identificador sale de inmediato, sin llamar a nadie. Uno con número e identificador le pregunta al PMS si esa
 * persona tenía algo guardado: una vez por persona y proceso, con un tope de ESPERA_GUARDADOS_MS; si el PMS falla o la función está
 * apagada, nadie más pregunta durante FRENO_GUARDADOS_MS. Lo que viene sin número y el toque del botón no tienen freno: siempre se intentan.
 */
async function resolverSinNumero(payload, { pms, pmsBaseUrl, miuId, pedirNumero, isInternal = () => false, logger = console, memoria = recordadas, freno = frenoComun } = {}) {
  const nada = { reintentar: false, pedidos: 0, entraron: 0 };
  let fase = 'leer', poner = () => {};
  try {
    const valores = [...cambiosDeMiu(payload, miuId)];
    if (!valores.some((v) => v.messages.some((m) => porResolver(m) || escribeConNumero(m)))) return nada;
    const url = `${String(pmsBaseUrl || '').replace(/\/$/, '')}${RUTA_SIN_NUMERO}`;
    const destrabados = await pedirGuardados(payload, valores, { pms, pmsBaseUrl, url, miuId, isInternal, logger, memoria, freno });
    poner = (resultados = []) => {
      const porMensaje = new Map([...destrabados, ...resultados.map((x) => [x.mensaje, x])]), puestos = new Set();
      poner = () => {};
      if (porMensaje.size) for (const v of valores) aplicar(v, porMensaje, puestos);
    };
    const mensajes = [];
    for (const v of valores) for (const m of v.messages.filter(porResolver)) {
      const contacto = esContactoPedido(m);
      const tel = contacto ? telefonoDelToque(m) : null;
      // El número interno tiene poderes en el PMS: nunca entra por una tarjeta (el PMS también lo rechaza).
      if (contacto && (!tel || isInternal(tel))) { logger.warn('[sin-numero] contacto_no_usable', { interno: Boolean(tel) }); continue; }
      const nombre = lista(v.contacts).find((c) => c?.user_id === m.from_user_id)?.profile?.name;
      mensajes.push({ clase: contacto ? 'contacto' : 'mensaje', persona: String(m.from_user_id),
        nombre: typeof nombre === 'string' ? nombre.slice(0, 200) : null, telefono: tel, crudo: m });
    }
    if (!mensajes.length) { poner(); return { ...nada, entraron: destrabados.size }; }
    fase = 'pms';
    const r = await pms.postUrl(url, { mensajes: mensajes.slice(0, 50) }, { timeoutMs: 15000 });
    if (r?.activo !== true) { poner(); return nada; }
    freno.hasta = 0; // el PMS contesta: se vuelve a preguntar
    fase = 'aplicar';
    const resultados = lista(r.resultados);
    poner(resultados);
    const entraron = destrabados.size + resultados.filter((x) => x.telefono).length;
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
    if (fase === 'pms') poner(); // lo de quien sí escribió con número entra igual
    // Un 4xx no se arregla repitiendo; queda el aviso a Teo de descartes.js.
    const status = Number(error?.response?.status) || 0;
    return { ...nada, reintentar: fase === 'pms' && (status === 0 || status >= 500) && soloSinNumero(payload) };
  }
}

/** ¿El cuerpo trae solo mensajes sin número o toques del botón? Si trae algo más, un reintento de Meta lo repetiría. */
function soloSinNumero(payload) {
  let hay = false;
  for (const entry of lista(payload?.entry)) for (const change of lista(entry?.changes)) {
    const v = change?.value || {};
    if (change?.field !== 'messages' || lista(v.statuses).length || lista(v.message_echoes).length) return false;
    for (const m of lista(v.messages)) { if (!porResolver(m)) return false; hay = true; }
  }
  return hay;
}

/**
 * Guarda la pareja identificador y teléfono sin preguntar por mensajes guardados: el número interno y, con un PMS anterior, los demás.
 * Sin esperar. `vale(m, telefono)`: a quiénes.
 */
async function recordarParejas(payload, { pms, pmsBaseUrl, miuId, logger = console, memoria = recordadas, vale = () => true } = {}) {
  const nuevas = new Map();
  try {
    for (const v of cambiosDeMiu(payload, miuId)) for (const m of v.messages) {
      const telefono = digitos(m?.from);
      if (!m?.from_user_id || !TELEFONO.test(telefono) || !vale(m, telefono)) continue;
      const clave = `${m.from_user_id}|${telefono}`;
      if (!memoria.has(clave)) nuevas.set(clave, { persona: String(m.from_user_id), telefono });
    }
    if (!nuevas.size) return 0;
    recordar(memoria, [...nuevas.keys()]);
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

module.exports = { resolverSinNumero, recordarParejas, crearPedirNumero, cuerpoPedirNumero, telefonoCompartido, RUTA_SIN_NUMERO, GRAPH_VERSION, ESPERA_GUARDADOS_MS, FRENO_GUARDADOS_MS };
