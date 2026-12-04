'use strict';

// CASO-0622 FASE 2, auditor externo 4-dic (webhook). Números e ids FALSOS; sin red.
//   P2-1: el bloqueo de ecos pendientes solo actúa sobre respuestas de Cami a desconocidos (desconocido_turno_id); portería
//         y cualquier otra fila por el 4425 nunca se bloquean.
//   P2-5: todo lo que sale por el 4425 deja su id de Meta como propio en cuanto Meta responde (su eco no calla a Cami).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crearEcosPendientes, conBloqueoEcos, registrarEnviosPorNumero, crearEnviadosPropios } = require('../lib/pilot/numero-jose');

const JOSE = '333333333333333', PORTERO = '573157770001';
const silencio = { info() {}, warn() {}, error() {} };

test('P2-1: portería por el 4425 sale aunque el portero tenga un eco de José sin confirmar', () => {
  const pend = crearEcosPendientes({ logger: silencio });
  pend.agregar({ to: PORTERO });
  const s = conBloqueoEcos({ decidir: () => ({ modo: 'propio', phoneNumberId: JOSE, token: 't' }) }, pend, { logger: silencio });
  assert.equal(s.decidir({ phone_number_id: JOSE, recipient_phone: PORTERO }).modo, 'propio');
  assert.equal(s.decidir({ phone_number_id: JOSE, recipient_phone: PORTERO, desconocido_turno_id: null }).modo, 'propio');
  assert.equal(s.decidir({ phone_number_id: JOSE, recipient_phone: PORTERO, desconocido_turno_id: 9 }).modo, 'bloquear');
});

test('P2-5: los envíos por el 4425 quedan como propios al responder Meta; los de Miu no', async () => {
  const enviados = crearEnviadosPropios();
  let manejador = null;
  const http = { interceptors: { response: { use: (fn) => { manejador = fn; return 1; } } } };
  assert.equal(registrarEnviosPorNumero(http, { phoneNumberId: JOSE, enviados }), 1);
  manejador({ config: { url: `https://graph.facebook.com/v20.0/${JOSE}/messages` }, data: { messages: [{ id: 'wamid.cami.1' }] } });
  manejador({ config: { url: 'https://graph.facebook.com/v20.0/111111111111111/messages' }, data: { messages: [{ id: 'wamid.miu.1' }] } });
  assert.equal(enviados.tiene('wamid.cami.1'), true);
  assert.equal(enviados.tiene('wamid.miu.1'), false);
  // Nunca rompe una respuesta rara.
  assert.deepEqual(manejador({ config: null, data: null }), { config: null, data: null });
  assert.equal(registrarEnviosPorNumero(null, { phoneNumberId: JOSE, enviados }), null);
});

test('index.js: el interceptor se engancha a axios solo con el 4425 activo', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /if \(NUMERO_JOSE\.activo\) registrarEnviosPorNumero\(axios, \{ phoneNumberId: NUMERO_JOSE\.phoneNumberId, enviados: enviadosPropiosJose \}\);/);
});
