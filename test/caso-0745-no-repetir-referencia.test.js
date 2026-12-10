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
  // Vuelta 6 (cambio intencional): una oración con otra redacción y la cifra ya no se quita (repetir una cifra en una
  // oración nueva es aceptable); lo que se quita es la oferta de la lista. El cierre de una línea sale con el mismo
  // párrafo idéntico (ver caso-0745-no-repetir-vuelta6.test.js).
  const r = sinTextosFijosRepetidos(T2, [T1], { mensajeHuesped: 'No, no muchas gracias' });
  sinEspera(r.texto);
  // Vuelta 7: T2 era todo el bloque (más una cortesía): se quita y sale el texto aprobado por José.
  assert.equal(r.texto, '¿Te busco otras fechas u otro apartamento?');
  // La primera oración de T1 («Perfecto, sería para una persona… 360 noches») no es del bloque y se queda.
  const c = sinTextosFijosRepetidos(T1, [T1], { mensajeHuesped: 'No, no muchas gracias' });
  assert.match(c.texto, /360 noches/);
  assert.doesNotMatch(c.texto, /referencia|reservable/i);
});

test('reproducción completa: la referencia sale una vez y los turnos 2, 3 y 4 no la repiten', () => {
  const enviados = [T1];
  const t2 = sinTextosFijosRepetidos(T2, enviados, { mensajeHuesped: 'No, no muchas gracias' }).texto;
  // Vuelta 6: la historia es lo que Cami ENVIÓ en producción (la oferta de T2 ya había salido antes del arreglo): 2 ofertas.
  enviados.push(T2);
  const t3 = sinTextosFijosRepetidos(T3, enviados, { mensajeHuesped: 'Estoy buscando algo más económico. Máximo 1800000' }).texto;
  enviados.push(t3);
  const t4 = sinTextosFijosRepetidos(T4, enviados, { mensajeHuesped: 'Bueno gracias' }).texto;
  // Vuelta 6 (cambio intencional): con redacciones distintas la cifra en una oración nueva se queda; lo que no se repite
  // es la oferta de la lista de espera (t2 por el rechazo; t3 y t4 por haberse ofrecido 2 veces o cerrado).
  for (const t of [t2, t3, t4]) { sinEspera(t); assert.ok(t.trim().length > 0); }
  assert.match(t3, /econ[oó]mic/i, 'lo útil del turno (entendió que busca algo más económico) se conserva');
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
  // Vuelta 7: el bloque ya salió (T1 trae la referencia y la oferta): la oferta no se repite; si no queda nada, sale el texto aprobado.
  assert.equal(sinTextosFijosRepetidos(oferta, [T1], { mensajeHuesped: 'ok' }).texto, '¿Te busco otras fechas u otro apartamento?');
  // TEO-COLA #66: una oferta sola ya hecha UNA vez (sin la tarifa de referencia en el mismo mensaje) se deja.
  assert.match(sinTextosFijosRepetidos(oferta, ['Hola, te anoto en la lista de espera sin pago ni compromiso.'], { mensajeHuesped: 'ok' }).texto, /te anoto/i);
});

test('mayúsculas y tildes no cambian el reconocimiento', () => {
  const r = sinTextosFijosRepetidos('LA TARIFA DE REFERENCIA ES $3.536.000 AL MES. Dime si quieres ver otra zona.', ['la tarifa de referencia es $3.536.000 al mes. Si quieres te anoto en la lista de espera.'], { mensajeHuesped: 'mmm' });
  assert.doesNotMatch(r.texto, /REFERENCIA/);
  assert.match(r.texto, /otra zona/);
});

// ---- Vuelta 2 (auditor externo, 10-dic): sus 4 casos en rojo con f5ecb00. Historial: Cami ya dijo la tarifa
// de referencia ($3.536.000, enero) y ofreció la lista de espera una vez (T1); la persona sigue preguntando.
const CIERRE = /gracias por escribirnos|cuando quieras volver|quedo atenta/i;

test('auditor 1: «¿y el LF-305?» → la tarifa NUEVA del LF-305 sale (otra cifra, otro apartamento)', () => {
  const borrador = 'Para LF-305 la tarifa de referencia actual es $4.100.000 al mes. Si quieres, te anoto en la lista de espera.';
  const r = sinTextosFijosRepetidos(borrador, [T1], { mensajeHuesped: '¿y el LF-305?' });
  assert.match(r.texto, /\$4\.100\.000/, r.texto);
  assert.match(r.texto, /LF-305/);
});

test('auditor 2: «y para marzo?» → sale la tarifa de marzo, no una despedida', () => {
  const borrador = 'Para marzo la tarifa de referencia es $3.600.000 al mes.';
  const r = sinTextosFijosRepetidos(borrador, [T1], { mensajeHuesped: 'y para marzo?' });
  assert.match(r.texto, /\$3\.600\.000/, r.texto);
  assert.doesNotMatch(r.texto, CIERRE);
});

test('auditor 3: «no gracias, mejor para febrero» → sale la tarifa de febrero, no una despedida', () => {
  const borrador = 'Para febrero la tarifa de referencia es $3.500.000 al mes. Te anoto en la lista de espera para esas fechas, sin pago ni compromiso.';
  const r = sinTextosFijosRepetidos(borrador, [T1], { mensajeHuesped: 'no gracias, mejor para febrero' });
  assert.match(r.texto, /\$3\.500\.000/, r.texto);
  assert.doesNotMatch(r.texto, CIERRE);
});

test('auditor 4: «no gracias, ¿y tienen parqueadero?» → sale la respuesta del parqueadero, no una despedida', () => {
  for (const borrador of [
    'Sí, el edificio tiene parqueadero… La tarifa de referencia sigue siendo la que te conté.',
    'Sí, el edificio tiene parqueadero para carro y moto, sin costo adicional. La tarifa de referencia sigue siendo la que te conté.'
  ]) {
    const r = sinTextosFijosRepetidos(borrador, [T1], { mensajeHuesped: 'no gracias, ¿y tienen parqueadero?' });
    assert.match(r.texto, /parqueadero/, r.texto);
    assert.doesNotMatch(r.texto, CIERRE);
  }
});

test('vuelta 2: la MISMA cifra para OTRO apartamento u otro mes no es «ya dicha»', () => {
  const otroApto = 'Para el LF-412 la tarifa de referencia de hoy es $3.536.000 al mes.';
  assert.match(sinTextosFijosRepetidos(otroApto, [T1], { mensajeHuesped: 'y el 412?' }).texto, /LF-412.*\$3\.536\.000/);
  const otroMes = 'Para llegar en junio la tarifa de referencia de hoy es $3.536.000 al mes.';
  assert.match(sinTextosFijosRepetidos(otroMes, [T1], { mensajeHuesped: 'y en junio?' }).texto, /junio.*\$3\.536\.000/);
});

test('vuelta 2: si todo lo del borrador ya se dijo y la persona NO rechazó, no hay despedida: remite y deja un paso', () => {
  // Vuelta 6: el mismo párrafo ya enviado dos veces: todo es repetido, no hay rechazo ni pregunta → remite.
  const r = sinTextosFijosRepetidos(T1.split('360 noches. ')[1], [T1, T1], { mensajeHuesped: 'mmm ok, déjame pensarlo' });
  assert.doesNotMatch(r.texto, CIERRE);
  sinReferencia(r.texto); sinEspera(r.texto);
  assert.match(r.texto, /\?/, r.texto);
});

test('vuelta 2: «no» dentro de una pregunta no es rechazo total', () => {
  const borrador = 'Entiendo. La tarifa de REFERENCIA de hoy es $3.536.000 al mes. El apartamento sí admite mascotas pequeñas.';
  const r = sinTextosFijosRepetidos(borrador, [T1], { mensajeHuesped: 'no gracias, pero admiten mascotas?' });
  assert.match(r.texto, /mascotas/, r.texto);
  assert.doesNotMatch(r.texto, CIERRE);
  sinReferencia(r.texto);
});

// ---- Vuelta 3 (auditor externo R2, 10-dic): sus 4 casos en rojo con feaace3.
const P1 = 'Para LF-309 la tarifa de referencia actual es $3.500.000 al mes. No es una cotización reservable. Si quieres, te anoto en la lista de espera, sin pago ni compromiso.';
const P2 = 'La tarifa de referencia de hoy para LF-309 es $3.500.000 al mes. Si quieres te anoto en la lista de espera.';
const AFIRMA_VIGENTE = /sigue igual|sigue en pie/i;

test('auditor R2 caso 7: acepta la lista tras 2 ofertas → la confirmación sale', () => {
  const r = sinTextosFijosRepetidos('Listo, te anoto en la lista de espera. Te escribimos primero apenas haya disponibilidad.', [P1, P2], { mensajeHuesped: 'si, por favor' });
  assert.match(r.texto, /te anoto en la lista de espera/i, r.texto);
  assert.doesNotMatch(r.texto, AFIRMA_VIGENTE);
});

test('auditor R2 caso 8: «dale, hagámoslo» → la confirmación sale', () => {
  const r = sinTextosFijosRepetidos('Perfecto, te anoto en la lista de espera.', [P1, P2], { mensajeHuesped: 'dale, hagámoslo' });
  assert.match(r.texto, /te anoto en la lista de espera/i, r.texto);
});

test('auditor R2 caso 1: «¿y uno más grande?» → sale la cifra en palabras («4,1 millones»), sin «sigue igual»', () => {
  const r = sinTextosFijosRepetidos('Para uno más grande la tarifa de referencia es de 4,1 millones al mes.', [P1], { mensajeHuesped: 'y uno mas grande?' });
  assert.match(r.texto, /4,1 millones/, r.texto);
  assert.doesNotMatch(r.texto, AFIRMA_VIGENTE);
  const r2 = sinTextosFijosRepetidos('Para uno más grande la tarifa de referencia es de tres millones y medio al mes.', [P1], { mensajeHuesped: 'y uno mas grande?' });
  assert.match(r2.texto, /tres millones y medio/, r2.texto);
});

test('auditor R2 caso 6: «¿sigue igual?» y la tarifa ya no aplica → sale lo que dice el borrador, no «sigue igual»', () => {
  const r = sinTextosFijosRepetidos('Esa tarifa de referencia ya no aplica, los precios se actualizan esta semana.', [P1], { mensajeHuesped: 'sigue igual?' });
  assert.match(r.texto, /ya no aplica/, r.texto);
  assert.doesNotMatch(r.texto, AFIRMA_VIGENTE);
});

test('vuelta 3: lo que sale cuando todo ya se dijo y no hay rechazo nunca afirma que la tarifa sigue vigente (texto pendiente de José)', () => {
  const r = sinTextosFijosRepetidos(T1.split('360 noches. ')[1], [T1, T1], { mensajeHuesped: 'mmm ok, déjame pensarlo' });
  assert.doesNotMatch(r.texto, AFIRMA_VIGENTE);
  assert.match(r.texto, /\?/);
});

test('voz (paridad, dominio 25): la misma regla, solo para el bloque «tarifa de referencia + lista de espera»', () => {
  assert.match(voz.NO_REPETIR_VOZ, /SOLO para el bloque/);
  assert.match(voz.NO_REPETIR_VOZ, /no gracias/i);
  // (sin la palabra «apartamento»: esta instrucción también la usan las Camis de otros negocios)
  assert.match(voz.NO_REPETIR_VOZ, /Te busco otras fechas u otra opción/);
  assert.match(voz.NO_REPETIR_VOZ, /dirección, horarios y confirmaciones/);
});
