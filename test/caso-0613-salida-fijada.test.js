'use strict';

// CASO-0613 (prevención 3.2, REINCIDENTE RC-067; lead 474, Daniel): "Necesito salir el 9 de enero" y, sin cupo, Cami
// ofreció 7-dic → 13-ene conservando la duración. La salida que el huésped fija ahora la marca el INTÉRPRETE
// (stay.departure) y viaja al PMS como check_out user_explicit + departure_fixed; el PMS la guarda en el contexto
// (salida_fijada) y la respetan la primera llegada, el rescate, el Tetris y las tools (pms-lite, salida-fijada.js).
// El rango "del X al Y" se marca range_end: si fija la salida lo decide José (salida_fijada_v1.rango_fija_salida).

const test = require('node:test');
const assert = require('node:assert/strict');
const { SYSTEM_PROMPT } = require('../lib/pilot/llm/conversational-engine.js');
const { interpretationSchemaV2, projectToLegacyInterpretation } = require('../lib/pilot/llm/interpretation-schema-v2.js');
const { WRITER_SYSTEM_PROMPT } = require('../lib/pilot/llm/writer.js');

const v2 = (departure, extra = {}) => ({
  intent: 'lodging_search', language: 'es',
  stay: {
    arrival: { kind: 'exact', date: '2026-12-03', precision: 'day', confidence: 0.95 },
    duration: { nights: 37, kind: 'exact', confidence: 0.9 },
    guests: { total: 1, adults: 1, children: null, infants: null, confidence: 0.9 },
    ...(departure ? { departure } : {})
  },
  references: [], budget: { amount_cop: null, period: 'absent' }, preferences: [], requirements: [], knowledge_topics: [],
  corrections: [], ambiguity: [], unmapped_meaning: null, requests_human: false, exception_request: false,
  cancellation_request: false, payment_reported: false, price_objection: false, accepts_offer: false,
  visitors_question: false, suggests_confirmation: false, guest_name: null, ...extra
});

test('el esquema pide la salida (kind, fecha y confianza) dentro de la estadía', () => {
  const stay = interpretationSchemaV2.properties.stay;
  assert.ok(stay.required.includes('departure'));
  assert.deepEqual(stay.properties.departure.properties.kind.enum, ['fixed', 'range_end', 'none']);
});

test('salida fijada: viaja como check_out user_explicit, con las noches hasta esa salida', () => {
  const p = projectToLegacyInterpretation(v2({ kind: 'fixed', date: '2027-01-09', confidence: 0.95 }));
  assert.equal(p.check_out, '2027-01-09');
  assert.equal(p.check_out_source, 'user_explicit');
  assert.equal(p.departure_fixed, 'fixed');
  assert.equal(p.nights, 37);
  assert.ok(p.provided_fields.includes('check_out'));
  assert.ok(p.provided_fields.includes('nights'));
});

test('rango del X al Y: range_end (el PMS decide si fija la salida)', () => {
  const p = projectToLegacyInterpretation(v2({ kind: 'range_end', date: '2027-01-09', confidence: 0.9 }));
  assert.equal(p.departure_fixed, 'range_end');
  assert.equal(p.check_out_source, 'user_explicit');
});

test('sin salida dicha: como antes (salida calculada) y departure_fixed none para que el PMS no use su puente', () => {
  const p = projectToLegacyInterpretation(v2({ kind: 'none', date: null, confidence: 1 }));
  assert.equal(p.check_out, '2027-01-09');
  assert.equal(p.check_out_source, 'calculated');
  assert.equal(p.departure_fixed, 'none');
  assert.ok(!p.provided_fields.includes('check_out'));
});

test('una salida anterior o igual a la llegada, o sin fecha, no se toma', () => {
  assert.equal(projectToLegacyInterpretation(v2({ kind: 'fixed', date: '2026-12-01', confidence: 0.9 })).departure_fixed, 'none');
  assert.equal(projectToLegacyInterpretation(v2({ kind: 'fixed', date: null, confidence: 0.9 })).departure_fixed, 'none');
});

test('una interpretación sin departure (modelo anterior) se proyecta igual que antes', () => {
  const p = projectToLegacyInterpretation(v2(null));
  assert.equal(p.check_out_source, 'calculated');
  assert.equal(p.departure_fixed, 'none');
});

test('el prompt enseña las frases que la lista de palabras no veía (auditor de CASO-0613)', () => {
  for (const frase of ['salgo el 9/01', 'debo salir el 9 enero', 'tengo vuelo de regreso el 9 de enero', 'me devuelvo el 9', 'hasta el 9', 'I need to leave on January 9', 'my checkout is Jan 9th', 'I can stay until the 9th', 'salgo el 9', 'del 2 de diciembre al 9 de enero', 'from Dec 2 to Jan 9'])
    assert.ok(SYSTEM_PROMPT.includes(frase), frase);
  assert.match(WRITER_SYSTEM_PROMPT, /salida_fija is true/);
});

test('revisión P1: range_end nunca cambia fechas ni noches (mes completo: "noviembre del 1 al 30" son 30 noches)', () => {
  const mes = v2({ kind: 'range_end', date: '2026-11-30', confidence: 0.9 });
  mes.stay.arrival.date = '2026-11-01'; mes.stay.duration.nights = 30;
  const p = projectToLegacyInterpretation(mes);
  assert.equal(p.nights, 30);
  assert.equal(p.check_out, '2026-12-01');
  assert.equal(p.check_out_source, 'calculated');
  assert.equal(p.departure_fixed, 'none');
});

test('revisión P3: fecha que no existe o más de 365 noches no viajan (el PMS rechazaría el turno)', () => {
  assert.equal(projectToLegacyInterpretation(v2({ kind: 'fixed', date: '2027-02-30', confidence: 0.9 })).departure_fixed, 'none');
  const lejos = projectToLegacyInterpretation(v2({ kind: 'fixed', date: '2028-06-01', confidence: 0.9 }));
  assert.equal(lejos.departure_fixed, 'none');
  assert.ok(lejos.nights <= 365);
});
