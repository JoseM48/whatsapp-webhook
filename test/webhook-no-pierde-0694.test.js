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

const falla = { antes: false, acuseDe: null, procesarDe: null, capturaDe: null };
const visto = { capturados: [], procesados: [], fallos: [], avisos: [], estados: 0, logs: [] };
// Como el PMS: un mensaje ya reclamado no se vuelve a reclamar cuando Meta lo repite enseguida.
const reclamados = new Set();
const rechazar = async () => { throw Object.assign(new Error('red_bloqueada'), { code: 'red_bloqueada' }); };
const axiosFalso = Object.assign(rechazar, { get: rechazar, post: rechazar, put: rechazar, request: rechazar,
  create: () => axiosFalso, defaults: {}, interceptors: { request: { use() {} }, response: { use() {} } } });

const respondedor = {
  async captureAndAcknowledge({ messageId }) {
    if (messageId && messageId === falla.capturaDe) throw Object.assign(new Error('pms_caido'), { code: 'pms_caido' });
    visto.capturados.push(messageId);
    const processing_claimed = !reclamados.has(messageId);
    reclamados.add(messageId);
    return { capture_result: {}, begin: { result: {} }, processing_claimed, context: {},
      acknowledgement_outboxes: [{ id: messageId }], timings: {} };
  },
  async deliverAcknowledgement(outboxes) {
    if (outboxes[0].id === falla.acuseDe) {
      throw Object.assign(new Error('texto privado 573001112233'), { code: 'acuse_roto' });
    }
    return [];
  },
  async processCaptured({ messageId, processingClaimed }) {
    if (!processingClaimed) return { ok: true, skipped: 'not_claimed', timings: {} };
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
    Falso.prototype.postUrl = async (url, body) => {
      if (!url.endsWith('/mensajes-descartados')) return rechazar();
      visto.avisos.push(body);
      return {};
    };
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
test.beforeEach(() => { Object.assign(falla, { antes: false, acuseDe: null, procesarDe: null, capturaDe: null }); });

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

test('lote donde falla la captura del segundo: 503, el primero se atiende ya y el reintento no lo responde dos veces', async () => {
  falla.capturaDe = 'wamid.c2';
  visto.procesados.length = 0;
  const lote = cuerpo({ messages: ['wamid.c1', 'wamid.c2'].map(mensaje) });
  assert.equal(await enviar(lote), 503);
  assert.deepEqual(visto.procesados, ['wamid.c1']);
  falla.capturaDe = null;
  assert.equal(await enviar(lote), 200);
  assert.deepEqual(visto.procesados, ['wamid.c1', 'wamid.c2']);
});

test('un mensaje sin id en el lote: 503 y los demás se atienden', async () => {
  visto.procesados.length = 0;
  const lote = cuerpo({ messages: [mensaje('wamid.d1'), { ...mensaje('x'), id: undefined }, mensaje('wamid.d3')] });
  assert.equal(await enviar(lote), 503);
  assert.deepEqual(visto.procesados, ['wamid.d1', 'wamid.d3']);
});

test('al abandonar un mensaje se avisa a Teo por el PMS, sin texto, nombre ni teléfono', async () => {
  falla.antes = true;
  visto.avisos.length = 0;
  for (let i = 0; i < 9; i += 1) await enviar(cuerpo({ messages: [mensaje('wamid.aviso')] }));
  assert.equal(visto.avisos.length, 1);
  const [item] = visto.avisos[0].items;
  assert.equal(item.motivo, 'abandonado_tras_reintentos');
  assert.equal(item.tipo, 'text');
  assert.match(item.mensaje, /^[0-9a-f]{16}$/);
  assert.equal(item.persona, null);
  assert.ok(!JSON.stringify(visto.avisos).match(/573000000001|hola|wamid/));
});

test('si el PMS no responde al aviso, queda el log y no se lanza', async () => {
  const { avisarAbandonados } = require('../lib/pilot/descartes');
  const lineas = [];
  let intentos = 0;
  const motivos = [];
  await avisarAbandonados(cuerpo({ messages: [mensaje('wamid.e')] }), { esperaMs: 0, pmsBaseUrl: 'http://pms.invalid',
    pms: { postUrl: async (_url, b) => { intentos += 1; motivos.push(b.items[0].motivo); throw Object.assign(new Error('x'), { response: { status: 422 } }); } },
    logger: { info() {}, warn() {}, error: (...a) => lineas.push(JSON.stringify(a)) } });
  assert.equal(intentos, 2);
  // Un PMS viejo (422) no hace que se mande otro motivo.
  assert.deepEqual(motivos, ['abandonado_tras_reintentos', 'abandonado_tras_reintentos']);
  assert.ok(lineas.some((l) => l.includes('abandono_sin_avisar')));
});
