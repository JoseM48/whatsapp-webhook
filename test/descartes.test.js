'use strict';

// CASO-0819: ningún mensaje de una persona se descarta callado, en ningún número.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buscarDescartes, reportarDescartes, RUTA_DESCARTES } = require('../lib/pilot/descartes');
const { extractMetaMessages, extractMetaStatuses } = require('../lib/pilot/meta-inbound');

const USER_ID = 'CO.13491208655302741918';
const cuerpo = (value, { numero = '677794848759133', field = 'messages' } = {}) => ({ entry: [{ id: 'waba', changes: [
  { field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: numero }, ...value } }] }] });
// Forma de la documentación de Meta cuando el número no se puede incluir: sin `from` y sin `wa_id`.
const sinNumero = (extra = {}) => ({ contacts: [{ profile: { name: 'Samuel Prueba', username: 'samuprueba' }, user_id: USER_ID }],
  messages: [{ from_user_id: USER_ID, id: 'wamid.SAMUEL', timestamp: '1797392640', type: 'text', text: { body: 'Hola secreto' }, ...extra }] });
const conNumero = { messages: [{ from: '573000000001', id: 'wamid.OK', timestamp: '1797392640', type: 'text', text: { body: 'Hola' } }] };
function espias({ falla = 0 } = {}) {
  const lineas = []; const llamadas = []; let n = 0;
  const log = (nivel) => (...a) => lineas.push([nivel, ...a]);
  return { lineas, llamadas, deps: { pmsBaseUrl: 'https://pms.test/', esperaMs: 0,
    logger: { info: log('info'), warn: log('warn'), error: log('error') },
    pms: { postUrl: async (url, body) => { llamadas.push({ url, body }); n += 1; if (n <= falla) throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return {}; } } } };
}

test('un mensaje sin número visible deja log y aviso, sin contenido, nombre ni identificador', async () => {
  const e = espias();
  const r = await reportarDescartes(cuerpo(sinNumero()), e.deps);
  assert.deepEqual(r, { descartados: 1, avisados: 1 });
  assert.equal(e.llamadas[0].url, `https://pms.test${RUTA_DESCARTES}`);
  const [item] = e.llamadas[0].body.items;
  assert.equal(item.motivo, 'sin_numero_con_identificador');
  assert.equal(item.tipo, 'text');
  assert.match(item.mensaje, /^[0-9a-f]{16}$/);
  assert.match(item.persona, /^[0-9a-f]{16}$/);
  assert.deepEqual(e.lineas[0], ['warn', '[webhook] descartado',
    { phone_number_id: '677794848759133', clase: 'mensaje', motivo: 'sin_numero_con_identificador', tipo: 'text', count: 1 }]);
  const todo = JSON.stringify([e.lineas, e.llamadas]);
  for (const privado of ['secreto', 'Samuel', 'samuprueba', USER_ID, '13491208655302741918', 'wamid.SAMUEL']) assert.ok(!todo.includes(privado), privado);
});

test('lo que se lee no se avisa y lo que se avisa no se lee: misma regla, mezclado en un cuerpo', () => {
  const p = cuerpo({ messages: [...conNumero.messages, ...sinNumero().messages, { id: 'wamid.X', type: 'text', timestamp: '1' }] });
  const leidos = extractMetaMessages(p); const saltados = buscarDescartes(p);
  assert.deepEqual(leidos.map((m) => m.messageId), ['wamid.OK']);
  assert.deepEqual(saltados.map((d) => d.motivo), ['sin_numero_con_identificador', 'sin_remitente']);
  assert.equal(leidos.length + saltados.length, 3);
});

test('vale para cualquier número y tipo de mensaje; un cuerpo normal no avisa nada', async () => {
  for (const numero of ['111111', '222222', '333333', '444444']) {
    const e = espias();
    await reportarDescartes(cuerpo(sinNumero({ type: 'audio', text: undefined, audio: { id: 'a' } }), { numero }), e.deps);
    assert.equal(e.llamadas[0].body.items[0].phone_number_id, numero);
    assert.equal(e.llamadas[0].body.items[0].tipo, 'audio');
  }
  const e = espias();
  assert.deepEqual(await reportarDescartes(cuerpo(conNumero), e.deps), { descartados: 0, avisados: 0 });
  assert.equal(e.lineas.length + e.llamadas.length, 0);
});

test('el 4425 de José y los avisos de sistema quedan contados en el log, sin aviso', async () => {
  const jose = espias();
  await reportarDescartes(cuerpo(sinNumero(), { numero: '3117139491678774' }), { ...jose.deps, joseId: '3117139491678774' });
  assert.equal(jose.llamadas.length, 0); assert.equal(jose.lineas.length, 1);
  const sistema = espias();
  await reportarDescartes(cuerpo({ messages: [{ id: 's', type: 'system', timestamp: '1', system: { type: 'user_changed_user_id' } }] }), sistema.deps);
  assert.equal(sistema.llamadas.length, 0); assert.equal(sistema.lineas[0][2].motivo, 'aviso_de_sistema');
  const eco = espias();
  await reportarDescartes(cuerpo({ message_echoes: [{ from: '57', to_user_id: USER_ID, type: 'text' }] }, { field: 'smb_message_echoes' }), eco.deps);
  assert.equal(eco.lineas[0][2].clase, 'eco'); assert.equal(eco.llamadas.length, 0);
});

test('un acuse de entrega sin número queda en el log, y los acuses normales se leen igual que antes', async () => {
  const p = cuerpo({ statuses: [
    { id: 'w1', status: 'delivered', timestamp: '1797392640', recipient_user_id: USER_ID },
    { id: 'w2', status: 'delivered', timestamp: '1797392640', recipient_id: '573000000001' },
    { id: 'w3', status: 'played', timestamp: '1797392640', recipient_id: '573000000001' },
    { status: 'read', timestamp: '1797392640', recipient_id: '573000000001' },
    { id: 'w5', status: 'read', timestamp: 'x', recipient_id: '573000000001' }] });
  assert.deepEqual(extractMetaStatuses(p).map((s) => s.providerReference), ['w2']);
  assert.deepEqual(buscarDescartes(p).map((d) => d.motivo), ['sin_numero_con_identificador', 'estado_no_usado', 'sin_id', 'sin_hora']);
  const e = espias(); await reportarDescartes(p, e.deps);
  assert.equal(e.llamadas.length, 0); assert.equal(e.lineas.length, 4);
});

test('si el aviso falla se insiste una vez; si vuelve a fallar queda un error y nunca lanza', async () => {
  const una = espias({ falla: 1 });
  assert.equal((await reportarDescartes(cuerpo(sinNumero()), una.deps)).avisados, 1);
  assert.equal(una.llamadas.length, 2);
  const dos = espias({ falla: 2 });
  assert.equal((await reportarDescartes(cuerpo(sinNumero()), dos.deps)).avisados, 0);
  assert.deepEqual(dos.lineas.at(-1), ['error', '[webhook] descarte_sin_avisar', { count: 1, http_status: null, code: 'ECONNRESET' }]);
});

test('cuerpos raros no rompen la entrada', async () => {
  for (const p of [null, {}, { entry: {} }, { entry: [null] }, { entry: [{ changes: [null, { value: { messages: {} } }] }] }, { entry: [{ changes: [{ value: { messages: [null] } }] }] }]) {
    const e = espias(); await reportarDescartes(p, e.deps);
    assert.ok(!e.lineas.some((l) => l[0] === 'error'), JSON.stringify(p));
  }
});

test('index.js cuenta los descartes después de la firma y del reenvío, y antes de repartir por número', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const en = (t) => { const i = src.indexOf(t); assert.ok(i > 0, t); return i; };
  const aviso = en('void reportarDescartes(cuerpoEntrante');
  assert.ok(en('meta_signature_rejected') < aviso && en('const cuerpoEntrante = reenvio.body') < aviso);
  assert.ok(aviso < en('let ruteo = rutear('));
});
