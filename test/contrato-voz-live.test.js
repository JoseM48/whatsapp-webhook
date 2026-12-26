'use strict';

// CASO-0782 t1: todo lo que la llamada de emergencia le manda a la API de voz cumple el contrato documentado
// (lib/voz/contrato-live.js). Sin red: fetch y WebSocket son dobles. Números ficticios (prefijo 999).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createLlamadaEmergencia } = require('../lib/voz/llamada-saliente');
const { validarEventoCliente, validarPeticionSesion } = require('../lib/voz/contrato-live');

async function correr({ conAcuse }) {
  const ws = [];
  const peticiones = [];
  const temporizadores = [];
  class Ws extends EventEmitter { constructor() { super(); this.enviados = []; ws.push(this); } send(d) { this.enviados.push(JSON.parse(d)); } close() {} }
  const ll = createLlamadaEmergencia({
    env: { LLAMADA_EMERGENCIA_ON: '1', VOZ_OPENAI_API_KEY: 'sk-test-no-real', JOSE_ALERT_PHONE: '+999000000001', WA_SIP_USER: '999000000002', WA_SIP_PASSWORD: 'clave-de-prueba' },
    fetchImpl: async (url, opts) => { peticiones.push({ url, opts }); return { ok: true, status: 201, json: async () => ({ session: { id: 'sess_c' } }) }; },
    WebSocketImpl: Ws, log: () => {},
    setTimer: (fn, ms) => { temporizadores.push({ fn, ms }); return null; }, clearTimer: () => {},
  });
  // El resumen más largo posible: el contenido no puede pasar del límite.
  await ll.llamar({ clave: 'aviso:1', resumen: 'huésped sin poder entrar '.repeat(30) });
  ws[0].emit('message', JSON.stringify({ type: 'transport.answered', event_id: 'e1' }));
  if (conAcuse) ws[0].emit('message', JSON.stringify({ type: 'session.instructions.appended', event_id: 'e2' }));
  else temporizadores.filter((t) => t.ms === 4000).forEach((t) => t.fn());
  return { enviados: ws[0].enviados, sesion: JSON.parse(peticiones.find((p) => /\/live\/sessions$/.test(p.url)).opts.body) };
}

for (const conAcuse of [true, false]) {
  test(`contrato: sesión y mensajes reales de la llamada (${conAcuse ? 'con' : 'sin'} acuse)`, async () => {
    const { enviados, sesion } = await correr({ conAcuse });
    assert.deepEqual(validarPeticionSesion(sesion), []);
    assert.ok(enviados.length >= 1, 'no se mandó ningún mensaje');
    assert.deepEqual(enviados.flatMap(validarEventoCliente), []);
  });
}

test('contrato: el envoltorio que el servidor rechazó el 12-dic NO pasa', () => {
  const malo = { type: 'response.create', response: { instructions: 'x', output_modalities: ['audio'] } };
  assert.deepEqual(validarEventoCliente(malo), ['response.create.response: campo no permitido']);
});

test('contrato: campos de más, faltantes o mal formados se detectan', () => {
  assert.ok(validarEventoCliente({ type: 'session.instructions.append', content: 'x' }).length > 0);
  assert.ok(validarEventoCliente({ type: 'session.instructions.append', content: [{ text: 'x' }], delegation_id: null }).length > 0);
  assert.ok(validarEventoCliente({ type: 'session.update' }).length > 0);
  assert.ok(validarPeticionSesion({ session: { model: 'm', modalities: ['audio'] }, transport: { type: 'sip' } })
    .includes('session.modalities: campo no permitido'));
});
