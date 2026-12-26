'use strict';

// CASO-0819 t6: el PMS pide contestarle a mano a quien escribió sin mostrar su número. Un solo intento, con el cuerpo que documenta Meta.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crearManejadorResponder, firmar, RUTA_RESPONDER } = require('../lib/pilot/sin-numero-responder');

const T = Date.parse('2026-12-26T16:00:00.000Z'), PERSONA = 'CO.13491208655302741918', TEXTO = 'Hola, soy Teo, de Miu La Frontera. ¿Me compartes tu número para ayudarte?';
function armar({ responde = async () => ({ data: { messages: [{ id: 'wamid.X' }] } }), secret = 's3', token = 'tk' } = {}) {
  const envios = [], lineas = [];
  const log = (...a) => lineas.push(a);
  const manejar = crearManejadorResponder({ post: async (...a) => { envios.push(a); return responde(); }, token: () => token, phoneNumberId: '677', secret: () => secret, now: () => T,
    logger: { info: log, error: log } });
  const pedir = (body = { persona: PERSONA, texto: TEXTO }, { ts = new Date(T).toISOString(), firma = null } = {}) => {
    const raw = JSON.stringify(body);
    return manejar({ headers: { 'x-pms-timestamp': ts, 'x-pms-signature': firma || firmar('s3', ts, raw) }, rawBody: Buffer.from(raw), body });
  };
  return { envios, lineas, pedir, manejar };
}
const error = (status, code) => async () => { throw Object.assign(new Error('x'), status ? { response: { status, data: code ? { error: { code } } : 'x' } } : { code: 'ECONNABORTED' }); };

test('manda a Meta el cuerpo documentado: recipient con el identificador, sin to, type text, v27.0', async () => {
  const e = armar();
  assert.deepEqual(await e.pedir(), { status: 200, body: { message_id: 'wamid.X' } });
  const [url, cuerpo, opciones] = e.envios[0];
  assert.equal(url, 'https://graph.facebook.com/v27.0/677/messages');
  assert.deepEqual(cuerpo, { messaging_product: 'whatsapp', recipient_type: 'individual', recipient: PERSONA, type: 'text', text: { preview_url: false, body: TEXTO } });
  assert.equal(opciones.timeout, 15000);
  assert.ok(![PERSONA, 'Miu La Frontera', 'wamid.X'].some((x) => JSON.stringify(e.lineas).includes(x)));
});

test('sin firma buena, con hora vieja o repetida no toca Meta', async () => {
  const e = armar();
  assert.equal((await e.manejar({ headers: {}, rawBody: Buffer.from('{}'), body: {} })).status, 401);
  assert.equal((await e.pedir(undefined, { firma: 'ab'.repeat(32) })).status, 401);
  assert.equal((await e.pedir(undefined, { ts: new Date(T - 5 * 60e3 - 1).toISOString() })).status, 401);
  assert.equal(e.envios.length, 0);
  assert.equal((await e.pedir()).status, 200);
  assert.equal((await e.pedir()).status, 409);
  assert.equal(e.envios.length, 1);
  assert.equal((await armar({ secret: '' }).pedir()).status, 503);
  assert.equal((await armar({ token: '' }).pedir()).status, 503);
});

test('un teléfono en vez del identificador, o un texto vacío o largo, no sale', async () => {
  const e = armar();
  for (const b of [{ persona: '573000000001', texto: 'hola' }, { persona: PERSONA }, { persona: PERSONA, texto: ' ' }, { persona: PERSONA, texto: 'a'.repeat(1001) }]) assert.equal((await e.pedir(b)).status, 400);
  assert.equal(e.envios.length, 0);
});

test('422 solo si Meta dijo que no; tiempo agotado, 5xx o respuesta sin id es incierto, sin reintentar', async () => {
  assert.deepEqual(await armar({ responde: error(400, 131062) }).pedir(), { status: 422, body: { error: 'meta_dijo_no', codigo: 131062 } });
  for (const responde of [error(), error(500, 131000), error(400), async () => ({ data: {} })]) {
    const e = armar({ responde });
    assert.deepEqual(await e.pedir(), { status: 502, body: { error: 'incierto' } });
    assert.equal(e.envios.length, 1);
  }
});

test('la firma es la que calcula el PMS (vector fijo; igual en tests/caso-0819-t6-contestar-sin-numero.test.js)', () => {
  assert.equal(firmar('s3', '2026-12-26T16:00:00.000Z', JSON.stringify({ persona: PERSONA, texto: TEXTO })), '4a1f7dec913c0f59853e27c73fe879919408f40271f71dd4543630e36ba1d697');
});

test('index.js publica la ruta después del lector de JSON que guarda el cuerpo crudo', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.equal(RUTA_RESPONDER, '/internal/sin-numero/responder');
  assert.ok(s.indexOf('app.post(RUTA_RESPONDER') > s.indexOf("limit: '1mb'"));
});
