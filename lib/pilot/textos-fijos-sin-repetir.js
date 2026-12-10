'use strict';

// PORTE DEL PMS (src/modules/supervised-pilot/textos-fijos-sin-repetir.js, misma regla y mismas listas).
// En el webhook se aplica a la respuesta de Cami DESPUÉS del redactor (chat y notas de voz), nunca a un
// texto fijo aprobado palabra por palabra. Si cambias una lista, cámbiala en los dos repos.
//
// TEXTOS FIJOS SIN REPETIR (José Manuel, 2026-11-12: "se repitió" es el error dominante del juez de
// calidad: 18 a 30 % de las conversaciones por semana desde el 12-oct).
//
// Medido en producción (calidad_juez_conversaciones, 3 semanas al 2026-11-12): casi todas las
// repeticiones son TEXTO DEL SISTEMA, no del modelo. El grupo más grande son las condiciones que
// viajan pegadas a cada cotización ("Valor fijo durante tu estadía...", "Si cancelas o no llegas...",
// "El día de tu llegada... pagas el primer mes...", "Precio de lanzamiento..."): cada recotización
// de Cami, cada rescate de 20 h y cada oferta de lista de espera las vuelve a pegar completas.
// Le siguen las frases fijas de "pedir fechas", "lo consulto con el equipo" y similares.
//
// Regla (la aplica queue(), único punto de escritura del outbox al huésped, así cubre chat, notas
// de voz y el WhatsApp de seguimiento de una llamada):
//   - una CONDICIÓN que ya salió IDÉNTICA a esta conversación en las últimas 24 h no se repite;
//     en su lugar va una sola frase corta ("Las demás condiciones son las mismas que te conté.").
//     No cambia ningún precio ni ninguna condición: solo no se repite la misma frase;
//   - una FRASE FIJA con variantes (pedir fechas, consulta al equipo...) que ya salió en 24 h se
//     cambia por una variante que no haya salido; si ya salieron todas, una frase que no pide nada
//     se quita y una pregunta se deja (mejor repetir la pregunta que dejar al huésped sin paso);
//   - las líneas de precio ("LF-210: $3.000.000 al mes · 30 noches", "Precio de lanzamiento: ...") y las opciones de un menú
//     nunca se tocan;
//   - si al quitar no queda ninguna frase con contenido (solo "Gracias."), sale el texto original.
// Funciones puras: el servicio les pasa los textos ya enviados (sin los del mismo evento, para que
// un reintento del mismo turno produzca exactamente el mismo texto).
// Copia de frasesDe del juez del PMS (src/modules/calidad/calidad-reglas.js): misma compactación.
const normalizar = (t) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const compactar = (t) => normalizar(t).replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();
const OPCION_MENU_JUEZ = /^\s*(\d{1,2}\s*[.)\-:]|[•\-*·]|\d️?⃣)/;
function frasesDe(texto) {
  const frases = [];
  for (const linea of String(texto ?? "").split(/\n+/)) {
    if (OPCION_MENU_JUEZ.test(linea)) continue;
    for (const crudo of linea.split(/(?<=[.!?])\s+/)) {
      const c = compactar(crudo);
      if (c.length >= 20 && c.split(" ").length >= 4) frases.push({ clave: c, original: crudo.trim() });
    }
  }
  return frases;
}

const VENTANA_TEXTO_FIJO_MS = 24 * 60 * 60 * 1000;

// Misma compactación que el juez (calidad-reglas.js), para que lo que aquí se evita sea lo que allá se mide.
const clave = (t) => (frasesDe(t)[0]?.clave ?? null);
const OPCION_MENU = /^\s*(\d{1,2}\s*[.)\-:]|[•\-*·]|\d️?⃣)/;
// Línea de precio o de grupo de precios: nunca se quita (es lo que la persona está pidiendo ver).
const LINEA_PRECIO = /^(lf \d{3,4} |estos (dos|tres|cuatro|\d+) apartaestudios tienen el mismo valor|miu flex |precio de lanzamiento)/;

// Condiciones de pago, cancelación y alcance del precio. Se comparan por la frase completa (con su
// cifra): solo se quita si salió IGUAL; otra cifra u otra condición sí sale.
const CONDICION = /(valor fijo durante tu estadia|no son reembolsables?|no es reembolsable|pagas (el|un|una|la) (primer|valor|anticipo|confirmacion|deposito|separacion)|pagas el valor completo|para separar pagas|para reservar no pagas nada|te la dejamos pre ?confirmada|no pagas nada ni te comprometes|se requiere poliza de arrendamiento|es una tarifa de referencia|todavia no hay dinero real|se te devuelve al check out|se descuenta de tu primer mes|queda como deposito|valor pagando mes a mes|ni un dia de mora|incluye los servicios hasta)/;

// TEO-COLA #66 (2026-11-12): tras este filtro el simulador de Cami bajó de 3,25 a 2,58 con más
// "sin siguiente paso" y "no respondió". Tres guardas, sin quitar lo bueno:
//   - una condición que además es el SIGUIENTE PASO (una pregunta, o la oferta "Si te suena, te anoto en
//     la lista de espera: no pagas nada...") no se quita: quitarla deja el mensaje sin paso;
//   - si el huésped PREGUNTA en este turno por pagos, depósito, cancelación o cómo reservar, las
//     condiciones son la respuesta y salen completas aunque ya se hayan dicho;
//   - una frase fija cuyas variantes ya salieron todas se deja (mejor repetir que dejar al huésped sin
//     saber qué sigue); solo una cortesía pura (`cortesia`) se quita.
const ES_PASO = /\?|\b(te anoto|si te suena|si te gusta|si te sirve|si quieres|te parece|me confirmas|me dices|me cuentas)\b/i;
const PIDE_CONDICIONES = /(pag[oaeu]|abon|dep[oó]sit|anticip|separ|reserv|cancel|reembols|devuel|devoluci|condicion|p[oó]liza|confirmaci|wompi|transferencia|consign|garant[ií]a|como funciona|c[oó]mo es el proceso)/i;

// Frase corta que reemplaza las condiciones ya dichas. Tres variantes para que tampoco ella se repita.
const REMITE_CONDICIONES = Object.freeze([
  "Las demás condiciones son las mismas que te conté antes.",
  "Las condiciones de pago no cambian: son las mismas que ya te compartí.",
  "Lo demás queda igual a lo que te expliqué hace un rato."
]);

// Frases fijas con variantes. `clave` = frase compactada exacta; `cortesia`: si se acaban las
// variantes, se quita (no dice qué sigue). Las demás se dejan: son el paso o la pregunta del mensaje.
const V = (frase, variantes, cortesia = false) => ({ clave: clave(frase), variantes, cortesia });
const VARIANTES_FIJAS = Object.freeze([
  V("¿Qué fechas necesitas y para cuántas personas?", [
    "Para cotizarte, dime la fecha de llegada, la de salida (o cuántas noches) y cuántas personas serían; por ejemplo: «del 5 al 20 de diciembre, 2 personas».",
    "¿Me compartes al menos el mes en que llegarías y cuántas personas serían? Con eso te busco opciones."]),
  V("What dates do you need and for how many people?", [
    "To quote, tell me your check-in date, check-out date (or number of nights) and how many people; for example: “December 5 to 20, 2 people”.",
    "Could you share at least the month you would arrive and how many people? With that I can look for options."]),
  V("¿Qué fecha de llegada tienes prevista?", ["¿Para qué día tendrías pensada la llegada?"]),
  V("¿Quieres que te anote en la lista de espera?", ["¿Te anoto en la lista de espera para avisarte si se libera algo?"]),
  V("Eso lo tengo que consultar primero con el equipo, porque necesita una revisión o un permiso especial.", [
    "Esto también lo reviso con el equipo, porque necesita una revisión o un permiso especial."]),
  V("Te confirmo por aquí apenas lo revisen.", ["Apenas me respondan, te escribo por aquí."]),
  // CASO-0165 (2026-11-17, lead 424): "hablar con una persona" va primero a Teo (José Manuel,
  // 2026-11-07 y 2026-11-11): el hecho human_review ya no nombra a José. Las dos claves viejas se
  // conservan por compatibilidad (textos ya enviados en la ventana de 24 h), pero su variante
  // tampoco lo nombra.
  V("El equipo revisa la solicitud y te responde por aquí.", [
    "El equipo ya tiene tu solicitud; la respuesta te llega por este chat."]),
  V("El equipo revisa tu solicitud y te responde por aquí.", [
    "El equipo ya tiene tu solicitud; la respuesta te llega por este chat."]),
  V("José Manuel revisará personalmente la solicitud y te responderemos por aquí.", [
    "El equipo ya tiene tu solicitud; la respuesta te llega por este chat."]),
  V("José Manuel revisará personalmente tu solicitud y te responderemos por aquí.", [
    "El equipo ya tiene tu solicitud; la respuesta te llega por este chat."]),
  V("Esa pregunta se la paso al equipo para darte la respuesta exacta.", [
    "También le paso esa pregunta al equipo, para responderte con exactitud."]),
  V("Te escriben por aquí apenas puedan 😊", ["El equipo ya tiene tu mensaje y te escribe por aquí."]),
  V("Gracias, ya le pasé esto a nuestro equipo.", ["El equipo ya tiene esto en sus manos."]),
  V("Aquí estoy si necesitas algo de tu estadía.", ["Cualquier cosa de tu estadía, me escribes por aquí."]),
  V("Si te queda alguna duda, escríbeme por aquí y te ayudo.", ["Cualquier duda que te quede, me cuentas por aquí."]),
  V("Gracias por llamar a Miu La Frontera.", ["Gracias de nuevo por tu llamada."], true),
  V("Puedes elegir la que prefieras cuando quieras.", ["Cuando decidas cuál te gusta, me cuentas."])
].filter((x) => x.clave));
const MARCA_REMITE = "\u0000REMITE\u0000";
const VARIANTE_POR_CLAVE = new Map(VARIANTES_FIJAS.map((x) => [x.clave, x]));

/** Claves de frases (como las cuenta el juez) de los textos ya enviados. */
function clavesEnviadas(previos = []) {
  const s = new Set();
  for (const p of previos) for (const f of frasesDe(p)) s.add(f.clave);
  return s;
}

/**
 * Quita o cambia las frases fijas que ya salieron a esta conversación en 24 h.
 * `previos`: textos al huésped ya enviados en la ventana (sin los del mismo evento).
 * `opciones.mensajeHuesped`: lo que el huésped escribió en este turno (si pregunta por pagos o
 * condiciones, las condiciones no se quitan).
 * Devuelve { texto, cambios: [{tipo:'condicion'|'variante'|'quitada', frase}] }.
 */
function sinTextosFijosRepetidos(texto, previos = [], opciones = {}) {
  // CASO-0745: primero los BLOQUES de contenido (tarifa de referencia, lista de espera), que se
  // reconocen por lo que dicen y no por la frase exacta; luego las frases fijas de siempre.
  const b = sinBloquesYaDichos(texto, previos, opciones);
  const r = sinFrasesFijasRepetidas(b.texto, previos, opciones);
  return { texto: r.texto, cambios: [...b.cambios, ...r.cambios] };
}

// ---------------------------------------------------------------------------------------------
// CASO-0745 (2026-12-10, lead 524): Cami mandó 4 veces en 3 minutos el párrafo de «tarifa de
// referencia + lista de espera». El redactor lo escribe con otras palabras cada vez ("La tarifa de
// REFERENCIA de hoy es…", "la tarifa de referencia actual es…"), y el freno buscaba la frase literal
// «es una tarifa de referencia»: nunca coincidía. Causa: el freno comparaba REDACCIÓN, no CONTENIDO.
// Aquí se compara contenido: cada frase se clasifica por marcadores (sobre texto sin tildes ni
// mayúsculas) y una clase que ya salió a esta conversación no se repite, diga lo que diga la frase.
//   REFERENCIA: la tarifa de referencia y su aclaración ("no es una cotización reservable…").
//   ESPERA: la oferta de lista de espera y lo que la acompaña ("sin pago ni compromiso", "te escribimos primero").
// Reglas (ninguna cambia un precio ni una política). Vuelta 2 (auditor externo, 10-dic: el filtro quitaba de más):
//   - una frase de REFERENCIA solo es «ya dicha» si repite LO MISMO: sus cifras en pesos, su apartamento (LF-NNN)
//     y su mes ya salieron juntos en un mensaje anterior que traía la referencia. Una frase con una cifra en pesos
//     que no salió antes en la conversación NUNCA se quita; la misma cifra para otro apartamento u otro mes, tampoco;
//   - REFERENCIA ya dicha se deja si la persona pregunta por el valor en este turno;
//   - ESPERA ya ofrecida no se repite si la persona la rechazó, si Cami ya cerró o si ya se ofreció 2 veces
//     (una sola oferta sin rechazo se deja: TEO-COLA #66), salvo que el borrador traiga una cifra nueva (es una
//     oferta nueva para otra opción) o la oferta nombre otro apartamento u otro mes;
//   - el cierre de UNA línea (El Alma p5) solo cuando TODO el mensaje de la persona es un rechazo o una despedida
//     Y lo quitado era todo el contenido del borrador. Si queda una frase con contenido, sale esa frase. Si no
//     queda nada y la persona no rechazó, sale una línea que remite a lo ya dicho y deja un paso (pregunta).
const MARCA_REFERENCIA = /(tarifa de referencia|es una referencia|cotizacion reservable|referencia de hoy|referencia actual|tarifa (final )?se (confirma|define)|precios se (revisan|actualizan))/;
const MARCA_ESPERA = /(lista de espera|te anoto|anotarte|te escribimos primero|te escribo primero|primera persona en recibir|(sin pago|no pagas nada|no tienes que pagar)[^.!?]{0,40}compromiso|siempre te podemos cotizar)/;
const PIDE_VALOR = /(cuanto|cuesta|costo|precio|tarifa|valor|cotiz)/;
const RECHAZA = /(\bno,? ?(no )?(muchas )?gracias|\bno me interesa|\bya no\b|\bno quiero|\bno necesito|\bno por ahora|\bno deseo)/;
const SE_DESPIDE = /^(bueno|ok|okay|listo|vale|perfecto|dale|entendido)?[ ,.!]*(muchas )?gracias[ .!]*$/;
const PIDE_ESPERA = /(anot|lista de espera|avis|esper)/;
// Mensaje que es TODO rechazo o despedida: quitadas estas palabras no queda nada (y no trae pregunta).
const PALABRAS_RECHAZO = /\b(no|nop|nada|gracias|muchas|mil|bueno|ok|okay|okey|listo|vale|perfecto|dale|entendido|entiendo|asi esta bien|esta bien|por ahora|por el momento|no me interesa|ya no|no quiero|no necesito|no deseo|igual|chao|adios|hasta luego|feliz dia|buen dia|buena tarde|buenas tardes|buenas noches|tranquil[oa]|muy amable|de todas formas|de todos modos)\b/g;
const NUCLEO_RECHAZO = /\b(no|nop|gracias|chao|adios|hasta luego)\b/;
// Frase de pura cortesía: no es contenido (no justifica mandar un mensaje sin lo quitado).
const CORTESIA = /^((entiendo|entendido|perfecto|claro|listo|vale|de acuerdo|no hay problema|con gusto|con mucho gusto|gracias|muchas gracias|bueno|que pena|lo siento|tranquil[oa]|por supuesto|ok|okay)\s*)+$/;
const CIERRES = Object.freeze([
  "Entendido, gracias por escribirnos. Si más adelante quieres retomar o ver otra opción, aquí estoy.",
  "Con gusto. Cuando quieras volver a mirar fechas u otra opción, me escribes por aquí.",
  "Listo, quedo atenta por si más adelante te sirve otra opción."
]);
// Cuando todo el borrador ya se dijo y la persona NO rechazó: deja un paso (TEO-COLA #66).
// TEXTO PENDIENTE DE JOSÉ (auditor R2, 10-dic): es texto nuevo al huésped. Mientras él decide va lo más conservador:
// solo la pregunta, sin afirmar que la tarifa «sigue igual» o «sigue en pie». Para cambiarlo, edita SOLO esta constante.
const TEXTO_REMITE_BLOQUE = "¿Te busco otras fechas u otro apartamento?";
const REMITE_BLOQUE = Object.freeze([TEXTO_REMITE_BLOQUE]);
// Vuelta 4 (auditor R3): la regla es solo «repite», no una lista de palabras. Una frase de REFERENCIA que dice que la
// tarifa cambió o ya no aplica nunca se quita (aunque repita la cifra).
const TARIFA_CAMBIO = /(ya no (aplica|aplican|es vigente|esta vigente|rige|rigen|vale|valen|es la misma|esta disponible)|dejo de (aplicar|ser|regir)|\bcambio\b|\bcambiaron\b|nueva tarifa|tarifa nueva|nuevos precios|actualizan esta semana|\bsubio\b|\bsubieron\b|\bbajo\b|\bbajaron\b)/;
// La frase OFRECE la lista de espera (condicional, «puedo», «si quieres», pregunta). Lo que no ofrece
// («Ya estás en la lista de espera», «Listo, te anoto…») es una confirmación y nunca se quita.
const OFRECE = /(si quieres|si te interesa|si deseas|si gustas|si prefieres|si despues|si te (suena|sirve|gusta|parece)|te parece|puedo|podria|podemos|quieres|deseas|te gustaria|te interesa|\?)/;
// La persona pregunta aunque no escriba «?» (la respuesta que Cami le da no se toca).
const PREGUNTA_PERSONA = /\b(cuanto|cuanta|cuantos|cuantas|como|cual|cuales|donde|cuando|quien|por que|repites|repitas|no entendi|no vi|hay|tiene|tienen|incluye|puedo|admiten)\b/;
// La pregunta de Cami que colgaba de una oferta quitada («¿Te anoto?», «¿Quieres que lo haga?»).
const COLGANTE_OFERTA = /(anot|lo haga|quieres que|lista|te parece)/;
// Aviso que acompaña a la cifra de referencia: sin la cifra queda suelto.
const AVISO_REFERENCIA = /(cotizacion reservable|precios se (revisan|actualizan)|se (confirma|define) mas cerca|es una referencia)/;
const CONFIRMA_ESPERA = /(te anoto|te apunto|te anote|quedas|quedaste|ya estas|anotad|te dejo|te agregue|ya quedaste)/;
const MESES = /\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/g;
const SPLIT_FRASE = /(?<=[.!?…])\s+/;

// Lo que identifica «lo mismo»: cifras en pesos (solo dígitos), apartamentos y meses.
function huellaDe(texto) {
  const crudo = String(texto ?? "");
  const cifras = new Set();
  for (const m of crudo.matchAll(/\d{1,3}(?:[.,]\d{3})+|\d{5,}/g)) cifras.add(m[0].replace(/\D/g, ""));
  const c = compactar(crudo);
  const aptos = new Set([...c.matchAll(/\blf ?(\d{3,4})\b/g)].map((m) => m[1]));
  const meses = new Set([...c.matchAll(MESES)].map((m) => m[1].replace("setiembre", "septiembre")));
  return { cifras, aptos, meses };
}
const contiene = (grande, chica) => [...chica].every((x) => grande.has(x));
const cubre = (ctx, h) => contiene(ctx.cifras, h.cifras) && contiene(ctx.aptos, h.aptos) && contiene(ctx.meses, h.meses);

function esRechazoTotal(mensajeCrudo) {
  const crudo = String(mensajeCrudo ?? "");
  if (/[?¿]/.test(crudo)) return false;
  const c = compactar(crudo);
  if (!c || !NUCLEO_RECHAZO.test(c)) return false;
  return !c.replace(PALABRAS_RECHAZO, " ").replace(/\s+/g, " ").trim();
}
const tieneContenido = (texto) => frasesDe(texto).some((f) => !CORTESIA.test(f.clave));

function sinBloquesYaDichos(texto, previos = [], opciones = {}) {
  const original = String(texto ?? "");
  if (!original.trim() || !previos.length) return { texto: original, cambios: [] };
  const msg = compactar(opciones?.mensajeHuesped ?? "");
  const claseDe = (frase) => {
    const c = compactar(frase);
    const out = [];
    if (MARCA_REFERENCIA.test(c)) out.push("referencia");
    if (MARCA_ESPERA.test(c)) out.push("espera");
    return out;
  };
  const frasesPrev = (p) => String(p ?? "").split(/\n+/).flatMap((l) => l.split(SPLIT_FRASE));
  // Contexto de cada mensaje anterior que traía la referencia o la oferta: «lo mismo» se busca dentro del mismo mensaje.
  const ctxReferencia = [];
  const ctxEspera = [];
  const cifrasDichas = new Set();
  for (const p of previos) {
    const h = huellaDe(p);
    for (const x of h.cifras) cifrasDichas.add(x);
    const clases = frasesPrev(p).flatMap(claseDe);
    if (clases.includes("referencia")) ctxReferencia.push(h);
    if (clases.includes("espera")) ctxEspera.push(h);
  }
  if (!ctxReferencia.length && !ctxEspera.length) return { texto: original, cambios: [] };

  // Ya se despidió antes: el turno anterior Cami cerró con una de sus líneas de cierre (el rechazo quedó atrás).
  const clavesPrev = clavesEnviadas(previos);
  const clavesCierre = new Set(CIERRES.map(clave));
  const yaCerro = previos.some((p) => frasesDe(p).some((f) => clavesCierre.has(f.clave)));
  const rechazo = RECHAZA.test(msg) || SE_DESPIDE.test(msg);
  const rechazoTotal = esRechazoTotal(opciones?.mensajeHuesped);
  // Vuelta 5 (revisión interna): si la persona PREGUNTA, la respuesta no se toca: solo sale una oración que sea,
  // palabra por palabra, una ya enviada. Quitar a ciegas borraba la respuesta a lo que preguntó.
  const pregunta = /[?¿]/.test(String(opciones?.mensajeHuesped ?? "")) || PREGUNTA_PERSONA.test(msg) || PIDE_VALOR.test(msg);
  const quitarReferencia = ctxReferencia.length > 0;
  // Un borrador con una cifra en pesos que no salió antes trae una opción nueva: su oferta de lista también es nueva.
  const cifraNueva = [...huellaDe(original).cifras].some((x) => !cifrasDichas.has(x));
  const quitarEspera = ctxEspera.length > 0 && (rechazo || yaCerro || ctxEspera.length >= 2) && !PIDE_ESPERA.test(msg) && !cifraNueva;
  if (!quitarReferencia && !quitarEspera) return { texto: original, cambios: [] };

  // Solo se quita (a) la cláusula que OFRECE la lista de espera (ya ofrecida) o (b) la cláusula con la cifra en pesos ya
  // dicha para el mismo apartamento y mes, o la oración idéntica a una ya enviada. Las preguntas de Cami no se quitan,
  // salvo la que ES la oferta de la lista. Todo lo demás se queda.
  const cambios = [];
  let cifraQuitada = false;
  let ofertaQuitada = false;
  const lineas = original.split("\n").map((linea) => {
    if (!linea.trim() || OPCION_MENU.test(linea)) return linea;
    const salen = [];
    let anteriorQuitada = false;
    for (const crudo of linea.split(SPLIT_FRASE)) {
      const k = clave(crudo);
      const c = compactar(crudo);
      const clases = claseDe(crudo);
      if (k && LINEA_PRECIO.test(k)) { salen.push(crudo); anteriorQuitada = false; continue; }
      const identica = k && clavesPrev.has(k);
      if (identica && ((quitarReferencia && clases.includes("referencia")) || (quitarEspera && clases.includes("espera")))) {
        cambios.push({ tipo: "bloque", frase: crudo.trim() });
        anteriorQuitada = true;
        continue;
      }
      if (pregunta) { salen.push(crudo); anteriorQuitada = false; continue; }
      if (/[?¿]/.test(crudo)) {
        // Pregunta de Cami: solo se va la que ES la oferta de la lista (o la que colgaba de ella).
        const esOferta = quitarEspera && ((clases.includes("espera") && ctxEspera.some((ctx) => cubre(ctx, huellaDe(crudo))))
          || (anteriorQuitada && COLGANTE_OFERTA.test(c)));
        if (esOferta) { cambios.push({ tipo: "bloque", frase: crudo.trim() }); ofertaQuitada = true; continue; }
        salen.push(crudo); anteriorQuitada = false; continue;
      }
      const clausulas = crudo.split(/(?<=[;:])\s+/);
      const quedan = [];
      let quitoAqui = false;
      for (const cl of clausulas) {
        const cc = compactar(cl);
        const cls = claseDe(cl);
        const h = huellaDe(cl);
        const repiteCifra = quitarReferencia && cls.includes("referencia") && h.cifras.size > 0 && !TARIFA_CAMBIO.test(cc)
          && ctxReferencia.some((ctx) => cubre(ctx, h));
        const ofrece = quitarEspera && cls.includes("espera") && OFRECE.test(cc) && ctxEspera.some((ctx) => cubre(ctx, h));
        const acompana = quitarEspera && (quitoAqui || anteriorQuitada) && cls.includes("espera") && !CONFIRMA_ESPERA.test(cc);
        const nexo = quitoAqui && /^(porque|ya que|pues)\b/.test(cc);
        if (repiteCifra || ofrece || acompana || nexo) {
          cambios.push({ tipo: "bloque", frase: cl.trim() });
          quitoAqui = true;
          if (repiteCifra) cifraQuitada = true;
          if (ofrece) ofertaQuitada = true;
        } else quedan.push(cl);
      }
      if (quedan.length === clausulas.length) { salen.push(crudo); anteriorQuitada = false; continue; }
      anteriorQuitada = true;
      if (quedan.length) salen.push(quedan.join(" ").replace(/[;:]\s*$/, "."));
    }
    return salen.length ? salen.join(" ").trimEnd() : null;
  });
  if (!cambios.length) return { texto: original, cambios: [] };
  let lineasFin = lineas;
  // El aviso «no es una cotización reservable…» sin su cifra queda suelto: se va junto con la cifra.
  if (cifraQuitada && !pregunta) {
    lineasFin = lineas.map((linea) => {
      if (linea === null || !linea.trim() || OPCION_MENU.test(linea)) return linea;
      const quedan = linea.split(SPLIT_FRASE).filter((fr) => {
        const ca = compactar(fr);
        const sale = AVISO_REFERENCIA.test(ca) && huellaDe(fr).cifras.size === 0 && !TARIFA_CAMBIO.test(ca);
        if (sale) cambios.push({ tipo: "bloque", frase: fr.trim() });
        return !sale;
      });
      return quedan.length ? quedan.join(" ") : null;
    });
  }
  const resultado = lineasFin.filter((l) => l !== null).join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  // Queda algo con contenido (una frase o una pregunta de Cami): sale eso, nunca una despedida en su lugar.
  if (tieneContenido(resultado) || /[?¿]/.test(resultado)) return { texto: resultado, cambios };
  // Si la persona preguntó, nunca se reemplaza la respuesta por un remite: sale el borrador original.
  if (pregunta) return { texto: original, cambios: [] };
  const vistas = clavesEnviadas(previos);
  if (rechazoTotal) {
    // Todo el mensaje de la persona es un no o una despedida, y lo quitado era todo el borrador: despedida de una línea.
    const cierre = CIERRES.find((c) => !vistas.has(clave(c))) ?? CIERRES[CIERRES.length - 1];
    return { texto: cierre, cambios: [...cambios, { tipo: "cierre", frase: cierre }] };
  }
  const remite = REMITE_BLOQUE.find((c) => !vistas.has(clave(c))) ?? REMITE_BLOQUE[REMITE_BLOQUE.length - 1];
  return { texto: remite, cambios: [...cambios, { tipo: "remite", frase: remite }] };
}

function sinFrasesFijasRepetidas(texto, previos = [], opciones = {}) {
  const original = String(texto ?? "");
  const pideCondiciones = PIDE_CONDICIONES.test(normalizar(opciones?.mensajeHuesped ?? ""));
  if (!original.trim() || !previos.length) return { texto: original, cambios: [] };
  const vistas = clavesEnviadas(previos);
  const usadas = new Set();
  const cambios = [];
  const lineas = original.split("\n").map((linea) => {
    if (!linea.trim() || OPCION_MENU.test(linea)) return linea;
    const partes = linea.split(/(?<=[.!?])\s+/);
    const salen = [];
    for (const crudo of partes) {
      const k = clave(crudo);
      if (!k || LINEA_PRECIO.test(k) || !vistas.has(k)) { salen.push(crudo); if (k) usadas.add(k); continue; }
      if (CONDICION.test(k) && !pideCondiciones && !ES_PASO.test(crudo)) {
        // La frase que remite va donde estaba la primera condición quitada (no después de la pregunta final).
        if (!cambios.some((c) => c.tipo === "condicion")) salen.push(MARCA_REMITE);
        cambios.push({ tipo: "condicion", frase: crudo.trim() });
        continue;
      }
      const v = VARIANTE_POR_CLAVE.get(k);
      if (!v) { salen.push(crudo); continue; }
      const alt = v.variantes.find((x) => { const kx = clave(x); return kx && !vistas.has(kx) && !usadas.has(kx); });
      if (alt) { cambios.push({ tipo: "variante", frase: crudo.trim() }); usadas.add(clave(alt)); salen.push(alt); continue; }
      if (!v.cortesia) { salen.push(crudo); continue; }
      cambios.push({ tipo: "quitada", frase: crudo.trim() });
    }
    // Una línea que quedó vacía por lo quitado desaparece (las líneas en blanco originales se quedan).
    return salen.length ? salen.join(" ").trimEnd() : null;
  });
  if (!cambios.length) return { texto: original, cambios };
  const remite = REMITE_CONDICIONES.find((r) => !vistas.has(clave(r))) ?? "";
  let resultado = lineas.filter((l) => l !== null).join("\n").split(MARCA_REMITE).join(remite);
  // Líneas que quedaron vacías: se colapsan (nunca más de una línea en blanco seguida).
  resultado = resultado.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  // Si solo queda la frase que remite (o nada), mejor el original que un mensaje vacío.
  const sinRemite = REMITE_CONDICIONES.reduce((acc, r) => acc.replace(r, ""), resultado).trim();
  // Lo mismo si solo queda una cortesía ("Gracias."): sin ninguna frase con contenido no se manda.
  if (!sinRemite || !frasesDe(sinRemite).length) return { texto: original, cambios: [] };
  return { texto: resultado, cambios };
}

// Lo que Cami (no una persona) mandó a la conversación en las 24 h anteriores, del transcript que el
// PMS entrega con el turno. Se excluyen los resúmenes de llamadas (no son texto enviado) y los turnos sin fecha.
function textosDeCamiEn24h(transcript = [], ahora = Date.now()) {
  return (Array.isArray(transcript) ? transcript : []).filter((t) => {
    if (!t || t.role !== 'cami' || !t.text) return false;
    if (/^\[Llamada de WhatsApp/.test(String(t.text))) return false;
    const at = new Date(t.at || 0).getTime();
    return at > 0 && ahora - at >= 0 && ahora - at < VENTANA_TEXTO_FIJO_MS;
  }).map((t) => String(t.text));
}

module.exports = { textosDeCamiEn24h, sinTextosFijosRepetidos, clavesEnviadas, frasesDe, REMITE_CONDICIONES, VARIANTES_FIJAS, VENTANA_TEXTO_FIJO_MS };
