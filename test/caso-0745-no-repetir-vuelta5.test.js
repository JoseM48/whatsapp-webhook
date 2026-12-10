'use strict';
// CASO-0745 vuelta 5 (revisión interna independiente, 10-dic): sus 20 casos. Regla: si la persona pregunta, la respuesta
// no se toca (salvo una oración idéntica a una ya enviada); se quita la cláusula con la cifra repetida o la cláusula de
// la oferta, nunca la oración entera si trae algo más; las preguntas de Cami no se quitan (salvo la que ES la oferta de
// la lista); el remite solo sale si el borrador entero era repetido y la persona no preguntó.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sinTextosFijosRepetidos: f } = require('../lib/pilot/textos-fijos-sin-repetir');
const voz = require('../lib/voz/cami-voz');

const H1 = 'Para una persona del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en la lista de espera sin pago ni compromiso. ¿Te anoto?';
const H2 = 'La tarifa de referencia de hoy es $3.536.000 al mes. Si te interesa, te anoto en la lista de espera.';
const T3 = 'Entiendo, buscas una opción más económica. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de REFERENCIA de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan periódicamente y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en lista de espera sin pago ni compromiso; cuando se abran esas fechas, te escribimos primero con el valor vigente y el apartamento. ¿Te anoto?';
const REMITE = '¿Te busco otras fechas u otro apartamento?';
// [nombre, previos, mensaje, borrador] que deben salir IGUAL (la respuesta a lo que preguntó no se toca).
const IGUALES = [
  ['01 parqueadero', [H1], '¿y tiene parqueadero?', 'Sí, el edificio tiene parqueadero para moto. La tarifa de referencia de hoy es $3.536.000 al mes. ¿Te anoto en la lista de espera?'],
  ['02 incluye servicios', [H1], '¿eso incluye servicios?', 'Sí, la tarifa de referencia de $3.536.000 al mes incluye agua, luz, internet y administración.'],
  ['03 por mes o por año', [H1], 'no entendí, ¿eso es por mes o por todo el año?', 'Es por mes: la tarifa de referencia es $3.536.000 al mes, no se paga el año por adelantado.'],
  ['04 me lo repites', [H1], 'perdón, me lo repites? no lo vi', 'Claro: la tarifa de referencia de hoy es $3.536.000 al mes.'],
  ['05 descuento anticipado', [H1], 'si pago todo de una hay descuento?', 'No hay descuento por pago anticipado; la tarifa de referencia sigue siendo $3.536.000 al mes.'],
  ['06 mes a mes', [H1], 'y se paga mes a mes?', 'Sí, los $3.536.000 de la tarifa de referencia se pagan mes a mes.'],
  ['08 acepta tras 2 ofertas', [H1, H2], 'ok', 'Ya estás en la lista de espera. Te escribimos primero cuando se abran esas fechas.'],
  ['13 póliza', [H1], '¿y con póliza?', 'Con póliza la tarifa de referencia es $3.200.000 al mes; sin póliza, $3.536.000.'],
  ['14 cuánto', [H1], 'cuánto me dijiste?', 'La tarifa de referencia de hoy es $3.536.000 al mes.'],
  ['15 mascotas', [H1, H2], 'admiten perro pequeño?', 'Sí, se admiten mascotas pequeñas. Si quieres, te anoto en la lista de espera.'],
  ['16 depósito', [H1], 'hay que dejar depósito?', 'Sí, para la tarifa de referencia de $3.536.000 al mes se deja un depósito de un mes.'],
  ['17 fecha', [H1], 'puedo llegar el 20 de enero?', 'El 20 de enero no está libre; la tarifa de referencia para enero es $3.536.000 al mes. ¿Te sirve llegar el 24?'],
  ['18 vuelve otro día', [H1, H2], 'hola, sigo interesada, ¿ya hay algo?', 'Hola de nuevo. Todavía no se han abierto esas fechas. Si quieres, te anoto en la lista de espera.'],
  ['19 acepta largo', [H1, H2], 'bueno sí, anótame, me llamo Ana y viajo con mi hija', 'Listo Ana, quedas en la lista de espera para ti y tu hija.'],
  ['20 barrio', [H1], 'en qué barrio queda?', 'Queda en La Frontera, Cúcuta. La tarifa de referencia de hoy es $3.536.000 al mes.']
];
test('vuelta 5: si la persona pregunta, la respuesta sale completa (15 casos de la revisión interna)', () => {
  for (const [n, prev, msg, draft] of IGUALES) assert.equal(f(draft, prev, { mensajeHuesped: msg }).texto, draft, n);
});

test('vuelta 5 caso 07: confirma y ofrece en la misma frase → queda la confirmación', () => {
  const r = f('Listo, te anoto en la lista de espera; si quieres te escribimos primero por este número.', [H1, H2], { mensajeHuesped: 'sí' });
  assert.equal(r.texto, 'Listo, te anoto en la lista de espera.');
});

test('vuelta 5 caso 09: la pregunta de Cami («¿Para cuántas personas?») no se quita ni se cambia por el remite', () => {
  const r = f('La tarifa de referencia de hoy es $3.536.000 al mes. ¿Para cuántas personas?', [H1], { mensajeHuesped: 'mmm' });
  assert.equal(r.texto, '¿Para cuántas personas?');
});

test('vuelta 5 caso 10: se va la cifra repetida con su aviso y la oferta; queda lo útil', () => {
  const r = f(T3, [H1, H2], { mensajeHuesped: 'Estoy buscando algo más económico. Máximo 1800000' });
  assert.equal(r.texto, 'Entiendo, buscas una opción más económica.');
});

test('vuelta 5 caso 11: si todo el borrador era repetido y no preguntó, sale solo el texto aprobado', () => {
  const r = f('La tarifa de referencia de hoy es $3.536.000 al mes. No es una cotización reservable: la tarifa final se confirma más cerca de la llegada.', [H1], { mensajeHuesped: 'ah ok' });
  assert.equal(r.texto, REMITE);
});

test('vuelta 5 caso 12: «no gracias» total → despedida de una línea', () => {
  const r = f('Entiendo. La tarifa de referencia de hoy es $3.536.000 al mes. Si quieres te anoto en la lista de espera.', [H1], { mensajeHuesped: 'no gracias' });
  assert.match(r.texto, /gracias por escribirnos/);
});

test('voz (paridad): la instrucción pide lo mismo que el chat, sin «una sola vez» para todo', () => {
  assert.match(voz.NO_REPETIR_VOZ, /si la persona pregunta/i);
  assert.doesNotMatch(voz.NO_REPETIR_VOZ, /se dicen UNA sola vez por conversación/);
});
