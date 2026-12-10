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

// ---- Causa de fondo: el paquete del PMS exige la cifra de referencia y la lista en cada turno ----
const ar = require('../lib/pilot/anti-repeticion');
const BLOQUE = 'Perfecto. Para tu solicitud de 360 noches, la tarifa mensual de referencia de hoy es $3.100.000. Es una tarifa de referencia, no una cotización reservable.\n\n¿Quieres que te anote en la lista de espera?';
const PAQ = () => ({ packet_version: 2, action: 'TARIFA DE REFERENCIA FUERA DE HORIZONTE', deterministic_text: BLOQUE,
  numbers: [{ id: 'referencia.tarifa', label: 'tarifa de REFERENCIA mensual', formatted: '$3.100.000' }], dates: [],
  allowed_moves: ['offer_waitlist', 'ask_one'], action_result: { action: 'TARIFA DE REFERENCIA FUERA DE HORIZONTE', summary: 'ÚNICA pregunta' },
  required_disclosures: [{ id: 'reference_quote', text: 'x' }, { id: 'waitlist_offer', text: 'y' }],
  required_facts: [{ id: 'reference_quote', patterns: ['referencia'] }, { id: 'waitlist_offer', patterns: ['lista de espera'] }] });
const HORA = new Date(Date.now() - 3600 * 1000).toISOString();
const CON_BLOQUE = [{ role: 'guest', text: 'Quiero ir en enero', at: HORA }, { role: 'cami', text: BLOQUE, at: HORA }];
function esc(valido) {
  const validados = [];
  const provider = { model: 'falso', async structured() { return { output: { reply: 'Claro, te cuento lo del parqueadero.', presented_codes: [], send_photos: [] }, usage: null }; } };
  const pms = { async validateAuthorizedResponse(b) { validados.push(b); return valido(b); } };
  return { provider, pms, validados };
}
const corre = (e, packet, guestText, transcript) => writer.resolveWrittenReply({ packet, provider: e.provider, pms: e.pms, guestText, transcript, today: '2026-12-10', logger: { info() {}, error() {} } });
const ids = (p) => (p.required_facts || []).map((f) => f.id);

test('CASO-0745 (1) bloque ya enviado: el paquete validado no exige cifra ni hechos y el respaldo no trae el bloque', async () => {
  const ok = esc(() => ({ valid: true, failure_reasons: [] }));
  const r = await corre(ok, PAQ(), '¿Tienen parqueadero?', CON_BLOQUE);
  assert.equal(r.presentation_source, 'llm_written');
  const v = ok.validados[0].packet;
  assert.deepEqual(ids(v), []);
  assert.deepEqual(v.required_disclosures, []);
  assert.equal(v.numbers.length, 0, 'sin la cifra en el texto, no se exige');
  assert.equal(v.allowed_moves.includes('offer_waitlist'), false);
  assert.doesNotMatch(v.action_result.summary, /ÚNICA/);
  const mal = esc(() => ({ valid: false, failure_reasons: ['x'] }));
  const f = await corre(mal, PAQ(), '¿Tienen parqueadero?', CON_BLOQUE);
  assert.equal(f.text, ar.REMITE_0745);
  assert.equal(f.text, '¿Te busco otras fechas u otro apartamento?');
  assert.doesNotMatch(f.text, /referencia|lista de espera|\$/i);
});

test('CASO-0745 (1b) si el borrador trae la cifra, vuelve exacta y con su hecho de referencia', async () => {
  const e = esc(() => ({ valid: true, failure_reasons: [] }));
  e.provider.structured = async () => ({ output: { reply: 'Sigue en $3.100.000 al mes.', presented_codes: [], send_photos: [] }, usage: null });
  await corre(e, PAQ(), 'ok y el parqueadero?', CON_BLOQUE);
  assert.deepEqual(e.validados[0].packet.numbers.map((n) => n.formatted), ['$3.100.000']);
  assert.deepEqual(ids(e.validados[0].packet), ['reference_quote']);
});

test('CASO-0745 (2) «no gracias» tras el bloque: despedida, sin tarifa ni lista', async () => {
  for (const t of ['No gracias', 'no, gracias', 'No']) {
    const mal = esc(() => ({ valid: false, failure_reasons: ['x'] }));
    const f = await corre(mal, PAQ(), t, CON_BLOQUE);
    assert.equal(f.text, ar.DESPEDIDA_0745, t);
    assert.doesNotMatch(f.text, /referencia|lista de espera|\$/i);
  }
  const ok = esc(() => ({ valid: true, failure_reasons: [] }));
  await corre(ok, PAQ(), 'No gracias', CON_BLOQUE);
  assert.match(ok.validados[0].packet.action_result.summary, /ejemplo para el modelo/);
  assert.deepEqual(ids(ok.validados[0].packet), []);
});

test('CASO-0745 (3) «¿cuánto era?» o «me repites el valor»: la cifra y los hechos siguen obligatorios', async () => {
  for (const t of ['¿Cuánto era?', 'me repites el valor', '¿cuál es la tarifa?', 'me recuerdas el valor']) {
    const ok = esc(() => ({ valid: true, failure_reasons: [] }));
    await corre(ok, PAQ(), t, CON_BLOQUE);
    const v = ok.validados[0].packet;
    assert.deepEqual(ids(v), ['reference_quote', 'waitlist_offer'], t);
    assert.deepEqual(v.numbers.map((n) => [n.formatted, n.required]), [['$3.100.000', undefined]], t);
  }
});

test('CASO-0745 (4) primera vez (sin bloque en 24 h) o bloque de hace más de un día: todo igual que hoy', async () => {
  const viejo = [{ role: 'cami', text: BLOQUE, at: new Date(Date.now() - 30 * 3600 * 1000).toISOString() }];
  for (const tr of [[], viejo]) {
    const p = PAQ();
    assert.equal(ar.paqueteSinReferenciaYaDada(p, { guestText: 'Quiero ir en enero', transcript: tr }), p);
    const mal = esc(() => ({ valid: false, failure_reasons: ['x'] }));
    const f = await corre(mal, p, 'Quiero ir en enero', tr);
    assert.equal(f.text, BLOQUE);
  }
  const otra = { ...PAQ(), action: 'PROPUESTA PRESENTADA' };
  assert.equal(ar.paqueteSinReferenciaYaDada(otra, { guestText: 'no gracias', transcript: CON_BLOQUE }), otra);
});

test('CASO-0745 (3b) rechazos reales del lead 524 y cierres relajan; «¿cuánto era?» no', () => {
  for (const t of ['No, no muchas gracias', 'no muchas gracias', 'bueno gracias', 'Bueno, gracias', 'gracias, por ahora no']) {
    const p = PAQ();
    const r = ar.paqueteSinReferenciaYaDada(p, { guestText: t, transcript: CON_BLOQUE });
    assert.notEqual(r, p, t);
    assert.equal(r.deterministic_text, ar.DESPEDIDA_0745, t);
  }
  const p2 = PAQ();
  assert.notEqual(ar.paqueteSinReferenciaYaDada(p2, { guestText: 'la tarifa me parece alta', transcript: CON_BLOQUE }), p2);
  for (const t of ['¿cuánto era?', 'cuanto era', 'me repites el valor', 'me recuerdas la tarifa', 'la tarifa?']) {
    const p = PAQ();
    assert.equal(ar.paqueteSinReferenciaYaDada(p, { guestText: t, transcript: CON_BLOQUE }), p, t);
  }
});

test('CASO-0745 (3c) cierre suave solo si el último mensaje de Cami no terminó en pregunta', () => {
  const con = (texto) => [{ role: 'cami', text: BLOQUE, at: HORA }, { role: 'cami', text: texto, at: new Date(Date.now() - 1800 * 1000).toISOString() }];
  const pregunta = con('¿Te anoto?');
  const p = PAQ();
  // Con el bloque ya enviado pero el último mensaje en pregunta, "dale, gracias" no es cierre: tampoco se relaja por "ya enviado" si no hay bloque.
  const soloPregunta = [{ role: 'cami', text: '¿Te anoto?', at: HORA }];
  assert.equal(ar.paqueteSinReferenciaYaDada(p, { guestText: 'dale, gracias', transcript: soloPregunta }), p);
  const rel = ar.paqueteSinReferenciaYaDada(PAQ(), { guestText: 'dale, gracias', transcript: pregunta });
  assert.notEqual(rel.deterministic_text, ar.DESPEDIDA_0745, 'con pregunta al final no es despedida');
  const sinPregunta = con('Listo, quedó anotado.');
  for (const t of ['listo, gracias', 'dale, gracias', 'vale, gracias', 'ok gracias', 'perfecto gracias']) {
    assert.equal(ar.paqueteSinReferenciaYaDada(PAQ(), { guestText: t, transcript: sinPregunta }).deterministic_text, ar.DESPEDIDA_0745, t);
  }
  for (const t of ['no', 'no gracias', 'no muchas gracias', 'gracias, por ahora no', 'bueno gracias']) {
    assert.equal(ar.paqueteSinReferenciaYaDada(PAQ(), { guestText: t, transcript: pregunta }).deterministic_text, ar.DESPEDIDA_0745, t);
  }
});

// ---- Pedidos del auditor externo (10-dic 1:25 p. m.) ----
test('CASO-0745 (5) estadía o apartamento NUEVO con cifra distinta: la tarifa nueva sigue obligatoria', async () => {
  const nuevo = () => ({ ...PAQ(), deterministic_text: BLOQUE.replace('$3.100.000', '$4.800.000'),
    numbers: [{ id: 'referencia.tarifa', label: 'tarifa de REFERENCIA mensual', formatted: '$4.800.000' }] });
  for (const t of ['Mejor del 1 de marzo al 30 de junio de 2028', 'y para el LF-510 en esas fechas', 'Entonces para dos meses desde abril de 2028', 'Y un apartamento de dos habitaciones']) {
    const p = nuevo();
    assert.equal(ar.paqueteSinReferenciaYaDada(p, { guestText: t, transcript: CON_BLOQUE }), p, t);
  }
  const mal = esc(() => ({ valid: false, failure_reasons: ['x'] }));
  const f = await corre(mal, nuevo(), 'Mejor del 1 de marzo al 30 de junio de 2028', CON_BLOQUE);
  assert.match(f.text, /\$4\.800\.000/);
  assert.deepEqual(ids(mal.validados[0].packet), ['reference_quote', 'waitlist_offer']);
});

test('CASO-0745 (6) un «no» a OTRA pregunta de Cami no la despide', () => {
  const tras = (q) => [...CON_BLOQUE, { role: 'guest', text: '¿Tienen parqueadero?', at: HORA }, { role: 'cami', text: q, at: new Date(Date.now() - 1800 * 1000).toISOString() }];
  for (const [q, t] of [['Sí, hay parqueadero. ¿Viajas con mascota?', 'No'], ['Claro. ¿Necesitas factura a nombre de empresa?', 'no'], ['¿Tus fechas son fijas?', 'No, gracias'], ['¿Ya conoces el edificio?', 'ya no']]) {
    assert.notEqual(ar.paqueteSinReferenciaYaDada(PAQ(), { guestText: t, transcript: tras(q) }).deterministic_text, ar.DESPEDIDA_0745, q);
  }
  // A la oferta de la lista, a «¿Te busco otras fechas…?» o sin pregunta final, el «no» sí es rechazo.
  for (const q of ['¿Quieres que te anote en la lista de espera?', ar.REMITE_0745, 'Sí, hay parqueadero.']) {
    assert.equal(ar.paqueteSinReferenciaYaDada(PAQ(), { guestText: 'No', transcript: tras(q) }).deterministic_text, ar.DESPEDIDA_0745, q);
  }
});
