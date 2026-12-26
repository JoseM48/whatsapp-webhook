'use strict';

// CASO-0819 t2: quien escribe sin número visible recibe el botón y, al compartirlo, su pregunta entra por el camino de siempre.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolverSinNumero, recordarParejas, crearPedirNumero, cuerpoPedirNumero, telefonoCompartido, RUTA_SIN_NUMERO, ESPERA_GUARDADOS_MS, FRENO_GUARDADOS_MS } = require('../lib/pilot/sin-numero');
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
  return { lineas, llamadas, pedidos, deps: { freno: { hasta: 0 }, pmsBaseUrl: 'https://pms.test/', miuId: MIU, logger: { info: log('info'), warn: log('warn'), error: log('error') },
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

// ---- 25-dic: después de la petición, Meta manda el toque y lo que la persona escriba YA CON `from` ----
const conDe = (m, extra = {}) => ({ ...m, from: TEL, ...extra });
const contactosConNumero = [{ profile: { name: 'Samuel Prueba', username: 'samuprueba' }, user_id: PERSONA, wa_id: TEL }];
const pregunta = { ...hola, id: 'wamid.DOS', text: { body: '¿A qué hora puedo entrar?' } };
const escribe = (id = 'wamid.NUEVO', extra = {}) => ({ from: TEL, from_user_id: PERSONA, id, timestamp: T2, type: 'text', text: { body: '¿Hola?' }, ...extra });
function pmsPorClase(porClase) {
  const e = espias(null);
  e.deps.memoria = new Set();
  e.deps.pms = { postUrl: async (url, body) => { e.llamadas.push({ url, body }); if (!body.mensajes) return { activo: true, resultados: [] };
    const x = porClase[body.mensajes[0].clase]; if (x instanceof Error) throw x; return { activo: true, resultados: body.mensajes.map((m) => ({ mensaje: m.crudo.id, ...x })) }; } };
  return e;
}

test('toca el botón y Meta YA manda `from`: entra lo que preguntó, en orden; el toque no llega como «no soportado»', async () => {
  const e = pmsPorClase({ contacto: { accion: 'compartido', telefono: TEL, liberados: [{ nombre: 'Samuel Prueba', crudo: hola }, { nombre: null, crudo: pregunta }] } });
  const p = cuerpo({ contacts: contactosConNumero, messages: [conDe(tarjeta())] });
  assert.deepEqual(await resolverSinNumero(p, e.deps), { reintentar: false, pedidos: 0, entraron: 1 });
  assert.deepEqual(e.llamadas.map((l) => l.body.mensajes.map((m) => [m.clase, m.telefono])), [[['contacto', TEL]]]);
  assert.deepEqual(extractMetaMessages(p).map((m) => [m.from, m.text, m.messageId, m.name]),
    [[TEL, hola.text.body, 'wamid.HOLA', 'Samuel Prueba'], [TEL, pregunta.text.body, 'wamid.DOS', 'Samuel Prueba']]);
  const log = JSON.stringify(e.lineas);
  for (const privado of ['secreto', 'Samuel', PERSONA, TEL, 'wamid']) assert.ok(!log.includes(privado), privado);
});

test('toque repetido por Meta con todo adentro: no entra nada; si no había nada guardado, el toque sí entra', async () => {
  for (const [nada, quedan] of [[false, 0], [true, 1]]) {
    const e = pmsPorClase({ contacto: { accion: 'compartido', telefono: TEL, liberados: [], nada_guardado: nada } });
    const p = cuerpo({ contacts: contactosConNumero, messages: [conDe(tarjeta())] });
    await resolverSinNumero(p, e.deps);
    assert.equal(extractMetaMessages(p).length, quedan);
  }
});

test('escribe con su número en vez de tocar el botón: lo guardado entra antes y una sola vez; se pregunta hasta que no quede nada', async () => {
  const e = pmsPorClase({ con_numero: { accion: 'con_numero', telefono: TEL, liberados: [{ nombre: 'Samuel', crudo: hola }] } });
  const p = cuerpo({ contacts: contactosConNumero, messages: [escribe(), escribe('wamid.OTRO')] });
  assert.equal((await resolverSinNumero(p, e.deps)).entraron, 1);
  assert.deepEqual(e.llamadas.map((l) => l.body), [{ mensajes: [{ clase: 'con_numero', persona: PERSONA, telefono: TEL, crudo: { id: 'wamid.NUEVO', timestamp: T2 } }] }]);
  assert.deepEqual(extractMetaMessages(p).map((m) => [m.messageId, m.name]), [['wamid.HOLA', 'Samuel Prueba'], ['wamid.NUEVO', 'Samuel Prueba'], ['wamid.OTRO', 'Samuel Prueba']]);
  // Meta repite el cuerpo (la captura falló): se vuelve a preguntar.
  await resolverSinNumero(cuerpo({ messages: [escribe()] }), e.deps);
  assert.equal(e.llamadas.length, 2);
  const limpio = pmsPorClase({ con_numero: { accion: 'con_numero', telefono: TEL, liberados: [] } });
  const q = cuerpo({ messages: [escribe()] }), antes = JSON.stringify(q);
  await resolverSinNumero(q, limpio.deps); await resolverSinNumero(q, limpio.deps);
  assert.equal(limpio.llamadas.length, 1); assert.equal(JSON.stringify(q), antes);
});

test('PMS anterior (422 a con_numero): el mensaje sigue normal y la pareja se guarda como antes', async () => {
  const e = pmsPorClase({ con_numero: error(422) });
  const p = cuerpo({ messages: [escribe()] }), antes = JSON.stringify(p);
  assert.deepEqual(await resolverSinNumero(p, e.deps), { reintentar: false, pedidos: 0, entraron: 0 });
  assert.equal(JSON.stringify(p), antes);
  assert.deepEqual(e.llamadas[1].body, { parejas: [{ persona: PERSONA, telefono: TEL }] });
});

test('PMS caído: el mensaje normal no se frena ni se liga la pareja (se reintenta); el toque solo pide 503', async () => {
  for (const falla of [error(), error(500), error(401)]) {
    const e = pmsPorClase({ con_numero: falla, contacto: falla });
    const p = cuerpo({ messages: [escribe()] }), antes = JSON.stringify(p);
    assert.equal((await resolverSinNumero(p, e.deps)).reintentar, false);
    assert.equal(JSON.stringify(p), antes); assert.equal(e.llamadas.length, 1); assert.equal(e.deps.memoria.size, 0);
  }
  const caido = pmsPorClase({ contacto: error(500), con_numero: { accion: 'con_numero', telefono: TEL, liberados: [{ crudo: hola }] } });
  assert.equal((await resolverSinNumero(cuerpo({ messages: [conDe(tarjeta())] }), caido.deps)).reintentar, true);
  const mezcla = cuerpo({ messages: [conDe(tarjeta()), escribe()] });
  assert.equal((await resolverSinNumero(mezcla, caido.deps)).reintentar, false);
  assert.deepEqual(extractMetaMessages(mezcla).map((m) => m.messageId), ['wamid.TOQUE', 'wamid.HOLA', 'wamid.NUEVO']);
});

test('freno (sondas D y E del auditor): apagada, caída o colgada se pregunta una sola vez para todos; un mensaje normal nunca espera más de 2 s', async (t) => {
  const vieja = Date.now; t.after(() => { Date.now = vieja; });
  assert.ok(ESPERA_GUARDADOS_MS <= 2000);
  const colgado = () => new Promise(() => {});
  for (const [nombre, contesta] of [['apagada', async () => ({ activo: false, resultados: [] })], ['caída', async () => { throw error(); }], ['500', async () => { throw error(500); }], ['colgada', colgado]]) {
    const e = pmsPorClase({}); let llamadas = 0;
    e.deps.pms = { postUrl: (...a) => { llamadas += 1; return contesta(...a); } };
    const p = cuerpo({ messages: [escribe()] }), antes = JSON.stringify(p), t0 = vieja();
    for (let i = 0; i < 3; i += 1) assert.equal((await resolverSinNumero(p, e.deps)).reintentar, false);
    await resolverSinNumero(cuerpo({ messages: [escribe('x', { from_user_id: 'CO.999' })] }), e.deps); // otra persona tampoco espera
    assert.equal(llamadas, 1, nombre); assert.equal(JSON.stringify(p), antes);
    assert.ok(vieja() - t0 < ESPERA_GUARDADOS_MS + 500, nombre);
    Date.now = () => vieja() + FRENO_GUARDADOS_MS + 1000; // pasado el freno, se vuelve a preguntar
    e.deps.pms = { postUrl: async () => { llamadas += 1; return { activo: true, resultados: [{ mensaje: 'wamid.NUEVO', accion: 'con_numero', telefono: TEL, liberados: [{ crudo: hola }] }] }; } };
    await resolverSinNumero(p, e.deps); Date.now = vieja;
    assert.equal(llamadas, 2, nombre); assert.deepEqual(extractMetaMessages(p).map((m) => m.messageId), ['wamid.HOLA', 'wamid.NUEVO']);
  }
});

test('el freno no toca lo que no trae número ni el toque: se intentan siempre, con 503 si fallan; si el PMS contesta, el freno se quita', async () => {
  for (const m of [hola, tarjeta(), conDe(tarjeta())]) {
    const e = espias(error(500)); e.deps.freno.hasta = Date.now() + 60000;
    assert.equal((await resolverSinNumero(cuerpo({ messages: [m] }), e.deps)).reintentar, true);
    assert.equal((await resolverSinNumero(cuerpo({ messages: [m] }), e.deps)).reintentar, true);
    assert.equal(e.llamadas.length, 2);
  }
  const e = espias({ activo: true, resultados: [] }); e.deps.freno.hasta = Date.now() + 60000;
  await resolverSinNumero(cuerpo({ messages: [hola] }), e.deps);
  assert.equal(e.deps.freno.hasta, 0);
});

test('con `from`: tarjeta a mano, número distinto en la tarjeta, aviso de sistema e interno no unen ni liberan', async () => {
  const lib = { telefono: TEL, liberados: [{ crudo: hola }] };
  const casos = [[conDe(tarjeta({ origin: 'other' })), false], [conDe(tarjeta({}, [{ wa_id: '573000000002' }])), false], [escribe('s', { type: 'system' }), false],
    [conDe(tarjeta()), true], [escribe(), true]];
  for (const [m, interno] of casos) {
    const e = pmsPorClase({ contacto: { accion: 'compartido', ...lib }, con_numero: { accion: 'con_numero', ...lib }, mensaje: { accion: 'conocido', ...lib } });
    const p = cuerpo({ messages: [m] }), antes = JSON.stringify(p);
    await resolverSinNumero(p, { ...e.deps, isInternal: (t) => interno && t === TEL });
    assert.equal(JSON.stringify(p), antes);
    assert.equal(e.llamadas.filter((l) => l.body.mensajes).length, 0);
    // La pareja del interno sí se recuerda (Meta la dijo): así no se le pide el número. Por una tarjeta, nunca.
    assert.equal(e.llamadas.length, interno && m.type === 'text' ? 1 : 0);
  }
});

test('index.js resuelve antes de contar descartes y antes de repartir, y responde 503 solo si hay que reintentar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const en = (t) => { const i = src.indexOf(t); assert.ok(i > 0, t); return i; };
  assert.ok(en('const cuerpoEntrante = reenvio.body') < en('await resolverSinNumero(cuerpoEntrante'));
  assert.ok(en('await resolverSinNumero(cuerpoEntrante') < en('void reportarDescartes(cuerpoEntrante'));
  assert.ok(en('void reportarDescartes(cuerpoEntrante') < en('if (sinNumero.reintentar) return res.sendStatus(503)'));
  assert.ok(en('if (sinNumero.reintentar) return res.sendStatus(503)') < en('let ruteo = rutear('));
});
