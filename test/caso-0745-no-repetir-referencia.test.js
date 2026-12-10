'use strict';
// CASO-0745 (lead 524, 2026-12-10): Cami mandó 4 veces en 3 minutos el párrafo de «tarifa de referencia +
// lista de espera», con otras palabras cada vez, incluso después de un «no, gracias». El freno buscaba frases
// exactas; aquí se reproduce la conversación con los textos reales de Cami (outbox 12108, 12110, 12112, 12113)
// y frases genéricas del cliente (sin nombre ni teléfono).
const test = require('node:test');
const assert = require('node:assert/strict');
const { sinTextosFijosRepetidos } = require('../lib/pilot/textos-fijos-sin-repetir');
const voz = require('../lib/voz/cami-voz');

const T1 = 'Perfecto, sería para una persona durante un año: del 24 de enero de 2027 al 19 de enero de 2028, es decir, 360 noches. La tarifa de REFERENCIA de hoy es $3.536.000 al mes. Es una referencia, no una cotización reservable: los precios se revisan cada cierto tiempo y la tarifa final se confirma más cerca de la llegada.\n\nPuedo anotarte en la lista de espera; no pagas nada ni adquieres compromiso. Cuando se abran esas fechas, te escribimos primero con la tarifa vigente y el apartamento. Guarda este número: siempre te podemos cotizar y estamos sumando más apartamentos. ¿Te anoto en la lista de espera?';
const T2 = 'Entiendo, no hay problema. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia de hoy es $3.536.000 al mes; no es una cotización reservable, porque los precios se revisan cada cierto tiempo y la tarifa final se confirma más cerca de la llegada. Si después cambias de opinión, puedo anotarte en lista de espera sin pago ni compromiso, y te escribimos primero cuando se abran esas fechas con la tarifa y el apartamento disponibles.';
const T3 = 'Entiendo, buscas una opción más económica. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de REFERENCIA de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan periódicamente y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en lista de espera sin pago ni compromiso; cuando se abran esas fechas, te escribimos primero con el valor vigente y el apartamento. ¿Te anoto?';
const T4 = 'Con gusto. Para el periodo del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia actual es $3.536.000 al mes; no constituye una cotización reservable, ya que los precios se actualizan periódicamente y el valor final se define más cerca de la llegada.\n\nSi te interesa, puedo dejar tu solicitud en lista de espera: no tienes que pagar ni asumir compromiso, y serías la primera persona en recibir el valor vigente y el apartamento cuando se habiliten esas fechas. ¿Quieres que lo haga?';

const sinReferencia = (t) => assert.doesNotMatch(t, /referencia|reservable|\$3\.536\.000/i);
const sinEspera = (t) => assert.doesNotMatch(t, /lista de espera|te anoto|primero con/i);

test('el cliente dice «no, gracias» tras la primera oferta: Cami cierra en una línea, sin referencia ni lista', () => {
  const r = sinTextosFijosRepetidos(T2, [T1], { mensajeHuesped: 'No, no muchas gracias' });
  sinReferencia(r.texto); sinEspera(r.texto);
  assert.ok(r.texto.split('\n').length === 1 && r.texto.length < 160, r.texto);
  assert.match(r.texto, /gracias/i);
});

test('reproducción completa: la referencia sale una vez y los turnos 2, 3 y 4 no la repiten', () => {
  const enviados = [T1];
  const t2 = sinTextosFijosRepetidos(T2, enviados, { mensajeHuesped: 'No, no muchas gracias' }).texto;
  enviados.push(t2);
  const t3 = sinTextosFijosRepetidos(T3, enviados, { mensajeHuesped: 'Estoy buscando algo más económico. Máximo 1800000' }).texto;
  enviados.push(t3);
  const t4 = sinTextosFijosRepetidos(T4, enviados, { mensajeHuesped: 'Bueno gracias' }).texto;
  for (const t of [t2, t3, t4]) { sinReferencia(t); sinEspera(t); assert.ok(t.trim().length > 0); }
  assert.match(t3, /econ[oó]mic/i, 'lo útil del turno (entendió que busca algo más económico) se conserva');
  assert.notEqual(t2, t4, 'la línea de cierre tampoco se repite igual');
});

test('borde 1: si pregunta cuánto cuesta, la referencia sale aunque ya se haya dicho', () => {
  const r = sinTextosFijosRepetidos(T2, [T1], { mensajeHuesped: '¿Cuánto cuesta al mes?' });
  assert.match(r.texto, /\$3\.536\.000/);
});

test('borde 2: la primera vez (sin historial) el texto sale completo y sin cambios', () => {
  assert.equal(sinTextosFijosRepetidos(T1, [], { mensajeHuesped: 'Una persona por un año' }).texto, T1);
  assert.equal(sinTextosFijosRepetidos(T1, ['Hola, ¿en qué te ayudo?'], { mensajeHuesped: 'Una persona por un año' }).texto, T1);
});

test('borde 3: otra cifra u otras fechas no son «lo mismo»; una oferta de lista ya hecha una vez sin rechazo no se quita (TEO-COLA #66)', () => {
  const nuevo = 'Para otras fechas, del 1 de marzo al 1 de mayo, ¿te sirve el LF-210: $3.000.000 al mes · 60 noches?';
  assert.equal(sinTextosFijosRepetidos(nuevo, [T1], { mensajeHuesped: 'y en marzo?' }).texto, nuevo);
  const oferta = 'Puedo anotarte en la lista de espera sin pago ni compromiso. ¿Te anoto?';
  const r = sinTextosFijosRepetidos(oferta, [T1], { mensajeHuesped: 'ok' });
  assert.match(r.texto, /te anoto/i);
});

test('mayúsculas y tildes no cambian el reconocimiento', () => {
  const r = sinTextosFijosRepetidos('LA TARIFA DE REFERENCIA ES $3.536.000 AL MES. Dime si quieres ver otra zona.', ['la tarifa de referencia de hoy es $3.536.000 al mes'], { mensajeHuesped: 'mmm' });
  assert.doesNotMatch(r.texto, /REFERENCIA/);
  assert.match(r.texto, /otra zona/);
});

test('voz (paridad, dominio 25): las Camis de voz cierran tras un «no, gracias» y ofrecen la alternativa una sola vez', () => {
  assert.match(voz.NO_REPETIR_VOZ, /no, gracias/i);
  assert.match(voz.NO_REPETIR_VOZ, /una sola vez/i);
});
