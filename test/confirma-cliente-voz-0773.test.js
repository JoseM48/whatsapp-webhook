'use strict';
// CASO-0773: la voz confirma fechas ambiguas con la persona solo si el PMS lo activa (paridad con el chat).
const test = require('node:test');
const assert = require('node:assert');
const { instruccionesCamiVoz, CONFIRMA_CLIENTE_VOZ } = require('../lib/voz/cami-voz');

test('con confirmaCliente la voz pregunta lo ambiguo; sin él, no', () => {
  const con = instruccionesCamiVoz({ hoy: '2026-12-06', confirmaCliente: true });
  const sin = instruccionesCamiVoz({ hoy: '2026-12-06' });
  assert.ok(con.includes(CONFIRMA_CLIENTE_VOZ));
  assert.ok(!sin.includes('CONFIRMA FECHAS AMBIGUAS'));
});
