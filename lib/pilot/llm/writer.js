'use strict';

// EL REDACTOR -- experimento "el LLM escribe" (2026-09-24).
//
// Invierte QUIEN ESCRIBE, no quien manda. Hasta hoy el texto al huesped lo
// componia pms-lite con plantillas y un segundo modelo lo parafraseaba a
// ciegas, sin ver la conversacion ni el mensaje del huesped (auditoria, B2 y
// B3). Aqui el mismo modelo que entendio el turno escribe la respuesta, con:
//
//   - el mensaje del huesped y la ventana de conversacion;
//   - la interpretacion que el emitio;
//   - lo que el PMS DECIDIO y EJECUTO (`action_result`);
//   - los hechos autorizados (numeros, fechas, apartamentos, conocimiento);
//   - los hechos OBLIGATORIOS que debe comunicar, como hechos, no como frases;
//   - objetivos SUGERIDOS (lo que faltaria para avanzar), no preguntas
//     obligatorias.
//
// LA AUTORIDAD NO SE MUEVE. El redactor no recibe tools y no puede decidir
// nada: todo lo que puede afirmar viene en el paquete, y el validador
// determinista de pms-lite (m0-response-validator.js) sigue siendo la ultima
// palabra sobre numeros, fechas, apartamentos y afirmaciones prohibidas.
// Si rechaza, hay UNA regeneracion con el motivo; si vuelve a rechazar, sale
// el texto determinista. Nunca un lazo abierto.

// CAMI MULTIPROPIEDAD (P6): el prompt de Miu es esta constante, sin tocar; para otra
// propiedad se adapta con reemplazos exactos (marca-propiedad.js) y nunca menciona a Miu.
const { marcaDePropiedad, resolverPropiedadTurno, adaptarTexto, conCache, nombreEn, lugarEn } = require('../marca-propiedad');

const REGLA_NO_REPETIR_0745 = 'NO REPETIR (CASO-0745, 2026-12-10; same rule in voice notes and calls): Si en esta conversación ya diste la tarifa de referencia o ya ofreciste la lista de espera, no la repitas. Si la persona pregunta otra cosa, respóndele eso. Si ella vuelve a pedir el valor, dilo. Si la persona dijo que no (por ejemplo «no, gracias»): si ya le ofreciste la lista de espera o una alternativa, despídete cordial y deja la puerta abierta, sin volver a ofrecer (por ejemplo: «Con gusto. Si cambias de planes, aquí estoy para ayudarte»); si todavía no le habías ofrecido nada, ofrece UNA alternativa (otras fechas u otro apartamento) y después despídete.';
// CASO-0776 t6: el texto vive en lib/pilot/llm/instrucciones/ (solo texto; byte a byte igual al de antes).
const { WRITER_SYSTEM_PROMPT, REESCRITURA_SYSTEM } = require('./instrucciones');

const WRITER_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    reply: { type: 'string', maxLength: 1800 },
    presented_codes: { type: 'array', items: { type: 'string' }, maxItems: 10 },
    // BLOQUE 4 (2026-10-02): Cami puede pedir que se envien fotos.
    send_photos: { type: 'array', items: { type: 'string' }, maxItems: 2 }
  },
  required: ['reply', 'presented_codes', 'send_photos']
};

// LEAD 368 (2026-11-11): no repetir lo mismo a quien no lo entendio.
const { estadoRepeticion, repiteAnterior, textoAclarar, paqueteSinLoYaDicho, paqueteParaValidar, paqueteSinReferenciaYaDada, UMBRAL_RESPALDO } = require('../anti-repeticion');

// CAMI VENDEDORA F1 (2026-10-01): que fotos existen en la cache de entrega.
const { PHOTO_FILES, BUILDING_CODE } = require('../apartment-photos');

// Lo que el redactor ve del paquete. Ni deterministic_text (no debe copiarlo)
// ni semantic_claims ni fuentes internas.
// Reemplazos de Miu -> otra propiedad (P6). Cada texto buscado existe hoy en el prompt
// (lo vigila test/marca-propiedad.test.js); si alguien lo cambia, la prueba avisa.
const codigoEjemplo = (m) => m.codigo_ejemplo;
const REEMPLAZOS_WRITER = [
  // CASO-0745: la regla es solo de Miu; las otras propiedades no la llevan.
  [REGLA_NO_REPETIR_0745 + '\n\n', ''],
  ['You are Cami, the WhatsApp assistant of Miu La Frontera (furnished apartments for monthly stays in El Poblado, Medellín).',
    (m) => `You are Cami, the WhatsApp assistant of ${nombreEn(m)} (furnished lodging for monthly stays${lugarEn(m)}).`],
  ['it is "Soy Cami, la asistente virtual de José Manuel, anfitrión de Miu La Frontera con más de 2.000 reseñas" with or without the years;',
    'it is the approved introduction of this property, with or without the years;'],
  ['without a "trust" fact, <INTRO> is "Soy Cami, la asistente virtual de José Manuel."',
    (m) => `without a "trust" fact, <INTRO> is "${m.presentacion}"`],
  ['("cerca del Mall La Frontera y del Mall Sao Paulo")', '(for example only the neighborhood)'],
  ['this WhatsApp number ("Miubica") receives', 'this WhatsApp number receives'],
  ['(our monthly MIU Flex rate, cleaning included)', '(our monthly rate, cleaning included)'],
  ['Guests may say "el 210"; you may say "el 210" or "LF-210", both fine.',
    (m) => (codigoEjemplo(m) ? `Write each code exactly as listed (e.g. "${codigoEjemplo(m)}").` : 'Write each code exactly as listed.')],
  ['write its code ("LF-210" or "el 210")',
    (m) => (codigoEjemplo(m) ? `write its code exactly as listed (e.g. "${codigoEjemplo(m)}")` : 'write its code exactly as listed')],
  ['the published FAQ of Miu La Frontera (', (m) => `the published FAQ of ${nombreEn(m)} (`]
];
const writerSystemPrompt = conCache((marca) => adaptarTexto(WRITER_SYSTEM_PROMPT, REEMPLAZOS_WRITER, marca));

// Marca del turno: la propiedad sale de la fila, el paquete o el contexto; los datos de
// marca, del paquete (`packet.marca`, P3 del PMS). Sin nada: Miu, como hoy.
function marcaDelTurno({ packet = null, propiedad = null, marca = null } = {}) {
  const key = resolverPropiedadTurno(propiedad, packet?.property_key, packet?.marca?.property_key, marca?.property_key);
  return marcaDePropiedad(key, packet?.marca || marca);
}

function writerViewOfPacket(packet = {}) {
  const presentation = packet.presentation && packet.presentation.mode === 'candidates'
    ? { min: packet.presentation.min, max: packet.presentation.max,
      candidates: (packet.presentation.candidates || []).map((c) => ({ code: c.code, bookable_now: c.bookable_now !== false,
        options: (c.options || []).map((o) => ({ total: o.total, deposit: o.deposit, requires_policy: o.requires_policy === true,
          // PRESENTACION v2 (2026-10-09): como se muestra el precio de esta opcion.
          ...(o.price_text ? { price_text: o.price_text } : {}) })),
        // EMBUDO (2026-10-04): fechas cercanas que si se pueden confirmar ya.
        nearby_dates: (c.nearby_dates || []).map((d) => ({ check_in: d.check_in, check_out: d.check_out })),
        // PRE-CONFIRMACION (2026-10-05): unidad que se ofrece despues de las libres.
        ...(c.premium === true ? { after_free_options: true } : {}) })),
      // PRE-CONFIRMACION (2026-10-05): frase obligatoria de presentacion.
      ...(packet.presentation.phrase ? { phrase: packet.presentation.phrase } : {}),
      // 2026-10-04: portadas que este huesped ya recibio en 24 h (no se reenvian).
      covers_recently_sent: packet.presentation.covers_recently_sent || [] }
    : null;
  // PRESENTACION v2 (2026-10-09): el bloque de precios lo pone el sistema; el
  // redactor solo ve la marca y una vista previa (no las variantes por conjunto).
  const pp = packet.price_presentation;
  const priceBlock = pp && pp.block_text
    ? { placeholder: pp.placeholder || PRICE_PLACEHOLDER, preview: pp.block_text } : null;
  return {
    presentation,
    price_block: priceBlock,
    allowed_moves: packet.allowed_moves || [],
    unit_context: (packet.unit_context || []).map((u) => ({ ...u, photos_available: Boolean(PHOTO_FILES[u.code]) })),
    building_facts: packet.building_facts || [],
    // 2026-10-04: fotos de zonas comunes (codigo EDIFICIO en send_photos).
    building_photos_available: Boolean(PHOTO_FILES[BUILDING_CODE]),
    // BLOQUE 4a (2026-10-02): notas de Direccion (contexto, no autoridad).
    direction_notes: (packet.direction_notes || []).map((d) => ({ scope: d.alcance, note: d.texto })),
    // BLOQUE 3 (2026-10-02): FAQ publicada, en todos los turnos.
    general_knowledge: (packet.general_knowledge || []).map((f) => ({ topic: f.topic, text: f.text })),
    // Solo la tabla atributo por atributo: la "exclusividad" entre candidatas no
    // se le pasa al redactor (podria leerla como "el unico del edificio").
    unit_comparison: packet.unit_comparison ? { attributes: packet.unit_comparison.attributes || [] } : null,
    action: packet.action || null,
    action_result: packet.action_result || null,
    // Lead 116 (2026-10-07): primera llegada posible para la misma duracion, sin precio.
    earliest_available: packet.earliest_available && packet.earliest_available.check_in
      ? { check_in: packet.earliest_available.check_in, check_out: packet.earliest_available.check_out,
        nights: packet.earliest_available.nights, apartment_count: packet.earliest_available.apartment_count }
      : null,
    // Lead 124 (2026-10-08): la misma llegada por 30 noches, MAS BARATA que las
    // noches pedidas (26-29). Totales del motor; se presenta primero.
    monthly_alternative: packet.monthly_alternative && packet.monthly_alternative.check_in
      ? { check_in: packet.monthly_alternative.check_in, check_out: packet.monthly_alternative.check_out,
        nights: packet.monthly_alternative.nights, requested_nights: packet.monthly_alternative.requested_nights,
        total: packet.monthly_alternative.total,
        apartments: (packet.monthly_alternative.apartments || []).map((a) => ({ code: a.code, total: a.total })) }
      : null,
    case_state: packet.case_state || null,
    first_contact: packet.first_contact === true,
    // NOMBRE CONFIABLE (2026-10-07): el PMS solo manda el nombre si es
    // confiable o confirmado; si no, null y Cami no saluda con ningun nombre.
    // CLIENTES CORPORATIVOS Y FRECUENTES (José Manuel, 2026-10-27): saludo de
    // regreso que el PMS ya decidió (solo al inicio de la conversación).
    returning_guest: packet.returning_guest && typeof packet.returning_guest.greeting === 'string'
      ? { greeting: packet.returning_guest.greeting } : null,
    guest: { name: typeof packet.guest_name === 'string' && packet.guest_name.trim() ? packet.guest_name.trim() : null },
    facts: (packet.facts || []).map((f) => ({ topic: f.topic, text: f.text })),
    numbers: (packet.numbers || []).map((n) => ({ label: n.label, value: n.formatted })),
    // Revision 2026-10-05 (V1): `required:false` = fecha autorizada que el
    // huesped ya dio; el redactor puede repetirla, no esta obligado.
    dates: (packet.dates || []).map((d) => ({ label: d.id, value: d.formatted, ...(d.required === false ? { optional: true } : {}) })),
    apartments: packet.apartments || [],
    required_facts: (packet.required_facts || []).map((f) => ({ id: f.id, statement: f.statement })),
    suggested_goals: packet.suggested_goals || [],
    notes: packet.notes || [],
    forbidden: packet.forbidden_claims || [],
    ui: packet.ui || {}
  };
}

// MEMORIA DE CAMI (2026-11-10): antes 10 turnos.
const WRITER_TURNS = 40;
// Revision 2026-11-10 (P2-4): la ficha llega sin identificadores ni contacto, con tope.
const CLAVES_FUERA_FICHA = new Set(['phone', 'phone_hash', 'telefono', 'nombre', 'name', 'email', 'correo', 'lead_id', 'case_id', 'id', 'empresa']);
function fichaParaRedactor(f, depth = 0) {
  if (depth > 4 || f === null || typeof f !== 'object') return f;
  if (Array.isArray(f)) return f.slice(0, 12).map((v) => fichaParaRedactor(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(f)) if (!CLAVES_FUERA_FICHA.has(k)) out[k] = fichaParaRedactor(v, depth + 1);
  return out;
}
// YA DICHO EN 24 H (juez de calidad, 2026-11-12): frases de Cami (6+ palabras) de las últimas 24 h,
// sin repetidas y sin opciones de menú ni líneas de precio, para que el redactor no las copie otra vez.
// Las 24 h se miden desde el último turno de Cami con fecha (el transcript no trae "ahora").
const FRASES_YA_DICHAS_MAX = 15;
const DIA_MS_WRITER = 24 * 3600 * 1000;
function frasesYaDichas(transcript = []) {
  const turnos = (Array.isArray(transcript) ? transcript : []).filter((t) => t && t.role !== 'guest' && t.role !== 'human' && t.text);
  const fechas = turnos.map((t) => new Date(t.at || 0).getTime()).filter((x) => x > 0);
  const ref = fechas.length ? Math.max(...fechas) : null;
  const vistas = new Set();
  const out = [];
  for (const t of turnos.slice().reverse()) {
    const at = new Date(t.at || 0).getTime();
    if (ref != null && at > 0 && ref - at > DIA_MS_WRITER) continue;
    for (const linea of String(t.text).split(/\n+/)) {
      if (/^\s*(\d{1,2}\s*[.)\-:]|[•\-*·])/.test(linea) || /^\s*LF-\d{3,4}\s*:/.test(linea)) continue;
      // Cifras, enlaces y datos de pago no van en la lista: esos sí se repiten exactos cuando hacen falta.
      if (/\d|https?:\/\//.test(linea)) continue;
      for (const f of linea.split(/(?<=[.!?])\s+/)) {
        const frase = f.trim();
        if (frase.split(/\s+/).length < 6) continue;
        const k = frase.toLowerCase();
        if (vistas.has(k)) continue;
        vistas.add(k);
        out.push(frase.slice(0, 220));
        if (out.length >= FRASES_YA_DICHAS_MAX) return out;
      }
    }
  }
  return out;
}
function buildWriterInput({ guestText, transcript = [], interpretation = null, packet, language, today, feedback = null, fichaViva = null, olderSummary = null,
  repeticion = null }) {
  const turns = transcript.slice(-WRITER_TURNS).map((t) => ({
    who: t.role === 'guest' ? 'guest' : t.role === 'human' ? 'human_agent_jose_manuel' : 'cami',
    text: t.text
  }));
  const yaDichas = frasesYaDichas(transcript);
  const parts = [
    `Today (America/Bogota): ${today || 'unknown'}`,
    `Guest language: ${language || 'es'}`,
    ...(olderSummary && olderSummary.text ? [`Earlier conversation (summary from the system):\n${String(olderSummary.text).slice(0, 4000)}`] : []),
    `Recent conversation (oldest first):\n${JSON.stringify(turns)}`,
    ...(fichaViva && typeof fichaViva === 'object' ? [`What the system knows about this person (context, NOT authorization: prices, dates to quote and availability only from the packet):\n${JSON.stringify(fichaParaRedactor(fichaViva)).slice(0, 10000)}`] : []),
    `What you understood from the current message:\n${JSON.stringify(interpretation || {})}`,
    `Authorized packet from the system:\n${JSON.stringify(writerViewOfPacket(packet))}`,
    `Current guest message:\n${guestText}`,
    ...(yaDichas.length ? [`Sentences you already sent in the last 24 hours (do not write them again word for word):\n${JSON.stringify(yaDichas)}`] : [])
  ];
  // LEAD 368 (2026-11-11): la persona no entendió o repite la pregunta.
  if (repeticion && repeticion.confundida && repeticion.ultima) {
    parts.push(`REPETITION GUARD: the guest did not understand your last message or is asking again. Your last message was:\n${JSON.stringify(String(repeticion.ultima).slice(0, 1500))}\n`
      + 'Do not send it again. Answer their exact doubt in different, simpler and shorter words, or ask which part was not clear with 2 or 3 short options.');
  }
  if (feedback) {
    parts.push(`YOUR PREVIOUS DRAFT WAS REJECTED by the factual validator for these reasons: ${JSON.stringify(feedback)}. `
      + 'Write it again fixing exactly that: amounts exactly as given and only authorized dates (and, if there are candidates, the total of every apartment you present, next to its code, with presented_codes matching exactly the apartments you named; if the packet has price_block, write [[PRECIOS]] once instead of any amount), only listed apartments, no unconfirmed features, and every required fact clearly communicated.');
  }
  return parts.join('\n\n');
}

// PRESENTACION DE PRECIOS v2 (decision de Jose Manuel, 2026-10-09). El
// redactor escribe la marca y aqui se cambia por el bloque EXACTO que armo el
// PMS para las unidades que presento (`price_presentation.blocks`), o por el
// del texto determinista si no hay candidatas (p. ej. PROPUESTA VIGENTE). Asi
// ninguna cifra la teclea el modelo. El validador del PMS sigue siendo la
// ultima palabra: exige el bloque literal y rechaza la marca sin reemplazar.
const PRICE_PLACEHOLDER = '[[PRECIOS]]';
const claveCodigos = (codes) => [...new Set(codes || [])].sort().join('|');
// Linea de lista que solo nombra un apartamento: "• LF-1109", "1. LF-210 (apartaestudio)", "- *LF-904*:",
// "LF-1109 – apartaestudio". Con descripcion propia ("LF-1109 tiene balcón") no lo es y se deja.
const LINEA_SOLO_CODIGO = /^\s*(?:(?:\d{1,2}\s*[.)\-:]|[•\-*·]|\d\uFE0F?\u20E3)\s*)?\**(LF-\d{3,4})\**\s*[:\-–—]?\s*(.*)$/i;
function sinListaRepetida(parte, codigosBloque) {
  if (!codigosBloque.size || !parte) return parte;
  return parte.split('\n').filter((linea) => {
    const m = LINEA_SOLO_CODIGO.exec(linea);
    if (!m || !codigosBloque.has(m[1].toUpperCase())) return true;
    // Se quita solo si no dice nada mas: vacio o solo el tipo ("(apartaestudio)"); "LF-1109: amplio" se deja.
    const resto = m[2].replace(/[()*_.,:;]/g, ' ').trim();
    return !(resto === '' || /^(un |el )?(apartaestudio|apartamento|estudio|apto|loft)$/i.test(resto));
  }).join('\n');
}

function insertarBloquePrecios(packet, text, presentedCodes) {
  const pp = packet && packet.price_presentation;
  if (!pp || !pp.block_text || typeof text !== 'string') return text;
  const marca = pp.placeholder || PRICE_PLACEHOLDER;
  const i = text.indexOf(marca);
  if (i < 0) return text;
  let bloque = pp.block_text;
  if (packet.presentation && packet.presentation.mode === 'candidates' && Array.isArray(presentedCodes) && presentedCodes.length) {
    const k = claveCodigos(presentedCodes);
    bloque = k === claveCodigos(pp.block_codes) ? pp.block_text
      : ((pp.blocks || []).find((b) => claveCodigos(b.codes) === k) || {}).text || null;
  }
  if (!bloque) return text; // conjunto sin bloque: el validador lo rechaza
  // LEAD 99 (2026-10-15): el redactor escribio "...el LF-1109 [[PRECIOS]]" y,
  // como el bloque empieza por "LF-1109:", al huesped le llego
  // "LF-1109 LF-1109: ...". Si el texto justo antes de la marca termina con el
  // mismo codigo con el que empieza el bloque, ese codigo (y su "el"/"del") sobra.
  // TEO-COLA #67: la lista que solo nombra codigos del bloque se quita ANTES del arreglo del lead 99
  // (si no, de "• LF-1109" quedaba una viñeta suelta).
  const enBloque = new Set((bloque.match(/LF-\d{3,4}/gi) || []).map((c) => c.toUpperCase()));
  let antes = sinListaRepetida(text.slice(0, i), enBloque);
  const inicio = /^(LF-\d{3,4})\b/.exec(bloque);
  if (inicio) {
    const repetido = new RegExp(`(?:^|[\\s(])((?:(?:para el|del|el|al)\\s+)?${inicio[1]}\\s*:?[ \\t]*\\n?)$`, 'i').exec(antes);
    if (repetido) { antes = antes.slice(0, antes.length - repetido[1].length).trimEnd(); if (antes) antes += '\n'; }
  }
  // TEO-COLA #67 (2026-11-12): el redactor a veces enumera los apartamentos ("• LF-1109",
  // "1. LF-210 (apartaestudio)") y el bloque los vuelve a listar con precio: al huesped le llegaba la
  // misma lista dos veces. Fuera del bloque se quita la linea de lista que SOLO nombra un codigo que el
  // bloque ya trae (sin descripcion propia: una linea con caracteristicas se deja, no se pierde nada).
  let despues = text.slice(i + marca.length);
  despues = sinListaRepetida(despues, enBloque);
  // Una sola insercion; una marca repetida se descarta.
  return (antes + bloque + despues).split(marca).join('').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Escribe la respuesta al huesped. Devuelve { text, usage, latency_ms } o
 * { text: null, error_code } si el proveedor fallo. No valida: eso es del
 * orquestador (`resolveWrittenReply`), que llama al validador del PMS.
 */
async function writeGuestReply({ provider, timeoutMs, marca = null, ...input }) {
  const startedAt = Date.now();
  try {
    // Dentro del try: una marca con mención de Miu lanza y el turno cae al texto del sistema.
    const system = writerSystemPrompt(marca);
    const response = await provider.structured({
      schema: WRITER_SCHEMA, system,
      input: buildWriterInput(input), tools: [], timeoutMs
    });
    const reply = String(response?.output?.reply || '').trim();
    const presented = Array.isArray(response?.output?.presented_codes)
      ? [...new Set(response.output.presented_codes.map((c) => String(c).trim().toUpperCase()))] : [];
    const sendPhotos = Array.isArray(response?.output?.send_photos)
      ? [...new Set(response.output.send_photos.map((c) => String(c).trim().toUpperCase()))].slice(0, 2) : [];
    return { text: reply || null, presented_codes: presented, send_photos: sendPhotos, usage: response?.usage || null, latency_ms: Date.now() - startedAt,
      model: provider.model || null };
  } catch (error) {
    return { text: null, error_code: String(error?.code || error?.message || 'writer_failed').slice(0, 80),
      latency_ms: Date.now() - startedAt, model: provider.model || null };
  }
}

/**
 * Orquesta: escribir -> validar (PMS) -> si falla, UNA regeneracion con el
 * motivo -> si vuelve a fallar, texto determinista. Nunca mas de dos
 * generaciones. `packet.deterministic_text` es el suelo seguro y siempre
 * existe.
 */
async function resolveWrittenReply({ packet, provider, pms, guestText, transcript, interpretation, language, today,
  timeoutMs, logger = console, fichaViva = null, olderSummary = null, propiedad = null, marca = null }) {
  // CAMI MULTIPROPIEDAD (P6): con Miu (sin pista de otra propiedad) es MARCA_MIU y todo queda igual.
  const marcaTurno = marcaDelTurno({ packet, propiedad, marca });
  // LEAD 368 (2026-11-11): si la persona no entendio o repite la pregunta, Cami no
  // reenvia lo mismo (ni casi lo mismo): regenera con el motivo y, si tampoco sale
  // distinto, pregunta que parte aclarar (anti-repeticion.js).
  const repeticion = estadoRepeticion({ guestText, transcript });
  // Lo que ya leyo en el ultimo mensaje no se le exige repetir (solo obligaciones, no permisos).
  const paqueteBase = repeticion.confundida ? paqueteSinLoYaDicho(packet, repeticion.ultima) : packet;
  // CASO-0745: la tarifa de referencia y la lista de espera ya dadas (o un "no") dejan de ser obligatorias.
  const paqueteTurno = paqueteSinReferenciaYaDada(paqueteBase, { guestText, transcript });
  // Con candidatas, el texto determinista presenta todas: esa es su identidad.
  const conCandidatas = packet?.presentation?.mode === 'candidates';
  const fallback = { text: paqueteTurno?.deterministic_text ?? null, presentation_source: 'deterministic',
    presented_codes: conCandidatas ? (packet.presentation.cover_codes || []) : null,
    attempts: 0, failure_reasons: [], latency_ms: 0, model: null };
  if (!packet?.deterministic_text || !provider) return fallback;

  let feedback = null;
  let latency = 0;
  const reasonsSeen = [];
  // Ultimo borrador VALIDO que solo se parecia al mensaje anterior: si el segundo tambien
  // se parece, sale ese (validado) y no el texto del sistema, que repetiria igual.
  let casiIgualValido = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const written = await writeGuestReply({ provider, timeoutMs, guestText, transcript, interpretation, packet: paqueteTurno, language, today, feedback, fichaViva, olderSummary, repeticion, marca: marcaTurno });
    latency += written.latency_ms || 0;
    if (written.text) written.text = insertarBloquePrecios(paqueteTurno, written.text, written.presented_codes);
    if (!written.text) {
      reasonsSeen.push(written.error_code || 'writer_empty');
      logger.info('[writer] generation_failed', { attempt, code: written.error_code || 'writer_empty' });
      break; // un fallo de proveedor no se reintenta: el redactor no es reintento de red
    }
    let validation;
    try {
      // CAMI VENDEDORA F1: con candidatas se declara que se presento, y el PMS
      // valida permiso (subconjunto autorizado, total por unidad) en vez de
      // exhaustividad. Sin candidatas, la validacion de siempre.
      validation = await pms.validateAuthorizedResponse(conCandidatas
        ? { packet: paqueteParaValidar(packet, paqueteTurno, written.text), candidate_text: written.text, presented_codes: written.presented_codes }
        : { packet: paqueteParaValidar(packet, paqueteTurno, written.text), candidate_text: written.text });
    } catch (error) {
      reasonsSeen.push('validation_call_error');
      logger.error('[writer] validation_call_failed', { code: error?.code || error?.message || 'unknown' });
      break;
    }
    if (validation?.valid && repeticion.confundida && repiteAnterior(written.text, repeticion.previas)) {
      feedback = ['repite_mensaje_anterior: the guest did not understand your previous message and this draft says the same again; '
        + 'answer their exact doubt in other, simpler words, or ask which part to clarify with 2 or 3 short options'];
      reasonsSeen.push('repite_mensaje_anterior');
      logger.info('[writer] candidate_repeats_previous', { attempt });
      continue;
    }
    // PRUEBAS DE CAMI (2026-11-11): en 20 de 100 conversaciones reales Cami mando dos
    // mensajes casi iguales. Aunque la persona no diga que no entendio, un borrador casi
    // igual a tu ultimo mensaje no sale: se regenera una vez. Salvo una cotizacion
    // (candidatas o bloque de precios), que puede repetirse si la persona la pide.
    if (validation?.valid && !repeticion.confundida && !conCandidatas && !packet?.price_presentation
      && repiteAnterior(written.text, repeticion.previas.slice(0, 1))) {
      feedback = ['casi_igual_al_anterior: this draft says almost the same as your previous message. Never send two almost equal '
        + 'messages in a row: answer only what the guest just wrote, with what is new, shorter; do not re-ask what they already told you'];
      reasonsSeen.push('casi_igual_al_anterior');
      logger.info('[writer] candidate_near_duplicate', { attempt });
      casiIgualValido = { text: written.text, presentation_source: 'llm_written', attempts: attempt, presented_codes: null,
        send_photos: written.send_photos || [], model: written.model, usage: written.usage };
      continue;
    }
    if (validation?.valid) {
      return { text: written.text, presentation_source: 'llm_written', attempts: attempt,
        presented_codes: conCandidatas ? written.presented_codes : null,
        send_photos: written.send_photos || [],
        failure_reasons: reasonsSeen, latency_ms: latency, model: written.model, usage: written.usage };
    }
    feedback = validation?.failure_reasons || ['validation_rejected'];
    reasonsSeen.push(...feedback);
    logger.info('[writer] candidate_rejected', { attempt, failure_reasons: feedback });
  }
  // Revision independiente (P3): si el segundo borrador fallo el validador, el primero
  // (valido, solo parecido) sigue siendo mejor que el texto del sistema.
  if (casiIgualValido) {
    return { ...casiIgualValido, failure_reasons: reasonsSeen, latency_ms: latency };
  }
  // El texto del sistema tampoco puede ser el mismo que la persona no entendio.
  // Solo sin contenido nuevo que la persona deba ver (sin candidatas, bloque de precios ni texto
  // aprobado palabra por palabra) y sin repetir la misma aclaracion.
  const aclaracion = textoAclarar(language || interpretation?.language);
  if (repeticion.confundida && !conCandidatas && !packet?.price_presentation && packet?.fixed_text !== true
    && repiteAnterior(fallback.text, repeticion.previas, UMBRAL_RESPALDO) && !repiteAnterior(aclaracion, repeticion.previas)) {
    return { ...fallback, text: aclaracion, presentation_source: 'aclaracion_por_repeticion',
      presented_codes: null, attempts: 2, failure_reasons: reasonsSeen, latency_ms: latency };
  }
  // PRUEBAS CON CLIENTES SIMULADOS (2026-11-11, H3): el texto del sistema salia en el
  // 13 % de los turnos, largo y en espanol aunque la persona escribiera en ingles. Antes
  // de enviarlo, UNA reescritura acotada: el mismo contenido, mas corto y en su idioma,
  // sin agregar nada; el validador del PMS la revisa igual. Si no pasa, sale el texto
  // del sistema como siempre. No aplica con texto aprobado palabra por palabra,
  // candidatas o bloque de precios (esos van literales), ni si el redactor no respondio.
  const idioma = language || interpretation?.language || 'es';
  const huboRechazo = feedback != null;
  if (huboRechazo && packet?.fixed_text !== true && !conCandidatas && !packet?.price_presentation
    && (idioma === 'en' || String(fallback.text).length > SUELO_LARGO)) {
    const r = await reescribirSuelo({ provider, timeoutMs, texto: fallback.text, guestText, idioma, marca: marcaTurno });
    latency += r.latency_ms || 0;
    if (r.text && !repiteAnterior(r.text, repeticion.previas.slice(0, 1))) {
      try {
        const v = await pms.validateAuthorizedResponse({ packet: paqueteParaValidar(packet, paqueteTurno, r.text), candidate_text: r.text });
        if (v?.valid) {
          return { text: r.text, presentation_source: 'deterministic_rewritten', attempts: 3, presented_codes: null, send_photos: [],
            failure_reasons: reasonsSeen, latency_ms: latency, model: r.model, usage: r.usage };
        }
        reasonsSeen.push(...(v?.failure_reasons || ['validation_rejected']).map((x) => `reescritura:${x}`));
      } catch (error) {
        reasonsSeen.push('reescritura:validation_call_error');
      }
    }
  }
  return { ...fallback, presentation_source: 'deterministic_after_rejection', attempts: 2,
    failure_reasons: reasonsSeen, latency_ms: latency };
}

// Reescritura acotada del texto del sistema (H3, 2026-11-11). No ve el paquete ni la
// conversacion: solo el texto aprobado y el mensaje de la persona. No puede agregar nada.
const SUELO_LARGO = 450;
// (REESCRITURA_SYSTEM: ver lib/pilot/llm/instrucciones/reescritura_system.txt; se importa arriba.)
const REEMPLAZOS_REESCRITURA = [
  ['from Cami (Miu La Frontera, furnished apartments in Medellín)', (m) => `from Cami (${nombreEn(m)}, furnished lodging${lugarEn(m)})`],
  ['every apartment code exactly (e.g. "LF-510")', (m) => (m.codigo_ejemplo ? `every apartment code exactly (e.g. "${m.codigo_ejemplo}")` : 'every apartment code exactly')]
];
const reescrituraSystem = conCache((marca) => adaptarTexto(REESCRITURA_SYSTEM, REEMPLAZOS_REESCRITURA, marca));
const REESCRITURA_SCHEMA = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string', maxLength: 1200 } }, required: ['reply'] };
async function reescribirSuelo({ provider, timeoutMs, texto, guestText, idioma, marca = null }) {
  const startedAt = Date.now();
  try {
    const response = await provider.structured({ schema: REESCRITURA_SCHEMA, system: reescrituraSystem(marca).replace('LANGUAGE', idioma === 'en' ? 'en' : 'es'),
      // El examen del 11-dic no midió esta reescritura: sigue sin esfuerzo fijado.
      input: `GUEST MESSAGE:\n${String(guestText || '').slice(0, 800)}\n\nORIGINAL:\n${texto}`, tools: [], timeoutMs, effort: null });
    const reply = String(response?.output?.reply || '').trim();
    return { text: reply || null, usage: response?.usage || null, latency_ms: Date.now() - startedAt, model: provider.model || null };
  } catch (error) {
    return { text: null, latency_ms: Date.now() - startedAt };
  }
}

module.exports = { writeGuestReply, resolveWrittenReply, buildWriterInput, frasesYaDichas, writerViewOfPacket,
  REGLA_NO_REPETIR_0745, WRITER_SYSTEM_PROMPT, WRITER_SCHEMA, insertarBloquePrecios, PRICE_PLACEHOLDER,
  // Cami multipropiedad (P6)
  writerSystemPrompt, reescrituraSystem, marcaDelTurno, REEMPLAZOS_WRITER, REEMPLAZOS_REESCRITURA, REESCRITURA_SYSTEM };
