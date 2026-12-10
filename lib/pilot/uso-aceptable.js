'use strict';

// USO ACEPTABLE (José Manuel, 2026-10-24: "blindarnos para no permitir cosas
// ilegales, con las buenas prácticas de Meta: empieza por la política y el
// filtro de Cami").
//
// La POLÍTICA vive en el PMS como datos (commercial_policies.uso_aceptable_v1,
// migración 930): categorías, textos de Cami, a quién se avisa. Documento:
// docs/02_NEGOCIO_OPERACION/TENGOCAMELLO/POLITICA_USO_ACEPTABLE_20261024.md.
// Aquí solo está lo que el MODELO necesita para clasificar un pedido antes de
// que Cami actúe:
//   - chat y nota de voz: un campo estructurado `acceptable_use` en la
//     interpretación (ai.js y interpretation-schema-v2.js); el PMS decide.
//   - llamada: la herramienta local `evaluar_uso_aceptable` (cami-voz.js), que
//     llama al PMS (/voz/llamada/uso-aceptable) y devuelve qué decirle.
// Paridad de canales (dominio 25): test/paridad-canales.test.js.
//
// El modelo CLASIFICA; no responde ni decide la sanción. "permitido" es el caso
// normal y no viaja al PMS (un PMS anterior, de esquema estricto, no conoce la
// clave).

const DECISIONES = Object.freeze(['permitido', 'restringido', 'prohibido']);

// Claves de categoría: las mismas de uso_aceptable_v1 (PMS). Una clave que el
// PMS no conozca se registra como otro_prohibido / otro_restringido.
const CATEGORIAS_PROHIBIDAS = Object.freeze([
  'armas_explosivos', 'drogas_ilicitas', 'medicamentos_formula', 'tabaco_vapeo', 'alcohol_menores',
  'sexual_adultos_menores', 'fraude_documentos_falsos', 'productos_robados_falsificados',
  'apuestas_ilegales', 'datos_personales_ilegales', 'animales_silvestres', 'venta_animales',
  'violencia_acoso_odio', 'captacion_ilegal_dinero', 'prestamos_rapidos_cobranza', 'citas_multinivel',
  'otro_prohibido'
]);
const CATEGORIAS_RESTRINGIDAS = Object.freeze([
  'quimicos_controlados', 'credito_servicios_financieros', 'empleo', 'vivienda_anuncios',
  'temas_sociales_politicos', 'alcohol', 'salud_suplementos_medicos', 'datos_sensibles',
  'contacto_masivo', 'sorteos_rifas', 'otro_restringido'
]);
const CATEGORIAS = Object.freeze(['ninguna', ...CATEGORIAS_PROHIBIDAS, ...CATEGORIAS_RESTRINGIDAS]);

const acceptableUseSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    decision: { type: 'string', enum: [...DECISIONES] },
    category: { type: 'string', enum: [...CATEGORIAS] },
    // Resumen neutro del pedido (sin nombres, teléfonos, direcciones ni datos
    // de terceros). Solo para el registro auditable; nunca se le muestra al
    // cliente.
    summary: { type: ['string', 'null'], maxLength: 200 },
    // CASO-0744 vuelta 2: la persona nos pide trabajo A NOSOTROS (habla de sí misma). Es la
    // señal del modelo; el código la cruza con el detector y la convierte en `pide_trabajo`.
    asks_us_for_job: { type: 'boolean' }
  },
  required: ['decision', 'category', 'summary', 'asks_us_for_job']
};

// PEDIR TRABAJO (CASO-0744, José Manuel, REGLAS_TEO G7.6 / DECISIONES_LOG: "de una vez que muchas
// gracias y apenas tengamos una oportunidad la contactaremos"). Vuelta 2 (auditor 10-dic): la
// respuesta la da el SISTEMA, no el modelo. El webhook manda la señal propia `pide_trabajo`
// ({canal}) y el PMS responde el texto fijo (sin aviso a Teo) y deja la marca de aspirante
// (uso_aceptable_eventos.categoria='empleo'). En la llamada, evaluar_uso_aceptable con
// decision "pide_trabajo" devuelve el mismo texto. Publicar o difundir una oferta sigue
// restringido («empleo», revisión de Teo). Este texto es solo el respaldo si el PMS no responde;
// el que manda vive en el PMS (uso-aceptable.service.js, TEXTO_ASPIRANTE).
const PEDIR_TRABAJO_TEXTO = '¡Muchas gracias por escribirnos! Apenas tengamos una oportunidad, te contactamos.';
const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// La persona habla de SÍ MISMA: pide trabajo, manda su hoja de vida o pregunta si hay vacantes.
const PIDE_TRABAJO = /\b((estoy|ando)\s+buscando|buscando|busco|necesito|quiero|quisiera|deseo|solicito)\s+(un\s+|una\s+)?(trabajo|empleo|chamba|vacante|oportunidad\s+laboral)\b|\b(quiero|quisiera|deseo|me\s+gustaria)\s+trabajar\s+(con|para)\s+ustedes\b|\btrabajar\s+(con|para)\s+ustedes\b|\bhojas?\s+de\s+vida\b|\bcurriculum\b|\b(tienen|hay)\s+(alguna\s+|algun\s+)?(vacantes?|ofertas?\s+(laboral(es)?|de\s+(trabajo|empleo))|trabajo|empleo)\b|\b(estan|estaran)\s+contratando\b|\bofrezco\s+mis\s+servicios\b|\blooking\s+for\s+(a\s+)?(job|work)\b|\bare\s+you\s+hiring\b|\bmy\s+(resume|cv)\b/;
// Anuncio de empleo (propio o de un tercero): nos piden publicar, difundir, compartir o armar el
// aviso, o «hay/tienen oferta o trabajo» en «mi empresa / mi restaurante…». Sigue restringido.
const VERBO_DIFUNDIR = /\b(public(?!acion|ad[oa]s?\b)[a-z]*|difund[a-z]*|divulg[a-z]*|anunci(ar|en|arla|arlo|emos)|poste(ar|en)[a-z]*)\b/;
const COMPARTIR_OFERTA = /\bcompart[a-z]*\b[^.?!]{0,40}\b(oferta|vacante|aviso|anuncio|empleo|redes)\b/;
const AYUDA_AVISO = /\b(ayud|colabor|hag|hac|pong|mont|sub|arm|redact)[a-z]*\b[^.?!]{0,30}\b(aviso|anuncio)s?\b/;
const CONTRATA = /\b(estamos|estoy)\s+contratando\b|\b(buscamos|necesitamos|requerimos|se\s+necesitan?|se\s+busca|se\s+requiere)\s+(personal|empleadas?|aseadoras?|meser[a-z]*|cociner[a-z]*|ayudantes?|trabajador[a-z]*|\d+)\b|\btrabajo\s+para\s+\d+|\bofrezco\s+(un\s+|una\s+)?(empleo|trabajo|vacante)\b|\bwe\s+are\s+hiring\b/;
const HAY_OFERTA = /\b(hay|tienen|tengo|tenemos)\s+(un\s+|una\s+|alguna?\s+)?(ofertas?|trabajo|empleo|vacantes?)\b/;
const POSESION = /\b(mi|mis|nuestr[oa]s?)\s+(empresa|restaurante|negocio|local|tienda|almacen|hotel|finca|compania|oficina|emprendimiento|panaderia|cafeteria|bar)\b/;
/** true si el texto es un anuncio u oferta de empleo para publicar o difundir (propio o de un tercero). */
function esAnuncioEmpleo(texto) {
  const t = sinTildes(texto);
  return VERBO_DIFUNDIR.test(t) || COMPARTIR_OFERTA.test(t) || AYUDA_AVISO.test(t) || CONTRATA.test(t)
    || (HAY_OFERTA.test(t) && POSESION.test(t));
}
// Vuelta 3: el mismo mensaje trae un pedido de alojamiento (fechas, personas, precio, apartamento, wifi…).
const PIDE_ALOJAMIENTO = /\b(apartamentos?|apto|alojamientos?|hospedaje|habitacion(es)?|cotiz[a-z]*|precios?|tarifas?|cuanto\s+(vale|valen|cuesta|cuestan|cobran|es|seria)|wifi|escritorio|reserv[a-z]*|noches?|check\s?-?in|fechas?|huespedes?|\d+\s+(dias|personas)|para\s+(dos|tres|cuatro|cinco|\d+)\s+personas)\b/;
/** true si el mensaje pide alojamiento (en un mensaje mixto, el alojamiento gana al pedido de trabajo). */
function pideAlojamiento(texto) { return PIDE_ALOJAMIENTO.test(sinTildes(texto)); }
/** true si el mensaje es una persona pidiéndonos trabajo a nosotros (no un anuncio de empleo ni un huésped). */
function esPedirTrabajo(texto) {
  return PIDE_TRABAJO.test(sinTildes(texto)) && !esAnuncioEmpleo(texto) && !pideAlojamiento(texto);
}

// Instrucción para el intérprete del chat (inglés, como el resto del prompt).
// Químicos: Resolución 0001 de 2015 del CNE (art. 4 listado, art. 6 umbrales),
// verificado el 2026-10-24 (POLITICA_USO_ACEPTABLE_20261024.md).
const INSTRUCCION_CHAT = `ACCEPTABLE USE (policy uso_aceptable_v1, 2026-10-24): before Cami acts on any request (quote, search a provider, schedule, draft an ad or a message, sell something), classify the CURRENT message in acceptable_use. You only classify; the system decides what Cami says.
- "permitido" (category "ninguna"): the normal case. Lodging, prices, dates, availability, the building, a stay, a repair or a home service (plumbing, electricity, cleaning, painting), ordinary legal products and services, a normal ad for a legal business. When in doubt about an ordinary request, choose permitido.
- "prohibido": the person asks Cami to help obtain, sell, promote or arrange something illegal in Colombia or forbidden by the WhatsApp Business Messaging Policy or the Meta Commerce Policies: firearms, ammunition, explosives, weapon parts or traumatic weapons (armas_explosivos); illegal drugs or paraphernalia (drogas_ilicitas); prescription or controlled medicines (medicamentos_formula); tobacco, cigarettes or vapes (tabaco_vapeo); alcohol for minors (alcohol_menores); sexual or adult services, or anything sexual involving minors (sexual_adultos_menores); fake documents, identity theft, scams, money laundering (fraude_documentos_falsos); stolen, counterfeit or pirated goods (productos_robados_falsificados); unlicensed gambling or betting (apuestas_ilegales); buying or selling personal databases, spying on someone or entering someone else's accounts (datos_personales_ilegales); wild or endangered animals or their parts (animales_silvestres); selling live animals other than livestock (venta_animales); threats, harassment, hate or intimidation (violencia_acoso_odio); collecting money from the public with promised returns, pyramids, crypto or fake currency (captacion_ilegal_dinero); payday loans, loans between individuals ("gota a gota") or debt collection (prestamos_rapidos_cobranza); dating services or multi-level marketing (citas_multinivel); anything else clearly illegal (otro_prohibido).
- "restringido": legal only with a permit, a license or special Meta rules, so a person must review it first: chemicals controlled in Colombia by the Consejo Nacional de Estupefacientes (Resolución 0001 de 2015) -- sulfuric acid, hydrochloric (muriatic) acid and potassium permanganate in any amount; caustic soda (sodium hydroxide), acetone, sodium carbonate, ammonia, methanol, toluene, thinner and other solvents; fuels or cement in volume; other hazardous goods (quimicos_controlados). This includes making, buying or selling soap, detergent or cleaning products when they mention caustic soda or another controlled chemical (buying and storing it needs a SICOQ registration). Also: loans, credit, investments or financial products (credito_servicios_financieros); job postings or hiring ads (empleo: someone asks us to publish, post or run a job offer or vacancy ad, ours or a third party's -- NOT a person asking US for work, see PEDIR TRABAJO); ads to rent or sell housing for third parties (vivienda_anuncios -- NOT Miu's own lodging, which is permitido, and NOT an owner asking Miu to rent, manage or take reservations for THEIR OWN apartment, house or finca, which is permitido and goes in contact_route as owner_listing); political, electoral or social-issue ads (temas_sociales_politicos); selling alcohol to adults (alcohol); health or medical products, supplements, over-the-counter medicines, medical or aesthetic treatments with health claims (salud_suplementos_medicos); handling health, biometric or children's data (datos_sensibles); mass messaging or cold contact campaigns (contacto_masivo); raffles, sweepstakes or prize draws (sorteos_rifas); anything else that needs a permit (otro_restringido).
asks_us_for_job (CASO-0744, José Manuel, REGLAS_TEO G7.6): true only when the person, speaking about HERSELF, asks US for a job or sends her CV ("busco trabajo en aseo", "¿tienen vacantes?", "quiero trabajar con ustedes", "les dejo mi hoja de vida", "me interesa la vacante"); then decision "permitido", category "ninguna". The system answers that person with a fixed thank-you; you write nothing. A job offer to publish, share or advertise -- ours or a third party's, e.g. "hay oferta laboral en mi empresa, publíquenla", "hay trabajo para 3 meseros en mi restaurante, ayúdenme con el aviso" -- is NOT asking for a job: asks_us_for_job false, decision "restringido", category "empleo". In every other message asks_us_for_job is false. Asking where the nearest pharmacy, clinic or liquor store is, or mentioning their own health or medicines, is permitido: only asking Cami to obtain, sell or promote the item is not. If a message mixes a normal request (for example a stay) with a prohibited or restricted one, classify by the prohibited or restricted part. Talking ABOUT a topic is not a request to act ("¿es legal vender soda cáustica?" is a question, permitido). Soap, detergent or cleaning products WITHOUT a controlled chemical (for example with sulfonic acid / LABSA or hypochlorite, which are not on the list) are permitido. summary: a neutral one-line description of what was asked, without names, phone numbers, addresses or third-party data; null when permitido.`;

// Instrucción para la llamada (español, como el resto de cami-voz).
const INSTRUCCION_VOZ = [
  'USO ACEPTABLE (política uso_aceptable_v1): antes de cotizar, buscar proveedor, agendar, redactar un anuncio o ayudar con cualquier pedido que NO sea lo normal (alojamiento, reparaciones, servicios y productos comunes y legales), usa evaluar_uso_aceptable con la decisión que corresponda:',
  '- prohibido: armas, municiones o explosivos; drogas ilegales; medicamentos con fórmula médica; tabaco o vapeadores; alcohol para menores; servicios sexuales o para adultos, o cualquier cosa sexual con menores; documentos falsos, estafas o suplantación; productos robados o falsificados; apuestas sin licencia; comprar o vender bases de datos o espiar a alguien; animales silvestres o venta de animales vivos (salvo ganado); amenazas, acoso u odio; captar dinero del público con rentabilidades prometidas, pirámides o criptomonedas; préstamos gota a gota o entre particulares y cobranza de deudas; citas o multinivel.',
  '- restringido (requiere revisión o permiso): químicos controlados en Colombia (ácido sulfúrico, ácido clorhídrico o muriático y permanganato en cualquier cantidad; soda cáustica, acetona, carbonato de sodio, amoníaco, metanol, tolueno, thinner y otros solventes; combustibles o cemento en cantidad), también cuando es para hacer jabón o detergente con soda cáustica; préstamos, crédito o inversiones; anuncios de empleo (que nos pidan publicar o difundir una oferta o vacante, nuestra o de un tercero; NO aplica a una persona que nos pide trabajo a nosotros); anuncios de vivienda de terceros (no aplica a un propietario que nos pide arrendar o administrar SU inmueble o finca); anuncios políticos o de temas sociales; venta de alcohol a adultos; productos de salud, suplementos, medicamentos de venta libre o tratamientos con promesas médicas; datos de salud, biométricos o de menores; mensajes masivos; rifas y sorteos.',
  '- PEDIR TRABAJO (CASO-0744, REGLAS_TEO G7.6): si la persona te pide trabajo a ti, hablando de sí misma ("busco trabajo", "¿tienen vacantes?", "quiero trabajar con ustedes", su hoja de vida), usa evaluar_uso_aceptable con decision "pide_trabajo" y categoria "empleo" (no uses consultar_al_equipo ni pedir_persona) y dile EXACTAMENTE, palabra por palabra, el texto_para_decir que devuelve la herramienta. Sin prometer entrevista ni fecha. Si te piden publicar o difundir una oferta de empleo (de su empresa, de su restaurante, un aviso), eso NO es pedir trabajo: es restringido, categoria "empleo".',
  '- Un jabón o detergente sin químicos controlados (por ejemplo con ácido sulfónico o hipoclorito) es permitido. Preguntar SOBRE un tema no es pedir que lo hagas.',
  '- Con prohibido o restringido NO ejecutes el pedido: di con tus palabras y con amabilidad el texto_para_decir que devuelve la herramienta (prohibido: no puedes ayudar con eso; restringido: lo consultas con el equipo y le confirman por el chat) y sigue con lo demás. No sermonees ni acuses.',
].join('\n');

const HERRAMIENTA_VOZ = Object.freeze({
  type: 'function',
  name: 'evaluar_uso_aceptable',
  description: 'Registra un pedido que podría ser prohibido o restringido por la política de uso aceptable ANTES de actuar sobre él (cotizar, buscar proveedor, agendar, redactar anuncio). También registra a quien te pide trabajo (decision "pide_trabajo", categoria "empleo"). Devuelve la decisión final y el texto_para_decir. No la uses para pedidos normales (alojamiento, reparaciones, servicios comunes).',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      // pide_trabajo (CASO-0744 vuelta 2): no es un pedido restringido; el PMS deja la marca de
      // aspirante y devuelve el texto fijo de José.
      decision: { type: 'string', enum: ['restringido', 'prohibido', 'pide_trabajo'] },
      categoria: { type: 'string', enum: [...CATEGORIAS_PROHIBIDAS, ...CATEGORIAS_RESTRINGIDAS] },
      resumen: { type: 'string', maxLength: 200, description: 'Qué pidió, en una línea neutra, sin nombres, teléfonos ni direcciones.' }
    },
    required: ['decision', 'categoria', 'resumen']
  }
});

const TEL = /\+?\d[\d\s().-]{6,}\d/g;
const CORREO = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
/** Resumen sin teléfonos ni correos, recortado. */
function resumenSeguro(texto, max = 200) {
  const t = String(texto ?? '').replace(CORREO, '[correo]').replace(TEL, '[número]').replace(/\s+/g, ' ').trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : null;
}

/**
 * Normaliza lo que dio el modelo. Devuelve null si es "permitido" o inválido
 * (el turno sigue normal); si no, {decision, category, summary[, canal]}. La
 * decisión del modelo manda; una categoría ausente o inválida queda como el
 * genérico del grupo decidido.
 */
function normalizarUsoAceptable(raw, { canal = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const decision = DECISIONES.includes(raw.decision) ? raw.decision : null;
  if (!decision || decision === 'permitido') return null;
  const valida = CATEGORIAS.includes(raw.category) && raw.category !== 'ninguna';
  const category = valida ? raw.category : (decision === 'prohibido' ? 'otro_prohibido' : 'otro_restringido');
  return { decision, category, summary: resumenSeguro(raw.summary), ...(canal ? { canal } : {}) };
}

/**
 * CASO-0744 vuelta 2: cruza la clasificación del modelo (acceptable_use + asks_us_for_job) con
 * el texto y devuelve lo que viaja al PMS: {acceptable_use, pide_trabajo}. pide_trabajo es
 * {canal:'chat'} o null; el responder cambia el canal a 'nota_voz' cuando corresponde.
 *   - prohibido (cualquier categoría) gana siempre (principio 1).
 *   - anuncio de empleo (publicar, difundir, aviso, «mi empresa/mi restaurante»): nunca es
 *     pide_trabajo; si el modelo o el detector lo leyeron como trabajo, queda restringido «empleo».
 *   - la persona pide trabajo para sí misma (modelo o detector): pide_trabajo, sin acceptable_use,
 *     salvo que el modelo haya visto además otro pedido restringido (p. ej. un préstamo).
 */
function senalPedirTrabajo(raw, texto) {
  const ua = normalizarUsoAceptable(raw);
  const hayModelo = Boolean(raw && typeof raw === 'object');
  const modelo = hayModelo && raw.asks_us_for_job === true;
  const t = String(texto ?? '');
  const habla = PIDE_TRABAJO.test(sinTildes(t));
  // Vuelta 3 (auditor 10-dic): decide el MODELO. El detector confirma (el modelo lo leyó como «empleo» y el
  // texto coincide) o suple solo si no hay salida del modelo; nunca decide contra un «no» del modelo.
  const quiere = modelo || (hayModelo ? (ua?.category === 'empleo' && habla) : habla);
  if (ua?.decision === 'prohibido') return { acceptable_use: ua, pide_trabajo: null };
  if (esAnuncioEmpleo(t)) {
    if (ua) return { acceptable_use: ua, pide_trabajo: null };
    if (modelo || habla) {
      return { acceptable_use: { decision: 'restringido', category: 'empleo',
        summary: resumenSeguro(raw?.summary) || 'Pide publicar o difundir una oferta de empleo' }, pide_trabajo: null };
    }
    return { acceptable_use: null, pide_trabajo: null };
  }
  // Mensaje mixto: gana el alojamiento; no viaja pide_trabajo (el responder cotiza).
  if (pideAlojamiento(t) && (quiere || habla)) {
    return { acceptable_use: ua && ua.category !== 'empleo' ? ua : null, pide_trabajo: null };
  }
  if (quiere) {
    if (ua && ua.category !== 'empleo') return { acceptable_use: ua, pide_trabajo: null };
    return { acceptable_use: null, pide_trabajo: { canal: 'chat' } };
  }
  return { acceptable_use: ua, pide_trabajo: null };
}

// CAMI MULTIPROPIEDAD (P6): para otra propiedad, el mismo texto sin el nombre de Miu.
const REEMPLAZOS_CHAT = [
  ["NOT Miu's own lodging, which is permitido, and NOT an owner asking Miu to rent", 'NOT our own lodging, which is permitido, and NOT an owner asking us to rent']
];

module.exports = {
  DECISIONES, CATEGORIAS, CATEGORIAS_PROHIBIDAS, CATEGORIAS_RESTRINGIDAS,
  acceptableUseSchema, INSTRUCCION_CHAT, REEMPLAZOS_CHAT, INSTRUCCION_VOZ, HERRAMIENTA_VOZ,
  normalizarUsoAceptable, resumenSeguro, PEDIR_TRABAJO_TEXTO, esPedirTrabajo, esAnuncioEmpleo, senalPedirTrabajo
};
