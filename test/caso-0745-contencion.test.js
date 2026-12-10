'use strict';
// CASO-0745 (contención, 2026-12-10): la regla "no repetir la tarifa de referencia ni la lista de espera"
// va en el chat (la nota de voz entra al mismo prompt: index.js:135), y en la llamada de Miu; no en otras propiedades.
const test = require('node:test');
const assert = require('node:assert/strict');
const writer = require('../lib/pilot/llm/writer');
const voz = require('../lib/voz/cami-voz');
const mp = require('../lib/pilot/marca-propiedad');

const CLAVE = /no la repitas/;
test('CASO-0745 chat y nota de voz (mismo prompt del redactor): Miu lleva la regla', () => {
  assert.match(writer.WRITER_SYSTEM_PROMPT, CLAVE);
  assert.match(writer.writerSystemPrompt(mp.marcaDePropiedad('miu')), CLAVE);
  assert.ok(writer.WRITER_SYSTEM_PROMPT.includes(writer.REGLA_NO_REPETIR_0745));
  assert.match(writer.REGLA_NO_REPETIR_0745, /UNA alternativa/);
  assert.match(writer.REGLA_NO_REPETIR_0745, /Si cambias de planes/);
});
test('CASO-0745 llamada de Miu lleva la regla', () => {
  const t = voz.instruccionesCamiVoz({ hoy: '2026-12-10' });
  assert.match(t, CLAVE);
  assert.ok(t.includes(voz.REGLA_NO_REPETIR_0745_VOZ));
});
test('CASO-0745 otros negocios y propiedades NO la llevan', () => {
  assert.doesNotMatch(writer.writerSystemPrompt(mp.marcaDePropiedad('a22', { property_key: 'a22', nombre_marca: 'Studio A22 Coliving', ciudad: 'Cali', zona: 'Pance' })), /NO REPETIR \(CASO-0745/);
  assert.doesNotMatch(voz.instruccionesCamiTenGoVoz({ hoy: '2026-12-10' }), CLAVE);
  const marca = voz.marcaDesdeInicio({ marca_nombre: 'X' });
  assert.doesNotMatch(voz.instruccionesCamiMarcaVoz({ hoy: '2026-12-10', marca }), CLAVE);
});
