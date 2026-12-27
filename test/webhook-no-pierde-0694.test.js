'use strict';

// CASO-0694 t54: el webhook no pierde mensajes. Se levanta index.js de verdad con un PMS y un
// respondedor falsos: nada sale a Meta ni al PMS (axios queda bloqueado).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');

// Entorno limpio: ninguna credencial ni dirección real de la consola entra a la prueba.
const conservar = /^(path|systemroot|temp|tmp|comspec|windir|pathext|home|userprofile|node_test_context)$/i;
for (const k of Object.keys(process.env)) if (!conservar.test(k)) delete process.env[k];
Object.assign(process.env, {
  PORT: '0',
  GOOGLE_APPLICATION_CREDENTIALS_JSON: '{"client_email":"prueba@example.test","private_key":"x"}',
  OPENAI_API_KEY: 'prueba',
  META_SIGNATURE_REQUIRED: 'false',
  M0_CLOSED_PILOT_ENABLED: 'true',
  PHONE_NUMBER_ID: '111',
  PMS_LITE_BASE_URL: 'http://127.0.0.1:9'
});

const falla = { antes: false, acuseDe: null, procesarDe: null };
const visto = { capturados: [], procesados: [], fallos: [], estados: 0, logs: [] };
const rechazar = async () => { throw Object.assign(new Error('red_bloqueada'), { code: 'red_bloqueada' }); };
const axiosFalso = Object.assign(rechazar, { get: rechazar, post: rechazar, put: rechazar, request: rechazar,
  create: () => axiosFalso, defaults: {}, interceptors: { request: { use() {} }, response: { use() {} } } });

const respondedor = {
  async captureAndAcknowledge({ messageId }) {
    visto.capturados.push(messageId);
    return { capture_result: {}, begin: { result: {} }, processing_claimed: true, context: {},
      acknowledgement_outboxes: [{ id: messageId }], timings: {} };
  },
  async deliverAcknowledgement(outboxes) {
    if (outboxes[0].id === falla.acuseDe) {
      throw Object.assign(new Error('texto privado 573001112233'), { code: 'acuse_roto' });
    }
    return [];
  },
  async processCaptured({ messageId }) {
    if (messageId === falla.procesarDe) throw Object.assign(new Error('x'), { code: 'turno_roto' });
    visto.procesados.push(messageId);
    return { ok: true, completed: {}, timings: {} };
  },
  async handleAdmissionError() { return { handled: true }; }
};

const cargar = Module._load;
Module._load = function (pedido, padre, ...resto) {
  if (pedido === 'axios') return axiosFalso;
  const real = cargar.call(this, pedido, padre, ...resto);
  if (pedido === './lib/pilot/m0-commercial-responder') return { ...real, createM0CommercialResponder: () => respondedor };
  if (pedido === './lib/pilot/m0-closed-pilot') {
    return { ...real, createM0ClosedPilotDispatcher: () => ({ status: () => ({}), isInternal: () => false,
      accepts: () => true, isControl: () => false }) };
  }
  if (pedido === './lib/pilot/pms-warmup') {
    return { ...real, createPmsWarmup: () => ({ waitUntilReady: async () => {}, trigger() {}, run: (f) => f() }) };
  }
  if (pedido === './lib/pilot/pms-client') {
    class Falso extends real.PmsPilotClient {}
    Falso.prototype.processingFailure = async (body) => { visto.fallos.push(body); };
    return { ...real, PmsPilotClient: Falso };
  }
  if (pedido === './lib/pilot/meta-inbound') {
    return { ...real, extractMetaMessages: (...a) => {
      if (falla.antes) throw Object.assign(new Error('cuerpo raro 573001112233'), { code: 'lectura_rota' });
      return real.extractMetaMessages(...a);
    } };
  }
  if (pedido === './lib/pilot/m0-delivery-receipts') {
    const k = Object.keys(real).find((n) => /^create/.test(n));
    return { ...real, [k]: () => ({ status: () => ({}), capture: async () => { visto.estados += 1; return { processed: 0, quarantined: 0, results: [] }; } }) };
  }
  return real;
};

let servidor;
const escuchar = http.Server.prototype.listen;
http.Server.prototype.listen = function (...a) { servidor = this; return escuchar.apply(this, a); };
for (const nivel of ['log', 'info', 'warn', 'error']) console[nivel] = (...a) => { visto.logs.push(JSON.stringify(a)); };
require('../index.js');

const cuerpo = (value) => ({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111' }, ...value } }] }] });
const mensaje = (id) => ({ id, from: '573000000001', timestamp: '1700000000', type: 'text', text: { body: 'hola' } });
const estado = { statuses: [{ id: 'wamid.s', status: 'read', recipient_id: '573000000001', timestamp: '1700000000' }] };

async function enviar(body) {
  if (!servidor.listening) await new Promise((r) => servidor.once('listening', r));
  const r = await fetch(`http://127.0.0.1:${servidor.address().port}/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await new Promise((ok) => setTimeout(ok, 100));
  return r.status;
}

test.after(() => { servidor.close(); });
test.beforeEach(() => { Object.assign(falla, { antes: false, acuseDe: null, procesarDe: null }); });

test('error antes de guardar: 503 para que Meta reintente, sin datos en el log', async () => {
  falla.antes = true;
  assert.equal(await enviar(cuerpo({ messages: [mensaje('wamid.a')] })), 503);
  assert.ok(visto.logs.some((l) => l.includes('lectura_rota')));
  assert.ok(!visto.logs.some((l) => l.includes('573001112233') || l.includes('cuerpo raro')));
  falla.antes = false;
  assert.equal(await enviar(cuerpo({ messages: [mensaje('wamid.a')] })), 200);
  assert.ok(visto.procesados.includes('wamid.a'));
});

test('mensaje venenoso: 503 hasta el tope y después 200 con registro', async () => {
  falla.antes = true;
  const codigos = [];
  for (let i = 0; i < 10; i += 1) codigos.push(await enviar(cuerpo({ messages: [mensaje('wamid.veneno')] })));
  assert.deepEqual(codigos, [503, 503, 503, 503, 503, 503, 503, 503, 200, 200]);
  assert.ok(visto.logs.some((l) => l.includes('mensaje_abandonado')));
});

test('evento de estado o sin mensajes: un error no fuerza reintentos', async () => {
  falla.antes = true;
  assert.equal(await enviar(cuerpo(estado)), 200);
  assert.equal(await enviar(cuerpo({})), 200);
});

test('lote de tres con el acuse del primero fallando: los tres se procesan', async () => {
  falla.acuseDe = 'wamid.1';
  visto.procesados.length = 0;
  assert.equal(await enviar(cuerpo({ messages: ['wamid.1', 'wamid.2', 'wamid.3'].map(mensaje) })), 200);
  assert.deepEqual(visto.procesados, ['wamid.1', 'wamid.2', 'wamid.3']);
  assert.ok(visto.logs.some((l) => l.includes('acuse_roto')));
  assert.ok(!visto.logs.some((l) => l.includes('texto privado')));
});

test('después de guardar, un turno que revienta no corta el lote y queda para reintento en el PMS', async () => {
  falla.procesarDe = 'wamid.b1';
  visto.procesados.length = 0;
  visto.fallos.length = 0;
  assert.equal(await enviar(cuerpo({ messages: ['wamid.b1', 'wamid.b2'].map(mensaje) })), 200);
  assert.deepEqual(visto.procesados, ['wamid.b2']);
  assert.deepEqual(visto.fallos, [{ external_message_id: 'wamid.b1', error_code: 'turno_roto', retryable: true }]);
});
