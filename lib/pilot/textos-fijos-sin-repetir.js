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

// ---------------------------------------------------------------------------------------------
// CASO-0745 (2026-12-10, lead 524): Cami mandó 4 veces en 3 minutos el bloque «tarifa de referencia + lista de espera»
// (outbox 12108-12113), con otras palabras cada vez. Este paso toca SOLO ese bloque, que se reconoce por sus marcadores
// de texto fijo (la tarifa de referencia y su aclaración; la oferta de la lista y lo que la acompaña), no por la frase exacta.
// Vuelta 7 (decisión de Teo, 10-dic 12:52): si el bloque ya salió a este lead en las últimas 24 h, o la persona dijo «no» /
// «no gracias», no se repite: se quita solo ese bloque. Ninguna otra oración se toca (dirección, horarios, confirmaciones,
// respuestas y preguntas de Cami), aunque se repita. Si el borrador no traía nada más, sale el texto aprobado por José.
// Una tarifa con una cifra, un apartamento o un mes que no habían salido, o que la persona pide («¿cuánto era?»), se deja.
const MARCA_REFERENCIA = /(tarifa de referencia|es una referencia|cotizacion reservable|referencia de hoy|referencia actual|tarifa (final )?se (confirma|define)|precios se (revisan|actualizan))/;
const MARCA_ESPERA = /(lista de espera|te anoto|anotarte|te escribimos primero|te escribo primero|primera persona en recibir|(sin pago|no pagas nada|no tienes que pagar)[^.!?]{0,40}compromiso|siempre te podemos cotizar)/;
const PIDE_VALOR = /(cuanto|cuesta|costo|precio|tarifa|valor|cotiz)/;
const RECHAZA = /(\bno,? ?(no )?(muchas )?gracias|\bno me interesa|\bya no\b|\bno quiero|\bno necesito|\bno por ahora|\bno deseo)/;
const SE_DESPIDE = /^(bueno|ok|okay|listo|vale|perfecto|dale|entendido)?[ ,.!]*(muchas )?gracias[ .!]*$/;
const CORTESIA = /^((entiendo|entendido|perfecto|claro|listo|vale|de acuerdo|no hay problema|con gusto|con mucho gusto|gracias|muchas gracias|bueno|que pena|lo siento|tranquil[oa]|por supuesto|ok|okay)\s*)+$/;
const COLGANTE_BLOQUE = /(anot|lo haga|quieres que|lista|te parece)/;
// La frase OFRECE la lista (condicional, «puedo», pregunta); la que solo confirma («Ya estás en la lista») no.
const OFRECE_BLOQUE = /(si quieres|si te interesa|si te suena|si deseas|si gustas|si prefieres|si despues|te parece|puedo|podria|podemos|quieres|deseas|te gustaria|te interesa)/;
const CONFIRMA_BLOQUE = /(te anoto|te apunto|te anote|quedas|quedaste|ya estas|anotad|te dejo|te agregue|ya quedaste)/;
// Aviso fijo que acompaña a la tarifa de referencia.
const AVISO_FIJO = /(cotizacion reservable|precios se (revisan|actualizan)|tarifa (final )?se (confirma|define)|es una referencia)/;
// La tarifa que se dice que NO es la cifra ya dicha («no es $3.536.000») es información nueva.
const NEGACION_CIFRA = /(\bno (es|son|esta) (de )?\$|\bya no\b)/;
// Tras el punto no hay corte si sigue minúscula, número o «m.» («p. m.», «a. m.», «No. 5»).
const SPLIT_BLOQUE = /(?<=[.!?…])\s+(?![\sa-záéíóúñ\d]|m\.)/;
const MESES_BLOQUE = /\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/g;
// Texto aprobado por José (10-dic 11:11). Para cambiarlo, edita SOLO esta constante.
const TEXTO_REMITE_BLOQUE = "¿Te busco otras fechas u otro apartamento?";

function huellaBloque(texto) {
  const crudo = String(texto ?? "");
  const cifras = new Set();
  for (const m of crudo.matchAll(/\d{1,3}(?:[.,]\d{3})+|\d{5,}/g)) cifras.add(m[0].replace(/\D/g, ""));
  const c = compactar(crudo);
  return {
    cifras,
    aptos: new Set([...c.matchAll(/\blf ?(\d{3,4})\b/g)].map((m) => m[1])),
    meses: new Set([...c.matchAll(MESES_BLOQUE)].map((m) => m[1].replace("setiembre", "septiembre")))
  };
}

function sinBloqueReferencia(texto, previos = [], opciones = {}) {
  const original = String(texto ?? "");
  if (!original.trim() || !previos.length) return { texto: original, cambios: [] };
  const msg = compactar(opciones?.mensajeHuesped ?? "");
  const claseDe = (frase) => {
    const c = compactar(frase);
    return [MARCA_REFERENCIA.test(c) ? "referencia" : null, MARCA_ESPERA.test(c) ? "espera" : null].filter(Boolean);
  };
  const frasesDeMensaje = (p) => String(p ?? "").split(/\n+/).flatMap((l) => l.split(SPLIT_BLOQUE));
  const yaSalio = previos.some((p) => {
    const cl = frasesDeMensaje(p).flatMap(claseDe);
    return cl.includes("referencia") && cl.includes("espera");
  });
  const rechazo = RECHAZA.test(msg) || SE_DESPIDE.test(msg);
  if (!yaSalio && !rechazo) return { texto: original, cambios: [] };
  const dicho = { cifras: new Set(), aptos: new Set(), meses: new Set() };
  for (const p of previos) {
    const h = huellaBloque(p);
    for (const k of Object.keys(dicho)) for (const x of h[k]) dicho[k].add(x);
  }
  const pideValor = PIDE_VALOR.test(msg);
  const cambios = [];
  const lineas = original.split("\n").map((linea) => {
    if (!linea.trim() || OPCION_MENU.test(linea)) return linea;
    const salen = [];
    let anteriorQuitada = false;
    for (const crudo of linea.split(SPLIT_BLOQUE)) {
      const clases = claseDe(crudo);
      const k = clave(crudo);
      if (k && LINEA_PRECIO.test(k)) { salen.push(crudo); anteriorQuitada = false; continue; }
      let quitar = false;
      if (clases.includes("referencia")) {
        const h = huellaBloque(crudo);
        const nuevo = ["cifras", "aptos", "meses"].some((n) => [...h[n]].some((x) => !dicho[n].has(x)));
        // Con cifra: solo si esa cifra (y apartamento y mes) ya salió. Sin cifra: solo el aviso fijo («no es una cotización
        // reservable…»); una respuesta sobre la tarifa sin cifra («no tiene descuento», «es más alta») se queda.
        const sinCifra = h.cifras.size === 0;
        quitar = !pideValor && !NEGACION_CIFRA.test(crudo.toLowerCase()) && (sinCifra ? AVISO_FIJO.test(compactar(crudo)) : !nuevo);
      } else if (clases.includes("espera")) {
        // Solo la oferta de la lista y lo que cuelga de ella; la confirmación («te anoto», «quedas en la lista») se queda.
        const c = compactar(crudo);
        const ofrece = OFRECE_BLOQUE.test(c) || /[?¿]/.test(crudo);
        const confirma = CONFIRMA_BLOQUE.test(c);
        if (ofrece && confirma && !/[?¿]/.test(crudo)) {
          // «Listo, te anoto en la lista; si quieres te escribimos primero»: se va la cláusula que ofrece, queda la confirmación.
          // Solo si la confirmación va PRIMERO («Listo, te anoto…; si quieres…»); «Si quieres, te anoto» es una oferta.
          const cls = crudo.split(/(?<=[;:,])\s+|\s+(?=(?:y|o|pero)\s+si\s)/);
          const corte = cls.findIndex((cl) => OFRECE_BLOQUE.test(compactar(cl)));
          const quedan = CONFIRMA_BLOQUE.test(compactar(cls[0])) && !OFRECE_BLOQUE.test(compactar(cls[0])) ? cls.slice(0, corte) : [];
          if (quedan.length) {
            const resto = quedan.join(" ").trim().replace(/[,;:]\s*$/, "");
            cambios.push({ tipo: "bloque", frase: crudo.trim() });
            salen.push(/[.!?…]$/.test(resto) ? resto : `${resto}.`);
            anteriorQuitada = true;
            continue;
          }
        }
        quitar = ofrece || (anteriorQuitada && !confirma);
      } else if (anteriorQuitada && /[?¿]\s*$/.test(crudo) && !k && COLGANTE_BLOQUE.test(compactar(crudo))) {
        quitar = true; // «¿Te anoto?» que colgaba de la oferta quitada
      }
      if (quitar) { cambios.push({ tipo: "bloque", frase: crudo.trim() }); anteriorQuitada = true; continue; }
      anteriorQuitada = false;
      salen.push(crudo);
    }
    return salen.length ? salen.join(" ").trimEnd() : null;
  });
  if (!cambios.length) return { texto: original, cambios: [] };
  const resultado = lineas.filter((l) => l !== null).join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const conContenido = frasesDe(resultado).some((f) => !CORTESIA.test(f.clave)) || /[?¿]/.test(resultado);
  if (conContenido) return { texto: resultado, cambios };
  return { texto: TEXTO_REMITE_BLOQUE, cambios: [...cambios, { tipo: "remite", frase: TEXTO_REMITE_BLOQUE }] };
}

function sinTextosFijosRepetidos(texto, previos = [], opciones = {}) {
  const b = sinBloqueReferencia(texto, previos, opciones);
  const r = sinFrasesFijasRepetidas(b.texto, previos, opciones);
  return { texto: r.texto, cambios: [...b.cambios, ...r.cambios] };
}

module.exports = { textosDeCamiEn24h, sinTextosFijosRepetidos, clavesEnviadas, frasesDe, REMITE_CONDICIONES, VARIANTES_FIJAS, VENTANA_TEXTO_FIJO_MS };
