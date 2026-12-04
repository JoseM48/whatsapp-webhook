'use strict';

// CASO-0622 FASE 2: consumidor de desconocidos/reclamar (PMS migración 3200). Números, ids y tokens FALSOS; no hay red:
// el PMS, el envío por el 4425 y el camino de Miu son dobles. Lo que se prueba: sin entregas no pasa nada; la presentación
// sale por el 4425 ANTES de pasar los mensajes a Miu (con el phone_number_id de Miu y los ids originales); si la presentación
// no sale no se pasa nada a Cami y el PMS lo sabe (falla cerrada); los ecos de lo que envió este proceso no se reportan; y el
// index exige la firma de Meta desde la red (solo el consumidor interno la omite) y solo consume con el 4425 activo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { atenderEntregasDesconocidos, cuerpoParaMiu, crearEnviadosPropios, RUTA_RECLAMAR, RUTA_ENTREGA } = require('../lib/pilot/numero-jose');
const { separarPorNumero } = require('../lib/pilot/numero-entrante');

const MIU = '111111111111111', JOSE = '333333333333333', CLIENTE = '573000000001';
const silencio = { info() {}, warn() {}, error() {} };
const entrega = (extra = {}) => ({ turno_id: 7, to: CLIENTE, presentacion: 'Hola, soy Cami.', aviso: null, salida: 'b_prima',
  mensajes: [{ message_id: 'wamid.c1', text: '¿Tienen apartamento para enero?', occurred_at: '2026-12-04T15:00:00.000Z' }], ...extra });
function pmsFalso(entregas) {
  const llamadas = [];
  return { llamadas, postUrl: async (url, cuerpo) => { llamadas.push([url, cuerpo]); return url.endsWith(RUTA_RECLAMAR) ? { data: { entregas } } : { data: { registrado: true } }; } };
}
const base = (pms, extra = {}) => ({ pms, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, miuId: MIU, logger: silencio, ...extra });

test('sin entregas (política apagada): no envía nada ni pasa nada a Miu', async () => {
  const pms = pmsFalso([]);
  let enviados = 0, inyectados = 0;
  const r = await atenderEntregasDesconocidos(base(pms, { enviarTexto: async () => { enviados += 1; return 'x'; }, inyectar: async () => { inyectados += 1; } }));
  assert.deepEqual(r, { entregas: 0, presentaciones: 0, inyectadas: 0, fallidas: 0 });
  assert.equal(enviados + inyectados, 0);
  assert.deepEqual(pms.llamadas.map(([u]) => u), [`http://pms${RUTA_RECLAMAR}`]);
});

test('entrega: presentación por el 4425, luego los mensajes al camino de Miu, y el resultado con la huella al PMS', async () => {
  const pms = pmsFalso([entrega()]);
  const orden = [];
  const enviados = crearEnviadosPropios();
  const r = await atenderEntregasDesconocidos(base(pms, { enviados,
    enviarTexto: async (to, texto) => { orden.push(['4425', to, texto]); return 'wamid.pres.1'; },
    inyectar: async (cuerpo) => { orden.push(['miu', cuerpo]); } }));
  assert.deepEqual(r, { entregas: 1, presentaciones: 1, inyectadas: 1, fallidas: 0 });
  assert.deepEqual(orden[0], ['4425', CLIENTE, 'Hola, soy Cami.']);
  const cuerpo = orden[1][1];
  // El cuerpo pasa por el ruteo de siempre como mensaje de Miu (no del 4425), con el id original del cliente.
  const ruteo = separarPorNumero(cuerpo, { miuId: MIU, tengoId: '222222222222222', joseId: JOSE });
  assert.equal(ruteo.miuBody, cuerpo);
  assert.deepEqual(cuerpo.entry[0].changes[0].value.messages.map((m) => [m.from, m.id, m.text.body]), [[CLIENTE, 'wamid.c1', '¿Tienen apartamento para enero?']]);
  assert.deepEqual(pms.llamadas.at(-1), [`http://pms${RUTA_ENTREGA}`, { phone_number_id: JOSE, turno_id: 7, ok: true, message_ids: ['wamid.pres.1'] }]);
  assert.equal(enviados.tiene('wamid.pres.1'), true);
});

test('sin presentación (ya saludado de por vida): no se envía saludo, solo pasan los mensajes', async () => {
  const pms = pmsFalso([entrega({ presentacion: null })]);
  let enviados = 0, inyectados = 0;
  await atenderEntregasDesconocidos(base(pms, { enviarTexto: async () => { enviados += 1; return 'x'; }, inyectar: async () => { inyectados += 1; } }));
  assert.equal(enviados, 0);
  assert.equal(inyectados, 1);
  assert.deepEqual(pms.llamadas.at(-1)[1], { phone_number_id: JOSE, turno_id: 7, ok: true });
});

test('si la presentación no sale, nada pasa a Cami y el PMS recibe la falla (Cami se calla)', async () => {
  for (const enviarTexto of [async () => { throw Object.assign(new Error('meta'), { code: 'ERR_BAD_REQUEST' }); }, async () => null]) {
    const pms = pmsFalso([entrega()]);
    let inyectados = 0;
    const r = await atenderEntregasDesconocidos(base(pms, { enviarTexto, inyectar: async () => { inyectados += 1; } }));
    assert.equal(inyectados, 0);
    assert.equal(r.fallidas, 1);
    assert.deepEqual(pms.llamadas.at(-1), [`http://pms${RUTA_ENTREGA}`, { phone_number_id: JOSE, turno_id: 7, ok: false, motivo: 'presentacion' }]);
  }
});

test('si el camino de Miu falla, el PMS recibe la falla con la huella de la presentación ya enviada', async () => {
  const pms = pmsFalso([entrega()]);
  await atenderEntregasDesconocidos(base(pms, { enviarTexto: async () => 'wamid.pres.2', inyectar: async () => { throw Object.assign(new Error('x'), { code: 'miu_503' }); } }));
  assert.deepEqual(pms.llamadas.at(-1)[1], { phone_number_id: JOSE, turno_id: 7, ok: false, motivo: 'inyectar', message_ids: ['wamid.pres.2'] });
});

test('opción A: presentación y aviso por el 4425, nada al camino de Miu', async () => {
  const pms = pmsFalso([entrega({ salida: 'a', aviso: 'Escríbenos al de Miu.', mensajes: [] })]);
  const textos = [];
  let inyectados = 0;
  await atenderEntregasDesconocidos(base(pms, { enviarTexto: async (to, t) => { textos.push(t); return `w${textos.length}`; }, inyectar: async () => { inyectados += 1; } }));
  assert.deepEqual(textos, ['Hola, soy Cami.', 'Escríbenos al de Miu.']);
  assert.equal(inyectados, 0);
  assert.deepEqual(pms.llamadas.at(-1)[1].message_ids, ['w1', 'w2']);
});

test('PMS caído o sin dependencias: no hace nada', async () => {
  const caido = { postUrl: async () => { throw new Error('x'); } };
  let n = 0;
  const r = await atenderEntregasDesconocidos(base(caido, { enviarTexto: async () => { n += 1; return 'x'; }, inyectar: async () => { n += 1; } }));
  assert.equal(r.entregas, 0);
  assert.equal(n, 0);
  assert.equal((await atenderEntregasDesconocidos({ pms: pmsFalso([entrega()]), logger: silencio })).entregas, 0);
  assert.equal(cuerpoParaMiu(entrega({ mensajes: [] }), { miuId: MIU }), null);
  assert.equal(cuerpoParaMiu(entrega(), { miuId: null }), null);
});

test('enviados propios: vencen y tienen tope', () => {
  const e = crearEnviadosPropios({ ttlMs: 60000, max: 2 });
  e.agregar('a'); e.agregar('b'); e.agregar('c');
  assert.equal(e.tiene('c'), true);
  assert.equal(e.tiene(null), false);
});

test('index.js: firma de Meta exigida desde la red; el consumidor solo con el 4425 activo; ecos propios filtrados', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /app\.post\('\/webhook', \(req, res\) => recibirWebhookMeta\(req, res\)\);/);
  assert.match(src, /const metaAuth = interno \? \{ ok: true \} : validateMetaSignature\(/);
  assert.equal((src.match(/\{ interno: true \}/g) || []).length, 1, 'solo inyectarEnMiu usa el modo interno');
  assert.match(src, /if \(NUMERO_JOSE\.activo && M0_CLOSED_PILOT_ENABLED\) \{\s*const entregasJoseTimer/);
  assert.match(src, /Authorization: `Bearer \$\{NUMERO_JOSE\.token\}`/);
  assert.match(src, /joseEcos: ruteo\.joseEcos\.filter\(\(e\) => !enviadosPropiosJose\.tiene\(e\.message_id\)\)/);
});
