'use strict';

const { safeErrorCode } = require('./orchestrator');

function sinNombre(interpretation) {
  const copia = { ...interpretation };
  delete copia.guest_name;
  return copia;
}

function publicInterpretation(value = {}) {
  const {
    _fallback: _ignoredFallback,
    _error_code: _ignoredError,
    _dependency: _ignoredDependency,
    ...interpretation
  } = value;
  // NOMBRE CONFIABLE (2026-10-07): sin nombre dado, la clave no viaja (un PMS
  // anterior la rechazaria por esquema estricto).
  if (typeof interpretation.guest_name !== 'string' || !interpretation.guest_name.trim()) delete interpretation.guest_name;
  // USO ACEPTABLE (2026-10-24): "permitido" (null) no viaja, por la misma razon.
  if (!interpretation.acceptable_use) delete interpretation.acceptable_use;
  // CASO-0744 vuelta 2: la señal de quien pide trabajo solo viaja cuando lo es.
  if (!interpretation.pide_trabajo) delete interpretation.pide_trabajo;
  // RUTAS POR INTENCION (2026-11-08): sin clasificacion (null) no viaja.
  if (!interpretation.contact_route) delete interpretation.contact_route;
  return interpretation;
}

function aiEvidence(value = {}) {
  return {
    fallback: value._fallback === true,
    error_code: value._error_code || null,
    dependency_code: value._dependency?.code || null
  };
}

// LEAD 119 (2026-10-07): "Buen día" diez segundos despues del mensaje del
// anuncio. Un mensaje que es SOLO un saludo no deja superada la respuesta al
// mensaje anterior (que es la que trae el saludo aprobado y la pregunta): el
// PMS no le responde al saludo si esa respuesta ya esta en camino. Misma lista
// que esSoloSaludo() de pms-lite (m0-closed-pilot.service.js).
const SALUDOS = ['hola', 'holaa', 'holi', 'buen dia', 'buenos dias', 'buenas', 'buenas tardes', 'buenas noches', 'buena tarde',
  'buena noche', 'que tal', 'saludos', 'hey', 'hi', 'hello', 'good morning', 'good afternoon', 'good evening', 'como estas',
  'como esta', 'como vas'];
// El texto ya llega normalizado (un solo espacio entre palabras).
const alternativa = (xs) => [...xs].sort((a, b) => b.length - a.length).join('|');
const RE_SALUDO_PURO = new RegExp(`^(?:(?:${alternativa([...SALUDOS, 'cami', 'senor', 'senora', 'gracias'])}) ?)+$`);
const RE_SALUDO = new RegExp(`(?:^| )(?:${alternativa(SALUDOS)})(?: |$)`);
function esSoloSaludo(texto) {
  const t = String(texto || '').replace(/[?¿]/g, ' ').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 40) return false;
  return RE_SALUDO_PURO.test(t) && RE_SALUDO.test(t);
}

// teo-cola #245 (2026-11-16): sin el status HTTP ni el codigo del PMS, un error
// de admision no se puede diagnosticar despues (teo-cola #240). Solo viajan el
// status y un codigo con forma de codigo: un texto libre del PMS podria traer
// datos personales y se reemplaza por 'texto_no_codigo'.
function pmsErrorEvidence(error) {
  const status = Number(error?.response?.status);
  const raw = error?.response?.data?.error;
  const codigo = typeof raw === 'string' ? raw : (typeof raw?.code === 'string' ? raw.code : null);
  return {
    http_status: Number.isInteger(status) ? status : null,
    pms_error: codigo == null ? null : (/^[a-z][a-z0-9_:.-]{0,79}$/i.test(codigo) && !/\d{7,}/.test(codigo) ? codigo : 'texto_no_codigo')
  };
}

function elapsedMs(startedAt, clock) {
  return Math.max(0, Number((clock() - startedAt).toFixed(3)));
}

function createM0CommercialResponder({ capture, ai, closedPilot, pms, logger = console, propiedadDeNumero = null,
  clock = () => Number(process.hrtime.bigint()) / 1e6 }) {
  if (typeof capture !== 'function' || !ai || !closedPilot || !pms) {
    throw new Error('m0_commercial_responder_dependencies_required');
  }

  async function recordFailure(externalMessageId, error, fallback = 'm0_commercial_processing_failed') {
    const code = safeErrorCode(error, fallback);
    try {
      await pms.processingFailure({ external_message_id: externalMessageId, error_code: code, retryable: true });
    } catch (persistenceError) {
      logger.error('[m0-commercial] processing_failure_persistence_failed', {
        code: safeErrorCode(persistenceError, 'processing_failure_persistence_failed'),
        ...pmsErrorEvidence(persistenceError)
      });
    }
    return code;
  }

  // Incremento 062: punto unico de manejo de errores de admision/captura.
  // Nunca deja al cliente en silencio -- intenta, en este orden: registrar
  // el error de forma durable y idempotente en PMS (evita una segunda
  // alerta/respuesta si el mismo evento se reintenta, incluso si esta
  // funcion se invoca mas de una vez para el mismo mensaje), y entregar
  // las dos salidas que ese registro ya deja encoladas (alerta interna +
  // respuesta segura al cliente) usando el mismo mecanismo de entrega que
  // el resto del sistema. Si ni siquiera el registro durable se pudo
  // completar, devuelve handled:false -- ahi si corresponde un 5xx real,
  // porque no queda ninguna evidencia de que el error se atendio.
  async function handleAdmissionError({ from, messageId, timestamp, error, etapa = null }) {
    const code = safeErrorCode(error, 'm0_commercial_admission_failed');
    logger.error('[m0-commercial] admission_error', {
      code, etapa, ...pmsErrorEvidence(error), message_id_present: Boolean(messageId)
    });
    let recorded;
    try {
      recorded = await pms.recordM0AdmissionError({
        phone: from, external_message_id: messageId, error_code: code, occurred_at: timestamp
      });
    } catch (recordError) {
      logger.error('[m0-commercial] admission_error_record_failed', {
        code: safeErrorCode(recordError, 'admission_error_record_failed')
      });
      return { handled: false, code };
    }
    if (recorded?.first_occurrence) {
      try {
        const deliveries = await closedPilot.deliverCommercialOutboxes(recorded.outboxes || []);
        logger.info('[m0-commercial] admission_error_handled', {
          code, deliveries: deliveries.map((item) => item.status)
        });
      } catch (deliveryError) {
        // La entrega es best-effort: el registro durable (log + evento en
        // PMS) ya existe de todas formas, asi que esto no vuelve a lanzar.
        logger.error('[m0-commercial] admission_error_delivery_failed', {
          code: safeErrorCode(deliveryError, 'admission_error_delivery_failed')
        });
      }
    } else {
      logger.info('[m0-commercial] admission_error_deduplicated', { code });
    }
    return { handled: true, code };
  }

  // `phoneNumberId` (P5): solo para mensajes que llegaron a un número de propiedad
  // (A22). Miu no lo pasa y sus llamadas al PMS no cambian.
  // CAMI MULTIPROPIEDAD (P6): un mensaje que llegó a un número de propiedad lleva la
  // propiedad en el contexto del turno (para el prompt y los códigos). Si el PMS ya la
  // trae, se respeta salvo que diga 'miu' (el número manda). Sin número (Miu), el
  // contexto sale tal cual.
  function contextoConPropiedad(context, phoneNumberId) {
    if (!phoneNumberId) return context;
    const delPms = String(context?.property_key || '').trim().toLowerCase();
    if (delPms && delPms !== 'miu') return context;
    let k = null;
    try { k = typeof propiedadDeNumero === 'function' ? propiedadDeNumero(phoneNumberId) : null; } catch { k = null; }
    return { ...(context || {}), property_key: k || 'propiedad_desconocida' };
  }

  async function captureAndAcknowledge({ from, text, messageId, timestamp, name, referral, landingRef, adjunto, ubicacion = null, audioEquipo = null, phoneNumberId = null }) {
    const startedAt = clock();
    const conNumero = phoneNumberId ? { phoneNumberId } : {};
    let captureResult;
    try {
      captureResult = await capture({ from, text, messageId, timestamp, name, referral, landingRef, adjunto, ubicacion, ...(audioEquipo ? { audioEquipo } : {}), ...conNumero });
    } catch (error) {
      const outcome = await handleAdmissionError({ from, messageId, timestamp, error, etapa: 'capture' });
      if (!outcome.handled) throw error; // fallo verdaderamente no manejado -- deja que el 5xx exista
      return {
        captured: false,
        capture_result: null,
        begin: null,
        processing_claimed: false,
        context: {},
        acknowledgement_outboxes: [],
        error_code: outcome.code,
        admission_error_handled: true,
        timings: { capture_ms: elapsedMs(startedAt, clock), acknowledge_ms: elapsedMs(startedAt, clock) }
      };
    }
    const captureMs = elapsedMs(startedAt, clock);
    try {
      // Lead 115 (2026-10-07): solo un mensaje con texto (o audio transcrito)
      // deja superada una aclaracion anterior; una foto suelta no.
      const begin = await closedPilot.beginCommercial({ phone: from, messageId, occurredAt: timestamp, deliver: false,
        conTexto: Boolean(String(text || '').trim()) && !esSoloSaludo(text), ...conNumero });
      return {
        captured: true,
        capture_result: captureResult,
        begin,
        processing_claimed: begin?.result?.processing_claimed === true,
        context: contextoConPropiedad(begin?.result?.context || {}, phoneNumberId),
        acknowledgement_outboxes: begin?.result?.outboxes || [],
        timings: { capture_ms: captureMs, acknowledge_ms: elapsedMs(startedAt, clock) }
      };
    } catch (error) {
      await recordFailure(messageId, error, 'm0_commercial_begin_failed');
      const outcome = await handleAdmissionError({ from, messageId, timestamp, error, etapa: 'begin' });
      if (!outcome.handled) throw error;
      return {
        captured: true,
        capture_result: captureResult,
        begin: null,
        processing_claimed: false,
        context: {},
        acknowledgement_outboxes: [],
        error_code: outcome.code,
        admission_error_handled: true,
        timings: { capture_ms: captureMs, acknowledge_ms: elapsedMs(startedAt, clock) }
      };
    }
  }

  async function processCaptured({ from, text, messageId, today, context = {}, processingClaimed = true,
    lecturaImagen = null, superadoPorRafaga = null, sinNombreDeImagen = false, canal = 'chat' }) {
    if (!processingClaimed) return { ok: true, skipped: 'not_claimed' };
    const startedAt = clock();
    try {
      const interpreted = await ai.interpret({ text, phone: from, today, context });
      // USO ACEPTABLE (2026-10-24): el registro del PMS distingue chat y nota de voz.
      if (interpreted?.acceptable_use) interpreted.acceptable_use = { ...interpreted.acceptable_use, canal: canal === 'nota_voz' ? 'nota_voz' : 'chat' };
      // CASO-0744 vuelta 2 (paridad, dominio 25): la marca de aspirante también distingue chat y nota de voz.
      if (interpreted?.pide_trabajo) interpreted.pide_trabajo = { canal: canal === 'nota_voz' ? 'nota_voz' : 'chat' };
      const completed = await closedPilot.completeCommercial({
        externalMessageId: messageId,
        // Un nombre leido en un pantallazo (de un tercero, de un anfitrion) no es
        // el nombre del huesped: con lecturas de imagen no se toma nombre.
        interpretation: sinNombreDeImagen ? sinNombre(publicInterpretation(interpreted)) : publicInterpretation(interpreted),
        ai: aiEvidence(interpreted),
        // Experimento "el LLM escribe" (2026-09-24): el redactor ve lo mismo
        // que vio el interprete, mas lo que el PMS decidio.
        writerInput: { guestText: text, transcript: Array.isArray(context.transcript) ? context.transcript : [],
          // MEMORIA DE CAMI (2026-11-10): ficha viva y resumen de lo antiguo del PMS.
          fichaViva: context.ficha_viva || null, olderSummary: context.older_summary || null,
          language: interpreted?.language || context.language_preference || null, today,
          // P6: la propiedad y su marca viajan al redactor (solo si las hay: Miu sin cambio).
          ...(context.property_key ? { property_key: context.property_key } : {}),
          ...(context.marca ? { marca: context.marca } : {}) },
        // CAMI LEE IMÁGENES (2026-10-23): categoria de la imagen (nunca su texto)
        // y si el turno queda superado por el siguiente de la rafaga.
        ...(lecturaImagen ? { lecturaImagen } : {}),
        ...(typeof superadoPorRafaga === 'function' ? { superadoPorRafaga } : {})
      });
      return {
        ok: true,
        completed,
        fallback: interpreted._fallback === true,
        timings: { response_ms: elapsedMs(startedAt, clock) }
      };
    } catch (error) {
      const code = await recordFailure(messageId, error);
      logger.error('[m0-commercial] processing_failed_after_durable_capture', {
        message_id_present: Boolean(messageId), code
      });
      return { ok: false, code, timings: { response_ms: elapsedMs(startedAt, clock) } };
    }
  }

  async function deliverAcknowledgement(outboxes = [], beginResult = null) {
    return closedPilot.deliverCommercialOutboxes(outboxes, beginResult);
  }

  return { captureAndAcknowledge, deliverAcknowledgement, processCaptured, handleAdmissionError };
}

module.exports = { createM0CommercialResponder, publicInterpretation, aiEvidence, esSoloSaludo };
