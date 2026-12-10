'use strict';

// Schema conversacional ampliado -- Bloque B.
//
// El schema vigente (ai.js:27) tiene 24 campos obligatorios y
// additionalProperties:false. Su problema medido no son los enums: es que NO
// TIENE DONDE PONER lo que el modelo entiende y no cabe, asi que ese
// significado se descarta en silencio. El baseline legacy lo mostro en tres
// casos concretos ("tal vez mas", "2 adultos y un bebe", "el otro que me
// mostraste").
//
// Este schema añade cuatro cosas, y ninguna le da autoridad al modelo sobre
// hechos operativos:
//   1. `ambiguity`  -- lo que el modelo NO pudo resolver, explicitamente.
//   2. `confidence` -- por campo, para que la confirmacion semantica tenga un
//      disparador objetivo en vez de una corazonada.
//   3. `duration`   -- semantica de duracion (exacta / minima / abierta), que
//      hoy no existe y es justo lo que pierde el escenario "un mes, tal vez mas".
//   4. `references` -- referencias conversacionales sin resolver, que es lo que
//      habilita resolve_apartment_reference en vez de adivinar.
//
// Y `unmapped_meaning`: un campo de texto libre, acotado y auditable, donde el
// modelo deja lo que entendio y no cupo. Sin esto no hay forma de saber que se
// esta perdiendo; con esto, la perdida es medible.

const { acceptableUseSchema, senalPedirTrabajo } = require('../uso-aceptable');
const { contactRouteSchema, normalizarRutaContacto } = require('../rutas-intencion');

const CONFIDENCE = { type: 'number', minimum: 0, maximum: 1 };

const interpretationSchemaV2 = {
  type: 'object',
  additionalProperties: false,
  properties: {
    intent: { type: 'string', enum: ['lodging_search', 'lodging_question', 'greeting', 'other', 'unknown'] },
    language: { type: 'string', enum: ['es', 'en'] },

    // --- estadia: sustituye el par rigido check_in/check_out ---------------
    stay: {
      type: 'object', additionalProperties: false,
      properties: {
        arrival: {
          type: 'object', additionalProperties: false,
          properties: {
            // `kind` separa "no dijo nada" de "dijo algo impreciso", que hoy
            // se confunden: ambas terminan en null.
            kind: { type: 'string', enum: ['exact', 'approximate', 'none'] },
            date: { type: ['string', 'null'], format: 'date' },
            // Cuanto vale esa fecha. "a principios de octubre" es `month`,
            // no una fecha invalida.
            precision: { type: 'string', enum: ['day', 'week', 'month', 'unknown'] },
            confidence: CONFIDENCE
          },
          required: ['kind', 'date', 'precision', 'confidence']
        },
        duration: {
          type: 'object', additionalProperties: false,
          properties: {
            nights: { type: ['integer', 'null'], minimum: 1, maximum: 365 },
            // `minimum` es lo que expresa "un mes, tal vez mas"; `open` es
            // "no se cuanto todavia". Hoy las tres caen en el mismo entero.
            kind: { type: 'string', enum: ['exact', 'minimum', 'open', 'none'] },
            confidence: CONFIDENCE
          },
          required: ['nights', 'kind', 'confidence']
        },
        guests: {
          type: 'object', additionalProperties: false,
          properties: {
            total: { type: ['integer', 'null'], minimum: 1, maximum: 20 },
            // La composicion importa para capacidad y para cuna. Hoy se pierde.
            adults: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
            children: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
            infants: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
            confidence: CONFIDENCE
          },
          required: ['total', 'adults', 'children', 'infants', 'confidence']
        },
        // CASO-0613 (prevención 3.2, lead 474): la SALIDA que el huésped fijó. Sin esto la salida solo existía
        // como llegada + noches y, sin cupo, Cami corría la salida conservando la duración. `fixed`: tiene que
        // salir ese día ("necesito salir el 9 de enero", "tengo vuelo de regreso el 9/01", "hasta el 9");
        // `range_end`: solo dio el final de un rango ("del 2 de diciembre al 9 de enero"); `none`: no dijo salida.
        // Si un rango fija la salida lo decide el PMS (política salida_fijada_v1, de José).
        departure: {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['fixed', 'range_end', 'none'] },
            date: { type: ['string', 'null'], format: 'date' },
            confidence: CONFIDENCE
          },
          required: ['kind', 'date', 'confidence']
        }
      },
      required: ['arrival', 'duration', 'guests', 'departure']
    },

    // --- referencias conversacionales sin resolver -------------------------
    // El modelo NO resuelve el codigo: declara que hay una referencia y con
    // que pistas. Resolverla es trabajo de una tool contra fuentes
    // autoritativas. Esta separacion es la que impide inventar un LF-XXX.
    references: {
      type: 'array', maxItems: 5,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['apartment'] },
          raw: { type: 'string', maxLength: 120 },
          hint_type: { type: 'string', enum: ['number_fragment', 'attribute', 'anaphora', 'ordinal', 'unknown'] },
          hint_value: { type: ['string', 'null'], maxLength: 80 },
          resolved_code: { type: ['string', 'null'], pattern: '^LF-[0-9]{3,4}$' },
          // Experimento "el LLM escribe" (2026-09-24): el DESENLACE de la
          // referencia viaja al PMS. "Me quedo con el 9999" era una referencia
          // fallida que se perdia en la proyeccion y acababa como busqueda nueva
          // (auditoria, B7). Con `out_of_scope` el motor puede responder a eso.
          status: { type: 'string', enum: ['ok', 'unresolved', 'ambiguous', 'out_of_scope'] }
        },
        required: ['kind', 'raw', 'hint_type', 'hint_value', 'resolved_code', 'status']
      }
    },

    budget: {
      type: 'object', additionalProperties: false,
      properties: {
        amount_cop: { type: ['integer', 'null'], minimum: 1, maximum: 1000000000 },
        period: { type: 'string', enum: ['absent', 'monthly', 'total', 'unknown'] }
      },
      required: ['amount_cop', 'period']
    },

    preferences: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 12 },
    requirements: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 12 },

    knowledge_topics: {
      type: 'array', maxItems: 12,
      items: { type: 'string', enum: [
        'overview', 'differences', 'location', 'parking', 'laundry', 'balcony',
        'air_conditioning', 'capacity', 'pets', 'channel_routing', 'address_disclosure', 'airbnb_listing',
        'cancellation', 'check_in_out_schedule', 'deposit', 'photos', 'video', 'other'
      ] }
    },

    corrections: {
      type: 'array', maxItems: 8,
      items: { type: 'string', enum: ['arrival', 'duration', 'guests', 'apartment', 'budget', 'preferences', 'requirements'] }
    },

    // --- lo que NO se pudo resolver, dicho en voz alta ---------------------
    ambiguity: {
      type: 'array', maxItems: 6,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          field: { type: 'string', enum: ['arrival', 'duration', 'guests', 'apartment', 'budget', 'intent', 'other'] },
          reason: { type: 'string', maxLength: 160 },
          candidates: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 4 }
        },
        required: ['field', 'reason', 'candidates']
      }
    },

    // El desague auditable. Sin esto la perdida semantica es invisible.
    unmapped_meaning: { type: ['string', 'null'], maxLength: 300 },

    requests_human: { type: 'boolean' },
    exception_request: { type: 'boolean' },

    // P0-2 (2026-09-24): cancelar no es negociar. Sin senal propia, el
    // unico sitio donde cabia "quiero cancelar" era exception_request, y
    // eso mandaba al huesped a escalamiento humano dejando su pre-reserva
    // viva (M0-20260924-FD2FAD8E).
    cancellation_request: { type: 'boolean' },
    // Tramo de pago (2026-09-25): "ya pague", "transferi", "te mando el
    // comprobante", "PAGO ENVIADO". El PMS decide segun el estado del caso.
    payment_reported: { type: 'boolean' },
    // Objecion de precio (decision de Jose Manuel, 2026-10-05): "muy costoso",
    // "esta caro", "fuera de mi presupuesto". El PMS decide que hacer.
    price_objection: { type: 'boolean' },
    // Pre-confirmacion (decision de Jose Manuel, 2026-10-05): "si", "confirmo",
    // "dale", "lo tomo" ante una oferta. El PMS solo lo usa si hay una oferta
    // de pre-confirmacion vigente para ese huesped.
    accepts_offer: { type: 'boolean' },

    // Experimento (2026-09-24): "¿puedo recibir 10 visitantes?" NO son 10
    // huespedes. Sin esta senal, el numero acababa guardado como `guests` del
    // caso y disparaba las preguntas de fechas (auditoria, B8).
    visitors_question: { type: 'boolean' },

    // Sugerencia del modelo, NO decision. El disparo real lo decide
    // semantic-confirmation.js con reglas deterministas.
    suggests_confirmation: { type: 'boolean' },

    // NOMBRE CONFIABLE (2026-10-07): el nombre que el huesped dio para la
    // reserva ("a nombre de Laura Gomez", "me llamo Juan", o solo el nombre
    // cuando Cami lo pregunto). null si no lo dio. El PMS lo valida.
    guest_name: { type: ['string', 'null'], maxLength: 80 },

    // USO ACEPTABLE (2026-10-24, lib/pilot/uso-aceptable.js): el modelo
    // clasifica el pedido contra uso_aceptable_v1; el PMS decide.
    acceptable_use: acceptableUseSchema,

    // RUTAS POR INTENCION (2026-11-08, lib/pilot/rutas-intencion.js): propietario,
    // compra o venta de inmueble, aliado. El modelo clasifica; el PMS decide.
    contact_route: contactRouteSchema
  },
  required: [
    'intent', 'language', 'stay', 'references', 'budget', 'preferences', 'requirements',
    'knowledge_topics', 'corrections', 'ambiguity', 'unmapped_meaning',
    'requests_human', 'exception_request', 'cancellation_request', 'payment_reported', 'price_objection', 'accepts_offer', 'visitors_question', 'suggests_confirmation',
    'guest_name', 'acceptable_use', 'contact_route'
  ]
};

// Proyeccion V2 -> forma que pms-lite ya entiende. El motor de decision, el
// packet y el validador NO cambian: reciben exactamente los mismos campos de
// siempre. Toda la riqueza nueva viaja aparte, en `_v2`.
function isoPlusDays(dateStr, days) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + Number(days));
  return date.toISOString().slice(0, 10);
}

// NOMBRE CONFIABLE (2026-10-07): texto no vacio, recortado, o null.
function nombreDado(value) {
  const t = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return t || null;
}

function projectToLegacyInterpretation(v2, { texto = null } = {}) {
  const arrival = v2?.stay?.arrival || {};
  const duration = v2?.stay?.duration || {};
  const guests = v2?.stay?.guests || {};
  const departure = v2?.stay?.departure || {};
  const apartmentRef = (v2?.references || []).find((r) => r.kind === 'apartment' && r.resolved_code);

  const arrivalStatus = arrival.kind === 'exact' && arrival.date ? 'valid'
    : arrival.kind === 'approximate' ? 'ambiguous' : 'absent';

  const provided = [];
  if (arrival.kind !== 'none' && arrival.date) provided.push('check_in');
  if (duration.nights) provided.push('nights');
  // Visitantes no son huespedes: no se declara `guests` como dato aportado.
  if (guests.total && !v2.visitors_question) provided.push('guests');
  if (apartmentRef) provided.push('requested_apartment_code');
  if (v2?.budget?.amount_cop) provided.push('budget');
  if ((v2?.preferences || []).length) provided.push('preferences');
  if ((v2?.requirements || []).length) provided.push('requirements');

  const CORRECTION_MAP = { arrival: 'check_in', duration: 'nights', guests: 'guests',
    apartment: 'requested_apartment_code', budget: 'budget',
    preferences: 'preferences', requirements: 'requirements' };

  // La salida se DERIVA de llegada + duracion en vez de pedirse aparte: el
  // huesped que dice "del 10 al 17" no dio dos hechos independientes, dio uno.
  // Solo se deriva cuando ambos son exactos: con una llegada aproximada o una
  // duracion minima, una fecha de salida concreta seria inventada.
  const derivedCheckOut = (arrivalStatus === 'valid' && arrival.date && duration.nights && duration.kind === 'exact')
    ? isoPlusDays(arrival.date, duration.nights) : null;
  // CASO-0613 (prevención 3.2): la salida dicha por el huésped. Solo con fecha real (AAAA-MM-DD que existe) y, si hay
  // llegada, posterior a ella y a no más de 365 noches (el PMS rechazaría el turno entero).
  //  - fixed: manda sobre la derivada; las noches salen de llegada → salida.
  //  - range_end: NO cambia fechas ni noches (revisión independiente, P1: "mes de noviembre del 1 al 30" son 30
  //    noches por la regla del mes completo, no 29). Solo se marca si la salida derivada es ESA fecha; si un rango
  //    fija la salida lo decide el PMS (salida_fijada_v1.rango_fija_salida, de José).
  const fechaReal = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
    && Number.isFinite(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v ? v : null;
  const fechaSalida = fechaReal(departure.date);
  const conLlegada = arrivalStatus === 'valid' && arrival.date;
  const nochesA = (fecha) => (conLlegada ? Math.round((Date.parse(`${fecha}T00:00:00Z`) - Date.parse(`${arrival.date}T00:00:00Z`)) / 86400000) : null);
  const salidaValida = fechaSalida && (!conLlegada || (nochesA(fechaSalida) >= 1 && nochesA(fechaSalida) <= 365));
  const salidaDicha = !salidaValida ? null
    : departure.kind === 'fixed' ? fechaSalida
      : departure.kind === 'range_end' && derivedCheckOut === fechaSalida ? fechaSalida : null;
  const nochesHastaSalida = salidaDicha && departure.kind === 'fixed' ? nochesA(salidaDicha) : null;
  if (salidaDicha) { provided.push('check_out'); if (nochesHastaSalida && !provided.includes('nights')) provided.push('nights'); }

  const missing = [];
  if (arrivalStatus !== 'valid') missing.push('check_in');
  if (!duration.nights) missing.push('check_out_or_nights');
  if (!guests.total) missing.push('guests');

  return {
    intent: v2.intent, language: v2.language,
    check_in: arrival.date ?? null, check_out: salidaDicha ?? derivedCheckOut,
    check_in_status: arrivalStatus, check_out_status: (salidaDicha ?? derivedCheckOut) ? 'valid' : 'absent',
    check_in_source: arrival.date ? 'model_interpreted' : 'none',
    check_out_source: salidaDicha ? 'user_explicit' : derivedCheckOut ? 'calculated' : 'none',
    // CASO-0613: el PMS sabe así que la interpretación viene de este intérprete (sin la clave, usa su puente).
    departure_fixed: salidaDicha ? departure.kind : 'none',
    nights: nochesHastaSalida ?? duration.nights ?? null, guests: v2.visitors_question ? null : (guests.total ?? null),
    requested_apartment_code: apartmentRef ? apartmentRef.resolved_code : null,
    requested_apartment_code_status: apartmentRef ? 'provided' : 'absent',
    preferences: v2.preferences || [], requirements: v2.requirements || [],
    budget_cop: v2?.budget?.amount_cop ?? null, budget_period: v2?.budget?.period || 'absent',
    knowledge_topics: v2.knowledge_topics || [],
    provided_fields: [...new Set(provided)],
    corrections: [...new Set((v2.corrections || []).map((c) => CORRECTION_MAP[c]).filter(Boolean))],
    requests_human: Boolean(v2.requests_human),
    exception_request: Boolean(v2.exception_request),
    cancellation_request: Boolean(v2.cancellation_request),
    payment_reported: Boolean(v2.payment_reported),
    price_objection: Boolean(v2.price_objection),
    accepts_offer: Boolean(v2.accepts_offer),
    // Solo si lo dio: un PMS anterior (esquema estricto) no conoce la clave.
    ...(nombreDado(v2.guest_name) ? { guest_name: nombreDado(v2.guest_name) } : {}),
    // USO ACEPTABLE (2026-10-24): solo si NO es permitido (mismo motivo).
    // CASO-0744 vuelta 2: quien pide trabajo viaja como `pide_trabajo` (solo si lo es: un PMS
    // anterior, de esquema estricto, no conoce la clave).
    ...((s) => ({ ...(s.acceptable_use ? { acceptable_use: s.acceptable_use } : {}),
      ...(s.pide_trabajo ? { pide_trabajo: s.pide_trabajo } : {}) }))(senalPedirTrabajo(v2.acceptable_use, texto)),
    // RUTAS POR INTENCION (2026-11-08): sin clasificacion, la clave no viaja.
    ...(normalizarRutaContacto(v2.contact_route) ? { contact_route: normalizarRutaContacto(v2.contact_route) } : {}),
    // Experimento "el LLM escribe" (2026-09-24): lo que antes se descartaba
    // en esta proyeccion ahora viaja al PMS, que lo acepta con defaults.
    ambiguity: (v2.ambiguity || []).map((a) => ({ field: a.field, reason: a.reason, candidates: a.candidates || [] })),
    unmapped_meaning: v2.unmapped_meaning ?? null,
    duration_kind: duration.kind || 'none',
    guest_composition: (guests.adults ?? guests.children ?? guests.infants) != null
      ? { adults: guests.adults ?? null, children: guests.children ?? null, infants: guests.infants ?? null } : null,
    visitors_question: Boolean(v2.visitors_question),
    references: (v2.references || []).map((r) => ({ raw: r.raw, hint_type: r.hint_type, hint_value: r.hint_value ?? null,
      resolved_code: r.resolved_code ?? null, status: r.status || (r.resolved_code ? 'ok' : 'unresolved') })),
    // Solo cuenta la confianza de lo que el huesped REALMENTE dijo. Antes se
    // tomaba el minimo entre los tres campos siempre, asi que "el 15 de
    // octubre" -- fecha clarisima, sin personas ni duracion -- salia con
    // incertidumbre 1,00: el numero describia lo que el modelo NO sabia, no
    // su duda sobre lo que sabia. Con la politica de confirmacion leyendo
    // este campo, eso habria abierto confirmaciones falsas en casi todos los
    // primeros turnos.
    uncertainty: 1 - Math.min(...[
      arrival.date ? (arrival.confidence ?? 0.5) : null,
      duration.nights ? (duration.confidence ?? 0.5) : null,
      guests.total ? (guests.confidence ?? 0.5) : null
    ].filter((v) => v !== null).concat([1])),
    needs_clarification: missing.length > 0,
    missing_fields: missing,
    _v2: v2
  };
}

// CAMI MULTIPROPIEDAD (P6, R9): el patrón de `resolved_code` es el de la propiedad del
// turno. Miu: el MISMO objeto de arriba (^LF-). A22: ^A22-. Propiedad sin patrón: solo null.
const { esquemaConCodigo } = require('../marca-propiedad');
function esquemaInterpretacionV2Para(propertyKey) {
  return esquemaConCodigo(interpretationSchemaV2, propertyKey,
    (e) => e.properties.references.items.properties.resolved_code);
}

module.exports = { interpretationSchemaV2, projectToLegacyInterpretation, esquemaInterpretacionV2Para };
