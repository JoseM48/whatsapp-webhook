'use strict';

// CASO-0819 t2: quien escribe sin número visible recibe el botón y, al compartirlo, su pregunta entra por el camino de siempre.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolverSinNumero, recordarParejas, crearPedirNumero, cuerpoPedirNumero, telefonoCompartido, RUTA_SIN_NUMERO } = require('../lib/pilot/sin-numero');
const { extractMetaMessages } = require('../lib/pilot/meta-inbound');
const { buscarDescartes } = require('../lib/pilot/descartes');

const MIU = '677794848759133', PERSONA = 'CO.13491208655302741918', TEL = '573000000001';
const T1 = '1797392640', T2 = '1797396240';
const cuerpo = (value, { numero = MIU, field = 'messages' } = {}) => ({ entry: [{ id: 'waba', changes: [
  { field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: numero }, ...value } }] }] });
const contactos = [{ profile: { name: 'Samuel Prueba', username: 'samuprueba' }, user_id: PERSONA }];
const hola = { from_user_id: PERSONA, id: 'wamid.HOLA', timestamp: T1, type: 'text', text: { body: 'Hola, secreto de mi reserva' } };
const tarjeta = (extra = {}, phones = [{ phone: '+57 300 000 0001', wa_id: TEL, type: 'CELL' }]) => ({ from_user_id: PERSONA, id: 'wamid.TOQUE', timestamp: T2, type: 'contacts',
  contacts: [{ origin: 'contact_request', phones, ...extra }] });
function espias(respuesta) {
  const lineas = [], llamadas = [], pedidos = [];
  const log = (nivel) => (...a) => lineas.push([nivel, ...a]);
  return { lineas, llamadas, pedidos, deps: { pmsBaseUrl: 'https://pms.test/', miuId: MIU, logger: { info: log('info'), warn: log('warn'), error: log('error') },
    pedirNumero: async (persona, texto) => { pedidos.push({ persona, texto }); },
    pms: { postUrl: async (url, body) => { llamadas.push({ url, body }); if (body.pedidas || body.parejas) return { activo: true, resultados: [] }; if (respuesta instanceof Error) throw respuesta; return respuesta; } } } };
}
const error = (status) => Object.assign(new Error('x'), status ? { response: { status } } : { code: 'ECONNREFUSED' });

test('primer mensaje: se pide el número con el botón oficial, se marca, y el aviso a Teo de la tarea 1 sigue', async () => {
  const e = espias({ activo: true, resultados: [{ mensaje: 'wamid.HOLA', accion: 'pedir', texto: 'Texto aprobado' }] });
  const p = cuerpo({ contacts: contactos, messages: [hola] });
  assert.deepEqual(await resolverSinNumero(p, e.deps), { reintentar: false, pedidos: 1, entraron: 0 });
  assert.equal(e.llamadas[0].url, `https://pms.test${RUTA_SIN_NUMERO}`);
  assert.deepEqual(e.llamadas[0].body.mensajes, [{ clase: 'mensaje', persona: PERSONA, nombre: 'Samuel Prueba', telefono: null, crudo: hola }]);
  assert.deepEqual(e.pedidos, [{ persona: PERSONA, texto: 'Texto aprobado' }]);
  assert.deepEqual(e.llamadas[1].body, { pedidas: [{ persona: PERSONA, ok: true }] });
  assert.equal(extractMetaMessages(p).length, 0);
  assert.equal(buscarDescartes(p).length, 1);
  const log = JSON.stringify(e.lineas);
  for (const privado of ['secreto', 'Samuel', 'samuprueba', PERSONA, 'wamid.HOLA', 'Texto aprobado']) assert.ok(!log.includes(privado), privado);
});

test('el cuerpo a Meta es el del documento: recipient, sin to', async () => {
  const c = cuerpoPedirNumero(PERSONA, 'T');
  assert.deepEqual(c, { messaging_product: 'whatsapp', recipient_type: 'individual', recipient: PERSONA, type: 'interactive',
    interactive: { type: 'request_contact_info', body: { text: 'T' }, action: { name: 'request_contact_info' } } });
  const posts = [];
  const pedir = crearPedirNumero({ post: async (...a) => { posts.push(a); return { data: { messages: [{ id: 'wamid.P' }] } }; }, token: () => 'tk', phoneNumberId: MIU });
  assert.equal(await pedir(PERSONA, 'T'), 'wamid.P');
  assert.equal(posts[0][0], `https://graph.facebook.com/v27.0/${MIU}/messages`);
  await assert.rejects(crearPedirNumero({ post: async () => ({ data: {} }), token: () => 'tk', phoneNumberId: MIU })(PERSONA, 'T'));
});

test('toca el botón: sus mensajes guardados entran en orden, con su número y la hora del toque; nada se descarta', async () => {
  const otro = { ...hola, id: 'wamid.DOS', text: { body: '¿A qué hora puedo entrar?' } };
  const e = espias({ activo: true, resultados: [{ mensaje: 'wamid.TOQUE', accion: 'compartido', telefono: TEL,
    liberados: [{ nombre: 'Samuel Prueba', crudo: hola }, { nombre: null, crudo: otro }] }] });
  const p = cuerpo({ contacts: contactos, messages: [tarjeta()] });
  assert.equal((await resolverSinNumero(p, e.deps)).entraron, 1);
  assert.equal(e.llamadas[0].body.mensajes[0].clase, 'contacto');
  assert.equal(e.llamadas[0].body.mensajes[0].telefono, TEL);
  const leidos = extractMetaMessages(p);
  assert.deepEqual(leidos.map((m) => [m.from, m.text, m.messageId, m.name]), [[TEL, hola.text.body, 'wamid.HOLA', 'Samuel Prueba'], [TEL, otro.text.body, 'wamid.DOS', 'Samuel Prueba']]);
  assert.ok(leidos.every((m) => m.timestamp === new Date(Number(T2) * 1000).toISOString()));
  assert.equal(buscarDescartes(p).length, 0);
  assert.equal(e.pedidos.length, 0);
});

test('persona ya conocida: el mensaje sigue el camino normal sin pedir nada', async () => {
  const e = espias({ activo: true, resultados: [{ mensaje: 'wamid.HOLA', accion: 'conocido', telefono: TEL, liberados: [{ crudo: hola }] }] });
  const p = cuerpo({ contacts: contactos, messages: [hola] });
  await resolverSinNumero(p, e.deps);
  assert.deepEqual(extractMetaMessages(p).map((m) => [m.from, m.messageId]), [[TEL, 'wamid.HOLA']]);
  assert.equal(e.pedidos.length, 0);
});

test('una tarjeta mandada a mano, o sin un único número, no se usa como suya; el número interno tampoco', async () => {
  assert.equal(telefonoCompartido(tarjeta({ origin: 'other' })), null);
  assert.equal(telefonoCompartido(tarjeta({}, [{ wa_id: TEL }, { wa_id: '573000000002' }])), null);
  assert.equal(telefonoCompartido(tarjeta({}, [{ phone: '+57 300 000 0001' }])), null);
  const aMano = espias({ activo: true, resultados: [{ mensaje: 'wamid.TOQUE', accion: 'esperar' }] });
  await resolverSinNumero(cuerpo({ contacts: contactos, messages: [tarjeta({ origin: 'other' })] }), aMano.deps);
  assert.equal(aMano.llamadas[0].body.mensajes[0].clase, 'mensaje');
  assert.equal(aMano.llamadas[0].body.mensajes[0].telefono, null);
  const interno = espias({ activo: true, resultados: [] });
  const p = cuerpo({ contacts: contactos, messages: [tarjeta()] });
  await resolverSinNumero(p, { ...interno.deps, isInternal: (t) => t === TEL });
  assert.equal(interno.llamadas.length, 0);
  assert.equal(buscarDescartes(p).length, 1);
});

test('PMS caído: 503 para que Meta repita solo si no venía nada más; con un 4xx o apagado queda como la tarea 1', async () => {
  const solo = () => cuerpo({ contacts: contactos, messages: [hola] });
  assert.equal((await resolverSinNumero(solo(), espias(error()).deps)).reintentar, true);
  assert.equal((await resolverSinNumero(solo(), espias(error(500)).deps)).reintentar, true);
  assert.equal((await resolverSinNumero(solo(), espias(error(422)).deps)).reintentar, false);
  const mezcla = cuerpo({ contacts: contactos, messages: [hola, { from: TEL, id: 'wamid.OK', timestamp: T1, type: 'text', text: { body: 'Hola' } }] });
  assert.equal((await resolverSinNumero(mezcla, espias(error()).deps)).reintentar, false);
  assert.equal(extractMetaMessages(mezcla).length, 1);
  const apagado = espias({ activo: false, resultados: [] });
  const p = solo(); const antes = JSON.stringify(p);
  await resolverSinNumero(p, apagado.deps);
  assert.equal(JSON.stringify(p), antes); assert.equal(apagado.pedidos.length, 0);
});

test('si Meta no acepta la petición queda marcado para volver a pedir y un error en el log, sin datos', async () => {
  const e = espias({ activo: true, resultados: [{ mensaje: 'wamid.HOLA', accion: 'pedir', texto: 'T' }] });
  e.deps.pedirNumero = async () => { throw Object.assign(new Error('x'), { response: { status: 400, data: { error: { code: 131062 } } } }); };
  assert.equal((await resolverSinNumero(cuerpo({ contacts: contactos, messages: [hola] }), e.deps)).reintentar, false);
  assert.deepEqual(e.llamadas[1].body, { pedidas: [{ persona: PERSONA, ok: false }] });
  assert.deepEqual(e.lineas[0], ['error', '[sin-numero] peticion_fallo', { http_status: 400, code: 131062 }]);
});

test('otros números, el sistema y los cuerpos normales o raros no llaman a nadie ni cambian', async () => {
  const casos = [cuerpo({ contacts: contactos, messages: [hola] }, { numero: '111111' }), cuerpo({ messages: [{ from_user_id: PERSONA, id: 's', type: 'system' }] }),
    cuerpo({ messages: [{ from: TEL, id: 'wamid.OK', timestamp: T1, type: 'text', text: { body: 'Hola' } }] }), cuerpo({ statuses: [{ id: 'x' }] }),
    null, {}, { entry: {} }, { entry: [null] }, { entry: [{ changes: [null, { value: { messages: [null] } }] }] }];
  for (const p of casos) {
    const e = espias({ activo: true, resultados: [] }); const antes = JSON.stringify(p);
    assert.deepEqual(await resolverSinNumero(p, e.deps), { reintentar: false, pedidos: 0, entraron: 0 });
    assert.equal(e.llamadas.length + e.lineas.length, 0); assert.equal(JSON.stringify(p), antes);
  }
});

test('la pareja de un mensaje normal se guarda una vez; si falla se reintenta con el siguiente', async () => {
  const p = cuerpo({ messages: [{ from: TEL, from_user_id: PERSONA, id: 'wamid.OK', timestamp: T1, type: 'text', text: { body: 'Hola' } }] });
  const memoria = new Set(); const e = espias({ activo: true });
  assert.equal(await recordarParejas(p, { ...e.deps, memoria }), 1);
  assert.equal(await recordarParejas(p, { ...e.deps, memoria }), 0);
  assert.deepEqual(e.llamadas.map((l) => l.body), [{ parejas: [{ persona: PERSONA, telefono: TEL }] }]);
  const m2 = new Set();
  const falla = { ...e.deps, memoria: m2, pms: { postUrl: async () => { throw error(); } } };
  assert.equal(await recordarParejas(p, falla), 0); assert.equal(m2.size, 0);
});

test('index.js resuelve antes de contar descartes y antes de repartir, y responde 503 solo si hay que reintentar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const en = (t) => { const i = src.indexOf(t); assert.ok(i > 0, t); return i; };
  assert.ok(en('const cuerpoEntrante = reenvio.body') < en('await resolverSinNumero(cuerpoEntrante'));
  assert.ok(en('await resolverSinNumero(cuerpoEntrante') < en('void reportarDescartes(cuerpoEntrante'));
  assert.ok(en('void reportarDescartes(cuerpoEntrante') < en('if (sinNumero.reintentar) return res.sendStatus(503)'));
  assert.ok(en('if (sinNumero.reintentar) return res.sendStatus(503)') < en('let ruteo = rutear('));
});
