'use strict';

// CASO-0622 FASE 2, revisión independiente (P2-1, P2-2 del lado del webhook, P3). Números, ids y tokens FALSOS; sin red.
//   P2-1: un eco de José que el PMS no confirma no se pierde: el número queda bloqueado al instante (nada sale por el 4425,
//         nada pasa a Cami, no hay presentación) y se reintenta hasta que el PMS confirma.
//   P2-2: el consumidor confirma la presentación ANTES de pasar los mensajes a Cami; sin confirmación no pasa nada.
//   P3:   el aviso de calidad lleva el campo de Meta (account_update se filtra en el PMS).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crearEcosPendientes, reportarEcosDurables, conBloqueoEcos, reportarEcos, atenderEntregasDesconocidos, reportarCalidad,
  RUTA_ECO, RUTA_RECLAMAR, RUTA_ENTREGA, RUTA_CALIDAD } = require('../lib/pilot/numero-jose');

const JOSE = '333333333333333', MIU = '111111111111111', CLIENTE = '573000000001';
const silencio = { info() {}, warn() {}, error() {} };
const deps = (pms) => ({ pms, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, logger: silencio });

test('P2-1: el número queda bloqueado antes de reportar y sigue bloqueado si el PMS falla; se desbloquea al confirmar', async () => {
  const pend = crearEcosPendientes({ logger: silencio, reintentoMinMs: 1000 });
  let bloqueadoDuranteReporte = null, falla = true;
  const pms = { postUrl: async (url) => { assert.equal(url, `http://pms${RUTA_ECO}`); bloqueadoDuranteReporte = pend.bloquea(CLIENTE); if (falla) throw new Error('x'); } };
  await reportarEcosDurables([{ to: `+${CLIENTE}`, occurred_at: null, message_id: 'e1' }], pend, deps(pms));
  assert.equal(bloqueadoDuranteReporte, true, 'bloqueado antes de la llamada');
  assert.equal(pend.bloquea(CLIENTE), true, 'sigue bloqueado tras dos fallas');
  // Reintento antes de tiempo: no llama; después: falla otra vez y sigue bloqueado; luego el PMS confirma.
  let llamadas = 0;
  const reportar = (ecos) => { llamadas += 1; return reportarEcos(ecos, deps(pms)); };
  const t0 = Date.now() + 5;
  await pend.reintentar(reportar, { ahora: t0 });
  assert.equal(llamadas, 1);
  assert.equal(pend.bloquea(CLIENTE), true);
  await pend.reintentar(reportar, { ahora: t0 + 100 });
  assert.equal(llamadas, 1, 'respeta la espera creciente');
  falla = false;
  await pend.reintentar(reportar, { ahora: t0 + 10 * 60000 });
  assert.equal(pend.bloquea(CLIENTE), false);
  assert.equal(pend.tamano(), 0);
});

test('P2-1: con el PMS respondiendo, el eco se confirma y no queda bloqueo', async () => {
  const pend = crearEcosPendientes({ logger: silencio });
  await reportarEcosDurables([{ to: CLIENTE }], pend, deps({ postUrl: async () => ({ data: { registrado: true } }) }));
  assert.equal(pend.bloquea(CLIENTE), false);
});

test('P2-1: la salida por el 4425 a un número con eco sin confirmar se bloquea; Miu y los demás números siguen igual', () => {
  const pend = crearEcosPendientes({ logger: silencio });
  pend.agregar({ to: CLIENTE });
  const base = { decidir: (c) => (c.phone_number_id === JOSE ? { modo: 'propio', phoneNumberId: JOSE, token: 't' } : { modo: 'miu', phoneNumberId: null }),
    run: (id, fn) => fn(), propiedadActual: () => null };
  const s = conBloqueoEcos(base, pend, { logger: silencio });
  assert.deepEqual(s.decidir({ phone_number_id: JOSE, recipient_phone: CLIENTE, desconocido_turno_id: 7 }), { modo: 'bloquear', motivo: 'eco_jose_sin_confirmar' });
  assert.equal(s.decidir({ phone_number_id: JOSE, recipient_phone: '573000000009' }).modo, 'propio');
  assert.equal(s.decidir({ phone_number_id: null, recipient_phone: CLIENTE }).modo, 'miu');
  assert.equal(typeof s.run, 'function');
  assert.equal(s.propiedadActual(), null);
});

function pmsFalso(entregas, { confirmar = true } = {}) {
  const llamadas = [];
  return { llamadas, postUrl: async (url, cuerpo) => {
    llamadas.push([url, cuerpo]);
    if (url.endsWith(RUTA_RECLAMAR)) return { data: { entregas } };
    if (url.endsWith(RUTA_ENTREGA) && cuerpo.ok && !confirmar) throw new Error('pms');
    return { data: { registrado: true } };
  } };
}
const entrega = () => ({ turno_id: 7, to: CLIENTE, presentacion: 'Hola, soy Cami.', aviso: null, salida: 'b_prima',
  mensajes: [{ message_id: 'wamid.c1', text: '¿Precio?', occurred_at: '2026-12-04T15:00:00.000Z' }] });

test('P2-1: el consumidor no presenta a Cami a un número con eco de José sin confirmar', async () => {
  const pend = crearEcosPendientes({ logger: silencio });
  pend.agregar({ to: CLIENTE });
  const pms = pmsFalso([entrega()]);
  let enviados = 0, inyectados = 0;
  await atenderEntregasDesconocidos({ ...deps(pms), miuId: MIU, ecosPendientes: pend,
    enviarTexto: async () => { enviados += 1; return 'w'; }, inyectar: async () => { inyectados += 1; } });
  assert.equal(enviados + inyectados, 0);
  assert.deepEqual(pms.llamadas.at(-1)[1], { phone_number_id: JOSE, turno_id: 7, ok: false, motivo: 'eco_pendiente' });
});

test('P2-2: la confirmación de la presentación va antes de pasar los mensajes a Cami; sin confirmación no pasa nada', async () => {
  const orden = [];
  const pms = pmsFalso([entrega()]);
  const original = pms.postUrl;
  pms.postUrl = async (url, cuerpo) => { if (url.endsWith(RUTA_ENTREGA)) orden.push(['pms', cuerpo.ok]); return original(url, cuerpo); };
  await atenderEntregasDesconocidos({ ...deps(pms), miuId: MIU, enviarTexto: async () => { orden.push(['4425']); return 'w1'; },
    inyectar: async () => { orden.push(['miu']); } });
  assert.deepEqual(orden, [['4425'], ['pms', true], ['miu']]);

  const caido = pmsFalso([entrega()], { confirmar: false });
  let inyectados = 0;
  const r = await atenderEntregasDesconocidos({ ...deps(caido), miuId: MIU, enviarTexto: async () => 'w2', inyectar: async () => { inyectados += 1; } });
  assert.equal(inyectados, 0);
  assert.equal(r.fallidas, 1);
  assert.deepEqual(caido.llamadas.at(-1)[1], { phone_number_id: JOSE, turno_id: 7, ok: false, motivo: 'confirmar', message_ids: ['w2'] });
});

test('P3: el aviso de calidad lleva el campo de Meta', async () => {
  const cuerpos = [];
  await reportarCalidad([{ evento: 'PARTNER_ADDED', campo: 'account_update' }], deps({ postUrl: async (u, c) => { assert.equal(u, `http://pms${RUTA_CALIDAD}`); cuerpos.push(c); } }));
  assert.deepEqual(cuerpos, [{ phone_number_id: JOSE, evento: 'PARTNER_ADDED', campo: 'account_update' }]);
});

test('index.js: la salida del dispatcher lleva el bloqueo de ecos; ecos durables con reintento; candidatos a Cami filtrados', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /numeroSalida: conBloqueoEcos\(salidaPorNumero, ecosPendientesJose\)/);
  assert.match(src, /reportarEcosDurables\(ruteo\.joseEcos, ecosPendientesJose,/);
  assert.match(src, /ecosPendientesJose\.reintentar\(/);
  assert.match(src, /joseACami: ruteo\.joseACami\.filter\(\(c\) => !ecosPendientesJose\.bloquea\(c\.from\)\)/);
  assert.match(src, /ecosPendientes: ecosPendientesJose/);
});
