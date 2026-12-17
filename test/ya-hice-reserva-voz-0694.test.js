'use strict';
// CASO-0694 t32 (RC-008): paridad dominio 25. En el chat, «ya hice la reservación» / «ya pagué por Airbnb» se reconocen
// como reserva ya hecha y Cami no vuelve a cotizar. En la llamada solo existía la regla de «reserva de Airbnb»:
// quien dice que YA reservó (directo o por Airbnb) debe tener la misma regla en la llamada.
const test = require('node:test');
const assert = require('node:assert/strict');
const { instruccionesCamiVoz } = require('../lib/voz/cami-voz');

test('llamada: quien dice que ya reservó o ya pagó no recibe una cotización nueva; pedir_persona si no se halla', () => {
  const t = instruccionesCamiVoz({ hoy: '2026-12-17' });
  assert.match(t, /YA HIZO SU RESERVA \(CASO-0694 t32/);
  assert.match(t, /ya hice la reserva|ya reservé/i);
  assert.match(t, /no (le )?cotices de nuevo/i);
  assert.match(t, /pedir_persona/);
});
