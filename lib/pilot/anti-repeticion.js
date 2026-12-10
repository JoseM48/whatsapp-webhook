'use strict';

// CAMI NO REPITE LO MISMO CUANDO NO LE ENTENDIERON (caso Walter, lead 368, 2026-11-11;
// GO de José Manuel al rediseño de comunicaciones, paquete 3 "se equivoca menos").
//
// Walter preguntó tres veces si el valor era por mes o por el año ("ok mes a mes cuanto
// tendria que pagar ??", "estoy hablando pagando mensual", "no el año") y Cami le mandó
// tres veces casi el mismo texto. La regla del lead 131 (m0-closed-pilot.js,
// textoCasiIgual) solo frena una repetición en ráfaga, cuando el huésped todavía no
// había visto el mensaje; aquí el huésped SÍ lo vio y no le sirvió.
//
// Funciones puras. Las usan el redactor (writer.js: regenerar o aclarar) y la prueba del
// examen (examen/afirmaciones.js: "no repite"). Mismo criterio en los dos lados.

const VACIAS = new Set(('de la el los las un una unos unas y o a en con por para que se te me mi tu tus su sus lo le les ' +
  'es son sera seria esta estan esto eso este ese al del como mas muy ya si no hay hoy aqui ahi cuando donde quien ' +
  'the a an and or of to in on for is are be it you your we our this that with').split(/\s+/));

function normalizar(texto) {
  return String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Palabras de contenido (3+ letras, sin vacías) y cifras completas ("3.100.000" -> "3100000"). */
function palabrasContenido(texto) {
  const crudo = String(texto || '');
  const cifras = (crudo.match(/\d[\d.,]*\d|\d/g) || []).map((c) => c.replace(/[.,]/g, ''));
  const palabras = normalizar(crudo.replace(/\d[\d.,]*\d|\d/g, ' ')).split(' ').filter((w) => w.length >= 3 && !VACIAS.has(w));
  return new Set([...palabras, ...cifras]);
}

/** Jaccard de palabras de contenido (0 a 1). */
function similitud(a, b) {
  const A = palabrasContenido(a), B = palabrasContenido(b);
  if (!A.size || !B.size) return 0;
  let comun = 0;
  for (const w of A) if (B.has(w)) comun += 1;
  return comun / (A.size + B.size - comun);
}

// Umbral medido con el caso Walter: sus tres respuestas repetidas dan 0,69 a 0,86 entre
// sí; una explicación distinta con la misma cifra queda por debajo de 0,45.
const UMBRAL_REPETIDO = 0.6;
// El texto fijo del sistema (respaldo) repite la misma estructura con otras palabras que las del
// redactor: frente a quien no entendió basta 0,45 (Walter: 0,51; respuestas distintas, < 0,42).
const UMBRAL_RESPALDO = 0.45;
/** El texto nuevo dice lo mismo que el anterior (aunque cambien algunas palabras). */
function casiDuplicado(anterior, nuevo, umbral = UMBRAL_REPETIDO) {
  const a = normalizar(anterior), b = normalizar(nuevo);
  if (!a || !b) return false;
  if (a === b) return true;
  // Textos muy cortos ("Con gusto"): solo cuenta si son iguales.
  if (palabrasContenido(anterior).size < 4 || palabrasContenido(nuevo).size < 4) return false;
  return similitud(anterior, nuevo) >= umbral;
}

// Señales de que la persona no entendió o corrige lo que Cami entendió.
const SENALES = [
  /\bno (te |le )?entiend/, /\bno entendi/, /\bno comprendo/, /\bno me (quedo|queda) claro/, /\bcomo asi\b/,
  /\bno es (lo que|eso)\b/, /\beso no (es|fue) lo que\b/, /\bte estoy preguntando\b/, /\bya te pregunte\b/, /\bestoy hablando\b/,
  /\bme refiero\b/, /\bno el ano\b/, /\bno por el ano\b/, /\bpero cuanto\b/, /\bsigo sin\b/, /\bno me respond/,
  /\bwhat do you mean\b/, /\bi (don t|do not) understand\b/, /\bthat s not what\b/, /\bi mean\b/
];
// Palabras del valor o del periodo: la duda del caso Walter (¿al mes o por el año?).
const PERIODO_O_VALOR = /\b(cuanto|cuantos|precio|valor|costo|cuesta|pagar|pago|pagando|mes|meses|mensual|mensuales|ano|anos|anual|total|noche|noches|semana|semanal|how much|price|month|monthly|year)\b/;
/** El mensaje de la persona señala que no entendió o que Cami no le respondió lo que preguntó. */
function senalConfusion(texto) {
  const crudo = String(texto || '');
  if (/^\s*[?¿]+\s*$/.test(crudo)) return true;
  const t = normalizar(crudo);
  if (!t) return false;
  // "??" insistiendo sobre el valor o el periodo (no un "Hola??" ni un "Disponible??").
  if (/\?\s*\?/.test(crudo) && PERIODO_O_VALOR.test(t)) return true;
  if (SENALES.some((re) => re.test(t))) return true;
  // Corrección corta del periodo o del valor: "no, mensual", "no el año", "no, por mes".
  return /^no\b/.test(t) && t.split(' ').length <= 4 && PERIODO_O_VALOR.test(t);
}

/** Mensajes de Cami más recientes del transcript (lo último primero). */
function ultimasDeCami(transcript = [], n = 2) {
  return (Array.isArray(transcript) ? transcript : []).filter((t) => t && t.role !== 'guest' && t.role !== 'human' && String(t.text || '').trim())
    .slice(-n).reverse().map((t) => String(t.text));
}

const CORTESIAS = new Set(['gracias', 'muchas gracias', 'ok', 'okay', 'listo', 'si', 'no', 'vale', 'perfecto', 'dale', 'hola', 'buenas', 'bueno',
  'buenos dias', 'buenas tardes', 'buenas noches', 'hola buenas', 'hola buenos dias', 'hola buenas tardes', 'thanks', 'thank you', 'yes']);
/** La persona repite (casi igual) algo que ya había preguntado en sus últimos mensajes. */
function repitePregunta(texto, transcript = []) {
  const previos = (Array.isArray(transcript) ? transcript : []).filter((t) => t && t.role === 'guest').slice(-4).map((t) => String(t.text || ''));
  const actual = String(texto || '');
  const n = normalizar(actual);
  // Igual a algo que ya escribió ("Por mes" dos veces), salvo cortesías ("gracias", "ok").
  // Un número suelto ("1") es una elección de un menú, no una repregunta.
  if (!n || n.length < 3 || /^\d+$/.test(n) || CORTESIAS.has(n)) return false;
  if (previos.some((p) => normalizar(p) === n)) return true;
  if (palabrasContenido(actual).size < 2) return false;
  return previos.some((p) => palabrasContenido(p).size >= 2 && similitud(p, actual) >= 0.7);
}

/** Estado del turno para el redactor: si la persona no entendió y cuál fue lo último que dijo Cami. */
function estadoRepeticion({ guestText, transcript }) {
  const previas = ultimasDeCami(transcript, 2);
  const confundida = senalConfusion(guestText) || repitePregunta(guestText, transcript);
  return { confundida, previas, ultima: previas[0] || null };
}

/** El texto repite alguno de los últimos mensajes de Cami. */
function repiteAnterior(texto, previas = [], umbral = UMBRAL_REPETIDO) {
  return previas.some((p) => casiDuplicado(p, texto, umbral));
}

// Lo que la persona YA leyó en el último mensaje no se le exige al redactor otra vez cuando no
// entendió (caso Walter: el paquete pedía de nuevo fechas, "tarifa de referencia" y "lista de
// espera", y el validador rechazaba toda explicación corta, así que salía otra vez el mismo
// texto). Solo se relajan las OBLIGACIONES de decir algo (required_facts con patrones que ya se
// cumplen en ese mensaje, y fechas que ya están en él); los permisos de cifras, fechas y
// apartamentos no cambian: el validador del PMS sigue siendo la última palabra.
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function fechaEnTexto(texto, formatted) {
  const t = normalizar(texto);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(formatted || ''));
  if (!iso) return Boolean(formatted) && t.includes(normalizar(formatted));
  const dia = Number(iso[3]), mes = MESES[Number(iso[2]) - 1];
  return String(texto || '').includes(formatted) || new RegExp(`(?:^| )${dia} de ${mes}(?: |$)`).test(t);
}
function paqueteSinLoYaDicho(packet, ultima) {
  if (!packet || !ultima) return packet;
  const yaDicho = (f) => {
    const patrones = (f?.patterns || []).map((src) => { try { return new RegExp(src, 'i'); } catch { return null; } }).filter(Boolean);
    return patrones.length > 0 && patrones.some((re) => re.test(String(ultima)));
  };
  return { ...packet,
    required_facts: (packet.required_facts || []).filter((f) => !yaDicho(f)),
    dates: (packet.dates || []).map((d) => (d && d.required !== false && fechaEnTexto(ultima, d.formatted) ? { ...d, required: false } : d)) };
}

// Último recurso cuando ni el redactor ni el texto del sistema salen distintos: una
// pregunta con opciones, sin cifras ni promesas (José Manuel, 2026-11-11: no reenviar lo mismo).
const TEXTO_ACLARAR = {
  es: 'Perdona, creo que no me expliqué bien. ¿Qué parte te aclaro: cuánto pagas y cada cuánto, las fechas o cómo se reserva?',
  en: "Sorry, I don't think I explained it well. What should I clarify: how much you pay and how often, the dates, or how to book?"
};
// Hechos que acompañan una cifra (qué es ese valor): si la respuesta trae una cifra, se exigen
// aunque ya se hayan dicho (revisión independiente 2026-11-11, P2).
const CALIFICA_CIFRA = /(reference|referencia|no_real_money|anticipo|deposit|sin_bloqueo|poliza|policy|separacion|tarifa|price|precio|oferta)/i;
const TIENE_CIFRA = /(?:\$|cop)\s?\d|\b\d{1,3}(?:[.,]\d{3})+\b/i;
const presenteCifra = (texto, f) => String(texto).includes(f) || (/^COP /.test(String(f)) && String(texto).includes(`$${String(f).slice(4)}`));
// Una cifra marcada `required:false` (CASO-0745) no se exige: se quita del paquete que valida el PMS
// si el texto no la trae; si la trae, vuelve exacta (el validador sigue siendo la última palabra).
function sinCifrasOpcionalesAusentes(paquete, texto) {
  const numeros = paquete.numbers || [];
  if (!numeros.some((n) => n && n.required === false)) return paquete;
  return { ...paquete, numbers: numeros.filter((n) => !(n && n.required === false && !presenteCifra(texto, n.formatted))) };
}
/** Paquete con el que se valida: el relajado, salvo los hechos que califican una cifra si el texto trae cifras. */
function paqueteParaValidar(original, relajado, texto) {
  if (!relajado || relajado === original) return relajado;
  const base = sinCifrasOpcionalesAusentes(relajado, texto);
  if (!TIENE_CIFRA.test(String(texto || ''))) return base;
  const ids = new Set((base.required_facts || []).map((f) => f.id));
  const vuelven = (original.required_facts || []).filter((f) => !ids.has(f.id) && CALIFICA_CIFRA.test(String(f.id || '')));
  return vuelven.length ? { ...base, required_facts: [...(base.required_facts || []), ...vuelven] } : base;
}
// CASO-0745 (contención, 2026-12-10): fuera del horizonte el PMS manda en CADA turno la cifra de
// referencia, los hechos `reference_quote` y `waitlist_offer` y la lista como ÚNICA pregunta; si Cami
// obedece "no la repitas", el validador rechaza y sale el texto fijo con el bloque entero. Aquí, sobre
// datos estructurados (acción del paquete, patrones de sus hechos, historial de 24 h), se relajan esas
// obligaciones cuando el bloque ya salió a esta persona o ella dijo que no; si pide el valor, nada cambia.
const ACCION_REFERENCIA = 'TARIFA DE REFERENCIA FUERA DE HORIZONTE';
const HECHOS_REFERENCIA = new Set(['reference_quote', 'waitlist_offer']);
const VENTANA_BLOQUE_MS = 24 * 60 * 60 * 1000;
// Pide el valor: pregunta por cuánto/precio, pide que se lo repitan o recuerden, o pregunta por la tarifa/el valor.
// "vale" (de acuerdo) y "la tarifa me parece alta" NO lo piden (revisión de d64dc55).
const PIDE_VALOR_TEXTO = /\b(cuanto|precio)\b|\b(repites|repiteme|recuerdas|recuerdame|me dices|dime)\b.*\b(valor|tarifa|precio)\b/;
const pideValor = (guestText) => {
  const g = normalizar(guestText);
  return PIDE_VALOR_TEXTO.test(g) || (/\?/.test(String(guestText || '')) && /\b(tarifa|valor)\b/.test(g));
};
// Rechazo o cierre de la persona (lead 524: "No, no muchas gracias", "bueno gracias", "gracias, por ahora no").
const RECHAZO = /^(no|nop|nope|ya no)( no)?( muchas)?( gracias)?( por (ahora|el momento|ahorita))?( gracias)?$|^(no gracias|no por ahora|no por el momento|no me interesa|no quiero|no deseo|no necesito)\b|^gracias por ahora no$|^bueno( muchas)? gracias$/;
// "vale / listo / dale / ok / perfecto + gracias" es cierre SOLO si el último mensaje de Cami en 24 h no terminó en pregunta
// (si terminó en pregunta, es un sí: no se relaja nada).
const CIERRE_SUAVE = /^(vale|listo|dale|ok|okay|perfecto|esta bien)( muchas)? gracias$/;
const TERMINA_EN_PREGUNTA = /\?[\s"')\]*_~\p{Extended_Pictographic}️]*$/u;
// Si Cami terminó en OTRA pregunta ("¿Viajas con mascota?"), un "no" la responde: solo cuenta el desinterés dicho
// con todas las letras. Las preguntas propias son la lista de espera y "¿Te busco otras fechas u otro apartamento?".
const PREGUNTA_PROPIA = /lista de espera|\b(anoto|anote|anotamos|anotarte)\b|otras fechas|otro apartamento/;
const DESINTERES_EXPLICITO = /\b(no me interesa|por ahora no|no por ahora|no por el momento)\b/;
// Texto fijo de respaldo tras un rechazo: aprobado por Teo de Inicio el 2026-12-10 12:59 (El Alma, principios 5 y 6).
const DESPEDIDA_0745 = 'Con gusto. Si cambias de planes, aquí estoy para ayudarte.';
// Texto fijo de respaldo sin rechazo: aprobado por José para este Caso (DECISIONES_LOG 2026-12-10 11:11).
const REMITE_0745 = '¿Te busco otras fechas u otro apartamento?';
const RESUMEN_0745 = {
  rechazo_ofrecido: 'La persona dijo que no y ya se le dio la tarifa de referencia y se le ofreció la lista de espera: despídete cordial y deja la puerta abierta, sin volver a ofrecer la lista ni repetir la tarifa. '
    + 'La frase de ejemplo es solo un ejemplo para el modelo, no un texto fijo: «Con gusto. Si cambias de planes, aquí estoy para ayudarte». No hay cotización ni pago.',
  rechazo_nuevo: 'La persona dijo que no y todavía no se le había ofrecido nada: ofrécele UNA alternativa (otras fechas u otro apartamento) y después despídete cordial. No repitas la tarifa de referencia. No hay cotización ni pago.',
  ya_enviado: 'La tarifa de referencia y la oferta de la lista de espera ya se le dieron a esta persona en las últimas 24 h: no las repitas ni vuelvas a ofrecer la lista como pregunta. '
    + 'Responde lo que dijo o preguntó ahora; si pide el valor otra vez, dilo (la cifra de referencia sigue autorizada). No hay cotización ni pago.'
};
function estadoReferencia({ packet, guestText, transcript, ahora = Date.now() }) {
  if (!packet || packet.action !== ACCION_REFERENCIA) return null;
  const g = normalizar(guestText);
  if (pideValor(guestText)) return null;
  const patrones = (id, defecto) => {
    const f = (packet.required_facts || []).find((x) => x && x.id === id);
    const lista = f && Array.isArray(f.patterns) && f.patterns.length ? f.patterns : [defecto];
    return lista.map((src) => { try { return new RegExp(src, 'i'); } catch { return null; } }).filter(Boolean);
  };
  const ref = patrones('reference_quote', 'referencia'), lista = patrones('waitlist_offer', 'lista de espera');
  // Solo es "ya dicho" si trae la MISMA cifra de este turno: otra estadía u otro apartamento tiene tarifa nueva.
  const cifra = (packet.numbers || []).find((n) => n && n.id === 'referencia.tarifa')?.formatted;
  const ofrecido = (Array.isArray(transcript) ? transcript : []).some((t) => {
    if (!t || t.role !== 'cami' || !t.text || /^\[Llamada de WhatsApp/.test(String(t.text))) return false;
    const at = new Date(t.at || 0).getTime();
    if (!(at > 0 && ahora - at >= 0 && ahora - at < VENTANA_BLOQUE_MS)) return false;
    const txt = String(t.text);
    return ref.some((re) => re.test(txt)) && lista.some((re) => re.test(txt)) && (!cifra || presenteCifra(txt, cifra));
  });
  const camis = (Array.isArray(transcript) ? transcript : []).filter((t) => {
    if (!t || t.role !== 'cami' || !t.text || /^\[Llamada de WhatsApp/.test(String(t.text))) return false;
    const at = new Date(t.at || 0).getTime();
    return at > 0 && ahora - at >= 0 && ahora - at < VENTANA_BLOQUE_MS;
  }).sort((x, y) => new Date(x.at) - new Date(y.at));
  const ultima = camis.length > 0 ? String(camis[camis.length - 1].text).trim() : '';
  const ultimaEnPregunta = TERMINA_EN_PREGUNTA.test(ultima);
  const preguntaAjena = ultimaEnPregunta && !PREGUNTA_PROPIA.test(normalizar(ultima.slice(ultima.lastIndexOf('¿') + 1)));
  const rechazo = (RECHAZO.test(g) && (!preguntaAjena || DESINTERES_EXPLICITO.test(g))) || (CIERRE_SUAVE.test(g) && !ultimaEnPregunta);
  if (!ofrecido && !rechazo) return null;
  return { ofrecido, rechazo };
}
function paqueteSinReferenciaYaDada(packet, ctx) {
  const e = estadoReferencia({ packet, ...ctx });
  if (!e) return packet;
  const clave = e.rechazo ? (e.ofrecido ? 'rechazo_ofrecido' : 'rechazo_nuevo') : 'ya_enviado';
  const quitar = (arr) => (arr || []).filter((x) => !(x && HECHOS_REFERENCIA.has(x.id)));
  return { ...packet,
    required_facts: quitar(packet.required_facts),
    required_disclosures: quitar(packet.required_disclosures),
    numbers: (packet.numbers || []).map((n) => (n && n.id === 'referencia.tarifa' ? { ...n, required: false } : n)),
    allowed_moves: (packet.allowed_moves || []).filter((m) => m !== 'offer_waitlist'),
    action_result: { ...(packet.action_result || {}), action: ACCION_REFERENCIA, summary: RESUMEN_0745[clave] },
    deterministic_text: e.rechazo ? DESPEDIDA_0745 : REMITE_0745 };
}
function textoAclarar(idioma) { return idioma === 'en' ? TEXTO_ACLARAR.en : TEXTO_ACLARAR.es; }

module.exports = { normalizar, palabrasContenido, similitud, casiDuplicado, senalConfusion, ultimasDeCami, repitePregunta,
  estadoRepeticion, repiteAnterior, textoAclarar, TEXTO_ACLARAR, UMBRAL_REPETIDO, paqueteSinLoYaDicho, fechaEnTexto, UMBRAL_RESPALDO, paqueteParaValidar,
  paqueteSinReferenciaYaDada, estadoReferencia, DESPEDIDA_0745, REMITE_0745, ACCION_REFERENCIA };
