'use strict';

// CASO-0782 t1: contrato de lo que este webhook le manda a la API de voz (OpenAI Live), copiado de la documentación
// oficial leída el 26-dic-2026. Sin red. Si se manda un mensaje o un campo nuevo, primero se lee la referencia y se
// anota aquí; un campo que no está en la lista es un error. NO prueba que el servidor lo acepte en vivo.
//   https://developers.openai.com/api/reference/resources/live/sideband-websocket.md  (eventos del cliente)
//   https://developers.openai.com/api/reference/resources/live/methods/create.md      (crear la sesión)

const E164_API = /^\+[1-9][0-9]{1,14}$/;
const SIPS = /^sips:(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?(;transport=tcp)?$/;

const EVENTOS = {
  'session.instructions.append': { obligatorios: ['type', 'content', 'delegation_id'], opcionales: ['event_id'] },
  'response.create': { obligatorios: ['type'], opcionales: ['event_id'] },
};
const SESION = ['audio', 'client', 'delegation', 'idle_timeout_s', 'input', 'instructions', 'model', 'safety_identifier',
  'speech_eagerness', 'store', 'triggers', 'wake_policy'];
const RESPONSES = ['model', 'include_input_audio', 'instructions', 'max_output_tokens', 'parallel_tool_calls', 'reasoning',
  'service_tier', 'text', 'tool_choice', 'tools'];

const esObjeto = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const texto = (v) => typeof v === 'string' && v.length > 0;

// Campos que sobran o faltan en un objeto. Devuelve nombres de campos, nunca valores.
function campos(obj, ruta, permitidos, obligatorios, errores) {
  if (!esObjeto(obj)) { errores.push(`${ruta}: no es un objeto`); return false; }
  for (const k of Object.keys(obj)) if (!permitidos.includes(k)) errores.push(`${ruta}.${k}: campo no permitido`);
  for (const k of obligatorios) if (obj[k] === undefined) errores.push(`${ruta}.${k}: falta`);
  return true;
}

function validarEventoCliente(ev) {
  const errores = [];
  const def = EVENTOS[ev?.type];
  if (!def) return [`type: evento no contratado (${String(ev?.type).slice(0, 60)})`];
  campos(ev, ev.type, [...def.obligatorios, ...def.opcionales], def.obligatorios, errores);
  if (ev.event_id !== undefined && ev.event_id !== null && !(texto(ev.event_id) && ev.event_id.length <= 512)) errores.push('event_id: máximo 512');
  if (ev.type === 'session.instructions.append') {
    // Límite documentado: 500 tokens. Aquí, por caracteres (3 por token, holgado).
    if (!(texto(ev.content) && ev.content.length <= 1500)) errores.push('content: texto plano de máximo 500 tokens');
    // Con delegación «responses» (la nuestra) no se aceptan ids: solo null.
    if (ev.delegation_id !== null) errores.push('delegation_id: debe ser null');
  }
  return errores;
}

function validarPeticionSesion(cuerpo) {
  const errores = [];
  if (!campos(cuerpo, 'cuerpo', ['session', 'transport'], ['session', 'transport'], errores)) return errores;
  const s = cuerpo.session;
  if (campos(s, 'session', SESION, ['model'], errores)) {
    if (!texto(s.model)) errores.push('session.model: texto');
    if (s.audio !== undefined && campos(s.audio, 'session.audio', ['output'], [], errores) && s.audio.output !== undefined) {
      campos(s.audio.output, 'session.audio.output', ['gain_db', 'voice'], [], errores);
    }
    const d = s.delegation;
    if (d && campos(d, 'session.delegation', ['type', 'responses', 'acknowledgement_delay_ms'], ['type', 'responses'], errores)) {
      // response.create exige delegación «responses».
      if (d.type !== 'responses') errores.push('session.delegation.type: debe ser responses');
      if (campos(d.responses, 'session.delegation.responses', RESPONSES, ['model'], errores) && !texto(d.responses.model)) {
        errores.push('session.delegation.responses.model: texto');
      }
    } else if (!d) errores.push('session.delegation: falta');
  }
  const t = cuerpo.transport;
  if (campos(t, 'transport', ['type', 'destination', 'trunk'], ['type', 'destination', 'trunk'], errores)) {
    if (t.type !== 'sip') errores.push('transport.type: sip');
    if (!E164_API.test(t.destination || '')) errores.push('transport.destination: E.164');
    const tk = t.trunk;
    if (campos(tk, 'transport.trunk', ['auth', 'caller_number', 'provider_url', 'audio_codec_preferences'], ['auth', 'caller_number', 'provider_url'], errores)) {
      if (!E164_API.test(tk.caller_number || '')) errores.push('transport.trunk.caller_number: E.164');
      if (!SIPS.test(tk.provider_url || '')) errores.push('transport.trunk.provider_url: sips:host[:puerto]');
      const a = tk.auth;
      if (campos(a, 'transport.trunk.auth', ['type', 'username', 'password'], ['type', 'username', 'password'], errores)) {
        if (a.type !== 'digest') errores.push('transport.trunk.auth.type: digest');
        if (!texto(a.username) || !texto(a.password)) errores.push('transport.trunk.auth: usuario y clave');
      }
    }
  }
  return errores;
}

module.exports = { validarEventoCliente, validarPeticionSesion };
