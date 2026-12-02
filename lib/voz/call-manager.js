'use strict';

// Orquestador de las llamadas de voz (plan A del documento de diseño):
//
//   Cliente WhatsApp --llama--> Meta --SIP--> OpenAI Realtime
//                                              | webhook realtime.call.incoming
//                                              v
//   whatsapp-webhook (este modulo):
//     1. verifica la firma del webhook de OpenAI;
//     2. pide al PMS el contexto y el gasto del mes; aplica el tope;
//     3. acepta la llamada con las instrucciones de Cami voz y las
//        herramientas de lectura (o la rechaza y escribe por WhatsApp);
//     4. abre el WebSocket lateral y ejecuta las herramientas contra el PMS
//        (POST /internal/conversational-tool, solo lectura);
//     5. al colgar: transcripcion en texto + resumen al PMS y un WhatsApp con
//        el resumen y el siguiente paso (la llamada abre la ventana de 24 h).
//
// El audio nunca pasa por aqui ni se guarda. Los logs llevan el telefono
// enmascarado (ultimos 4) y nunca texto de la conversacion.

const { decidirAdmision, costoDeLlamada, costoMaximoPorLlamada } = require('./cost-guard');
const { verifyOpenAiWebhook } = require('./openai-webhook-signature');
const { parseOpenAiCallIncoming } = require('./call-events');
const { herramientasDeVoz, instruccionesCamiVoz, instruccionSaludo, instruccionUltimoMinuto, instruccionCincoMinutos, HERRAMIENTAS_PMS,
  NOMBRES_HERRAMIENTAS, normalizarArgsVoz, menoresValidos, codigoApartamento, salidaDesde, comoDecirlo, avisoImagenEnChat, aliadoDesdeInicio,
  herramientasTenGoVoz, instruccionesCamiTenGoVoz, instruccionSaludoTenGo, primerDeseoDesdeInicio, instruccionUltimoMinutoTenGo, nombreTenGo,
  herramientasEquiposVoz, instruccionesCamiEquiposVoz, instruccionSaludoEquipos, instruccionUltimoMinutoEquipos, HERRAMIENTAS_COMERCIALES,
  herramientasMarcaVoz, instruccionesCamiMarcaVoz, marcaDesdeInicio, instruccionSaludoMarca, instruccionUltimoMinutoMarca } = require('./cami-voz');
const { photoForKey, videoForKey } = require('../pilot/apartment-photos');

// Revision 2026-10-19 (P1-2, P2-5): los textos al huesped son FIJOS y viven en
// el PMS (voz-llamadas.service.js), que los encola por la cola de siempre
// (control humano, CEM). El webhook solo elige el paso y, si el PMS responde
// 'sin_caso' (quien llama nunca escribio), envia ese mismo texto fijo directo.
const PASOS = ['cotizacion', 'persona', 'estadia', 'escribenos'];
const ALERTAS = ['persona', 'queja', 'emergencia'];
// USO ACEPTABLE (2026-10-24): si el PMS no responde, Cami igual NO ejecuta el
// pedido y dice esto (los textos aprobados viven en uso_aceptable_v1).
const USO_ACEPTABLE_RESPALDO = Object.freeze({
  prohibido: 'Con eso no te puedo ayudar, porque va en contra de nuestra política de uso aceptable. Si necesitas otra cosa, con mucho gusto te ayudo.',
  restringido: 'Eso lo tengo que consultar primero con el equipo, porque necesita una revisión o un permiso especial. Te confirmamos por el chat de WhatsApp.',
});
// Velocidad de la voz de Cami de TenGo (Realtime acepta 0.25-1.5; 1 = normal).
const VELOCIDAD_VOZ_TENGO = 1.05;
const MAX_SALIDA_HERRAMIENTA = 6000;
const MAX_TURNOS = 400;
// ALIADOS (2026-10-23): la entrevista puede durar mas que una llamada de ventas
// (la politica voz_aliados_v1 del PMS manda), con este techo duro de 50 min
// (coordinacion, 2026-10-23): la doc oficial de OpenAI da hasta 60 min por
// sesion Realtime y corta sin avisar; 10 min de margen.
const DURACION_MAX_ALIADO_TECHO_MIN = 50;
// Aviso de cierre de la entrevista: a 3 min del final (minuto 37 de 40).
const AVISO_CIERRE_ALIADO_MS = 3 * 60_000;
// Una entrevista larga tiene muchos turnos (revision 2026-10-23, P2-2): el PMS
// acepta hasta 1000 (migracion 907); las de ventas siguen en 400.
const MAX_TURNOS_ALIADO = 1000;
// CAMI DE VOZ DE TENGO (GO José Manuel, 2026-10-30): techo duro de la llamada
// al 7355; la política del PMS (inicio.tengocamello.duracion_max_min) manda por debajo.
const DURACION_MAX_TENGO_TECHO_MIN = 30;
// ASISTENTE DE UNA MARCA (Quedó Bien, 2026-11-11): techo duro; la política
// reparaciones_v1.voz.duracion_max_min del PMS manda por debajo.
const DURACION_MAX_MARCA_TECHO_MIN = 20;
// Herramientas de la marca: el PMS decide con el call_id. Solo estas claves pasan.
const ARGS_MARCA = { descripcion: 600, oficio: 40, zona: 60, nombre: 120, trabajo: 20, preferencia: 200, inicio: 40, motivo: 300 };
// Mismos valores que el esquema del PMS: un valor raro del modelo se descarta, no tumba la herramienta.
const ENUMS_MARCA = { urgencia: ['normal', 'pronto', 'emergencia'], concepto: ['visita', 'anticipo', 'saldo'], tipo: ['persona', 'queja', 'emergencia'] };
function argsMarca(args = {}) {
  const out = {};
  for (const [k, max] of Object.entries(ARGS_MARCA)) {
    if (typeof args?.[k] === 'string' && args[k].trim()) out[k] = args[k].trim().slice(0, max);
  }
  for (const [k, valores] of Object.entries(ENUMS_MARCA)) {
    if (valores.includes(args?.[k])) out[k] = args[k];
  }
  if (typeof args?.consentimiento_datos === 'boolean') out.consentimiento_datos = args.consentimiento_datos;
  return out;
}

function mascara(telefono) {
  const d = String(telefono || '').replace(/\D/g, '');
  return d ? `***${d.slice(-4)}` : null;
}

function hoyBogota(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now);
}

function createVozCallManager({
  config, http, WebSocketImpl, pms, executePmsTool, sendText, sendImage = null, sendVideo = null, entregarAhora = null, sendTextTengo = null, numerosEquipos = null, sendTextEquipos = null, numerosMarca = null, sendTextMarca = null,
  // CAMI MULTIPROPIEDAD (P5, I2): { todosIds(), refrescarSiVencio(), propiedadDe? } de lib/pilot/numero-propiedad.js.
  numerosPropiedad = null, logger = console,
  now = () => Date.now(), timers = { setTimeout, clearTimeout },
}) {
  const activas = new Map();
  const vistas = new Map(); // callId -> ms, para deduplicar reintentos del webhook
  const headers = () => ({ Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' });
  const costoMax = costoMaximoPorLlamada(config);

  function yaVista(callId) {
    const t = now();
    for (const [id, at] of vistas) if (t - at > 6 * 3600 * 1000) vistas.delete(id);
    if (vistas.has(callId)) return true;
    vistas.set(callId, t);
    return false;
  }

  async function openai(path, body) {
    return http.post(`${config.apiBase}${path}`, body ?? {}, { headers: headers(), timeout: 10_000 });
  }

  async function pmsSeguro(nombre, fn) {
    try { return await fn(); } catch (error) {
      logger.error('[voz] pms_fallo', { paso: nombre, code: error?.code || null, http_status: error?.response?.status || null });
      return null;
    }
  }

  async function rechazarEnOpenAi(entrada) {
    try { await openai(`/realtime/calls/${encodeURIComponent(entrada.callId)}/reject`, { status_code: 486 }); } catch (error) {
      logger.error('[voz] reject_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
    }
  }

  async function rechazar(entrada, motivo) {
    await rechazarEnOpenAi(entrada);
    logger.info('[voz] llamada_rechazada', { motivo, phone: mascara(entrada.telefono) });
    // El PMS encola el aviso fijo (y lo suprime si una persona tiene la
    // conversacion). Si el PMS no responde no se escribe nada: no se puede
    // saber si hay una persona al mando.
    const r = await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'rechazada', motivo,
      avisar_huesped: true }));
    await enviarDirectoSiSinCaso(entrada, r);
  }

  // SALIDA Y LATE CHECK-OUT (2026-10-26): el PMS crea el cobro (misma función
  // que el chat) y lo encola al chat; sin conversación, el texto vuelve y se
  // envía directo, como el seguimiento.
  async function solicitarLateCheckout(ctx, args, tipo = 'late') {
    const crudo = String((tipo === 'early' ? args?.hora : args?.hasta) || '').trim();
    const hora = /^\d{1,2}:\d{2}$/.test(crudo) ? crudo : null;
    const palabra = tipo === 'early' ? 'EARLY' : 'LATE';
    const r = await pmsSeguro('late_checkout', () => pms.vozLateCheckout({ call_id: ctx.callId, ...(tipo === 'early' ? { tipo, ...(hora ? { hora } : {}) } : (hora ? { hasta: hora } : {})) }));
    if (!r) {
      return { status: 'error', reason: 'no_se_pudo_registrar',
        instruccion_modelo: `No pude pedirlo ahora: dile que escriba ${palabra} por el chat de WhatsApp y ahí se lo confirman. No des datos de pago por teléfono.` };
    }
    let enviadoDirecto = false;
    if (r.seguimiento_via === 'sin_caso' && r.seguimiento_texto && ctx.telefono) {
      try { await sendText(ctx.telefono, r.seguimiento_texto); enviadoDirecto = true; } catch (error) {
        logger.error('[voz] late_checkout_texto_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      }
    }
    const instruccion = r.seguimiento_via === 'sin_caso' && !enviadoDirecto
      ? `No pude escribirle al chat: dile que escriba ${palabra} por el chat de WhatsApp. No des datos de pago por teléfono.`
      : (r.instruccion_modelo || null);
    return { status: r.solicitado || r.estado === 'falta_hora' ? 'ok' : 'not_authorized', data: { estado: r.estado || r.motivo || null,
      enviado_al_chat: r.enviado_al_chat === true || enviadoDirecto }, instruccion_modelo: instruccion };
  }

  // Quien llama no tiene conversacion en el PMS: el mismo texto fijo, directo.
  async function enviarDirectoSiSinCaso(entrada, r) {
    if (r?.seguimiento_via !== 'sin_caso' || !r.seguimiento_texto || !entrada.telefono) return false;
    let enviado = false;
    try { await sendText(entrada.telefono, r.seguimiento_texto); enviado = true; } catch (error) {
      logger.error('[voz] texto_directo_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
    }
    await pmsSeguro('seguimiento_directo', () => pms.vozSeguimientoDirecto({ call_id: entrada.callId, enviado }));
    return enviado;
  }

  // TENGO (2026-10-30): el texto lo da el PMS y sale SIEMPRE desde el 7355
  // (sendTextTengo), nunca por sendText (que sale desde Miu). Sin emisor de
  // TenGo configurado no se envía nada. Se reporta al PMS como el directo de Miu.
  async function enviarTengo(entrada, texto) {
    if (!texto || !entrada.telefono) return false;
    let enviado = false;
    if (!sendTextTengo) {
      logger.error('[voz] tengocamello_sin_emisor', { phone: mascara(entrada.telefono) });
    } else {
      try { await sendTextTengo(entrada.telefono, texto); enviado = true; } catch (error) {
        logger.error('[voz] tengocamello_texto_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      }
    }
    await pmsSeguro('seguimiento_directo', () => pms.vozSeguimientoDirecto({ call_id: entrada.callId, enviado }));
    return enviado;
  }

  // Rechazo de una llamada al 7355. conAviso: el PMS ya confirmó que la llamada
  // es de TenGo (respondió `tengocamello`), así que su texto es de TenGo y sale
  // desde el 7355. Sin esa confirmación solo se registra el rechazo, sin aviso:
  // un PMS que no conoce TenGo lo encolaría por la cola de Miu.
  async function rechazarTengo(entrada, motivo, { conAviso }) {
    await rechazarEnOpenAi(entrada);
    logger.info('[voz] llamada_rechazada', { motivo, phone: mascara(entrada.telefono), numero: 'tengocamello' });
    if (!conAviso) {
      await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'rechazada', motivo }));
      return;
    }
    const r = await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'rechazada', motivo,
      avisar_huesped: true }));
    await enviarTengo(entrada, r?.seguimiento_via === 'tengocamello' ? r.seguimiento_texto : null);
  }

  function sesion(ctx) {
    if (ctx.marca) {
      return {
        type: 'realtime',
        model: config.modelo,
        instructions: instruccionesCamiMarcaVoz({ hoy: ctx.hoy, marca: ctx.marca, duracionMaxMin: ctx.duracionMaxMin }),
        // Voz propia de la marca (config.marca.voz); sin ella, la de siempre.
        audio: { input: { transcription: { model: config.modeloTranscripcion, language: 'es' } }, output: { voice: ctx.marca.voz || config.voz } },
        tools: herramientasMarcaVoz(),
        tool_choice: 'auto',
      };
    }
    if (ctx.equipos) {
      return {
        type: 'realtime',
        model: config.modelo,
        instructions: instruccionesCamiEquiposVoz({ hoy: ctx.hoy, nombre: ctx.equipos.nombre, negocio: ctx.equipos.negocio, rol: ctx.equipos.rol, categorias: ctx.equipos.categorias,
          litros: ctx.equipos.litros, consultas: ctx.equipos.consultas, duracionMaxMin: ctx.duracionMaxMin }),
        audio: { input: { transcription: { model: config.modeloTranscripcion, language: 'es' } }, output: { voice: config.voz, speed: VELOCIDAD_VOZ_TENGO } },
        tools: herramientasEquiposVoz({ consultas: ctx.equipos.consultas }),
        tool_choice: 'auto',
      };
    }
    if (ctx.tengo) {
      return {
        type: 'realtime',
        model: config.modelo,
        instructions: instruccionesCamiTenGoVoz({ hoy: ctx.hoy, nombre: ctx.tengo.nombre, duracionMaxMin: ctx.duracionMaxMin, primerDeseo: ctx.tengo.primerDeseo }),
        audio: {
          input: { transcription: { model: config.modeloTranscripcion, language: 'es' } },
          // José Manuel, 2026-10-30 (muestras de voz): marin, 5 % más rápida, solo en el 7355.
          output: { voice: config.voz, speed: VELOCIDAD_VOZ_TENGO },
        },
        tools: herramientasTenGoVoz(),
        tool_choice: 'auto',
      };
    }
    return {
      type: 'realtime',
      model: config.modelo,
      instructions: instruccionesCamiVoz({ hoy: ctx.hoy, nombre: ctx.nombre, huespedAirbnb: ctx.huespedAirbnb,
        personaAlMando: ctx.personaAlMando, propietariaOnboarding: ctx.propietariaOnboarding, paqueteMagia: ctx.paqueteMagia, duracionMaxMin: ctx.duracionMaxMin,
        inventario: ctx.inventario, aliado: ctx.aliado, clienteReconocido: ctx.sinComerciales ? null : ctx.clienteReconocido,
        direccionEstadia: ctx.aliado ? null : ctx.direccionEstadia, saldoEstadia: ctx.aliado ? null : ctx.saldoEstadia, apartamentoListo: ctx.aliado ? null : ctx.apartamentoListo, salida: ctx.salida, lateCheckout: !ctx.sinEstadia,
        reserva30: ctx.aliado ? null : ctx.reserva30, publicacionPendiente: ctx.aliado ? null : ctx.publicacionPendiente,
        fichaViva: ctx.aliado ? null : ctx.fichaViva, preReservaViva: ctx.aliado ? null : ctx.preReservaViva,
        confianza: ctx.aliado || ctx.sinComerciales ? null : ctx.confianza, anosAnfitrion: ctx.anosAnfitrion,
        estadiaCoanfitrion: ctx.aliado ? null : ctx.estadiaCoanfitrion }),
      audio: {
        input: { transcription: { model: config.modeloTranscripcion, language: 'es' } },
        output: { voice: config.voz },
      },
      tools: herramientasDeVoz({ sinComerciales: ctx.sinComerciales, aliado: Boolean(ctx.aliado), paqueteMagia: ctx.paqueteMagia, sinEstadia: ctx.sinEstadia,
        salida: ctx.salida, sinOfertas: ctx.sinOfertas }),
      tool_choice: 'auto',
    };
  }

  /**
   * Webhook de OpenAI. Devuelve {status, body} de inmediato y procesa la
   * llamada en segundo plano (`procesando`, expuesto para pruebas).
   */
  function handleWebhook({ rawBody, headers: reqHeaders, body }) {
    if (!config.habilitada) return { status: 404, body: { error: 'voz_deshabilitada' } };
    const firma = verifyOpenAiWebhook({ rawBody, headers: reqHeaders, secret: config.webhookSecret, nowMs: now() });
    if (!firma.ok) {
      logger.warn('[voz] webhook_firma_rechazada', { code: firma.error });
      return { status: firma.status, body: { error: firma.error } };
    }
    const entrada = parseOpenAiCallIncoming(body);
    if (!entrada) {
      logger.info('[voz] webhook_ignorado', { type: String(body?.type || '').slice(0, 60) });
      return { status: 200, body: { ok: true } };
    }
    if (yaVista(entrada.callId)) return { status: 200, body: { ok: true, deduplicated: true } };
    const procesando = atender(entrada).catch((error) => {
      logger.error('[voz] atender_fallo', { code: error?.code || error?.message || 'unknown' });
    });
    return { status: 200, body: { ok: true }, procesando };
  }

  async function atender(entrada) {
    // REENVÍO DE NÚMEROS (2026-11-07): un número que atiende otro servicio (p. ej. el demo
    // de fincas) no tiene Cami de voz. Se rechaza sin PMS y sin escribir por WhatsApp.
    if (entrada.destinoId && (config.reenvioPhoneNumberIds || []).includes(entrada.destinoId)) {
      logger.info('[voz] llamada_rechazada', { motivo: 'numero_reenviado', numero: 'reenvio' });
      return rechazarEnOpenAi(entrada);
    }
    // SEGUNDO NÚMERO (2026-10-28; Cami de TenGo, 2026-10-30): una llamada al
    // número de TenGo Camello nunca llega a Cami de Miu (ni sus herramientas ni
    // el WhatsApp que sale desde Miu): la atiende Cami de TenGo (atenderTengo).
    // Número llamado: primero el phone_number_id de Meta (confiable); el To queda de respaldo.
    const tengo = Boolean((config.tengoPhoneNumberId && entrada.destinoId === config.tengoPhoneNumberId)
      || (entrada.destino && (config.destinosAjenos || []).includes(entrada.destino)));
    // CAMI MULTIPROPIEDAD (P5, I2): llamadas a un número de propiedad (A22) APAGADAS
    // en la fase 1. Solo se reconoce por la cabecera SIP x-wa-meta-phone-number-id
    // (destinoId); sin ella la llamada sigue como hoy. La lista incluye propiedades
    // apagadas: su llamada tampoco llega a Cami de Miu.
    let propiedad = false;
    if (!tengo && numerosPropiedad && entrada.destinoId && entrada.destinoId !== String(config.miuPhoneNumberId || '')) {
      propiedad = numerosPropiedad.todosIds().has(entrada.destinoId);
      if (!propiedad) {
        try { await numerosPropiedad.refrescarSiVencio(); } catch { /* se conserva lo último */ }
        propiedad = numerosPropiedad.todosIds().has(entrada.destinoId);
      }
    }
    logger.info('[voz] llamada_entrante', { phone: mascara(entrada.telefono), wacid_present: Boolean(entrada.wacid),
      destino_presente: Boolean(entrada.destino), destino_id_presente: Boolean(entrada.destinoId),
      numero: tengo ? 'tengocamello' : propiedad ? 'propiedad' : 'miu',
      sip_header_names: Array.isArray(entrada.sipHeaderNames) ? entrada.sipHeaderNames.slice(0, 30) : [] });
    if (propiedad) {
      logger.warn('[voz] llamada_a22_rechazada', { phone: mascara(entrada.telefono), destino_id_presente: true,
        property_key: typeof numerosPropiedad.propiedadDe === 'function' ? numerosPropiedad.propiedadDe(entrada.destinoId) : null });
      return rechazarEnOpenAi(entrada);
    }
    if (tengo) return atenderTengo(entrada);
    // Número de Equipos (2026-11-01): la lista es dato del PMS. Solo un número que se sabe
    // ajeno a Miu espera a leerla. Si falta la cabecera SIP o no se conoce el número de Miu,
    // la llamada sigue siempre por Miu, como antes, con la lista como esté. Un número que se
    // sabe ajeno y sin lista se rechaza: no le corresponde a Cami de Miu.
    const miuId = String(config.miuPhoneNumberId || '');
    // Número de una MARCA (Quedó Bien, 2026-11-11): antes que Equipos. Misma regla: solo
    // un número que se sabe ajeno a Miu espera a leer la lista.
    if (numerosMarca && miuId && entrada.destinoId && entrada.destinoId !== miuId) {
      const listaMarca = numerosMarca.ids().has(entrada.destinoId) ? numerosMarca.ids() : await numerosMarca.refrescarSiVencio();
      if (listaMarca.has(entrada.destinoId)) return atenderMarca(entrada);
    }
    if (numerosEquipos && miuId && entrada.destinoId && entrada.destinoId !== miuId) {
      const lista = numerosEquipos.ids().has(entrada.destinoId) ? numerosEquipos.ids() : await numerosEquipos.refrescarSiVencio();
      if (lista.has(entrada.destinoId)) return atenderEquipos(entrada);
      if (!lista.size) {
        logger.warn('[voz] equipos_sin_lista', { phone: mascara(entrada.telefono) });
        return rechazarEnOpenAi(entrada);
      }
    }
    // Marca (revisión 2026-11-11, P1): un número que se sabe ajeno a Miu, con la lista de
    // marcas sin leer, pudo ser de una marca: no se le entrega a Cami de Miu.
    if (numerosMarca && miuId && entrada.destinoId && entrada.destinoId !== miuId && numerosMarca.cargada && !numerosMarca.cargada()) {
      logger.warn('[voz] marca_sin_lista', { phone: mascara(entrada.telefono) });
      return rechazarEnOpenAi(entrada);
    }
    if (!config.apiKey) {
      logger.error('[voz] sin_api_key');
      return;
    }
    const inicio = await pmsSeguro('inicio', () => pms.vozInicio({
      call_id: entrada.callId, telefono: entrada.telefono, wacid: entrada.wacid, modelo: config.modelo,
      costo_max_llamada_usd: costoMax, duracion_max_min: config.duracionMaxMin,
    }));
    // Sin el PMS no se puede saber el gasto del mes: no se acepta (el tope manda).
    if (!inicio) return rechazar(entrada, 'pms_no_disponible');
    // Perfil de ALIADO (2026-10-23): entrevista de descubrimiento, sin cotizar,
    // con su propia duracion maxima (acotada); el tope mensual sigue mandando.
    const aliado = aliadoDesdeInicio(inicio.aliado_voz);
    const duracionMaxMin = aliado?.duracionMaxMin
      ? Math.min(DURACION_MAX_ALIADO_TECHO_MIN, Math.max(config.duracionMaxMin, aliado.duracionMaxMin)) : config.duracionMaxMin;
    const enCursoUsd = [...activas.values()].reduce((s, c) => s + (Number(c.costoMax) || costoMax), 0);
    const decision = decidirAdmision({ usoMesUsd: inicio.uso_mes_usd, enCurso: activas.size, enCursoUsd, topeUsdMes: config.topeUsdMes,
      duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto });
    if (!decision.admitir) {
      logger.warn('[voz] tope', { motivo: decision.motivo, uso_mes_usd: inicio.uso_mes_usd, en_curso: activas.size });
      return rechazar(entrada, decision.motivo);
    }

    const ctx = {
      ...entrada, hoy: hoyBogota(new Date(now())),
      nombre: aliado?.nombre || inicio.nombre_saludo || inicio.propietaria_onboarding?.nombre_saludo || null,
      aliado, duracionMaxMin, costoMax: costoMaximoPorLlamada({ duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto }),
      // Onboarding de propietarias (2026-10-23): sin cotizar ni ofrecer, sin seguimiento automatico.
      // Un aliado no es huesped ni venta: su perfil manda (el PMS ya resolvio la precedencia).
      propietariaOnboarding: !aliado && inicio.propietaria_onboarding?.no_cotizar === true,
      // Demo del Paquete Magia (2026-10-24): dueño de un negocio de ejemplo; sin cotizar ni seguimiento automático.
      paqueteMagia: !aliado && inicio.paquete_magia?.no_cotizar === true,
      huespedAirbnb: !aliado && inicio.huesped_airbnb === true, personaAlMando: !aliado && inicio.persona_al_mando === true,
      // Publicación por verificar (2026-11-09): solo contexto; lo comercial sigue encendido.
      publicacionPendiente: !aliado && typeof inicio.publicacion_por_verificar?.codigo === 'string' ? inicio.publicacion_por_verificar.codigo.slice(0, 20) : null,
      // Corporativo o frecuente (2026-10-27): bienvenida de regreso y tarifas normales.
      clienteReconocido: !aliado && inicio.cliente_reconocido && typeof inicio.cliente_reconocido === 'object' ? inicio.cliente_reconocido : null,
      // Dirección exacta para huésped con reserva confirmada (2026-10-28): la manda el PMS.
      direccionEstadia: !aliado && inicio.direccion_estadia && typeof inicio.direccion_estadia === 'object' ? inicio.direccion_estadia : null,
      // SALDO DEL HUÉSPED (2026-11-11, caso lead 192): lo abierto en Cartera, del PMS.
      saldoEstadia: !aliado && inicio.saldo_estadia && typeof inicio.saldo_estadia === 'object' ? inicio.saldo_estadia : null,
      // ¿YA ESTÁ LISTO? (teo-cola #487; paridad con el chat, PMS #483): el "Listo" de Operaciones de la llegada de hoy.
      apartamentoListo: !aliado && inicio.apartamento_listo && typeof inicio.apartamento_listo === 'object' ? inicio.apartamento_listo : null,
      // CO-ANFITRIÓN (PMS migración 1785; paridad dominio 25): huésped de Airbnb de un alojamiento de un propietario.
      estadiaCoanfitrion: !aliado && inicio.estadia_coanfitrion && typeof inicio.estadia_coanfitrion === 'object' ? inicio.estadia_coanfitrion : null,
      // MEMORIA DE CAMI (2026-11-10): la ficha viva del PMS.
      fichaViva: !aliado && inicio.ficha_viva && typeof inicio.ficha_viva === 'object' ? inicio.ficha_viva : null,
      // PRE-RESERVA O RESERVA VIVA (teo-cola #68): un cambio de fechas lo decide una persona.
      preReservaViva: !aliado && inicio.pre_reserva_viva && typeof inicio.pre_reserva_viva === 'object' ? inicio.pre_reserva_viva : null,
      // CONFIANZA PRIMERO (José Manuel, 2026-11-22; paridad dominio 25): presentación de José y reseñas por voz,
      // dirección para todos, enlace del anuncio de Airbnb y variante B (política confianza_v1 del PMS).
      confianza: !aliado && inicio.confianza && typeof inicio.confianza === 'object' ? inicio.confianza : null,
      // Años como anfitrión (una sola fuente, PMS confianza_v1.anos_anfitrion); sin valor, sin número.
      anosAnfitrion: Number.isInteger(inicio.anos_anfitrion) ? inicio.anos_anfitrion : null,
      leadId: inicio.lead_id ?? null, transcripcion: [], herramientas: [], requierePersona: false, alerta: null,
      inventario: inicio.inventario ?? null, disponibilidad: null, fotosEnviadas: [],
      // SALIDA Y LATE CHECK-OUT (2026-10-26): regla del PMS (null si está apagada).
      salida: inicio.salida ?? null,
      // RESERVA PRE-CONFIRMADA SIN BLOQUEO (2026-10-29): regla de 30+ del PMS (null si está apagada).
      reserva30: inicio.reserva_30_mas && typeof inicio.reserva_30_mas === 'object' ? inicio.reserva_30_mas : null,
      aceptadaAt: null, cerrada: false, ws: null, timers: [],
    };
    ctx.sinComerciales = Boolean(ctx.aliado) || ctx.personaAlMando || ctx.propietariaOnboarding || ctx.paqueteMagia;
    // Huésped de Airbnb (2026-11-13): cotiza solo si ÉL pide extender o una reserva nueva; sin ofertas por iniciativa (fotos, video, opciones).
    ctx.sinOfertas = ctx.huespedAirbnb && !ctx.sinComerciales;
    // Late check-out: solo quien tiene estadía, sin persona al mando ni onboarding.
    ctx.sinEstadia = inicio.tiene_estadia !== true || ctx.propietariaOnboarding || ctx.personaAlMando;
    ctx.permitidas = new Set(herramientasDeVoz({ sinComerciales: ctx.sinComerciales, aliado: Boolean(ctx.aliado), paqueteMagia: ctx.paqueteMagia,
      sinEstadia: ctx.sinEstadia, salida: ctx.salida, sinOfertas: ctx.sinOfertas }).map((h) => h.name));
    activas.set(entrada.callId, ctx); // reserva el cupo antes de aceptar
    // Revision 2026-10-19 (P2-2): se marca 'aceptada' ANTES de aceptar en
    // OpenAI, para que el gasto del mes la cuente aunque se pierda el resto.
    await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'aceptada' }));
    try {
      await openai(`/realtime/calls/${encodeURIComponent(entrada.callId)}/accept`, sesion(ctx));
    } catch (error) {
      activas.delete(entrada.callId);
      logger.error('[voz] accept_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'fallida', motivo: 'accept_fallo' }));
      return;
    }
    ctx.aceptadaAt = now();
    logger.info('[voz] llamada_aceptada', { phone: mascara(entrada.telefono), modelo: config.modelo,
      lead: ctx.leadId != null, airbnb: ctx.huespedAirbnb, persona_al_mando: ctx.personaAlMando, propietaria: ctx.propietariaOnboarding, paquete_magia: ctx.paqueteMagia,
      aliado: Boolean(ctx.aliado), duracion_max_min: ctx.duracionMaxMin });
    programarLimites(ctx);
    conectar(ctx);
  }

  // CAMI DE VOZ DE TENGO (GO José Manuel, 2026-10-30). Fail-closed: sin
  // respuesta del PMS no se sabe nada (ni el gasto ni si está encendida) y se
  // rechaza sin aviso; sin `tengocamello` habilitada, rechazo con el texto del
  // PMS desde el 7355. El tope mensual es el mismo de Miu.
  async function atenderTengo(entrada) {
    if (!config.apiKey) {
      logger.error('[voz] sin_api_key');
      return;
    }
    const inicio = await pmsSeguro('inicio', () => pms.vozInicio({
      call_id: entrada.callId, telefono: entrada.telefono, wacid: entrada.wacid, modelo: config.modelo,
      costo_max_llamada_usd: costoMax, duracion_max_min: config.duracionMaxMin, numero: 'tengocamello',
    }));
    if (!inicio) {
      await rechazarEnOpenAi(entrada);
      logger.info('[voz] llamada_rechazada', { motivo: 'pms_no_disponible', phone: mascara(entrada.telefono), numero: 'tengocamello' });
      return;
    }
    const tc = inicio.tengocamello && typeof inicio.tengocamello === 'object' ? inicio.tengocamello : null;
    if (!tc) return rechazarTengo(entrada, 'tengocamello_sin_contexto', { conAviso: false });
    if (tc.habilitada !== true) return rechazarTengo(entrada, 'tengocamello_apagada', { conAviso: true });
    const duracionMaxMin = Math.min(DURACION_MAX_TENGO_TECHO_MIN,
      Number(tc.duracion_max_min) > 0 ? Number(tc.duracion_max_min) : config.duracionMaxMin);
    const enCursoUsd = [...activas.values()].reduce((s, c) => s + (Number(c.costoMax) || costoMax), 0);
    const decision = decidirAdmision({ usoMesUsd: inicio.uso_mes_usd, enCurso: activas.size, enCursoUsd, topeUsdMes: config.topeUsdMes,
      duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto });
    if (!decision.admitir) {
      logger.warn('[voz] tope', { motivo: decision.motivo, uso_mes_usd: inicio.uso_mes_usd, en_curso: activas.size, numero: 'tengocamello' });
      return rechazarTengo(entrada, decision.motivo, { conAviso: true });
    }
    const ctx = {
      ...entrada, hoy: hoyBogota(new Date(now())),
      tengo: { nombre: nombreTenGo(tc.nombre_saludo), tipo: tc.tipo === 'aliado' ? 'aliado' : 'prospecto', primerDeseo: primerDeseoDesdeInicio(tc.primer_deseo) },
      nombre: null, aliado: null, duracionMaxMin, costoMax: costoMaximoPorLlamada({ duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto }),
      // Nada de Miu: sin cotizar, sin estadía, sin demo ni seguimiento de ventas.
      sinComerciales: true, sinEstadia: true, propietariaOnboarding: false, paqueteMagia: false, huespedAirbnb: false, personaAlMando: false,
      clienteReconocido: null, direccionEstadia: null, saldoEstadia: null, salida: null, reserva30: null, inventario: null,
      leadId: null, transcripcion: [], herramientas: [], requierePersona: false, alerta: null, disponibilidad: null, fotosEnviadas: [],
      aceptadaAt: null, cerrada: false, ws: null, timers: [],
    };
    ctx.permitidas = new Set(herramientasTenGoVoz().map((h) => h.name));
    activas.set(entrada.callId, ctx); // reserva el cupo antes de aceptar
    await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'aceptada' }));
    try {
      await openai(`/realtime/calls/${encodeURIComponent(entrada.callId)}/accept`, sesion(ctx));
    } catch (error) {
      activas.delete(entrada.callId);
      logger.error('[voz] accept_fallo', { code: error?.code || null, http_status: error?.response?.status || null, numero: 'tengocamello' });
      await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'fallida', motivo: 'accept_fallo' }));
      return;
    }
    ctx.aceptadaAt = now();
    logger.info('[voz] llamada_aceptada', { phone: mascara(entrada.telefono), modelo: config.modelo, numero: 'tengocamello',
      tipo: ctx.tengo.tipo, duracion_max_min: ctx.duracionMaxMin });
    programarLimites(ctx);
    conectar(ctx);
  }

  // CITAS (2026-11-03; PMS migración 1100). El número sale de la llamada en el PMS. Si el
  // PMS no responde no se promete nada: se le pide que la agende por el chat.
  async function herramientaCita(ctx, nombre, args) {
    const llamar = { ver_horarios_cita: () => pms.vozCitaHorarios({ call_id: ctx.callId, preferencia: String(args?.preferencia || '').slice(0, 200) || null }),
      agendar_cita: () => pms.vozCitaAgendar({ call_id: ctx.callId, inicio: String(args?.inicio || '').slice(0, 40), nombre: String(args?.nombre || '').slice(0, 120) || null, tema: String(args?.tema || '').slice(0, 500) || null, mover_cita: args?.mover_cita === true }),
      cancelar_cita: () => pms.vozCitaCancelar({ call_id: ctx.callId, motivo: String(args?.motivo || '').slice(0, 300) || null }) }[nombre];
    const r = await pmsSeguro('cita', llamar);
    if (!r) return { status: 'error', reason: 'no_se_pudo', instruccion_modelo: 'No pude conectarme a la agenda. Discúlpate y pídele que escriba CITA por el chat de este mismo número. No le confirmes ninguna hora.' };
    const { instruccion_modelo: instruccion, ...data } = r;
    return { status: 'ok', data, instruccion_modelo: instruccion || null };
  }

  // TENGO CAMELLO EQUIPOS (decisión de José Manuel, 2026-11-01; PMS migración 1089).
  // Fail-closed: sin PMS no se sabe quién llama ni el gasto del mes. Sin permiso o
  // número desconocido no se atiende y, si se puede, una línea desde ese mismo número.
  async function enviarEquipos(entrada, texto) {
    if (!texto || !entrada.telefono || !sendTextEquipos) return false;
    let enviado = false;
    try { await sendTextEquipos(entrada.destinoId, entrada.telefono, texto); enviado = true; } catch (error) {
      logger.error('[voz] equipos_texto_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
    }
    await pmsSeguro('seguimiento_directo', () => pms.vozSeguimientoDirecto({ call_id: entrada.callId, enviado }));
    return enviado;
  }
  async function rechazarEquipos(entrada, motivo, texto = null) {
    await rechazarEnOpenAi(entrada);
    logger.info('[voz] llamada_rechazada', { motivo, phone: mascara(entrada.telefono), numero: 'equipos' });
    await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'rechazada', motivo }));
    await enviarEquipos(entrada, texto);
  }
  async function atenderEquipos(entrada) {
    if (!config.apiKey) { logger.error('[voz] sin_api_key'); return; }
    const inicio = await pmsSeguro('inicio', () => pms.vozInicio({ call_id: entrada.callId, telefono: entrada.telefono, wacid: entrada.wacid, modelo: config.modelo,
      costo_max_llamada_usd: costoMax, duracion_max_min: config.duracionMaxMin, numero: 'equipos', phone_number_id: entrada.destinoId }));
    if (!inicio) {
      await rechazarEnOpenAi(entrada);
      logger.info('[voz] llamada_rechazada', { motivo: 'pms_no_disponible', phone: mascara(entrada.telefono), numero: 'equipos' });
      return;
    }
    const eq = inicio.equipos && typeof inicio.equipos === 'object' ? inicio.equipos : null;
    if (!eq) return rechazarEquipos(entrada, 'equipos_sin_contexto');
    if (eq.atender !== true) return rechazarEquipos(entrada, String(eq.motivo || 'no_atender').slice(0, 80), eq.texto || null);
    const duracionMaxMin = Math.min(DURACION_MAX_TENGO_TECHO_MIN, Number(eq.duracion_max_min) > 0 ? Number(eq.duracion_max_min) : config.duracionMaxMin);
    const enCursoUsd = [...activas.values()].reduce((s, c) => s + (Number(c.costoMax) || costoMax), 0);
    const decision = decidirAdmision({ usoMesUsd: inicio.uso_mes_usd, enCurso: activas.size, enCursoUsd, topeUsdMes: config.topeUsdMes, duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto });
    if (!decision.admitir) {
      logger.warn('[voz] tope', { motivo: decision.motivo, uso_mes_usd: inicio.uso_mes_usd, en_curso: activas.size, numero: 'equipos' });
      return rechazarEquipos(entrada, decision.motivo, eq.texto_tope || null);
    }
    const ctx = { ...entrada, hoy: hoyBogota(new Date(now())),
      equipos: { nombre: eq.nombre || null, negocio: eq.negocio_nombre, rol: eq.rol, categorias: Array.isArray(eq.categorias) ? eq.categorias : [], litros: eq.litros === true, consultas: eq.consultas === true },
      nombre: null, aliado: null, duracionMaxMin, costoMax: costoMaximoPorLlamada({ duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto }),
      sinComerciales: true, sinEstadia: true, propietariaOnboarding: false, paqueteMagia: false, huespedAirbnb: false, personaAlMando: false,
      clienteReconocido: null, direccionEstadia: null, saldoEstadia: null, salida: null, reserva30: null, inventario: null,
      leadId: null, transcripcion: [], herramientas: [], requierePersona: false, alerta: null, disponibilidad: null, fotosEnviadas: [],
      aceptadaAt: null, cerrada: false, ws: null, timers: [] };
    ctx.permitidas = new Set(herramientasEquiposVoz({ consultas: ctx.equipos.consultas }).map((h) => h.name));
    activas.set(entrada.callId, ctx);
    await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'aceptada' }));
    try {
      await openai(`/realtime/calls/${encodeURIComponent(entrada.callId)}/accept`, sesion(ctx));
    } catch (error) {
      activas.delete(entrada.callId);
      logger.error('[voz] accept_fallo', { code: error?.code || null, http_status: error?.response?.status || null, numero: 'equipos' });
      await pmsSeguro('estado', () => pms.vozEstado({ call_id: entrada.callId, estado: 'fallida', motivo: 'accept_fallo' }));
      return;
    }
    ctx.aceptadaAt = now();
    logger.info('[voz] llamada_aceptada', { phone: mascara(entrada.telefono), modelo: config.modelo, numero: 'equipos', duracion_max_min: ctx.duracionMaxMin });
    programarLimites(ctx);
    conectar(ctx);
  }

  // ASISTENTE DE UNA MARCA (Quedó Bien; GO José Manuel 2026-11-11; PMS voz.routes.js de
  // reparaciones, migración 1207). Fail-closed: sin PMS no se sabe de quién es el número
  // ni el gasto. Con la voz apagada (reparaciones_v1.voz.habilitada=false, por defecto)
  // se rechaza y, si el PMS lo da, una línea desde ese mismo número. Nada de Miu.
  async function enviarMarca(entrada, texto) {
    if (!texto || !entrada.telefono || !sendTextMarca) return false;
    try { await sendTextMarca(entrada.destinoId, entrada.telefono, texto); return true; } catch (error) {
      logger.error('[voz] marca_texto_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      return false;
    }
  }
  async function estadoMarca(entrada, estado, motivo = null) {
    return pmsSeguro('estado', () => pms.post('/api/marcas/voz/estado', { call_id: entrada.callId, estado, ...(motivo ? { motivo } : {}) }));
  }
  async function rechazarMarca(entrada, motivo, texto = null) {
    await rechazarEnOpenAi(entrada);
    logger.info('[voz] llamada_rechazada', { motivo, phone: mascara(entrada.telefono), numero: 'marca' });
    await estadoMarca(entrada, 'rechazada', motivo);
    await enviarMarca(entrada, texto);
  }
  async function atenderMarca(entrada) {
    if (!config.apiKey) { logger.error('[voz] sin_api_key'); return rechazarEnOpenAi(entrada); }
    const inicio = await pmsSeguro('inicio', () => pms.post('/api/marcas/voz/inicio', { call_id: entrada.callId, telefono: entrada.telefono, wacid: entrada.wacid,
      modelo: config.modelo, costo_max_llamada_usd: costoMax, duracion_max_min: config.duracionMaxMin, phone_number_id: entrada.destinoId }));
    if (!inicio) {
      await rechazarEnOpenAi(entrada);
      logger.info('[voz] llamada_rechazada', { motivo: 'pms_no_disponible', phone: mascara(entrada.telefono), numero: 'marca' });
      return;
    }
    const mc = inicio.marca && typeof inicio.marca === 'object' ? inicio.marca : null;
    if (!mc) return rechazarMarca(entrada, 'marca_sin_contexto');
    if (mc.atender !== true) return rechazarMarca(entrada, String(mc.motivo || 'no_atender').slice(0, 80), mc.texto || null);
    const marca = marcaDesdeInicio(mc);
    if (!marca) return rechazarMarca(entrada, 'marca_sin_nombre', mc.texto_tope || null);
    const duracionMaxMin = Math.min(DURACION_MAX_MARCA_TECHO_MIN, Number(mc.duracion_max_min) > 0 ? Number(mc.duracion_max_min) : config.duracionMaxMin);
    const enCursoUsd = [...activas.values()].reduce((s, c) => s + (Number(c.costoMax) || costoMax), 0);
    const decision = decidirAdmision({ usoMesUsd: inicio.uso_mes_usd, enCurso: activas.size, enCursoUsd, topeUsdMes: config.topeUsdMes, duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto });
    if (!decision.admitir) {
      logger.warn('[voz] tope', { motivo: decision.motivo, uso_mes_usd: inicio.uso_mes_usd, en_curso: activas.size, numero: 'marca' });
      return rechazarMarca(entrada, decision.motivo, mc.texto_tope || null);
    }
    const ctx = { ...entrada, hoy: hoyBogota(new Date(now())), marca,
      nombre: null, aliado: null, duracionMaxMin, costoMax: costoMaximoPorLlamada({ duracionMaxMin, costoUsdMinuto: config.costoUsdMinuto }),
      sinComerciales: true, sinEstadia: true, propietariaOnboarding: false, paqueteMagia: false, huespedAirbnb: false, personaAlMando: false,
      clienteReconocido: null, direccionEstadia: null, salida: null, reserva30: null, inventario: null,
      leadId: null, transcripcion: [], herramientas: [], requierePersona: false, alerta: null, disponibilidad: null, fotosEnviadas: [],
      aceptadaAt: null, cerrada: false, ws: null, timers: [] };
    ctx.permitidas = new Set(herramientasMarcaVoz().map((h) => h.name));
    activas.set(entrada.callId, ctx);
    await estadoMarca(entrada, 'aceptada');
    try {
      await openai(`/realtime/calls/${encodeURIComponent(entrada.callId)}/accept`, sesion(ctx));
    } catch (error) {
      activas.delete(entrada.callId);
      logger.error('[voz] accept_fallo', { code: error?.code || null, http_status: error?.response?.status || null, numero: 'marca' });
      await estadoMarca(entrada, 'fallida', 'accept_fallo');
      return;
    }
    ctx.aceptadaAt = now();
    logger.info('[voz] llamada_aceptada', { phone: mascara(entrada.telefono), modelo: config.modelo, numero: 'marca', duracion_max_min: ctx.duracionMaxMin });
    programarLimites(ctx);
    conectar(ctx);
  }

  // Herramientas de la marca: el PMS decide con el call_id (negocio, cliente y trabajo);
  // el modelo nunca fija un precio, un horario ni a quién se le escribe.
  async function herramientaMarca(ctx, nombre, args) {
    const a = argsMarca(args);
    if (nombre === 'pedir_persona') {
      ctx.requierePersona = true;
      const tipo = ALERTAS.includes(a.tipo) ? a.tipo : 'persona';
      ctx.alerta = ctx.alerta || tipo;
      ctx.alertaMotivo = ctx.alertaMotivo || a.motivo || null;
    }
    const r = await pmsSeguro(`marca_${nombre}`, () => pms.post('/api/marcas/voz/herramienta', { call_id: ctx.callId, herramienta: nombre, args: a }));
    if (!r) return { status: 'error', reason: 'sin_respuesta', instruccion_modelo: 'No quedó registrado. Dígale con amabilidad que lo escriba por el chat de WhatsApp de este mismo número. No invente nada, ni precios ni horarios.' };
    const out = { status: ['ok', 'not_authorized', 'needs_clarification', 'error'].includes(r.status) ? r.status : 'error' };
    if (r.data && typeof r.data === 'object') out.data = r.data;
    if (typeof r.instruccion_modelo === 'string' && r.instruccion_modelo) out.instruccion_modelo = r.instruccion_modelo.slice(0, 600);
    if (r.reason) out.reason = String(r.reason).slice(0, 80);
    return out;
  }

  // Las tres herramientas de Equipos: el PMS decide con el call_id, nunca con el modelo.
  async function herramientaEquipos(ctx, nombre, args) {
    const fallaPms = { status: 'error', reason: 'no_se_pudo_registrar', instruccion_modelo: 'No quedó registrado. Dile que lo mande por el chat de este mismo número. No inventes nada.' };
    if (nombre === 'registrar_movimiento') {
      const r = await pmsSeguro('equipos_registrar', () => pms.post('/api/equipos/voz/registrar', { call_id: ctx.callId, tipo: args?.tipo, seguro: args?.seguro !== false,
        fecha: args?.fecha ?? null, periodo: args?.periodo ?? null, numero: args?.numero ?? null, proveedor: args?.proveedor ?? null, categoria: args?.categoria ?? null, concepto: args?.concepto ?? null, detalle: args?.detalle ?? null,
        valor: Number.isFinite(args?.valor) ? args.valor : null, iva: Number.isFinite(args?.iva) ? args.iva : null, cantidad: Number.isFinite(args?.cantidad) ? args.cantidad : null,
        precio_unitario: Number.isFinite(args?.precio_unitario) ? args.precio_unitario : null }));
      if (!r) return fallaPms;
      return { status: r.registrado ? 'ok' : 'not_authorized', data: { estado: r.estado ?? null, linea: r.linea ?? null, motivo: r.motivo ?? null },
        instruccion_modelo: r.estado === 'por_revisar' ? 'Dile que quedó en Por revisar para mirarlo con calma.' : 'Dile en una frase lo que quedó anotado, tal cual.' };
    }
    if (nombre === 'consultar_cifras') {
      const r = await pmsSeguro('equipos_consultar', () => pms.post('/api/equipos/voz/consultar', { call_id: ctx.callId, consulta: args?.consulta, mes: args?.mes === 'anterior' ? 'anterior' : 'actual' }));
      if (!r) return { status: 'error', reason: 'sin_respuesta', instruccion_modelo: 'No tengo la cifra ahora: dile que la pida por el chat. No inventes ninguna cifra.' };
      return r.ok ? { status: 'ok', data: { texto: r.texto }, instruccion_modelo: 'Di este texto tal cual.' } : { status: 'not_authorized', reason: r.motivo, instruccion_modelo: 'Dile que esa información no la tiene habilitada.' };
    }
    const r = await pmsSeguro('equipos_pedido', () => pms.post('/api/equipos/voz/pedido', { call_id: ctx.callId, pedido: String(args?.pedido || '').trim().slice(0, 600) }));
    return r?.registrada ? { status: 'ok', instruccion_modelo: 'Dile que el equipo ya lo tiene y le responde por el chat.' } : fallaPms;
  }

  function programarLimites(ctx) {
    const maxMs = (ctx.duracionMaxMin || config.duracionMaxMin) * 60_000;
    if (ctx.aliado && maxMs > 10 * 60_000) {
      ctx.timers.push(timers.setTimeout(() => enviar(ctx, { type: 'response.create', response: { instructions: instruccionCincoMinutos() } }),
        maxMs - AVISO_CIERRE_ALIADO_MS));
    }
    if (maxMs > 90_000) {
      ctx.timers.push(timers.setTimeout(() => enviar(ctx, { type: 'response.create', response: { instructions: ctx.marca ? instruccionUltimoMinutoMarca() : ctx.equipos ? instruccionUltimoMinutoEquipos() : ctx.tengo
        ? instruccionUltimoMinutoTenGo() : instruccionUltimoMinuto(ctx.aliado) } }),
        maxMs - 60_000));
    }
    ctx.timers.push(timers.setTimeout(() => colgar(ctx, 'duracion_maxima'), maxMs));
  }

  function enviar(ctx, evento) {
    try {
      if (ctx.ws && ctx.ws.readyState === 1) ctx.ws.send(JSON.stringify(evento));
    } catch (error) {
      logger.error('[voz] ws_envio_fallo', { code: error?.code || null });
    }
  }

  async function colgar(ctx, motivo, { tras_cierre: trasCierre = false } = {}) {
    if (ctx.cerrada || ctx.colgando) return;
    ctx.colgando = true;
    ctx.motivoCierre = ctx.motivoCierre || motivo;
    try { await openai(`/realtime/calls/${encodeURIComponent(ctx.callId)}/hangup`); } catch (error) {
      // Tras cierre del WebSocket lo normal es que la llamada ya haya terminado.
      const nivel = trasCierre ? 'info' : 'error';
      logger[nivel]('[voz] hangup_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
    }
    if (ctx.ws && ctx.ws.readyState !== 3) {
      try { ctx.ws.close(); } catch { /* ya cerrado */ }
      return; // el evento 'close' finaliza
    }
    await finalizar(ctx);
  }

  function conectar(ctx) {
    let ws;
    try {
      ws = new WebSocketImpl(`${config.wsBase}/realtime?call_id=${encodeURIComponent(ctx.callId)}`,
        { headers: { Authorization: `Bearer ${config.apiKey}` } });
    } catch (error) {
      logger.error('[voz] ws_no_abre', { code: error?.code || null });
      colgar(ctx, 'ws_no_abre');
      return;
    }
    ctx.ws = ws;
    // A (2026-10-19): el saludo se generaba apenas abria el WebSocket y el
    // huesped lo oia cortado (o nada, llamada 2): el audio SIP aun no fluia.
    // Se espera VOZ_SALUDO_DEMORA_MS (por defecto 1500 ms); si la persona habla
    // antes, no se fuerza el saludo (Cami se presenta en su primera respuesta).
    // Respaldo (2026-10-22, llamada real 15:43 UTC): un "¿aló?" o ruido de la
    // linea cancelaba el saludo para siempre; si ese audio no terminaba en un
    // turno transcrito, Cami quedaba ~13 s en silencio. Ver programarRespaldo.
    ws.on('open', () => {
      hito(ctx, 'ws_open');
      ctx.saludoPendiente = true;
      ctx.timers.push(timers.setTimeout(() => {
        if (!ctx.saludoPendiente || ctx.cerrada || ctx.colgando) return;
        ctx.saludoPendiente = false;
        saludar(ctx, 'saludo_enviado');
      }, config.saludoDemoraMs));
      hito(ctx, 'saludo_programado', { demora_ms: config.saludoDemoraMs });
    });
    ws.on('message', (data) => {
      let evento;
      try { evento = JSON.parse(String(data)); } catch { return; }
      manejarEvento(ctx, evento).catch((error) => logger.error('[voz] evento_fallo', { code: error?.code || error?.message || null }));
    });
    ws.on('error', (error) => logger.error('[voz] ws_error', { code: error?.code || null }));
    // El WebSocket lateral se cierra cuando termina la llamada. Si se cerro por
    // otra causa, se cuelga para no dejar una llamada sin herramientas.
    ws.on('close', () => {
      const cierre = ctx.colgando ? finalizar(ctx) : colgar(ctx, 'fin_llamada', { tras_cierre: true });
      cierre.catch((error) => logger.error('[voz] finalizar_fallo', { code: error?.code || error?.message || null }));
    });
  }

  // Tiempos por llamada (2026-10-22): solo hitos y milisegundos, nunca audio
  // ni texto. Cada hito se registra una vez (el primero).
  function hito(ctx, nombre, extra = {}) {
    if (!ctx.tiempos) ctx.tiempos = {};
    if (ctx.tiempos[nombre] != null) return;
    const t = now();
    ctx.tiempos[nombre] = ctx.aceptadaAt ? t - ctx.aceptadaAt : 0;
    const desdeOpen = ctx.wsOpenAt != null ? t - ctx.wsOpenAt : null;
    if (nombre === 'ws_open') ctx.wsOpenAt = t;
    logger.info('[voz] tiempo', { phone: mascara(ctx.telefono), hito: nombre, ms_desde_aceptada: ctx.tiempos[nombre],
      ms_desde_ws_open: nombre === 'ws_open' ? 0 : desdeOpen, ...extra });
  }

  function saludar(ctx, nombreHito, extra) {
    ctx.saludoHecho = true;
    hito(ctx, nombreHito, extra);
    enviar(ctx, { type: 'response.create', response: { instructions: ctx.marca ? instruccionSaludoMarca(ctx.marca) : ctx.equipos ? instruccionSaludoEquipos(ctx.equipos.nombre) : ctx.tengo ? instruccionSaludoTenGo(ctx.tengo.nombre, ctx.tengo.primerDeseo)
      : instruccionSaludo(ctx.aliado, ctx.sinComerciales ? null : ctx.clienteReconocido, ctx.anosAnfitrion) } });
  }

  // Si el saludo se cancelo porque "hablo" alguien (un "¿aló?" o ruido), se
  // revisa a los VOZ_SALUDO_RESPALDO_MS: si no hubo respuesta de Cami ni
  // transcripcion del huesped, se saluda igual. Mientras la persona sigue
  // hablando, o si acaba de callar (la respuesta automatica puede estar en
  // camino), se espera un poco mas, con un tope de 2 x respaldo.
  // Un response.created NO prueba que Cami sono: el server VAD puede cancelar
  // esa respuesta antes del audio (revision 2026-10-22, P1). Solo cuenta audio
  // o transcripcion de Cami, o una respuesta terminada sin cancelar; mientras
  // una respuesta esta en curso, se espera.
  const SILENCIO_TRAS_VOZ_MS = 1000;
  function programarRespaldo(ctx) {
    if (ctx.respaldoProgramado || ctx.cerrada || ctx.colgando) return;
    ctx.respaldoProgramado = true;
    ctx.respaldoLimiteAt = now() + 2 * config.saludoRespaldoMs;
    ctx.timers.push(timers.setTimeout(() => revisarRespaldo(ctx), config.saludoRespaldoMs));
  }

  function revisarRespaldo(ctx) {
    if (ctx.cerrada || ctx.colgando || ctx.saludoHecho) return;
    if (ctx.camiHablo || ctx.huespedTranscrito) {
      hito(ctx, 'saludo_respaldo_innecesario', { motivo: ctx.camiHablo ? 'cami_hablo' : 'huesped_transcrito' });
      return;
    }
    const t = now();
    const vencido = t >= ctx.respaldoLimiteAt;
    if (vencido && ctx.respuestaEnCurso) {
      // Un response.create ahora chocaria con la respuesta activa.
      hito(ctx, 'saludo_respaldo_omitido', { motivo: 'respuesta_en_curso' });
      return;
    }
    if (!vencido) {
      let espera = 0;
      if (ctx.hablando || ctx.respuestaEnCurso) espera = SILENCIO_TRAS_VOZ_MS;
      else if (ctx.vozFinAt != null && t - ctx.vozFinAt < SILENCIO_TRAS_VOZ_MS) espera = SILENCIO_TRAS_VOZ_MS - (t - ctx.vozFinAt);
      if (espera > 0) {
        ctx.timers.push(timers.setTimeout(() => revisarRespaldo(ctx), Math.min(espera, ctx.respaldoLimiteAt - t)));
        return;
      }
    }
    saludar(ctx, 'saludo_forzado', { tope: vencido });
  }

  function anotar(ctx, quien, texto) {
    const t = String(texto || '').trim();
    if (!t || ctx.transcripcion.length >= (ctx.aliado ? MAX_TURNOS_ALIADO : MAX_TURNOS)) return;
    ctx.transcripcion.push({ quien, texto: t.slice(0, 2000), en: new Date(now()).toISOString() });
  }

  async function manejarEvento(ctx, evento) {
    switch (evento?.type) {
      case 'input_audio_buffer.speech_started':
        ctx.hablando = true;
        hito(ctx, 'primer_habla');
        if (ctx.saludoPendiente) {
          ctx.saludoPendiente = false;
          hito(ctx, 'saludo_cancelado');
          programarRespaldo(ctx);
        }
        return;
      case 'input_audio_buffer.speech_stopped':
        ctx.hablando = false;
        ctx.vozFinAt = now();
        return;
      case 'conversation.item.input_audio_transcription.completed':
        if (String(evento.transcript || '').trim()) {
          ctx.huespedTranscrito = true;
          hito(ctx, 'primera_transcripcion');
        }
        anotar(ctx, 'huesped', evento.transcript);
        return;
      case 'response.created':
        ctx.respuestaEnCurso = true;
        hito(ctx, 'primera_respuesta');
        return;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
      case 'output_audio_buffer.started':
        ctx.camiHablo = true;
        hito(ctx, 'primer_audio', { evento: evento.type });
        return;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (String(evento.transcript || '').trim()) ctx.camiHablo = true;
        anotar(ctx, 'cami', evento.transcript);
        return;
      case 'response.done': {
        ctx.respuestaEnCurso = false;
        const estado = evento.response?.status || null;
        if (estado === 'completed') ctx.camiHablo = true;
        else hito(ctx, 'primera_respuesta_no_completada', { estado: estado ? String(estado).slice(0, 20) : null });
        return ejecutarHerramientas(ctx, evento.response?.output || []);
      }
      case 'error':
        logger.error('[voz] openai_error', { code: String(evento.error?.code || evento.error?.type || '').slice(0, 80) });
        return;
      default:
    }
  }

  async function ejecutarHerramientas(ctx, salida) {
    const llamadas = salida.filter((item) => item?.type === 'function_call' && item.call_id && item.name);
    if (!llamadas.length) return;
    let colgarDespues = false;
    for (const item of llamadas) {
      let args = {};
      try { args = item.arguments ? JSON.parse(item.arguments) : {}; } catch { args = {}; }
      let resultado;
      // TenGo (2026-10-30): solo sus tres herramientas, por código.
      if ((ctx.tengo || ctx.equipos || ctx.marca) && !ctx.permitidas.has(item.name)) {
        resultado = { status: 'not_authorized', reason: 'herramienta_no_disponible' };
      } else if (ctx.marca && item.name !== 'terminar_llamada') {
        resultado = await herramientaMarca(ctx, item.name, args);
      } else if (ctx.equipos && item.name !== 'terminar_llamada') {
        resultado = await herramientaEquipos(ctx, item.name, args);
      } else if (item.name === 'terminar_llamada') {
        colgarDespues = true;
        resultado = { status: 'ok' };
      } else if (ctx.tengo && ['ver_horarios_cita', 'agendar_cita', 'cancelar_cita'].includes(item.name)) {
        resultado = await herramientaCita(ctx, item.name, args);
      } else if (item.name === 'pedir_persona') {
        // P1-1: aviso inmediato por el mecanismo de avisos internos. Primero Teo
        // (2026-11-07): el PMS decide si va a Teo (pedir una persona, en su
        // horario) o a José Manuel (queja, emergencia, plata, fuera de horario).
        ctx.requierePersona = true;
        const tipo = ALERTAS.includes(args?.tipo) ? args.tipo : 'persona';
        ctx.alerta = ctx.alerta || tipo;
        ctx.alertaMotivo = ctx.alertaMotivo || String(args?.motivo || '').slice(0, 300) || null;
        const aviso = await pmsSeguro('alerta', () => pms.vozAlerta({ call_id: ctx.callId, tipo,
          motivo: String(args?.motivo || '').slice(0, 300) || null }));
        // JOSÉ OCUPADO (José Manuel, 2026-11-08; PMS migración 1124): si el
        // pedido espera a José y él está ocupado, el PMS devuelve qué decir (la
        // hora real de su regreso, igual que el chat). Sin eso, todo como antes.
        resultado = { status: 'ok', data: { aviso_enviado: aviso?.aviso_encolado === true || aviso?.duplicado === true },
          ...(typeof aviso?.instruccion_modelo === 'string' && aviso.instruccion_modelo ? { instruccion_modelo: aviso.instruccion_modelo.slice(0, 400) } : {}) };
      } else if (item.name === 'registrar_ruta_contacto' && ctx.permitidas.has(item.name)) {
        // RUTAS POR INTENCIÓN (2026-11-08; paridad, dominio 25): el PMS decide y deja el
        // prospecto o la consulta. Registrada, esta llamada ya no cotiza.
        const ruta = String(args?.ruta || '');
        const r = await pmsSeguro('ruta_contacto', () => pms.vozRutaContacto({ call_id: ctx.callId, ruta,
          barrio: String(args?.barrio || '').trim().slice(0, 80) || null, resumen: String(args?.resumen || '').trim().slice(0, 400) || null,
          ...(ruta === 'por_verificar' ? { publicacion: String(args?.publicacion || '').trim().slice(0, 20) || null,
            llegada: /^\d{4}-\d{2}-\d{2}$/.test(args?.llegada || '') ? args.llegada : null, salida: /^\d{4}-\d{2}-\d{2}$/.test(args?.salida || '') ? args.salida : null } : {}) }));
        // Quien pide otra ciudad puede aceptar Medellín, y quien pregunta por una publicación
        // puede pedir también nuestros apartamentos.
        if (r?.registrada && ruta !== 'new_market' && ruta !== 'por_verificar') ctx.rutaContacto = ruta;
        resultado = r
          ? { status: r.registrada ? 'ok' : 'not_authorized', data: { registrada: r.registrada === true, ...(r.motivo ? { motivo: r.motivo } : {}) }, instruccion_modelo: r.instruccion_modelo || null }
          : { status: 'error', reason: 'no_se_pudo_registrar', instruccion_modelo: 'No quedó registrado. No cotices. Pídele con amabilidad que lo escriba por el chat de WhatsApp para que el equipo le responda.' };
      } else if (ctx.rutaContacto && HERRAMIENTAS_COMERCIALES.has(item.name)) {
        resultado = { status: 'not_authorized', reason: 'no_es_huesped', instruccion_modelo: 'Esta persona no busca alojamiento: no cotices ni ofrezcas apartamentos. El equipo le escribe por WhatsApp.' };
      } else if (item.name === 'consultar_al_equipo' && ctx.permitidas.has(item.name)) {
        // CAMI PREGUNTA PRIMERO A TEO (2026-10-24): el PMS decide el ámbito
        // (cliente/aliado/propietaria) y si va a Teo o a José Manuel.
        const pregunta = String(args?.pregunta || '').trim().slice(0, 600);
        if (pregunta.length < 3) {
          resultado = { status: 'needs_clarification', reason: 'falta_pregunta' };
        } else {
          const r = await pmsSeguro('consulta_teo', () => pms.vozConsultaTeo({ call_id: ctx.callId, pregunta,
            contexto: String(args?.contexto || '').trim().slice(0, 600) || null }));
          if (r) {
            resultado = { status: r.registrada ? 'ok' : 'not_authorized', data: { registrada: r.registrada === true, ...(r.motivo ? { motivo: r.motivo } : {}) },
              instruccion_modelo: r.instruccion_modelo || null };
          } else {
            // Revisión independiente (P2-3): si el PMS no la registró (caído, o
            // ruta aún sin desplegar), no se promete nada sin dejar rastro: va
            // como aviso a José Manuel (mismo mecanismo de pedir_persona).
            const aviso = await pmsSeguro('alerta', () => pms.vozAlerta({ call_id: ctx.callId, tipo: 'persona',
              motivo: `Cami no supo responder: ${pregunta}`.slice(0, 300) }));
            const avisado = aviso?.aviso_encolado === true || aviso?.duplicado === true;
            if (avisado) { ctx.requierePersona = true; ctx.alerta = ctx.alerta || 'persona'; }
            resultado = { status: 'error', reason: 'no_se_pudo_registrar', data: { aviso_enviado: avisado },
              instruccion_modelo: avisado
                ? 'Quedó como aviso para el equipo: dile que se lo confirman por el chat de WhatsApp. No inventes la respuesta.'
                : 'No quedó registrada: pídele con amabilidad que te escriba esa pregunta por el chat de WhatsApp para que el equipo se la responda. No inventes la respuesta.' };
          }
        }
      } else if (item.name === 'ofrecer_paquete_magia' && ctx.permitidas.has(item.name)) {
        // DEMO DEL PAQUETE MAGIA (2026-10-24): el PMS la arranca por el chat (o
        // devuelve qué decirle si la ventana de 24 h está cerrada).
        const r = await pmsSeguro('paquete_magia', () => pms.vozPaqueteMagia({ call_id: ctx.callId }));
        resultado = r
          ? { status: r.iniciada ? 'ok' : 'not_authorized', data: { iniciada: r.iniciada === true, ...(r.motivo ? { motivo: r.motivo } : {}) },
            instruccion_modelo: r.instruccion_modelo || null }
          : { status: 'error', reason: 'no_se_pudo_registrar',
            instruccion_modelo: 'No pude arrancarla ahora: dile que escriba por WhatsApp a este mismo número "Quiero probar el Paquete Magia" y la demo arranca al instante.' };
      } else if (item.name === 'solicitar_late_checkout' && ctx.permitidas.has(item.name)) {
        resultado = await solicitarLateCheckout(ctx, args);
      } else if (item.name === 'solicitar_early_checkin' && ctx.permitidas.has(item.name)) {
        resultado = await solicitarLateCheckout(ctx, args, 'early');
      } else if (item.name === 'evaluar_uso_aceptable') {
        resultado = await evaluarUsoAceptable(ctx, args);
      } else if (item.name === 'enviar_opciones_al_chat' && ctx.permitidas.has(item.name)) {
        resultado = await enviarOpciones(ctx, args);
      } else if (item.name === 'enviar_wifi_al_chat' && ctx.permitidas.has(item.name)) {
        resultado = await enviarWifi(ctx);
      } else if (item.name === 'reportar_problema_estadia' && ctx.permitidas.has(item.name)) {
        resultado = await reportarProblemaEstadia(ctx, args);
      } else if (item.name === 'pedir_quedarse_mas' && ctx.permitidas.has(item.name)) {
        resultado = await pedirQuedarseMas(ctx, args);
      } else if (item.name === 'enviar_video_al_chat' && ctx.permitidas.has(item.name)) {
        resultado = await enviarVideo(ctx, args);
      } else if (item.name === 'anotar_lista_espera' && ctx.permitidas.has(item.name)) {
        resultado = await anotarListaEspera(ctx, normalizarArgsVoz(item.name, args));
      } else if (item.name === 'quote_stay' && ctx.permitidas.has(item.name) && !disponibilidadCubre(ctx, normalizarArgsVoz(item.name, args))) {
        // B (2026-10-19): por CODIGO, nunca un precio antes de la disponibilidad
        // de esas mismas fechas en esta llamada.
        resultado = { status: 'not_authorized', reason: 'primero_check_availability',
          instruccion: 'Primero consulta check_availability con esas fechas y personas. Da el precio solo si la persona lo pregunta.' };
      } else if (HERRAMIENTAS_PMS.has(item.name) && ctx.permitidas.has(item.name)) {
        // El esquema de la voz se traduce al contrato del PMS (cami-voz.js).
        const pmsArgs = normalizarArgsVoz(item.name, args);
        // LEAD 256 (2026-10-25), paridad con el chat: la direccion exacta depende
        // de la duracion efectiva cotizada. Al PMS van las noches que ESTA llamada
        // consulto o cotizo y el lead (su cotizacion del chat), nunca un dato del modelo.
        const contextoPms = item.name === 'search_commercial_knowledge'
          ? { as_of: ctx.hoy, proposal_snapshot: null, nights: ctx.nochesCotizadas ?? null, lead_id: ctx.leadId ?? null }
          // CATEGORÍA DEL CLIENTE (2026-11-12, PMS migración 1440): get_policy recibe el
          // lead de la llamada para no mostrarle el precio de early/late a quien no lo paga.
          // PRECIOS POR LLEGADA (PMS, 2026-11-14, migración 1482): quote_stay recibe el lead para las
          // excepciones por lead (lead 411 conserva su precio), igual que la propuesta del chat.
          // CASO-0165 (2026-11-18, caso Ana; paridad dominio 25 con el chat): check_availability
          // recibe el lead para reconocer SU reserva (no la cuenta como cupo ajeno).
          : item.name === 'get_policy' || item.name === 'quote_stay' || item.name === 'check_availability'
            ? { as_of: ctx.hoy, proposal_snapshot: null, ...(Number.isInteger(ctx.leadId) ? { lead_id: ctx.leadId } : {}) }
            : { as_of: ctx.hoy, proposal_snapshot: null };
        resultado = await executePmsTool(item.name, pmsArgs, contextoPms);
        if ((item.name === 'check_availability' || item.name === 'quote_stay') && resultado?.status === 'ok'
          && Number.isInteger(pmsArgs.nights)) ctx.nochesCotizadas = pmsArgs.nights; // la ULTIMA estadia consultada, como en el chat
        // Fuera del horizonte: se recuerdan las fechas para anotar_lista_espera
        // (si el modelo no repite las personas, se usan las de la consulta).
        if (resultado?.reason === 'outside_direct_quote_horizon' && pmsArgs.arrival_date && pmsArgs.nights) {
          const guestsFH = pmsArgs.guests ?? ctx.fueraHorizonte?.guests ?? null;
          ctx.fueraHorizonte = { arrival_date: pmsArgs.arrival_date, nights: pmsArgs.nights, guests: guestsFH,
            // CON NIÑOS (2026-10-21): los menores de la consulta, si los dijo.
            children: pmsArgs.children ?? (pmsArgs.guests == null ? ctx.fueraHorizonte?.children ?? null : null) };
        }
        if (item.name === 'check_availability' && resultado?.status === 'ok') {
          const disponibles = (resultado.data?.available || []).map((a) => a.apartment_code).filter(Boolean);
          // P2-4: una consulta posterior de UNA unidad con las mismas fechas no
          // achica la lista; con fechas o personas distintas se reemplaza.
          const previa = ctx.disponibilidad;
          const mismas = previa && previa.check_in === pmsArgs.arrival_date && previa.nights === pmsArgs.nights
            && (previa.guests ?? null) === (pmsArgs.guests ?? null);
          ctx.disponibilidad = { codigos: mismas ? [...new Set([...previa.codigos, ...disponibles])] : disponibles,
            check_in: pmsArgs.arrival_date, nights: pmsArgs.nights,
            check_out: salidaDesde(pmsArgs.arrival_date, pmsArgs.nights), guests: pmsArgs.guests ?? null,
            // CON NIÑOS (2026-10-21): pasan al chat con las fotos (texto y contexto).
            children: pmsArgs.guests != null ? pmsArgs.children ?? null : null };
        }
      } else {
        resultado = { status: 'not_authorized', reason: 'herramienta_no_disponible' };
      }
      if (NOMBRES_HERRAMIENTAS.has(item.name)) ctx.herramientas.push(item.name);
      logger.info('[voz] herramienta', { tool: item.name, status: resultado?.status || null,
        reason: resultado?.reason ? String(resultado.reason).slice(0, 80) : null,
        missing: Array.isArray(resultado?.missing) ? resultado.missing.slice(0, 5) : null });
      let salidaTexto = JSON.stringify(resultado ?? null);
      if (salidaTexto.length > MAX_SALIDA_HERRAMIENTA) salidaTexto = salidaTexto.slice(0, MAX_SALIDA_HERRAMIENTA);
      enviar(ctx, { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: salidaTexto } });
    }
    if (colgarDespues) {
      // Deja terminar la despedida antes de colgar.
      ctx.timers.push(timers.setTimeout(() => colgar(ctx, 'despedida'), 4000));
      return;
    }
    enviar(ctx, { type: 'response.create' });
  }

  // USO ACEPTABLE (2026-10-24): registra el pedido en el PMS (evento auditable y
  // aviso a Teo) y devuelve qué decir. Nunca ejecuta el pedido: la herramienta
  // solo existe para frenarlo.
  async function evaluarUsoAceptable(ctx, args = {}) {
    const decision = args?.decision === 'prohibido' ? 'prohibido' : 'restringido';
    const r = await pmsSeguro('uso_aceptable', () => pms.vozUsoAceptable({ call_id: ctx.callId, decision,
      categoria: typeof args?.categoria === 'string' ? args.categoria.slice(0, 60) : null,
      resumen: typeof args?.resumen === 'string' ? args.resumen.slice(0, 200) : null }));
    const final = r?.decision === 'prohibido' || r?.decision === 'restringido' ? r.decision : decision;
    return { status: 'ok', data: { decision: final, no_ejecutar: true,
      texto_para_decir: r?.texto_para_decir || USO_ACEPTABLE_RESPALDO[final], aviso_enviado: r?.aviso_encolado === true } };
  }

  // Resumen SOLO para el equipo (CEM y ventana de Cami-texto) y deteccion de
  // queja o emergencia. Nada de lo que escribe el modelo se le envia al huesped.
  async function resumir(ctx) {
    const huesped = ctx.transcripcion.filter((t) => t.quien === 'huesped');
    if (!huesped.length) return { resumen: null, alerta: null, alertaMotivo: null };
    if (ctx.aliado) return resumirAliado(ctx);
    const conversacion = ctx.transcripcion.map((t) => `${t.quien === 'cami' ? 'Cami' : 'Cliente'}: ${t.texto}`).join('\n').slice(-12000);
    // TenGo (2026-10-30): mismo JSON, otro negocio.
    const sistema = ctx.marca ? [
      `Resumes para el responsable de ${ctx.marca.nombre} (reparaciones y mantenimiento del hogar) una llamada de WhatsApp entre su asistente virtual con IA y un cliente.`,
      'Devuelve SOLO un JSON: {"resumen": string, "alerta": "persona" | "queja" | "emergencia" | null, "alerta_motivo": string | null}.',
      '"resumen": 1 a 3 frases: qué daño o trabajo pidió, en qué zona, qué se agendó o qué quedó pendiente. No inventes datos ni incluyas teléfonos, direcciones exactas, documentos ni cuentas.',
      '"alerta": "emergencia" si reporta un riesgo (gas, electricidad, agua, seguridad); "queja" si se queja de algo; "persona" si pidió hablar con alguien; si no, null.',
      '"alerta_motivo": una frase corta con el motivo de la alerta, o null.',
    ].join('\n') : ctx.equipos ? [
      'Resumes para el dueño de un negocio y el equipo de TenGo Camello una llamada de WhatsApp entre Cami (asistente virtual con IA que lleva las cuentas) y una persona de ese negocio.',
      'Devuelve SOLO un JSON: {"resumen": string, "alerta": null, "alerta_motivo": null}.',
      '"resumen": 1 a 3 frases: qué anotaron, qué consultaron y qué quedó pendiente. No inventes datos ni incluyas números de teléfono, documentos ni cuentas.',
    ].join('\n') : ctx.tengo ? [
      'Resumes para José Manuel y el equipo una llamada de WhatsApp entre Cami (asistente virtual con IA de TenGo Camello: un negocio que se crea y se maneja hablando por WhatsApp) y una persona que llamó al número de TenGo Camello.',
      'Devuelve SOLO un JSON: {"resumen": string, "alerta": "persona" | "queja" | "emergencia" | null, "alerta_motivo": string | null}.',
      '"resumen": 1 a 3 frases: qué negocio tiene o quiere crear, qué busca y qué quedó pendiente. No inventes datos ni incluyas números de teléfono, documentos ni cuentas.',
      '"alerta": "emergencia" si reporta un riesgo o daño urgente; "queja" si se queja de algo; "persona" si pidió hablar con alguien; si no, null.',
      '"alerta_motivo": una frase corta con el motivo de la alerta, o null.',
    ].join('\n') : [
      'Resumes para el equipo una llamada de WhatsApp entre Cami (asistente virtual con IA de Miu La Frontera, apartamentos amoblados en Medellín) y un cliente.',
      'Devuelve SOLO un JSON: {"resumen": string, "alerta": "persona" | "queja" | "emergencia" | null, "alerta_motivo": string | null}.',
      '"resumen": 1 a 3 frases: qué busca (fechas, noches, personas, apartamento), qué se respondió y qué quedó pendiente. No inventes datos.',
      '"alerta": "emergencia" si reporta un riesgo o daño urgente (agua, gas, electricidad, seguridad, salud); "queja" si se queja de algo; "persona" si pidió hablar con alguien; si no, null.',
      '"alerta_motivo": una frase corta con el motivo de la alerta, o null.',
    ].join('\n');
    try {
      const r = await http.post(`${config.apiBase}/chat/completions`, {
        model: config.modeloResumen,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: sistema }, { role: 'user', content: conversacion }],
        max_tokens: 400,
      }, { headers: headers(), timeout: 20_000 });
      const json = JSON.parse(r.data?.choices?.[0]?.message?.content || '{}');
      return {
        resumen: String(json.resumen || '').trim().slice(0, 2000) || null,
        alerta: ALERTAS.includes(json.alerta) ? json.alerta : null,
        alertaMotivo: json.alerta_motivo ? String(json.alerta_motivo).trim().slice(0, 300) : null,
      };
    } catch (error) {
      logger.error('[voz] resumen_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      return { resumen: null, alerta: null, alertaMotivo: null };
    }
  }

  // ENTREVISTA DE ALIADO (2026-10-23): resumen estructurado por SECCION de la
  // guia, para José Manuel y Desarrollos. Solo con lo dicho; el PMS lo sanea.
  async function resumirAliado(ctx) {
    const g = ctx.aliado.guia;
    const conversacion = ctx.transcripcion.map((t) => `${t.quien === 'cami' ? 'Cami' : 'Aliado'}: ${t.texto}`).join('\n').slice(-60000);
    const secciones = g.secciones.map((s) => `- ${s.clave}: ${s.titulo}. Preguntas: ${s.preguntas.join(' | ')}`).join('\n');
    const sistema = [
      'Resumes para José Manuel (dueño de Miu La Frontera) una entrevista de descubrimiento por llamada entre Cami (asistente virtual con IA de Miu) y una persona aliada.',
      `Guía: ${g.titulo}.${g.objetivo ? ` Objetivo: ${g.objetivo}` : ''}`,
      `Fecha de la llamada (Bogotá): ${ctx.hoy}. Escribe "fecha_siguiente_paso" como fecha concreta (por ejemplo "jueves 29 de octubre de 2026") cuando se pueda deducir.`,
      `Secciones de la guía (usa EXACTAMENTE estas claves, en este orden):\n${secciones}`,
      'Devuelve SOLO un JSON: {"resumen_general": string, "secciones": [{"clave": string, "titulo": string, "puntos": [string], "cubierta": boolean}], "siguiente_paso": string | null, "fecha_siguiente_paso": string | null, "pendientes": [string], "alerta": "persona" | "queja" | "emergencia" | null, "alerta_motivo": string | null}.',
      '"resumen_general": 2 a 4 frases. "puntos": lo que la persona DIJO en esa sección, en frases cortas y concretas (cifras, nombres de servicios, herramientas, dolores, ideas). "cubierta": true si la sección se conversó. Una sección no conversada va con puntos vacíos y cubierta false.',
      '"siguiente_paso" y "fecha_siguiente_paso": lo que acordaron, solo si se acordó. "pendientes": preguntas sin respuesta o cosas que la persona pidió.',
      'No inventes nada que no esté en la conversación. No incluyas números de teléfono, documentos ni cuentas. "alerta" solo si pidió hablar con alguien, se quejó o reportó una emergencia.',
    ].join('\n');
    try {
      const r = await http.post(`${config.apiBase}/chat/completions`, {
        model: config.modeloResumen,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: sistema }, { role: 'user', content: conversacion }],
        max_tokens: 4000,
      }, { headers: headers(), timeout: 60_000 });
      const json = JSON.parse(r.data?.choices?.[0]?.message?.content || '{}');
      const { alerta = null, alerta_motivo: alertaMotivo = null, ...estructurado } = json && typeof json === 'object' ? json : {};
      return {
        resumen: String(estructurado.resumen_general || '').trim().slice(0, 2000) || null,
        resumenEstructurado: estructurado,
        alerta: ALERTAS.includes(alerta) ? alerta : null,
        alertaMotivo: alertaMotivo ? String(alertaMotivo).trim().slice(0, 300) : null,
      };
    } catch (error) {
      logger.error('[voz] resumen_aliado_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      return { resumen: null, resumenEstructurado: null, alerta: null, alertaMotivo: null };
    }
  }

  /**
   * Fotos de las opciones disponibles al chat, DURANTE la llamada (José Manuel,
   * 2026-10-19). Solo codigos que check_availability devolvio como disponibles
   * en esta llamada. El PMS decide si se puede (control humano, Airbnb, opt-out,
   * ventana) y lo encola por la cola de siempre; si quien llama no tiene
   * conversacion en el PMS ('sin_caso'), el mismo texto fijo y las fotos del
   * catalogo aprobado salen directo.
   */
  // Resultado de la herramienta SIN ambiguedad (tercera llamada real: Cami
  // dijo "tres opciones" cuando llego una sola): que salio AHORA, en que orden
  // global de la llamada, que no salio y por que.
  function resultadoFotos(ctx, ahora, noEnviadas = [], zonas = false) {
    const posicion = (c) => (ctx.ordenEnviado || []).indexOf(c) + 1;
    const n = ahora.length;
    return {
      status: 'ok',
      data: {
        enviadas_ahora: ahora.map((c) => ({ posicion: posicion(c), decir: comoDecirlo(c) })),
        total_enviadas_ahora: n,
        no_enviadas: noEnviadas.map((x) => ({ decir: comoDecirlo(x.codigo), motivo: x.motivo })),
        zonas_comunes_enviadas: zonas,
        todas_en_esta_llamada: (ctx.ordenEnviado || []).map((c, i) => ({ posicion: i + 1, decir: comoDecirlo(c) })),
      },
      instruccion: n
        ? `Le llegaron ${n === 1 ? 'UNA opción' : `${n} opciones`} ahora${zonas ? ' y fotos de las zonas comunes' : ''}. Di exactamente eso en UNA frase corta y espera en silencio.`
        : 'No salió nada nuevo ahora: no digas que enviaste fotos.',
    };
  }

  // LISTA DE ESPERA POR VOZ (José Manuel, 2026-10-23: "Cami de voz = Cami de
  // chat"). El PMS comprueba el horizonte, recalcula la referencia y anota con
  // el mismo mecanismo del chat; aqui solo se completan los datos que falten
  // con los de la consulta fuera del horizonte de esta llamada.
  async function anotarListaEspera(ctx, args) {
    const previo = ctx.fueraHorizonte || {};
    const datos = { arrival_date: args.arrival_date ?? previo.arrival_date ?? null, nights: args.nights ?? previo.nights ?? null,
      guests: args.guests ?? previo.guests ?? null };
    const faltan = ['arrival_date', 'nights', 'guests'].filter((k) => !datos[k]);
    if (faltan.length) return { status: 'needs_clarification', missing: faltan, reason: 'faltan_datos_lista_espera' };
    // CON NIÑOS (2026-10-21, paridad con el chat): los menores viajan solo si se
    // saben y son del mismo total (los de la consulta, si el modelo no los repite).
    const menores = menoresValidos(args.children ?? (args.guests == null || args.guests === previo.guests ? previo.children : null), datos.guests);
    const r = await pmsSeguro('lista_espera', () => pms.vozListaEspera({ call_id: ctx.callId, check_in: datos.arrival_date,
      nights: datos.nights, guests: datos.guests, ...(menores != null ? { children: menores } : {}) }));
    if (!r) return { status: 'error', reason: 'no_se_pudo_anotar',
      instruccion: 'No quedó anotado: dile que el equipo le confirma la lista de espera por el chat de WhatsApp.' };
    return { status: r.anotado || r.ya_anotado ? 'ok' : 'not_authorized', data: r };
  }

  async function enviarOpciones(ctx, args) {
    if (!ctx.disponibilidad?.codigos?.length) return { status: 'needs_clarification', reason: 'primero_check_availability' };
    const pedidos = [...new Set((Array.isArray(args?.apartment_codes) ? args.apartment_codes : []).map(codigoApartamento).filter(Boolean))];
    const validos = pedidos.filter((c) => ctx.disponibilidad.codigos.includes(c));
    if (!validos.length) return { status: 'not_authorized', reason: 'solo_opciones_disponibles', data: { disponibles: ctx.disponibilidad.codigos.map(comoDecirlo) } };
    // P2-1: lo ya enviado en ESTA llamada no se vuelve a mandar.
    const yaEnLlamada = validos.filter((c) => ctx.fotosEnviadas.includes(c)).map((codigo) => ({ codigo, motivo: 'ya_enviada_en_esta_llamada' }));
    const codigos = validos.filter((c) => !ctx.fotosEnviadas.includes(c)).slice(0, 3);
    if (!codigos.length) return resultadoFotos(ctx, [], yaEnLlamada);
    const d = ctx.disponibilidad;
    const r = await pmsSeguro('fotos', () => pms.vozFotos({ call_id: ctx.callId, apartamentos: codigos,
      check_in: d.check_in ?? null, check_out: d.check_out ?? null, guests: d.guests ?? null,
      ...(d.guests != null && d.children != null ? { children: d.children } : {}) }));
    if (!r) return { status: 'error', reason: 'no_se_pudieron_enviar', instruccion: 'No salió nada: no digas que enviaste fotos.' };
    const noEnviadasPms = (r.no_enviadas || []).map((x) => ({ codigo: x.codigo, motivo: x.motivo }));
    if (r.via === 'outbox') {
      ctx.fotosEnviadas.push(...r.codigos);
      ctx.ordenEnviado = [...(ctx.ordenEnviado || []), ...r.codigos];
      if (entregarAhora) Promise.resolve().then(entregarAhora).catch((error) => logger.error('[voz] entrega_fotos_fallo', { code: error?.code || null }));
      return resultadoFotos(ctx, r.codigos, [...yaEnLlamada, ...noEnviadasPms], r.zonas_comunes === true);
    }
    if (r.via === 'sin_caso' && ctx.telefono && sendImage) {
      // Mismo orden que por la cola: texto de la llamada, ficha del
      // apartamento y sus fotos (portada primero), luego el siguiente y al
      // final las zonas comunes.
      let enviadas = 0;
      let zonas = false;
      const enviadosCodigos = [];
      try {
        await sendText(ctx.telefono, r.texto);
        for (const a of r.apartamentos || []) {
          await sendText(ctx.telefono, a.ficha);
          let deEste = 0;
          for (const f of a.fotos || []) {
            const foto = photoForKey(f.clave);
            if (!foto) continue;
            await sendImage(ctx.telefono, foto.url, f.pie);
            enviadas += 1; deEste += 1;
          }
          if (deEste && a.codigo === 'EDIFICIO') zonas = true;
          else if (deEste) enviadosCodigos.push(a.codigo);
        }
      } catch (error) {
        logger.error('[voz] fotos_directo_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
      }
      if (!enviadas) return { status: 'error', reason: 'no_se_pudieron_enviar', instruccion: 'No salió nada: no digas que enviaste fotos.' };
      ctx.fotosEnviadas.push(...enviadosCodigos);
      ctx.ordenEnviado = [...(ctx.ordenEnviado || []), ...enviadosCodigos];
      return resultadoFotos(ctx, enviadosCodigos, [...yaEnLlamada, ...noEnviadasPms], zonas);
    }
    if (r.motivo === 'ya_enviadas_en_esta_llamada') return resultadoFotos(ctx, [], [...yaEnLlamada,
      ...codigos.map((codigo) => ({ codigo, motivo: 'ya_enviada_en_esta_llamada' }))]);
    return { status: 'not_authorized', reason: r.motivo || 'no_disponible', instruccion: 'No salió nada: no digas que enviaste fotos.' };
  }

  // WI-FI (2026-11-21): el PMS lo manda al chat por la cola; aquí nunca llega la clave.
  // RESEÑAS (José Manuel, 2026-11-22; PMS migración 1750): el mismo caso de estadía que el chat.
  async function reportarProblemaEstadia(ctx, args) {
    const texto = String(args?.texto || '').trim().slice(0, 1000);
    const todoBien = args?.todo_bien === true;
    if (!texto && !todoBien) return { status: 'not_authorized', reason: 'falta_texto',
      instruccion_modelo: 'Pregúntale qué pasó y vuelve a usar reportar_problema_estadia con lo que te cuente.' };
    const r = await pmsSeguro('reporte_estadia', () => pms.vozReporteEstadia({ call_id: ctx.callId, ...(texto ? { texto } : {}), ...(todoBien ? { todo_bien: true } : {}) }));
    if (!r) return { status: 'error', reason: 'no_se_pudo_registrar',
      instruccion_modelo: 'No pude registrarlo ahora: usa consultar_al_equipo con lo que te contó y dile que el equipo le escribe por el chat de WhatsApp.' };
    return { status: r.registrado ? 'ok' : 'not_authorized', data: { respuesta: r.respuesta || r.motivo || null, ...(r.caso_id ? { caso_id: r.caso_id } : {}) },
      instruccion_modelo: r.instruccion_modelo || null };
  }

  // QUEDARSE MÁS (teo-cola #678): el PMS arma el pedido (consulta a Teo o aviso, con fechas) y la promesa con hora.
  async function pedirQuedarseMas(ctx, args) {
    const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? String(v).trim() : null);
    const hasta = fecha(args?.hasta), desde = fecha(args?.desde);
    const n = Number(args?.noches_mas);
    const nochesMas = Number.isInteger(n) && n >= 1 && n <= 365 ? n : null;
    const r = await pmsSeguro('quedarse_mas', () => pms.vozQuedarseMas({ call_id: ctx.callId, ...(hasta ? { hasta } : {}), ...(desde ? { desde } : {}), ...(nochesMas ? { noches_mas: nochesMas } : {}) }));
    if (!r) return { status: 'error', reason: 'no_se_pudo_registrar',
      instruccion_modelo: 'No pude registrarlo ahora: usa consultar_al_equipo con lo que pidió (fechas o noches) y dile que el equipo le escribe por el chat de WhatsApp.' };
    return { status: r.registrado ? 'ok' : 'not_authorized', data: { tipo: r.tipo || r.motivo || null }, instruccion_modelo: r.instruccion_modelo || null };
  }

  async function enviarWifi(ctx) {
    const r = await pmsSeguro('wifi', () => pms.vozWifi({ call_id: ctx.callId }));
    if (r?.via === 'outbox') {
      if (entregarAhora) Promise.resolve().then(entregarAhora).catch((error) => logger.error('[voz] entrega_wifi_fallo', { code: error?.code || null }));
      return { status: 'ok', data: { enviado_al_chat: true }, instruccion_modelo: 'Dile que le mandaste la red y la clave del wifi al chat de WhatsApp. No digas la clave.' };
    }
    if (r?.via === 'sin_datos') return { status: 'ok', data: { enviado_al_chat: false },
      instruccion_modelo: 'No tengo los datos del wifi a mano: dile que el equipo se los manda por el chat de WhatsApp en un momento. No inventes una clave.' };
    if (r?.motivo === 'ya_enviado_en_esta_llamada') return { status: 'ok', data: { enviado_al_chat: true },
      instruccion_modelo: 'Ya se lo mandaste al chat en esta llamada: díselo, no lo vuelvas a enviar.' };
    // Revisión T2: solo con la ventana cerrada o una falla del envío se le promete el chat; sin estadía
    // confiable o con una persona al mando, el chat tampoco se lo daría.
    if (!r || ['ventana_cerrada', 'm0_config_not_ready', 'suprimido'].includes(r.motivo)) {
      return { status: 'not_authorized', reason: r?.motivo || 'no_se_pudo_enviar',
        instruccion_modelo: 'No salió nada: dile que escriba "wifi" en el chat de WhatsApp y le llegan los datos. No digas una clave.' };
    }
    return { status: 'not_authorized', reason: r.motivo || 'no_disponible',
      instruccion_modelo: 'No te puedo pasar el wifi por aquí: usa consultar_al_equipo con la pregunta del wifi y dile que el equipo se lo confirma por el chat de WhatsApp. No digas ni inventes una clave.' };
  }

  // Video del catalogo (2026-11-04): por la cola si hay conversacion; si no, directo.
  async function enviarVideo(ctx, args) {
    const codigo = codigoApartamento(args?.apartment_code);
    const noSalio = 'No salió nada: no digas que enviaste el video.';
    if (!codigo || !videoForKey(`${codigo}/recorrido`)) return { status: 'not_authorized', reason: 'sin_video', instruccion: 'De ese apartamento no hay video: dilo y ofrece las fotos.' };
    ctx.videosEnviados = ctx.videosEnviados || [];
    if (ctx.videosEnviados.includes(codigo)) return { status: 'ok', reason: 'ya_enviado_en_esta_llamada', instruccion: 'Ese video ya salió en esta llamada: no lo vuelvas a enviar.' };
    const r = await pmsSeguro('video', () => pms.vozVideo({ call_id: ctx.callId, apartamento: codigo }));
    if (!r) return { status: 'error', reason: 'no_se_pudo_enviar', instruccion: noSalio };
    if (r.via === 'outbox') {
      ctx.videosEnviados.push(codigo);
      if (entregarAhora) Promise.resolve().then(entregarAhora).catch((error) => logger.error('[voz] entrega_video_fallo', { code: error?.code || null }));
      return { status: 'ok', data: { enviado: comoDecirlo(codigo) } };
    }
    if (r.via === 'sin_caso' && ctx.telefono && sendVideo) {
      const video = videoForKey(r.clave);
      try {
        if (!video || !(await sendVideo(ctx.telefono, video.url, r.pie))) return { status: 'error', reason: 'no_se_pudo_enviar', instruccion: noSalio };
      } catch (error) {
        logger.error('[voz] video_directo_fallo', { code: error?.code || null, http_status: error?.response?.status || null });
        return { status: 'error', reason: 'no_se_pudo_enviar', instruccion: noSalio };
      }
      ctx.videosEnviados.push(codigo);
      return { status: 'ok', data: { enviado: comoDecirlo(codigo) } };
    }
    return { status: 'not_authorized', reason: r.motivo || 'no_disponible', instruccion: noSalio };
  }

  // quote_stay solo con una disponibilidad de esta llamada para la misma
  // llegada y las mismas noches.
  function disponibilidadCubre(ctx, pmsArgs) {
    const d = ctx.disponibilidad;
    return Boolean(d && d.check_in && d.check_in === pmsArgs.arrival_date && d.nights === pmsArgs.nights);
  }

  // Siguiente paso del WhatsApp fijo (P1-2): se decide con reglas, no con el modelo.
  function siguientePaso(ctx, alerta) {
    if (ctx.requierePersona || alerta) return 'persona';
    if (ctx.huespedAirbnb && !ctx.herramientas.some((h) => h === 'quote_stay' || h === 'check_availability')) return 'estadia';
    if (ctx.fotosEnviadas.length) return 'fotos';
    if (ctx.herramientas.some((h) => h === 'quote_stay' || h === 'check_availability')) return 'cotizacion';
    return 'escribenos';
  }

  async function finalizar(ctx) {
    if (ctx.cerrada) return;
    ctx.cerrada = true;
    for (const t of ctx.timers) timers.clearTimeout(t);
    hito(ctx, 'fin');
    activas.delete(ctx.callId);
    const segundos = ctx.aceptadaAt ? Math.max(0, Math.round((now() - ctx.aceptadaAt) / 1000)) : 0;
    const costo = costoDeLlamada(segundos, config.costoUsdMinuto);
    const { resumen, alerta, alertaMotivo, resumenEstructurado = null } = await resumir(ctx);
    const alertaFinal = ctx.alerta || alerta;
    // Aliado: sin WhatsApp automatico de ventas (José Manuel le escribe).
    // TenGo (2026-10-30): sin paso ni seguimiento de Miu; su texto viene en r.tengocamello.
    // MARCA (Quedó Bien): su propio cierre en el PMS; nada de la cola ni del paso de Miu.
    if (ctx.marca) return finalizarMarca(ctx, { segundos, costo, resumen, alertaFinal, alertaMotivo });
    const paso = ctx.aliado || ctx.tengo || ctx.equipos ? null : siguientePaso(ctx, alertaFinal);
    const sinSeguimiento = ctx.personaAlMando || ctx.propietariaOnboarding || ctx.paqueteMagia || Boolean(ctx.aliado) || Boolean(ctx.tengo) || Boolean(ctx.equipos);
    // P2-6: solo nombres conocidos, cortos y a lo sumo 100.
    const herramientas = ctx.herramientas.filter((h) => NOMBRES_HERRAMIENTAS.has(h)).map((h) => h.slice(0, 60)).slice(0, 100);
    const r = await pmsSeguro('fin', () => pms.vozFin({
      call_id: ctx.callId, estado: 'terminada', motivo: ctx.motivoCierre || null, duracion_segundos: segundos,
      costo_estimado_usd: costo, transcripcion: ctx.transcripcion, resumen, requiere_persona: ctx.requierePersona,
      herramientas_usadas: herramientas, siguiente_paso: paso,
      // Con una persona al mando no se escribe en automatico (el PMS ademas lo suprime).
      enviar_seguimiento: !sinSeguimiento,
      ...(ctx.aliado && resumenEstructurado ? { resumen_estructurado: resumenEstructurado } : {}),
      // Siempre se manda la alerta final: si el aviso de la llamada fallo en
      // el PMS, sale aqui; si ya salio, el PMS no la repite (actual.alerta).
      alerta: alertaFinal || null, alerta_motivo: alertaFinal ? (ctx.alertaMotivo || alertaMotivo || null) : null,
    }));
    const directo = ctx.equipos ? await enviarEquipos(ctx, r?.equipos?.seguimiento_texto || null)
      : ctx.tengo ? await enviarTengo(ctx, r?.tengocamello?.seguimiento_texto || null)
      : sinSeguimiento ? false : await enviarDirectoSiSinCaso(ctx, r);
    logger.info('[voz] llamada_terminada', { phone: mascara(ctx.telefono), segundos, costo_usd: costo,
      turnos: ctx.transcripcion.length, herramientas: herramientas.length, paso, ...(ctx.tengo ? { numero: 'tengocamello' } : {}), ...(ctx.equipos ? { numero: 'equipos' } : {}),
      seguimiento: ctx.equipos ? (directo ? 'equipos' : (r ? 'sin_texto' : 'sin_pms')) : ctx.tengo ? (directo ? 'tengocamello' : (r ? 'no_enviado' : 'sin_pms'))
        : r?.seguimiento_via === 'outbox' ? 'outbox' : directo ? 'directo' : (r?.seguimiento_via || 'sin_pms'),
      alerta: alertaFinal || null, motivo: ctx.motivoCierre || 'colgo', tiempos_ms: ctx.tiempos || {},
      ...(ctx.aliado ? { aliado: true, resumen_estructurado: Boolean(resumenEstructurado), aliado_pms: r?.aliado ?? null } : {}) });
  }

  async function finalizarMarca(ctx, { segundos, costo, resumen, alertaFinal, alertaMotivo }) {
    const herramientas = ctx.herramientas.filter((h) => NOMBRES_HERRAMIENTAS.has(h)).map((h) => h.slice(0, 60)).slice(0, 100);
    const r = await pmsSeguro('fin', () => pms.post('/api/marcas/voz/fin', {
      call_id: ctx.callId, estado: 'terminada', motivo: ctx.motivoCierre || null, duracion_segundos: segundos, costo_estimado_usd: costo,
      transcripcion: ctx.transcripcion, resumen, requiere_persona: ctx.requierePersona, herramientas_usadas: herramientas,
      alerta: alertaFinal || null, alerta_motivo: alertaFinal ? (ctx.alertaMotivo || alertaMotivo || null) : null }));
    const directo = await enviarMarca(ctx, r?.seguimiento_texto || null);
    logger.info('[voz] llamada_terminada', { phone: mascara(ctx.telefono), segundos, costo_usd: costo, turnos: ctx.transcripcion.length, herramientas: herramientas.length,
      numero: 'marca', seguimiento: directo ? 'marca' : (r ? 'sin_texto' : 'sin_pms'), alerta: alertaFinal || null, motivo: ctx.motivoCierre || 'colgo', tiempos_ms: ctx.tiempos || {} });
  }

  /**
   * P2-1: llamadas que quedaron abiertas en OpenAI (el webhook se reinicio a
   * mitad). Solo las mas viejas que la duracion maxima: una mas joven puede
   * estar viva en otra instancia durante un despliegue. Se cuelgan y se
   * cierran en el PMS con el costo maximo (estimacion conservadora).
   */
  async function barrerHuerfanas() {
    if (!config.habilitada || !config.apiKey) return { colgadas: 0 };
    const r = await pmsSeguro('huerfanas', () => pms.vozHuerfanas({ mayor_a_min: Math.ceil(config.duracionMaxMin) + 5 }));
    let colgadas = 0;
    for (const llamada of r?.llamadas || []) {
      if (activas.has(llamada.call_id)) continue;
      // Llamadas de aliados (2026-10-23): el PMS da su propia duracion maxima.
      const maxMin = Number(llamada.duracion_max_min) > 0 ? Number(llamada.duracion_max_min) : config.duracionMaxMin;
      try { await openai(`/realtime/calls/${encodeURIComponent(llamada.call_id)}/hangup`); } catch (error) {
        logger.info('[voz] huerfana_hangup_fallo', { http_status: error?.response?.status || null });
      }
      await pmsSeguro('fin_huerfana', () => pms.vozFin({ call_id: llamada.call_id, estado: 'fallida', motivo: 'huerfana',
        duracion_segundos: Math.round(maxMin * 60), costo_estimado_usd: costoMaximoPorLlamada({ duracionMaxMin: maxMin, costoUsdMinuto: config.costoUsdMinuto }),
        transcripcion: [],
        enviar_seguimiento: false }));
      colgadas += 1;
    }
    if (colgadas) logger.warn('[voz] huerfanas_cerradas', { colgadas });
    return { colgadas };
  }

  /** Eventos del campo `calls` de Meta: solo se registran (sin contestar). */
  async function registrarEventosMeta(eventos) {
    for (const ev of eventos) {
      logger.info('[voz] meta_call_event', { evento: ev.evento, estado: ev.estado, direccion: ev.direccion, phone: mascara(ev.telefono) });
      if (!config.habilitada) continue;
      await pmsSeguro('meta_evento', () => pms.vozMetaEvento({ wacid: ev.wacid, evento: ev.evento, estado: ev.estado,
        telefono: ev.telefono, duracion_segundos: ev.duracionSegundos, ocurrido_at: ev.ocurridoAt }));
    }
  }

  /**
   * CAMI LEE IMÁGENES (2026-10-23; paridad dominio 25): la persona manda una
   * imagen al chat mientras habla con Cami. Si hay una llamada activa con ese
   * teléfono, entra a la conversación de voz un aviso de sistema (sin forzar una
   * respuesta: Cami lo usa en su siguiente turno). Nunca lleva datos de un
   * documento ni de un comprobante (avisoImagenEnChat). Devuelve si se avisó.
   */
  function avisarImagenEnChat(telefono, lectura) {
    const tel = String(telefono || '').replace(/\D/g, '');
    if (!tel) return false;
    for (const ctx of activas.values()) {
      // TenGo: las imágenes llegan a otro número; el aviso no aplica.
      if (ctx?.tengo || ctx?.equipos || ctx?.marca || String(ctx?.telefono || '').replace(/\D/g, '') !== tel || !ctx.ws) continue;
      enviar(ctx, { type: 'conversation.item.create', item: { type: 'message', role: 'system',
        content: [{ type: 'input_text', text: avisoImagenEnChat(lectura || {}) }] } });
      logger.info('[voz] aviso_imagen_chat', { phone: mascara(tel), categoria: lectura?.categoria || null });
      return true;
    }
    return false;
  }

  return { handleWebhook, registrarEventosMeta, barrerHuerfanas, avisarImagenEnChat, activas, _interno: { atender, finalizar, manejarEvento, resumir, siguientePaso } };
}

module.exports = { createVozCallManager, mascara, hoyBogota, PASOS };
