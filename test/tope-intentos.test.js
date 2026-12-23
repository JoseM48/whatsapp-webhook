'use strict';

// CASO-0857: tope de intentos por message.id (prevención del ciclo 503 -> Meta reenvía -> la base cae).
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { crearTopeIntentos, configDesdeEnv, mensajesDelCuerpo, quitarMensajes, huella } = require('../lib/pilot/tope-intentos');

const silencio = { info() {}, warn() {}, error() {} };
const cuerpo = (...ids) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
  metadata: { phone_number_id: '111' },
  messages: ids.map((id) => ({ id, from: '573001112233', type: 'video', timestamp: '1766500000' })) } }] }] });

async function servidor(tope, handler) {
  const app = express();
  app.use(express.json());
  app.post('/webhook', tope.middleware(), handler);
  const srv = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const url = `http://127.0.0.1:${srv.address().port}/webhook`;
  const post = async (body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  return { post, cerrar: () => new Promise((ok) => srv.close(ok)) };
}

test('config: por defecto 5 intentos y 7 días; 0 apaga; basura vuelve al defecto', () => {
  assert.deepEqual(configDesdeEnv({}), { maxIntentos: 5, ventanaMs: 168 * 3600 * 1000 });
  assert.equal(configDesdeEnv({ WEBHOOK_TOPE_INTENTOS: '3' }).maxIntentos, 3);
  assert.equal(configDesdeEnv({ WEBHOOK_TOPE_INTENTOS: '0' }).maxIntentos, 0);
  assert.equal(configDesdeEnv({ WEBHOOK_TOPE_INTENTOS: 'x' }).maxIntentos, 5);
  assert.equal(configDesdeEnv({ WEBHOOK_TOPE_INTENTOS_VENTANA_H: '24' }).ventanaMs, 24 * 3600 * 1000);
});

test('el mismo message.id con 503 tres veces: el tercero sale 200, queda en cuarentena y avisa una vez sin datos personales', async () => {
  const avisos = [];
  const tope = crearTopeIntentos({ maxIntentos: 3, logger: silencio, avisar: async (items) => { avisos.push(...items); } });
  let llamadas = 0;
  const s = await servidor(tope, (req, res) => { llamadas += 1; res.locals.motivoFalla = 'pms_caido'; res.sendStatus(503); });
  try {
    assert.equal(await s.post(cuerpo('wamid.A')), 503);
    assert.equal(await s.post(cuerpo('wamid.A')), 503);
    assert.equal(await s.post(cuerpo('wamid.A')), 200);
    await tope.vaciarPendientes();
    assert.equal(avisos.length, 1);
    const [a] = avisos;
    assert.equal(a.motivo, 'cuarentena_reintentos');
    assert.equal(a.causa, 'pms_caido');
    assert.equal(a.intentos, 3);
    assert.equal(a.mensaje, huella('wamid.A'));
    assert.equal(a.tipo, 'video');
    assert.ok(!JSON.stringify(a).includes('573001112233') && !JSON.stringify(a).includes('wamid.A'));
    // Meta lo repite igual: la puerta lo quita y el handler ni se entera.
    assert.equal(await s.post(cuerpo('wamid.A')), 200);
    assert.equal(llamadas, 3);
    assert.equal(avisos.length, 1);
  } finally { await s.cerrar(); }
});

test('contrario: un 200 en medio limpia el conteo (no se aísla un mensaje que se atendió)', async () => {
  const tope = crearTopeIntentos({ maxIntentos: 2, logger: silencio, avisar: async () => {} });
  let respuesta = 503;
  const s = await servidor(tope, (req, res) => res.sendStatus(respuesta));
  try {
    assert.equal(await s.post(cuerpo('wamid.B')), 503);
    respuesta = 200; assert.equal(await s.post(cuerpo('wamid.B')), 200);
    respuesta = 503; assert.equal(await s.post(cuerpo('wamid.B')), 503);
    assert.equal(tope.listarCuarentena().length, 0);
  } finally { await s.cerrar(); }
});

test('contrario: un 4xx tampoco cuenta; mensajes distintos llevan conteos distintos', async () => {
  const tope = crearTopeIntentos({ maxIntentos: 2, logger: silencio, avisar: async () => {} });
  const s = await servidor(tope, (req, res) => res.sendStatus(req.body.entry[0].changes[0].value.messages[0].id === 'wamid.C' ? 403 : 503));
  try {
    for (let i = 0; i < 4; i += 1) assert.equal(await s.post(cuerpo('wamid.C')), 403);
    assert.equal(await s.post(cuerpo('wamid.D')), 503);
    assert.equal(await s.post(cuerpo('wamid.E')), 503);
    assert.equal(tope.listarCuarentena().length, 0);
  } finally { await s.cerrar(); }
});

test('un throw que termina en 500 cuenta igual que un 503', async () => {
  const tope = crearTopeIntentos({ maxIntentos: 2, logger: silencio, avisar: async () => {} });
  const s = await servidor(tope, (req, res) => res.status(500).json({ ok: false }));
  try {
    assert.equal(await s.post(cuerpo('wamid.F')), 500);
    assert.equal(await s.post(cuerpo('wamid.F')), 200);
    assert.equal(tope.listarCuarentena()[0].causa, 'http_500');
  } finally { await s.cerrar(); }
});

test('cuerpo mixto: sigue 503 mientras quede uno sano; en la siguiente entrega el venenoso sale en la puerta', async () => {
  const tope = crearTopeIntentos({ maxIntentos: 2, logger: silencio, avisar: async () => {} });
  const vistos = [];
  let falla = true;
  const s = await servidor(tope, (req, res) => { vistos.push(mensajesDelCuerpo(req.body).map((m) => m.id)); res.sendStatus(falla ? 503 : 200); });
  try {
    assert.equal(await s.post(cuerpo('wamid.V')), 503);
    assert.equal(await s.post(cuerpo('wamid.V')), 200); // V en cuarentena
    falla = true;
    assert.equal(await s.post(cuerpo('wamid.V', 'wamid.S')), 503); // S sano, V sale en la puerta
    assert.deepEqual(vistos.at(-1), ['wamid.S']);
    falla = false;
    assert.equal(await s.post(cuerpo('wamid.V', 'wamid.S')), 200);
    assert.deepEqual(vistos.at(-1), ['wamid.S']);
  } finally { await s.cerrar(); }
});

test('si el aviso al PMS falla (la base está caída) queda pendiente y sale en el siguiente pedido', async () => {
  let caido = true; const avisos = [];
  const tope = crearTopeIntentos({ maxIntentos: 1, logger: silencio,
    avisar: async (items) => { if (caido) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); avisos.push(...items); } });
  tope.registrarFalla(mensajesDelCuerpo(cuerpo('wamid.G')), 'http_503');
  await tope.vaciarPendientes();
  assert.equal(tope.pendientes().length, 1);
  caido = false;
  await tope.vaciarPendientes();
  assert.equal(avisos.length, 1);
  assert.equal(tope.pendientes().length, 0);
});

test('apagado (N=0): no toca el cuerpo ni la respuesta', async () => {
  const tope = crearTopeIntentos({ maxIntentos: 0, logger: silencio });
  const s = await servidor(tope, (req, res) => res.sendStatus(503));
  try {
    for (let i = 0; i < 4; i += 1) assert.equal(await s.post(cuerpo('wamid.H')), 503);
  } finally { await s.cerrar(); }
});

test('vencimiento: pasada la ventana, el conteo y la cuarentena se olvidan', () => {
  let t = 0;
  const tope = crearTopeIntentos({ maxIntentos: 2, ventanaMs: 1000, logger: silencio, ahora: () => t });
  const ms = mensajesDelCuerpo(cuerpo('wamid.I'));
  tope.registrarFalla(ms, 'http_503');
  t = 2000; assert.equal(tope.registrarFalla(ms, 'http_503').aislar, false);
  assert.equal(tope.registrarFalla(ms, 'http_503').aislar, true);
  t = 5000; tope.registrarFalla(mensajesDelCuerpo(cuerpo('wamid.J')), 'http_503');
  assert.equal(tope.enCuarentena('wamid.I'), false);
});

test('quitarMensajes no toca acuses ni el cuerpo original', () => {
  const b = cuerpo('wamid.K'); b.entry[0].changes[0].value.statuses = [{ id: 'x', status: 'read' }];
  const { body, quitados } = quitarMensajes(b, () => true);
  assert.equal(quitados, 1);
  assert.equal(body.entry[0].changes[0].value.messages, undefined);
  assert.equal(body.entry[0].changes[0].value.statuses.length, 1);
  assert.equal(b.entry[0].changes[0].value.messages.length, 1);
});
