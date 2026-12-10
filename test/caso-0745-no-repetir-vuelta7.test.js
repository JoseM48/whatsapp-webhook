'use strict';
// CASO-0745 vuelta 7 (decisión de Teo, 10-dic 12:52): solo se toca el bloque «tarifa de referencia + lista de espera»
// (el párrafo de los outbox 12108-12113 del lead 524). Si ya salió a este lead en 24 h, o la persona dijo «no», no se
// repite; ninguna otra oración se toca. Rojo con 39bdfea (lo vivo); verde con esta rama. Incluye la sonda N1-N8 de control.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sinTextosFijosRepetidos: f } = require('../lib/pilot/textos-fijos-sin-repetir');

const REMITE = '¿Te busco otras fechas u otro apartamento?';
// Los 4 textos reales de Cami (outbox 12108, 12110, 12112, 12113).
const T1 = 'Perfecto, sería para una persona durante un año: del 24 de enero de 2027 al 19 de enero de 2028, es decir, 360 noches. La tarifa de REFERENCIA de hoy es $3.536.000 al mes. Es una referencia, no una cotización reservable: los precios se revisan cada cierto tiempo y la tarifa final se confirma más cerca de la llegada.\n\nPuedo anotarte en la lista de espera; no pagas nada ni adquieres compromiso. Cuando se abran esas fechas, te escribimos primero con la tarifa vigente y el apartamento. Guarda este número: siempre te podemos cotizar y estamos sumando más apartamentos. ¿Te anoto en la lista de espera?';
const T2 = 'Entiendo, no hay problema. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia de hoy es $3.536.000 al mes; no es una cotización reservable, porque los precios se revisan cada cierto tiempo y la tarifa final se confirma más cerca de la llegada. Si después cambias de opinión, puedo anotarte en lista de espera sin pago ni compromiso, y te escribimos primero cuando se abran esas fechas con la tarifa y el apartamento disponibles.';
const T3 = 'Entiendo, buscas una opción más económica. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de REFERENCIA de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan periódicamente y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en lista de espera sin pago ni compromiso; cuando se abran esas fechas, te escribimos primero con el valor vigente y el apartamento. ¿Te anoto?';
const T4 = 'Con gusto. Para el periodo del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia actual es $3.536.000 al mes; no constituye una cotización reservable, ya que los precios se actualizan periódicamente y el valor final se define más cerca de la llegada.\n\nSi te interesa, puedo dejar tu solicitud en lista de espera: no tienes que pagar ni asumir compromiso, y serías la primera persona en recibir el valor vigente y el apartamento cuando se habiliten esas fechas. ¿Quieres que lo haga?';
const BLOQUE = /referencia|reservable|\$3\.536\.000|lista de espera|te anoto|primero con/i;

test('(1) conversación real del lead 524: del 2.º mensaje en adelante el bloque no se repite', () => {
  const enviados = [T1];
  const t2 = f(T2, enviados, { mensajeHuesped: 'No, no muchas gracias' }).texto;
  enviados.push(T2);
  const t3 = f(T3, enviados, { mensajeHuesped: 'Estoy buscando algo más económico. Máximo 1800000' }).texto;
  enviados.push(T3);
  const t4 = f(T4, enviados, { mensajeHuesped: 'Bueno gracias' }).texto;
  for (const t of [t2, t3, t4]) { assert.doesNotMatch(t, BLOQUE, t); assert.ok(t.trim()); }
  assert.match(t3, /econ[oó]mica/, 'lo que no es del bloque (entendió que busca algo más económico) se queda');
  // El párrafo idéntico 4 veces: del 2.º en adelante no se repite.
  const mismo = [T1];
  for (const msg of ['mmm', 'ok', 'a ver']) {
    const s = f(T1, mismo, { mensajeHuesped: msg }).texto;
    assert.doesNotMatch(s, /referencia|reservable|lista de espera|te anoto|primero con/i, s);
    assert.match(s, /360 noches/, 'la oración que no es del bloque se queda');
    mismo.push(s);
  }
});

test('(2) «no gracias» y luego el bloque: no se repite; si no trae nada más sale el texto aprobado', () => {
  assert.equal(f(T2, [T1], { mensajeHuesped: 'no gracias' }).texto, REMITE);
  const r = f(`${T2}\n\nLa dirección es Avenida 0 # 12-34, Cúcuta.`, [T1], { mensajeHuesped: 'no, gracias' });
  assert.equal(r.texto, 'Entiendo, no hay problema.\n\nLa dirección es Avenida 0 # 12-34, Cúcuta.');
});

const DIR = 'La dirección es Avenida 0 # 12-34, barrio La Frontera, Cúcuta.';
const CHK = 'El check-in es a partir de las 3 p. m. y la salida hasta las 12 m.';
test('(3) dirección y hora del check-in repetidas NO cambian', () => {
  for (const [prev, msg, draft] of [
    [[DIR], 'me repites la dirección, y a qué hora puedo llegar?', `${DIR} Puedes llegar desde las 3 p. m.`],
    [[CHK], '¿a qué hora es la entrada? ¿y el wifi?', `${CHK} La clave del wifi te llega el día de tu llegada.`],
    [[DIR], 'listo, voy en camino', `Perfecto, te esperamos. ${DIR}`],
    [[T1, DIR], 'ok', `${DIR} ${CHK}`]
  ]) assert.equal(f(draft, prev, { mensajeHuesped: msg }).texto, draft);
});

test('(4) pregunta nueva + el bloque repetido: la respuesta se queda y solo se va el bloque', () => {
  const draft = `Sí, hay parqueadero para moto. ${T3}`;
  const r = f(draft, [T1], { mensajeHuesped: 'ah ok, ¿y hay parqueadero?' }).texto;
  assert.match(r, /^Sí, hay parqueadero para moto\./);
  assert.doesNotMatch(r, /lista de espera|te anoto|primero con|reservable/i, r);
  // Si pide el valor, la tarifa se dice.
  assert.match(f('La tarifa de referencia de hoy es $3.536.000 al mes. Si quieres, puedo anotarte en la lista de espera.', [T1], { mensajeHuesped: '¿cuánto era?' }).texto, /\$3\.536\.000/);
});

test('control N1-N8 (sonda6): nada fuera del bloque cambia; otra cifra, otro apartamento o una negación se quedan', () => {
  const H2 = 'La tarifa de referencia de hoy es $3.536.000 al mes. Si te interesa, te anoto en la lista de espera.';
  const quedan = [
    [[H2], 'ah ok', 'La tarifa de referencia de hoy es $3.563.000 al mes.'],
    [[H2], 'ok', 'La tarifa de referencia de hoy es $3.536.000 al mes para el LF-210.'],
    [[H2], 'ok', 'La tarifa de referencia de hoy no es $3.536.000 al mes.'],
    [[H2], '¿cuánto era? ¿y hay parqueadero?', 'Sí, hay parqueadero para moto. La tarifa de referencia de hoy es $3.536.000 al mes.'],
    [[DIR], 'me repites la dirección, y a qué hora puedo llegar?', `${DIR} Puedes llegar desde las 3 p. m.`],
    [[CHK], '¿a qué hora es la entrada? ¿y el wifi?', `${CHK} La clave del wifi te llega el día de tu llegada.`],
    [[DIR], 'listo, voy en camino', `Perfecto, te esperamos. ${DIR}`],
    [['La tarifa de referencia de hoy es $3.536.000 al mes.'], 'ok', 'La tarifa de referencia de hoy es $3,536,000 al mes.']
  ];
  for (const [prev, msg, draft] of quedan) assert.equal(f(draft, prev, { mensajeHuesped: msg }).texto, draft);
});
