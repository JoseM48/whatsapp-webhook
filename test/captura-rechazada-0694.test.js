'use strict';

// CASO-0694 t65: si el PMS rechaza todas las capturas, /health lo dice (sin datos de clientes).

const test = require('node:test');
const assert = require('node:assert/strict');
const { saludDeCaptura } = require('../lib/pilot/salud-captura');
const { observeM0 } = require('../lib/pilot/m0-observer');

const http = (status) => Object.assign(new Error('x 573000000001'), { response: { status } });
function reloj() {
  let t = Date.parse('2026-12-27T10:00:00Z');
  const salud = saludDeCaptura({ ahora: () => t });
  return { salud, pasan: (min) => { t += min * 60e3; } };
}

test('401 en todo: «fallando» a los 10 minutos con 3 fallos, no antes; una captura buena lo resuelve', () => {
  const { salud, pasan } = reloj();
  salud.capturaMal(http(401));
  pasan(5); salud.capturaMal(http(401));
  assert.equal(salud.estado().estado, 'ok');
  pasan(5); salud.capturaMal(http(401));
  assert.deepEqual(salud.estado(), { estado: 'fallando', desde: '2026-12-27T10:00:00.000Z', seguidas: 3, clase: '401',
    origen: 'captura', comprobada: false });
  salud.capturaBien();
  assert.deepEqual(salud.estado(), { estado: 'ok', desde: null, seguidas: 0, clase: null, origen: null, comprobada: true });
});

test('dos fallos no bastan, aunque lleven horas', () => {
  const { salud, pasan } = reloj();
  salud.capturaMal(http(401)); pasan(120); salud.capturaMal(http(401));
  assert.equal(salud.estado().estado, 'ok');
});

test('el monitor de cada 60 s detecta la clave mala sin que escriba ningún cliente', async () => {
  const { salud, pasan } = reloj();
  const callar = { info() {}, error() {} };
  const malo = { async supervisedPanel() { throw http(401); } };
  for (let i = 0; i <= 10; i += 1) { await observeM0({ enabled: true, pms: malo, logger: callar, salud }); pasan(1); }
  assert.equal(salud.estado().estado, 'fallando');
  assert.equal(salud.estado().origen, 'monitor');
  await observeM0({ enabled: true, pms: { async supervisedPanel() { return {}; } }, logger: callar, salud });
  assert.equal(salud.estado().estado, 'ok');
});

test('el monitor con el PMS caído no cuenta (de eso ya avisa la salud del PMS), y uno bueno no tapa capturas malas', () => {
  const { salud, pasan } = reloj();
  for (let i = 0; i < 20; i += 1) { salud.monitor(http(503)); salud.monitor(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })); pasan(1); }
  assert.equal(salud.estado().estado, 'ok');
  salud.monitor(null); // el PMS vuelve; desde aquí la ruta de captura falla sola
  for (let i = 0; i < 3; i += 1) { salud.capturaMal(http(404)); salud.monitor(null); pasan(6); }
  assert.equal(salud.estado().estado, 'fallando');
  assert.equal(salud.estado().clase, '404');
});

test('cuando el PMS vuelve de una caída, los fallos de la caída no quedan como señal', () => {
  const { salud, pasan } = reloj();
  for (let i = 0; i < 4; i += 1) { salud.capturaMal(http(503)); salud.monitor(http(503)); pasan(5); }
  salud.monitor(null);
  assert.equal(salud.estado().estado, 'ok');
  assert.equal(salud.estado().seguidas, 0);
});

test('un solo mensaje malo no dispara: ni rechazado, ni con otros buenos', () => {
  const { salud, pasan } = reloj();
  for (let i = 0; i < 20; i += 1) { salud.capturaMal(http(422)); pasan(5); }
  assert.equal(salud.estado().estado, 'ok');
  for (let i = 0; i < 20; i += 1) { salud.capturaMal(http(500)); pasan(5); salud.capturaBien(); }
  assert.equal(salud.estado().estado, 'ok');
});
