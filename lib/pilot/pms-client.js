'use strict';

const crypto = require('crypto');

function sign(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

const PROCESO_COMERCIAL_TIMEOUT_MS = 30000;

class PmsPilotClient {
  constructor({ http, baseUrl, inboundUrl, secret, timeoutMs = 8000, publicBaseUrl = '', mediaSigningSecret = '',
    conversationalToolsToken = '', conversationalToolsTimeoutMs = 6000, capacidadesExtra = [] }) {
    // Portería desde el número de José (2026-11-26): capacidades extra de X-M0-Accepts (p. ej. 'numero_jose', solo
    // con su token configurado).
    this.capacidadesExtra = (Array.isArray(capacidadesExtra) ? capacidadesExtra : []).filter((c) => /^[a-z_]{3,40}$/.test(String(c)));
    this.conversationalToolsToken = conversationalToolsToken;
    this.conversationalToolsTimeoutMs = conversationalToolsTimeoutMs;
    this.http = http;
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.inboundUrl = inboundUrl;
    this.secret = secret;
    this.timeoutMs = timeoutMs;
    this.publicBaseUrl = String(publicBaseUrl || baseUrl || '').replace(/\/$/, '');
    this.mediaSigningSecret = mediaSigningSecret || secret;
  }

  async postUrl(url, body, { timeoutMs, headers = {} } = {}) {
    if (!url || !this.secret) throw Object.assign(new Error('pms_pilot_not_configured'), { code: 'pms_pilot_not_configured' });
    const timestamp = new Date().toISOString();
    const rawBody = JSON.stringify(body);
    const response = await this.http.post(url, body, {
      headers: {
        'Content-Type': 'application/json',
        'X-PMS-Timestamp': timestamp,
        'X-PMS-Signature': sign(this.secret, timestamp, rawBody),
        ...headers
      },
      timeout: timeoutMs || this.timeoutMs
    });
    return response.data?.data;
  }

  // BLOQUE C: puente de read tools conversacionales.
  //
  // NO usa la firma HMAC del resto de llamadas: usa el patron `requireToken`
  // que ya emplean las demas rutas /internal de pms-lite. Son dos esquemas
  // distintos que ya convivian en el sistema; este endpoint sigue el de su
  // vecindario, no se inventa uno tercero.
  //
  // Timeout propio y mas corto que el general: esta llamada ocurre DENTRO del
  // lazo de tools, que puede dar varias vueltas. Un timeout generoso aqui se
  // multiplicaria por el numero de iteraciones.
  //
  // Sin el token configurado responde `not_authorized` en vez de lanzar: con
  // las banderas apagadas nadie llama a esto, y si alguien lo enciende sin
  // token debe degradar, no tumbar el turno.
  async conversationalTool(tool, args = {}, context = {}) {
    if (!this.baseUrl || !this.conversationalToolsToken) {
      return { status: 'not_authorized', data: null, missing: [],
        reason: 'conversational_tools_not_configured', source: null };
    }
    try {
      const response = await this.http.post(`${this.baseUrl}/internal/conversational-tool`,
        { tool, arguments: args, context },
        { headers: { 'Content-Type': 'application/json',
            Authorization: `Bearer ${this.conversationalToolsToken}` },
          timeout: this.conversationalToolsTimeoutMs });
      return response.data;
    } catch (error) {
      const status = Number(error?.response?.status) || null;
      // 403 es la respuesta a un intento de invocar una action command. Se
      // propaga tal cual para que quede en la traza: es justo el evento que
      // hay que poder detectar.
      if (status === 403) return { status: 'not_authorized', data: null, missing: [],
        reason: 'action_command_not_exposed_over_http', source: null };
      if (error?.response?.data) return error.response.data;
      return { status: 'error', data: null, missing: [],
        reason: String(error?.code || 'conversational_tool_request_failed').slice(0, 80), source: null };
    }
  }

  post(path, body) { return this.postUrl(`${this.baseUrl}${path}`, body); }
  // Una captura con archivo (hasta 10 MB en base64) tarda mas en subir.
  // Notas de voz del equipo (2026-11-03): plazo corto, porque se pregunta en el
  // camino de todo audio entrante; si no contesta, ese audio sigue sin archivo.
  async telefonoEsEquipo(telefono) {
    const data = await this.postUrl(`${this.baseUrl}/api/integrations/whatsapp/equipo/puede-audio`, { telefono }, { timeoutMs: 3000 });
    return data?.equipo === true;
  }

  // CAJÓN DE ARCHIVOS (paso 13, CASO-0858): lib/pilot/cajon-archivos.js. Reservar y preguntar llevan plazo corto; confirmar espera a que el PMS
  // lea el archivo en la bodega y compruebe su huella.
  async archivoActivo() { return (await this.postUrl(`${this.baseUrl}/api/archivo/subidas/activas`, {}, { timeoutMs: 3000 }))?.activas === true; }
  archivoReservar(body) { return this.postUrl(`${this.baseUrl}/api/archivo/subidas`, body, { timeoutMs: 3000 }); }
  archivoConfirmar(fichaId) { return this.postUrl(`${this.baseUrl}/api/archivo/subidas/${Number(fichaId)}/confirmar`, {}, { timeoutMs: 8000 }); }
  archivoCerrar(body) { return this.postUrl(`${this.baseUrl}/api/archivo/subidas/cerrar`, body, { timeoutMs: 8000 }); }

  capture(body) {
    return this.postUrl(this.inboundUrl, body,
      [body?.adjunto, body?.audio_equipo].some((a) => a?.contenido_base64 || a?.ficha_id) ? { timeoutMs: Math.max(this.timeoutMs, 30000) } : {});
  }
  decide(body) { return this.post('/api/pilot/decision', body); }
  verify(body) { return this.post('/api/pilot/presentation/verify', body); }
  claim(outboxId) { return this.post('/api/pilot/outbound/claim', { outbox_id: outboxId }); }
  status(body) { return this.post('/api/pilot/outbound/status', body); }
  // Espera el candado de la fila mientras el PMS termina el turno (lead 256).
  processingFailure(body) {
    return this.postUrl(`${this.baseUrl}/api/pilot/processing/failure`, body,
      { timeoutMs: Math.max(this.timeoutMs, PROCESO_COMERCIAL_TIMEOUT_MS) });
  }
  retryableProcessing(limit = 10) { return this.post('/api/pilot/processing/retryable', { limit }); }
  retryableOutbound(limit = 10) { return this.post('/api/pilot/outbound/retryable', { limit }); }
  supervisedPanel() { return this.post('/api/supervised-pilot/panel', {}); }
  authorizeM0Outbound(body) { return this.post('/api/supervised-pilot/m0-outbound/authorize', body); }
  beginM0Outbound(body) { return this.post('/api/supervised-pilot/m0-outbound/submission/begin', body); }
  completeM0Outbound(body) { return this.post('/api/supervised-pilot/m0-outbound/submission/complete', body); }
  markM0OutboundUnknown(body) { return this.post('/api/supervised-pilot/m0-outbound/submission/unknown', body); }
  failM0Outbound(body) { return this.post('/api/supervised-pilot/m0-outbound/submission/fail', body); }
  setM0RuntimeControl(body) { return this.post('/api/supervised-pilot/m0-control', body); }
  heldSupervisedOutboundSummary() { return this.post('/api/supervised-pilot/outbound/held-summary', {}); }
  claimSupervisedOutbound(body = {}) { return this.post('/api/supervised-pilot/outbound/claim', body); }
  beginSupervisedSubmission(deliveryId) {
    return this.post(`/api/supervised-pilot/outbound/deliveries/${deliveryId}/submission/begin`, {});
  }
  completeSupervisedSubmission(deliveryId, body) {
    return this.post(`/api/supervised-pilot/outbound/deliveries/${deliveryId}/submission/complete`, body);
  }
  markSupervisedSubmissionUnknown(deliveryId, submissionAttemptHash) {
    return this.post(`/api/supervised-pilot/outbound/deliveries/${deliveryId}/submission/unknown`, {
      submission_attempt_hash: submissionAttemptHash
    });
  }
  recordSupervisedDeliveryStatus(body) {
    return this.post('/api/supervised-pilot/outbound/deliveries/status', body);
  }
  registerSupervisedPaymentSupport(providerReference) {
    return this.post('/api/supervised-pilot/events/payment-support', { provider_reference: providerReference });
  }
  attestM0(body) { return this.post('/api/supervised-pilot/events/runtime-attestation', body); }
  registerOwnerAuthority(body) { return this.post('/api/supervised-pilot/preparation/owner-authority', body); }
  recordConsentNoticeSubmitted(body) {
    return this.post('/api/supervised-pilot/events/consent-notice-submitted', body);
  }
  requestLatestSupervisedProposals(body) {
    return this.post('/api/supervised-pilot/commercial/proposals/latest-controlled', body);
  }
  registerOperationalAvailabilityCertification(body) {
    return this.post('/api/supervised-pilot/operational/availability-certification', body);
  }
  createLatestSupervisedPreReservation(body) {
    return this.post('/api/supervised-pilot/commercial/pre-reservations/latest-controlled', body);
  }
  // LLAMADAS DE VOZ (2026-10-19): registro de la llamada, gasto del mes y
  // transcripcion. Mismo esquema HMAC que el resto (lib/voz/call-manager.js).
  vozInicio(body) { return this.postUrl(`${this.baseUrl}/api/supervised-pilot/voz/llamada/inicio`, body, { timeoutMs: 10000 }); }
  vozEstado(body) { return this.post('/api/supervised-pilot/voz/llamada/estado', body); }
  vozFin(body) { return this.post('/api/supervised-pilot/voz/llamada/fin', body); }
  vozMetaEvento(body) { return this.post('/api/supervised-pilot/voz/meta-evento', body); }
  vozAlerta(body) { return this.post('/api/supervised-pilot/voz/llamada/alerta', body); }
  vozSeguimientoDirecto(body) { return this.post('/api/supervised-pilot/voz/llamada/seguimiento-directo', body); }
  vozHuerfanas(body) { return this.post('/api/supervised-pilot/voz/llamadas/huerfanas', body); }
  vozFotos(body) { return this.post('/api/supervised-pilot/voz/llamada/fotos', body); }
  vozVideo(body) { return this.post('/api/supervised-pilot/voz/llamada/video', body); }
  vozWifi(body) { return this.post('/api/supervised-pilot/voz/llamada/wifi', body); }
  // CAMI PREGUNTA PRIMERO A TEO (2026-10-24): herramienta consultar_al_equipo.
  vozConsultaTeo(body) { return this.post('/api/supervised-pilot/voz/llamada/consulta-teo', body); }
  // RUTAS POR INTENCIÓN (2026-11-08): herramienta registrar_ruta_contacto.
  vozRutaContacto(body) { return this.post('/api/supervised-pilot/voz/llamada/ruta-contacto', body); }
  // DEMO DEL PAQUETE MAGIA (2026-10-24): herramienta ofrecer_paquete_magia.
  vozPaqueteMagia(body) { return this.post('/api/supervised-pilot/voz/llamada/paquete-magia', body); }
  // LATE CHECK-OUT (2026-10-26): herramienta solicitar_late_checkout.
  vozLateCheckout(body) { return this.post('/api/supervised-pilot/voz/llamada/late-checkout', body); }
  // RESEÑAS (2026-11-22): herramienta reportar_problema_estadia.
  vozReporteEstadia(body) { return this.post('/api/supervised-pilot/voz/llamada/reporte-estadia', body); }
  vozListaEspera(body) { return this.post('/api/supervised-pilot/voz/llamada/lista-espera', body); }
  // USO ACEPTABLE (2026-10-24): pedido prohibido o restringido durante una llamada.
  vozUsoAceptable(body) { return this.post('/api/supervised-pilot/voz/llamada/uso-aceptable', body); }
  // CITAS CON JOSÉ (2026-11-03; PMS migración 1100): herramientas de la llamada al 7355.
  vozCitaHorarios(body) { return this.post('/api/tengocamello/voz/citas/horarios', body); }
  vozCitaAgendar(body) { return this.post('/api/tengocamello/voz/citas/agendar', body); }
  vozCitaCancelar(body) { return this.post('/api/tengocamello/voz/citas/cancelar', body); }
  closedPilotInbound(body) { return this.post('/api/supervised-pilot/closed-pilot/inbound', body); }
  // Fase 4 de avisos (2026-10-06): factura en PDF enviada al numero interno.
  closedPilotInternalDocument(body) {
    return this.postUrl(`${this.baseUrl}/api/supervised-pilot/closed-pilot/internal-document`, body,
      { timeoutMs: Math.max(this.timeoutMs, 30000) });
  }
  beginClosedPilotCommercial(body) { return this.post('/api/supervised-pilot/closed-pilot/commercial/begin', body); }
  // LEAD 256 (2026-10-25): el PMS tardo 18,8 s en decidir el turno; con el
  // timeout general (8 s) el webhook lo dio por fallido aunque el PMS lo
  // termino, y el reintento lo proceso dos veces. El PMS ya no reprocesa un
  // turno decidido (solo entrega lo producido), pero esperar la respuesta
  // evita la entrega diferida: timeout propio, por encima de la latencia real.
  processClosedPilotCommercial(body) {
    return this.postUrl(`${this.baseUrl}/api/supervised-pilot/closed-pilot/commercial/interpretation`, body,
      { timeoutMs: Math.max(this.timeoutMs, PROCESO_COMERCIAL_TIMEOUT_MS) });
  }
  retryableClosedPilotCommercial(limit = 10) {
    return this.post('/api/supervised-pilot/closed-pilot/commercial/retryable', { limit });
  }
  // CONTACTO CON UNA PERSONA (2026-10-14): tambien 'buttons' (respuesta rapida).
  // CALENDARIO VISUAL (2026-10-15): 'equipo_image' = imagen del equipo por enlace del PMS.
  // AVISO LEIDO (2026-10-21): 'internal_buttons' = boton "✅ Leído" en los avisos
  // internos dentro de la ventana de 24 h (internal_delivery 'buttons').
  // REACCION ✅ (2026-10-23): 'internal_reaction' = al marcar un aviso Leido, el
  // PMS encola una reaccion ✅ al mensaje original (message_kind 'reaction').
  // AVISOS CON BOTONES (2026-11-10): 'internal_interactive' = el aviso con
  // decision sale como pregunta corta + botones o lista (internal_delivery
  // 'interactive', internal_interactive {tipo:'botones'|'lista'}).
  // GUIA DEL HUESPED (2026-10-07): la cabecera X-M0-Accepts declara que este
  // webhook sabe enviar documentos. Va fuera del cuerpo firmado (el esquema del
  // PMS es estricto): un PMS anterior la ignora y uno nuevo solo entrega
  // documentos a quien la declara.
  claimClosedPilotOutbound(outboxId) {
    return this.postUrl(`${this.baseUrl}/api/supervised-pilot/closed-pilot/outbound/claim`, { outbox_id: outboxId },
      { headers: { 'X-M0-Accepts': 'document, image, video, buttons, equipo_image, internal_buttons, internal_reaction, internal_interactive, anfitrion_image'
        + (this.capacidadesExtra || []).map((c) => `, ${c}`).join('') } });
  }
  completeClosedPilotOutbound(body) {
    return this.post('/api/supervised-pilot/closed-pilot/outbound/complete', body);
  }
  recordM0AdmissionError(body) {
    return this.post('/api/supervised-pilot/closed-pilot/commercial/admission-error', body);
  }
  recordClosedPilotDeliveryStatus(body) {
    return this.post('/api/supervised-pilot/closed-pilot/outbound/delivery-status', body);
  }
  closedPilotPreflight() { return this.postUrl(`${this.baseUrl}/api/supervised-pilot/closed-pilot/preflight`, {}); }
  setClosedPilotRuntime(body) { return this.post('/api/supervised-pilot/closed-pilot/runtime', body); }
  // Incremento D3.3 (2026-09-03): unica forma de invocar el validador
  // determinista de D3.2 -- la implementacion real vive solo en pms-lite
  // (m0-response-validator.js), este cliente nunca la reimplementa.
  validateAuthorizedResponse(body) { return this.post('/api/supervised-pilot/closed-pilot/commercial/validate-response', body); }
  async warmup(timeoutMs = 75_000) {
    if (!this.baseUrl) throw Object.assign(new Error('pms_pilot_not_configured'), { code: 'pms_pilot_not_configured' });
    const response = await this.http.get(`${this.baseUrl}/health`, { timeout: timeoutMs });
    if (response.status !== 200 || response.data?.service !== 'pms-lite') {
      throw Object.assign(new Error('pms_warmup_unhealthy'), { code: 'pms_warmup_unhealthy' });
    }
    return { status: response.status };
  }

  mediaUrl(mediaId, lifetimeSeconds = 600) {
    const expires = Math.floor(Date.now() / 1000) + lifetimeSeconds;
    const signature = crypto.createHmac('sha256', this.mediaSigningSecret).update(`${mediaId}.${expires}`).digest('hex');
    return `${this.publicBaseUrl}/media/pilot/${mediaId}?expires=${expires}&signature=${signature}`;
  }
}

module.exports = { PmsPilotClient, sign };
