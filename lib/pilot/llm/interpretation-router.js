'use strict';

// Enrutador de interpretacion -- BLOQUE C, secciones G/H/I.
//
// Es el unico punto del webhook que decide si un turno lo entiende la ruta
// conversacional nueva o la legacy. Deliberadamente NO decide nada mas: no
// compone mensajes, no cotiza, no elige apartamento. Todo eso sigue siendo
// determinista dentro de pms-lite, detras de authorized_response_packet y del
// validador de D3.2, que este cambio no toca.
//
// CONTRATO DE SALIDA. Devuelve exactamente lo mismo que PilotAi.interpret():
// la interpretacion legacy mas `_fallback`, `_error_code` y `_dependency`.
// Ni una clave mas, y esto no es cosmetico: publicInterpretation() reenvia al
// PMS TODO lo que no sean esas tres, asi que cualquier campo extra que se
// colara aqui viajaria a produccion como si fuera parte de la interpretacion.
// La observabilidad va al log, nunca al objeto devuelto.
//
// TRES CAIDAS A LEGACY, todas silenciosas para el huesped:
//   1. el gate no autoriza el telefono;
//   2. la ruta nueva falla (timeout, proveedor caido, lazo agotado);
//   3. la ruta nueva devuelve algo que no es una interpretacion utilizable.
// En los tres casos responde la legacy, que es el comportamiento de hoy.

const { evaluateConversationalRoute } = require('./route-gate.js');
const { interpretConversationally } = require('./conversational-engine.js');
const { createPmsToolExecutor } = require('./pms-executor.js');

// Los campos EXACTOS que acepta commercialInterpretationSchema en pms-lite
// (m0-closed-pilot.service.js). Ese esquema es `.strict()`: una sola clave de
// mas y el turno entero se rechaza con 400.
//
// ESTO NO ES TEORICO. projectToLegacyInterpretation() adjunta `_v2` para
// observabilidad, y publicInterpretation() solo retira `_fallback`,
// `_error_code` y `_dependency`. Sin esta lista, `_v2` habria viajado al PMS
// y el primer mensaje del telefono de prueba habria sido rechazado. Se
// descubrio validando la proyeccion contra el esquema real antes de encender
// la ruta, no despues.
//
// Una lista explicita, ademas, no se desincroniza en silencio: si el PMS
// cambia el contrato, falla la prueba que compara ambas listas.
const PMS_INTERPRETATION_FIELDS = Object.freeze([
  'intent', 'language', 'check_in', 'check_out', 'check_in_status', 'check_out_status',
  'check_in_source', 'check_out_source', 'nights', 'guests', 'requested_apartment_code',
  'requested_apartment_code_status', 'preferences', 'requirements', 'budget_cop',
  'budget_period', 'knowledge_topics', 'provided_fields', 'corrections', 'requests_human',
  'exception_request', 'cancellation_request', 'payment_reported', 'price_objection', 'accepts_offer', 'uncertainty', 'needs_clarification', 'missing_fields',
  // Experimento "el LLM escribe" (2026-09-24): senales V2 que el PMS ya acepta.
  'ambiguity', 'unmapped_meaning', 'duration_kind', 'guest_composition', 'visitors_question', 'references',
  // NOMBRE CONFIABLE (2026-10-07): solo viaja cuando el huesped dio un nombre.
  'guest_name',
  // USO ACEPTABLE (2026-10-24): solo viaja si el pedido NO es permitido.
  'acceptable_use',
  // RUTAS POR INTENCION (2026-11-08): viaja si el modelo clasifico.
  'contact_route',
  // CASO-0613 (prevención 3.2): la salida que el huésped fijó ('fixed' | 'range_end' | 'none'). El PMS debe estar
  // desplegado ANTES (su esquema es estricto y la acepta desde el commit de CASO-0613).
  'departure_fixed',
  // CASO-0744 vuelta 2: quien pide trabajo ({canal}); solo viaja cuando lo es. El PMS debe estar
  // desplegado ANTES (esquema estricto; la acepta desde fix/caso-0744-pedir-trabajo-pms).
  'pide_trabajo'
]);

function onlyPmsFields(interpretation) {
  const clean = {};
  for (const field of PMS_INTERPRETATION_FIELDS) clean[field] = interpretation[field];
  // Un PMS anterior rechaza la clave (esquema estricto): sin nombre, no viaja.
  if (typeof clean.guest_name !== 'string' || !clean.guest_name.trim()) delete clean.guest_name;
  if (!clean.acceptable_use) delete clean.acceptable_use;
  if (!clean.contact_route) delete clean.contact_route;
  if (!clean.pide_trabajo) delete clean.pide_trabajo;
  return clean;
}

// Lo que se registra de un turno de la ruta nueva. Sin texto del huesped, sin
// telefono, sin identificadores: solo lo que permite responder "¿funciono, que
// tools uso, cuanto costo y en que se diferencio del parser?".
function logConversationalTurn(logger, payload) {
  logger.log('[llm-route] conversational_turn', payload);
}

const INSTRUCCION_RESERVA_PROPIA_CHAT = 'Esas fechas se cruzan con SU PROPIA reserva (data.reserva_propia), que sigue igual a su nombre: '
  + 'no es una reserva nueva ni falta de disponibilidad. No marques que pide una persona por esto: el cambio de fechas de su reserva '
  + 'lo maneja el sistema. Solo si dice que es OTRA estadía (otra persona u otro apartamento) usa la disponibilidad como siempre.';
function instruccionParaChat(toolName, resultado) {
  if (toolName !== 'check_availability' || !resultado || typeof resultado !== 'object') return resultado;
  if (!resultado.data || typeof resultado.data !== 'object' || !resultado.data.reserva_propia) return resultado;
  return { ...resultado, instruccion: INSTRUCCION_RESERVA_PROPIA_CHAT };
}

function createInterpretationRouter({ legacyAi, provider, pmsClient, logger = console,
  env = process.env, flags = {}, timeoutMs }) {

  if (!legacyAi || typeof legacyAi.interpret !== 'function') {
    throw Object.assign(new Error('legacy_ai_required'), { code: 'legacy_ai_required' });
  }

  async function interpret({ text, phone, today, context: contextoPms = {} }) {
    // TRAMO DE RESERVA PARTIDA (PMS, 2026-11-19, DECISIONES_LOG punto 28): el PMS pone el lead del
    // turno en context.lead_id. Solo viaja al contexto de las tools (tramo_lead_id: check_availability
    // y quote_stay reconocen el tramo pegado a su estadía); nunca al modelo.
    const { lead_id: tramoLeadId, ...context } = contextoPms || {};
    const gate = evaluateConversationalRoute(phone, env);

    if (!gate.allowed) {
      // A nivel debug: en produccion este caso es el 100% del trafico mientras
      // la ruta esta apagada, y registrarlo en info seria ruido puro.
      return legacyAi.interpret({ text, phone, today, context });
    }

    if (!provider) {
      logger.warn('[llm-route] provider_missing_falling_back_to_legacy');
      return legacyAi.interpret({ text, phone, today, context });
    }

    const startedAt = Date.now();
    let result;
    try {
      const ejecutorPms = createPmsToolExecutor({
        pmsClient,
        // El contexto de la tool lo fija el webhook, no el modelo. `as_of` es
        // la fecha de referencia del turno: sin ella, disponibilidad y
        // cotizacion se resolverian contra el reloj del PMS en vez de contra
        // el dia que la conversacion da por hoy.
        // `proposal_snapshot`: las propuestas que la conversacion ya tiene (las
        // pone el PMS, no el modelo). Con ellas check_availability reconoce al
        // titular de un preaviso de primera opcion y no le muestra su propio
        // apartamento retenido como no disponible (PMS, revision 2dcbcea).
        // `beneficios_estadia` (PMS, 2026-11-12, migración 1440): a quien no se le
        // cobra early/late (VIP), get_policy no le muestra ese precio. Lo pone el PMS.
        context: { as_of: today, proposal_snapshot: context.proposal_snapshot ?? null,
          ...(context.beneficios_estadia ? { beneficios_estadia: context.beneficios_estadia } : {}),
          ...(Number.isInteger(tramoLeadId) && tramoLeadId > 0 ? { tramo_lead_id: tramoLeadId } : {}) },
        // CASO-0569 t13 / CASO-0165 t10 (r4b; paridad dominio 25 con la llamada, que ya lo manda):
        // check_availability y quote_stay reciben el lead del turno como lead_id. Con él el PMS
        // reconoce SU reserva (no la cuenta como cupo ajeno), la salida que fijó y las excepciones
        // por lead ya aprobadas. SOLO a esas dos: get_policy sigue con beneficios_estadia y
        // search_commercial_knowledge con la propuesta, como hoy. En el chat las tools solo
        // informan al intérprete; el precio al huésped sigue saliendo de la propuesta del motor M0.
        contextoPorTool: Number.isInteger(tramoLeadId) && tramoLeadId > 0
          ? { check_availability: { lead_id: tramoLeadId }, quote_stay: { lead_id: tramoLeadId } } : null,
        logger
      });
      // Revisión r4b (P2-4): la instrucción de la reserva propia del PMS está escrita para la llamada
      // ("usa pedir_persona…"); el intérprete del chat no tiene esa herramienta y podría marcar que pide
      // una persona. En el chat se cambia por una nota neutra: el dato (reserva_propia) queda igual.
      const executor = async (toolName, args) => instruccionParaChat(toolName, await ejecutorPms(toolName, args));

      result = await interpretConversationally({
        text,
        today,
        transcript: Array.isArray(context.transcript) ? context.transcript : [],
        commercialContext: context,
        language: context.language || null,
        pendingConfirmation: context.pending_confirmation || null,
        olderSummary: context.older_summary || null,
        // MEMORIA DE CAMI (2026-11-10): ficha viva del PMS.
        fichaViva: context.ficha_viva || null,
        caseState: context.case_state || null
      }, {
        provider,
        executor,
        logger,
        timeoutMs,
        // Por defecto la confirmacion semantica queda en observacion: hoy el
        // PMS no persiste `pending_confirmation`, y abrir una confirmacion que
        // nadie guarda produciria una pregunta que se repite cada turno.
        flags: { shadowParser: true, semanticConfirmation: false, ...flags }
      });
    } catch (error) {
      logger.error('[llm-route] conversational_route_threw', {
        code: String(error?.code || 'unknown').slice(0, 60),
        message: String(error?.message || '').slice(0, 200)
      });
      return legacyAi.interpret({ text, phone, today, context });
    }

    if (!result?.ok || !result.interpretation) {
      logConversationalTurn(logger, {
        outcome: 'fallback_to_legacy',
        error_code: result?.error_code || 'no_interpretation',
        tools_called: (result?.tool_trace || []).length,
        tool_names: (result?.tool_trace || []).map((entry) => entry.tool),
        latency_ms: Date.now() - startedAt
      });
      return legacyAi.interpret({ text, phone, today, context });
    }

    const tiempoDeTools = result.tool_trace.reduce((suma, entry) => suma + (entry.latency_ms || 0), 0);

    logConversationalTurn(logger, {
      outcome: 'ok',
      provider: provider.name || null,
      model: provider.model || null,
      tools_called: result.tool_trace.length,
      // Nombre y estado, nunca los argumentos: un argumento puede llevar texto
      // del huesped.
      tools: result.tool_trace.map((entry) => `${entry.tool}:${entry.status}`),
      iterations: result.iterations,
      usage: result.usage,
      // DESGLOSE DE LATENCIA, pedido tras D0 (p50 5,3 s / p95 13,4 s). Sin
      // separar proveedor de PMS no se puede saber que optimizar, y optimizar
      // a ciegas es como se rompe algo que funcionaba. `tools_ms` es la suma
      // real de cada llamada al puente; lo que queda es el proveedor mas el
      // armado del contexto.
      tools_ms: tiempoDeTools,
      llm_ms: Math.max(0, (result.latency_ms ?? 0) - tiempoDeTools),
      con_tools: result.tool_trace.length > 0,
      // Diferencias contra el parser determinista. En SHADOW: se miden, no
      // deciden nada. Es el numero que dira si la ruta nueva entiende mejor.
      shadow_discrepancies: result.shadow?.discrepancies || null,
      confirmation_opened: Boolean(result.confirmation),
      latency_ms: result.latency_ms
    });

    return {
      ...onlyPmsFields(result.interpretation),
      _fallback: false,
      _error_code: null,
      _dependency: null
    };
  }

  // Se reexpone el resto de la superficie de PilotAi por delegacion: hoy el
  // responder solo llama interpret(), pero devolver un objeto que solo tiene
  // interpret() convertiria cualquier uso futuro en un TypeError en
  // produccion en vez de un fallo de arranque.
  return {
    interpret,
    present: (...args) => legacyAi.present(...args),
    redact: (...args) => legacyAi.redact(...args),
    structured: (...args) => legacyAi.structured(...args)
  };
}

module.exports = { createInterpretationRouter, PMS_INTERPRETATION_FIELDS };
