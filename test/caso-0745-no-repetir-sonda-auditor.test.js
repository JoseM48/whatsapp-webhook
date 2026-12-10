'use strict';
// CASO-0745 vuelta 4 (auditor externo R3, 10-dic): su sonda completa como prueba. La regla ya no es una lista de
// frases: solo se quita (a) la frase que OFRECE la lista de espera cuando ya se ofreció, o (b) la que repite una
// cifra ya dicha para el mismo apartamento y mes (o es la misma frase ya enviada). Todo lo demás se queda.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sinTextosFijosRepetidos: f } = require('../lib/pilot/textos-fijos-sin-repetir');

const P1 = 'Para LF-309 la tarifa de referencia actual es $3.500.000 al mes. No es una cotización reservable. Si quieres, te anoto en la lista de espera, sin pago ni compromiso.';
const P2 = 'La tarifa de referencia de hoy para LF-309 es $3.500.000 al mes. Si quieres te anoto en la lista de espera.';
const aceptan = ['ok', 'listo', 'bueno, está bien', 'perfecto, gracias', 'me parece bien', 'hágale', 'sí', 'va, gracias', 'ok dale', 'eso, anótame porfa', 'bueno', 'sí quiero, mi nombre es Ana y viajo en enero con mi esposo'];
const confirman = ['Listo, te anoto en la lista de espera.', 'Listo, quedas en la lista de espera. Te avisamos apenas se libere.', 'Ya estás en la lista de espera.', 'Hecho, te dejo anotada en la lista de espera.', 'Te apunto en la lista de espera y te aviso primero.'];

test('sonda A (60): aceptar la lista tras 2 ofertas conserva la confirmación, sin despedida', () => {
  let n = 0;
  let mal = 0;
  for (const m of aceptan) for (const c of confirman) {
    n++;
    if (f(c, [P1, P2], { mensajeHuesped: m }).texto !== c) mal++;
  }
  assert.equal(n, 60);
  assert.equal(mal, 0, `${mal} de 60 pierden la confirmación`);
});

const B = [
  ['y uno mas grande?', 'Para uno más grande la tarifa de referencia es de 4\'100.000 al mes.'],
  ['y uno mas grande?', 'Para uno más grande la tarifa de referencia es de 4.1 M al mes.'],
  ['y uno mas grande?', 'Para uno más grande la tarifa de referencia es de cuatro millones cien mil al mes.'],
  ['y uno mas grande?', 'Para uno más grande la tarifa de referencia está en 4 palos al mes.'],
  ['y para dos personas?', 'Para dos personas la tarifa de referencia es un poco más alta.'],
  ['y en enero?', 'En enero la tarifa de referencia es más alta por temporada.'],
  ['sigue igual?', 'No, esa tarifa de referencia era de noviembre; la de diciembre todavía no la tengo.'],
  ['sigue igual?', 'Esa tarifa de referencia está desactualizada.'],
  ['y con descuento?', 'La tarifa de referencia no tiene descuento.'],
  ['y por 15 dias?', 'La tarifa de referencia por 15 días es la mitad.']
];
test('sonda B (10): una respuesta sobre la tarifa que no repite cifra no se borra', () => {
  const mal = B.filter(([m, b]) => f(b, [P1], { mensajeHuesped: m }).texto !== b);
  assert.equal(mal.length, 0, `${mal.length} de 10 se borran: ${mal.map((x) => x[1]).join(' | ')}`);
});

test('sonda C: lo que sí es repetición se sigue quitando (cifra repetida, oferta repetida, misma frase)', () => {
  const lista = /lista de espera|te anoto|\$3\.500\.000/;
  for (const [prev, m, b] of [
    [[P1], 'no, muchas gracias', P1], [[P1, P2], 'ah ok', P2], [[P1, P2], 'mmm', 'Si quieres, te anoto en la lista de espera, sin pago ni compromiso.'],
    [[P1, P2], 'si pero no tengo afán', P2], [[P1], 'gracias', P1]
  ]) {
    const r = f(b, prev, { mensajeHuesped: m });
    assert.doesNotMatch(r.texto, lista, `persona=«${m}» SALE=«${r.texto}»`);
    assert.ok(r.texto.trim());
  }
  // Si no queda contenido y no rechazó, sale el texto aprobado por José (11:11).
  assert.equal(f(P2, [P1, P2], { mensajeHuesped: 'mmm' }).texto, '¿Te busco otras fechas u otro apartamento?');
});
