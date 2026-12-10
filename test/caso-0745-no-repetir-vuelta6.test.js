'use strict';
// CASO-0745 vuelta 6 (decisión de Teo tras 5 vueltas de parches): regla MÍNIMA sobre el Caso (el mismo párrafo 4 veces en
// 3 minutos). (1) Se quita una oración de referencia o de lista idéntica (normalizada) a una ya enviada. (2) Se quita la
// CLÁUSULA que ofrece la lista (también cortada en comas y conectores) cuando ya se ofreció 2 veces o la persona la
// rechazó, aunque haya preguntado otra cosa; se queda si la confirma o la pide. (3) El remite aprobado solo sale si no queda
// nada y la persona no preguntó. Repetir una cifra en una oración NUEVA se queda: perder contenido es peor que repetir.
// Sondas: las 20 de la revisión interna (+ 21-29), las del auditor R2 y R3 (otros archivos de test).
const test = require('node:test');
const assert = require('node:assert/strict');
const { sinTextosFijosRepetidos: f } = require('../lib/pilot/textos-fijos-sin-repetir');
const voz = require('../lib/voz/cami-voz');

const H1 = 'Para una persona del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de referencia de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en la lista de espera sin pago ni compromiso. ¿Te anoto?';
const H2 = 'La tarifa de referencia de hoy es $3.536.000 al mes. Si te interesa, te anoto en la lista de espera.';
const T3 = 'Entiendo, buscas una opción más económica. Para la estadía del 24 de enero de 2027 al 19 de enero de 2028, la tarifa de REFERENCIA de hoy es $3.536.000 al mes. No es una cotización reservable: los precios se revisan periódicamente y la tarifa final se confirma más cerca de la llegada.\n\nSi quieres, puedo anotarte en lista de espera sin pago ni compromiso; cuando se abran esas fechas, te escribimos primero con el valor vigente y el apartamento. ¿Te anoto?';
const REMITE = '¿Te busco otras fechas u otro apartamento?';
const nada = /lista de espera|te anoto|anotarte|primero con/i;

// Salen IGUALES: la cifra va en una oración nueva o la persona pide la lista; no se pierde contenido.
const IGUALES = [
  ['01 parqueadero', [H1], '¿y tiene parqueadero?', 'Sí, el edificio tiene parqueadero para moto. La tarifa de referencia de hoy es $3.536.000 al mes. ¿Te anoto en la lista de espera?'],
  ['02 incluye servicios', [H1], '¿eso incluye servicios?', 'Sí, la tarifa de referencia de $3.536.000 al mes incluye agua, luz, internet y administración.'],
  ['03 por mes o por año', [H1], 'no entendí, ¿eso es por mes o por todo el año?', 'Es por mes: la tarifa de referencia es $3.536.000 al mes, no se paga el año por adelantado.'],
  ['04 me lo repites', [H1], 'perdón, me lo repites? no lo vi', 'Claro: la tarifa de referencia de hoy es $3.536.000 al mes.'],
  ['05 descuento anticipado', [H1], 'si pago todo de una hay descuento?', 'No hay descuento por pago anticipado; la tarifa de referencia sigue siendo $3.536.000 al mes.'],
  ['06 mes a mes', [H1], 'y se paga mes a mes?', 'Sí, los $3.536.000 de la tarifa de referencia se pagan mes a mes.'],
  ['08 acepta tras 2 ofertas', [H1, H2], 'ok', 'Ya estás en la lista de espera. Te escribimos primero cuando se abran esas fechas.'],
  ['09 pregunta de Cami', [H1], 'mmm', 'La tarifa de referencia de hoy es $3.536.000 al mes. ¿Para cuántas personas?'],
  ['13 póliza', [H1], '¿y con póliza?', 'Con póliza la tarifa de referencia es $3.200.000 al mes; sin póliza, $3.536.000.'],
  ['14 cuánto', [H1], 'cuánto me dijiste?', 'La tarifa de referencia de hoy es $3.536.000 al mes.'],
  ['16 depósito', [H1], 'hay que dejar depósito?', 'Sí, para la tarifa de referencia de $3.536.000 al mes se deja un depósito de un mes.'],
  ['17 fecha', [H1], 'puedo llegar el 20 de enero?', 'El 20 de enero no está libre; la tarifa de referencia para enero es $3.536.000 al mes. ¿Te sirve llegar el 24?'],
  ['19 acepta largo', [H1, H2], 'bueno sí, anótame, me llamo Ana y viajo con mi hija', 'Listo Ana, quedas en la lista de espera para ti y tu hija.'],
  ['20 barrio', [H1], 'en qué barrio queda?', 'Queda en La Frontera, Cúcuta. La tarifa de referencia de hoy es $3.536.000 al mes.'],
  ['21 coma larga', [H1], 'ah bueno', 'Perfecto, como te conté, para esas fechas la tarifa de referencia de hoy es $3.536.000 al mes, y el apartamento tiene balcón y cocina integral.'],
  ['22 cifra al final', [H1], 'listo', 'Te cuento que el LF-210 tiene vista a la ciudad, aire acondicionado y una tarifa de referencia de hoy de $3.536.000 al mes.'],
  ['24 cifra repetida y nueva', [H1], 'ok', 'La tarifa de referencia es $3.536.000 al mes, y el depósito es de $1.000.000.'],
  ['25 cifra en medio', [H1], 'entiendo', 'Ese apartamento, con la tarifa de referencia de $3.536.000 al mes, es el más cómodo para una persona, y queda a 5 minutos del puente.'],
  ['sin 2 ofertas ni rechazo: una oferta previa se deja (TEO-COLA #66)', [H1], 'ok', 'Si quieres, te anoto en la lista de espera.']
];
test('vuelta 6: lo que no es una oración idéntica ni una oferta repetida sale tal cual', () => {
  for (const [n, prev, msg, draft] of IGUALES) assert.equal(f(draft, prev, { mensajeHuesped: msg }).texto, draft, n);
});

test('vuelta 6 (regla 2): la oferta de la lista se quita aunque la persona haya preguntado; la respuesta queda', () => {
  assert.equal(f('Sí, se admiten mascotas pequeñas. Si quieres, te anoto en la lista de espera.', [H1, H2], { mensajeHuesped: 'admiten perro pequeño?' }).texto, 'Sí, se admiten mascotas pequeñas.');
  assert.equal(f('Hola de nuevo. Todavía no se han abierto esas fechas. Si quieres, te anoto en la lista de espera.', [H1, H2], { mensajeHuesped: 'hola, sigo interesada, ¿ya hay algo?' }).texto, 'Hola de nuevo. Todavía no se han abierto esas fechas.');
  assert.equal(f('Sí, hay parqueadero para moto. Si quieres, te anoto en la lista de espera sin pago ni compromiso.', [H1], { mensajeHuesped: 'no gracias, ¿y tienen parqueadero?' }).texto, 'Sí, hay parqueadero para moto.');
});

test('vuelta 6: cláusula con coma: se va la oferta y queda lo demás; la confirmación se queda', () => {
  assert.equal(f('Tranquila, piénsalo con calma, la tarifa de referencia es $3.536.000 al mes, y si quieres te anoto en la lista de espera sin compromiso.', [H1, H2], { mensajeHuesped: 'déjame pensarlo' }).texto,
    'Tranquila, piénsalo con calma, la tarifa de referencia es $3.536.000 al mes.');
  assert.equal(f('Listo, te anoto en la lista de espera; si quieres te escribimos primero por este número.', [H1, H2], { mensajeHuesped: 'sí' }).texto, 'Listo, te anoto en la lista de espera.');
});

test('vuelta 6 (regla 3): «no hay problema» no es pregunta; si no queda nada sale el remite aprobado', () => {
  const r = f('Con gusto. La tarifa de referencia de hoy es $3.536.000 al mes. Si quieres, puedo anotarte en la lista de espera.', [H1, H2], { mensajeHuesped: 'no hay problema, gracias' });
  assert.equal(r.texto, REMITE);
  // Si preguntó y no queda nada, sale el borrador original.
  const d = 'La tarifa de referencia de hoy es $3.536.000 al mes. Si te interesa, te anoto en la lista de espera.';
  assert.equal(f(d, [H1, H2], { mensajeHuesped: '¿y eso qué es?' }).texto, d);
});

test('caso 10/29 (T3 con 2 ofertas previas): se va la oferta con su cola; la cifra en oración nueva se queda', () => {
  for (const msg of ['Estoy buscando algo más económico. Máximo 1800000', 'Estoy buscando algo más económico, ¿tienen?']) {
    const r = f(T3, [H1, H2], { mensajeHuesped: msg });
    assert.doesNotMatch(r.texto, nada, r.texto);
    assert.match(r.texto, /más económica/);
    assert.match(r.texto, /\$3\.536\.000/);
  }
});

test('CASO-0745 real: el mismo párrafo (lead 524) enviado 4 veces → la 2.ª, 3.ª y 4.ª no lo repiten', () => {
  const P = H1;
  const enviados = [P];
  const salidas = [];
  for (const msg of ['mmm', 'ok', 'a ver']) {
    const s = f(P, enviados, { mensajeHuesped: msg }).texto;
    salidas.push(s);
    // Ni la cifra ni el aviso se repiten nunca (oraciones idénticas).
    assert.doesNotMatch(s, /\$3\.536\.000|reservable/i, s);
    assert.ok(s.trim());
    enviados.push(s);
  }
  // TEO-COLA #66: la oferta de la lista ya hecha UNA vez sin rechazo se deja (la 2.ª queda solo con ese siguiente paso);
  // desde la 3.ª (ya ofrecida 2 veces) no sale ni la oferta: sale el texto aprobado.
  assert.match(salidas[0], /lista de espera/i);
  assert.doesNotMatch(salidas[1], /lista de espera|te anoto/i);
  assert.equal(salidas[2], REMITE);
});

test('CASO-0745 real con las 4 redacciones distintas: la oferta de la lista no se repite (2.ª en adelante tras 2 ofertas o rechazo)', () => {
  const T1 = 'Perfecto, sería para una persona durante un año. La tarifa de REFERENCIA de hoy es $3.536.000 al mes.\n\nPuedo anotarte en la lista de espera; no pagas nada ni adquieres compromiso. ¿Te anoto en la lista de espera?';
  const T2 = 'Entiendo, no hay problema. Si después cambias de opinión, puedo anotarte en lista de espera sin pago ni compromiso, y te escribimos primero cuando se abran esas fechas.';
  const T4 = 'Con gusto. Si te interesa, puedo dejar tu solicitud en lista de espera: no tienes que pagar ni asumir compromiso. ¿Quieres que lo haga?';
  const t2 = f(T2, [T1], { mensajeHuesped: 'No, no muchas gracias' }).texto;
  assert.doesNotMatch(t2, nada, t2);
  const t3 = f(T3, [T1, t2], { mensajeHuesped: 'Estoy buscando algo más económico. Máximo 1800000' }).texto;
  assert.doesNotMatch(t3, nada, t3);
  const t4 = f(T4, [T1, t2, t3], { mensajeHuesped: 'Bueno gracias' }).texto;
  assert.doesNotMatch(t4, nada, t4);
  assert.ok(t4.trim());
});

test('voz (paridad): la misma regla en palabras', () => {
  assert.match(voz.NO_REPETIR_VOZ, /oración idéntica/i);
  assert.match(voz.NO_REPETIR_VOZ, /ofrece la lista de espera/i);
  assert.match(voz.NO_REPETIR_VOZ, /aunque la persona haya preguntado/i);
  assert.doesNotMatch(voz.NO_REPETIR_VOZ, /se dicen UNA sola vez por conversación/);
});
