'use strict';

// Enrutador de interpretacion y ejecutor real -- BLOQUE C, secciones F/G/H.
//
// Dos cosas se prueban con mas insistencia que el resto:
//   1. que TODA duda termine en legacy;
//   2. que lo devuelto no lleve ni una clave de mas, porque
//      publicInterpretation() reenvia al PMS todo lo que no sea `_fallback`,
//      `_error_code` o `_dependency`.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createInterpretationRouter, PMS_INTERPRETATION_FIELDS } = require('../lib/pilot/llm/interpretation-router.js');
const { createPmsToolExecutor } = require('../lib/pilot/llm/pms-executor.js');

const TEST_PHONE = '573146892662';
const ON = { NEW_LLM_CONVERSATIONAL_ROUTE_ENABLED: 'true',
  NEW_LLM_CONVERSATIONAL_ROUTE_PHONES: TEST_PHONE };

const silencio = { log() {}, warn() {}, error() {} };

function legacySpy(result = { language: 'es', _fallback: false }) {
  const calls = [];
  return {
    calls,
    interpret: async (args) => { calls.push(args); return result; },
    present: async () => ({}), redact: async () => ({}), structured: async () => ({})
  };
}

// Proveedor que responde sin pedir tools: basta para el contrato del enrutador.
function providerThatAnswers(output) {
  return { name: 'openai', model: 'modelo-de-prueba',
    structured: async () => ({ output, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } }) };
}

const V2_MINIMO = {
  intent: 'search', language: 'es',
  stay: {
    arrival: { kind: 'exact', date: '2026-10-15', precision: 'day', confidence: 0.9 },
    duration: { nights: 90, kind: 'exact', confidence: 0.9 },
    guests: { total: 2, confidence: 0.9 }
  },
  references: [], budget: { amount_cop: null, period: 'absent' },
  preferences: [], requirements: [], knowledge_topics: [], corrections: [],
  ambiguity: [], unmapped_meaning: [], requests_human: false, exception_request: false
};

test('con la ruta apagada, contesta la legacy y no se toca el proveedor', async () => {
  const legacy = legacySpy();
  const provider = { name: 'openai', structured: async () => { throw new Error('no debe llamarse'); } };
  const router = createInterpretationRouter({ legacyAi: legacy, provider, pmsClient: {}, env: {}, logger: silencio });

  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });
  assert.equal(legacy.calls.length, 1);
});

test('un telefono fuera de la lista va a legacy aunque la ruta este encendida', async () => {
  const legacy = legacySpy();
  const provider = { name: 'openai', structured: async () => { throw new Error('no debe llamarse'); } };
  const router = createInterpretationRouter({ legacyAi: legacy, provider, pmsClient: {}, env: ON, logger: silencio });

  await router.interpret({ text: 'hola', phone: '573001112233', today: '2026-09-22', context: {} });
  assert.equal(legacy.calls.length, 1);
});

test('con el telefono autorizado, interpreta por la ruta nueva', async () => {
  const legacy = legacySpy();
  const router = createInterpretationRouter({ legacyAi: legacy, provider: providerThatAnswers(V2_MINIMO),
    pmsClient: { conversationalTool: async () => ({ status: 'ok' }) }, env: ON, logger: silencio });

  const out = await router.interpret({ text: 'tres meses desde el 15 de octubre',
    phone: TEST_PHONE, today: '2026-09-22', context: {} });

  assert.equal(legacy.calls.length, 0, 'la legacy no debe intervenir');
  assert.equal(out.nights, 90);
  assert.equal(out.guests, 2);
  assert.equal(out._fallback, false);
});

test('no devuelve NI UNA clave que no devuelva tambien la legacy', async () => {
  const router = createInterpretationRouter({ legacyAi: legacySpy(), provider: providerThatAnswers(V2_MINIMO),
    pmsClient: { conversationalTool: async () => ({ status: 'ok' }) }, env: ON, logger: silencio });

  const out = await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });

  // Trazas, uso, v2 y confirmacion son observabilidad: van al log. Si
  // aparecieran aqui, viajarian al PMS como si fueran interpretacion.
  for (const prohibida of ['tool_trace', 'usage', 'v2', 'shadow', 'confirmation',
    'context_meta', 'iterations', 'latency_ms', 'ok']) {
    assert.ok(!(prohibida in out), `no debe viajar al PMS: ${prohibida}`);
  }
});

test('si el proveedor falla, responde la legacy y el huesped no se entera', async () => {
  const legacy = legacySpy();
  const provider = { name: 'openai', structured: async () => { throw Object.assign(new Error('boom'), { code: 'timeout' }); } };
  const router = createInterpretationRouter({ legacyAi: legacy, provider,
    pmsClient: { conversationalTool: async () => ({ status: 'ok' }) }, env: ON, logger: silencio });

  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });
  assert.equal(legacy.calls.length, 1);
});

test('si el proveedor no esta configurado, responde la legacy', async () => {
  const legacy = legacySpy();
  const router = createInterpretationRouter({ legacyAi: legacy, provider: null,
    pmsClient: {}, env: ON, logger: silencio });

  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });
  assert.equal(legacy.calls.length, 1);
});

test('sin instancia legacy no arranca: es un fallo de arranque, no de un turno', () => {
  assert.throws(() => createInterpretationRouter({ legacyAi: null, provider: null, pmsClient: {} }),
    /legacy_ai_required/);
});

// --- ejecutor real ---------------------------------------------------------

test('el ejecutor rechaza una action command sin tocar la red', async () => {
  let llamado = false;
  const executor = createPmsToolExecutor({
    pmsClient: { conversationalTool: async () => { llamado = true; return { status: 'ok' }; } },
    logger: silencio
  });

  const r = await executor('prepare_pre_reservation', {});
  assert.equal(r.status, 'not_authorized');
  assert.equal(llamado, false, 'no debe salir un solo paquete');
});

test('la ruta nueva pasa a las tools las propuestas de la conversacion (proposal_snapshot), no las del modelo', async () => {
  const vistos = [];
  let n = 0;
  const provider = { name: 'openai', model: 'modelo-de-prueba', structured: async () => (++n === 1
    ? { output: null, tool_calls: [{ id: 't1', name: 'check_availability', arguments: { arrival_date: '2026-10-10', nights: 30, proposal_snapshot: { proposal_ids: [999] } }, _raw: {} }], usage: {}, meta: {} }
    : { output: V2_MINIMO, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } }) };
  const router = createInterpretationRouter({ legacyAi: legacySpy(), provider,
    pmsClient: { conversationalTool: async (tool, args, context) => { vistos.push({ tool, context }); return { status: 'ok', data: {} }; } },
    env: ON, logger: silencio });
  const snapshot = { proposal_ids: [11, 12] };
  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: { proposal_snapshot: snapshot } });
  assert.equal(vistos.length, 1);
  assert.deepEqual(vistos[0].context, { as_of: '2026-09-22', proposal_snapshot: snapshot });
  // Sin propuestas en la conversacion: null explicito.
  vistos.length = 0; n = 0;
  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });
  assert.equal(vistos[0].context.proposal_snapshot, null);
});

// TRAMO DE RESERVA PARTIDA (PMS, 2026-11-19, punto 28): el lead del turno viaja solo a las tools.
test('el lead del contexto del PMS va a las tools como tramo_lead_id y nunca a la legacy ni al modelo', async () => {
  const vistos = [];
  let n = 0;
  const pedidos = [];
  const provider = { name: 'openai', model: 'modelo-de-prueba', structured: async (req) => { pedidos.push(JSON.stringify(req)); return (++n === 1
    ? { output: null, tool_calls: [{ id: 't1', name: 'quote_stay', arguments: { arrival_date: '2026-11-24', nights: 1 }, _raw: {} }], usage: {}, meta: {} }
    : { output: V2_MINIMO, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } }); } };
  const router = createInterpretationRouter({ legacyAi: legacySpy(), provider,
    pmsClient: { conversationalTool: async (tool, args, context) => { vistos.push({ tool, context }); return { status: 'ok', data: {} }; } },
    env: ON, logger: silencio });
  await router.interpret({ text: 'sí, la noche del 24 en el 210', phone: TEST_PHONE, today: '2026-11-19', context: { lead_id: 285 } });
  assert.equal(vistos[0].context.tramo_lead_id, 285);
  assert.ok(pedidos.every((p) => !p.includes('285')), 'el modelo no ve el lead');
  // La legacy tampoco lo recibe.
  const legacy = legacySpy();
  const apagada = createInterpretationRouter({ legacyAi: legacy, provider, pmsClient: {}, env: {}, logger: silencio });
  await apagada.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-11-19', context: { lead_id: 285, x: 1 } });
  assert.deepEqual(legacy.calls[0].context, { x: 1 });
});

// CASO-0569 t13 / CASO-0165 t10 (r4b; paridad dominio 25 con la llamada, call-manager.js): el chat
// manda el lead como lead_id a check_availability y quote_stay (reserva propia, salida fijada,
// excepciones por lead); a get_policy y search_commercial_knowledge no (siguen como hoy).
test('chat: check_availability y quote_stay reciben lead_id del PMS; las demás tools no', async () => {
  const vistos = [];
  let n = 0;
  const llamadas = [
    { id: 't1', name: 'check_availability', arguments: { arrival_date: '2026-12-10', nights: 3, guests: 1 }, _raw: {} },
    { id: 't2', name: 'quote_stay', arguments: { arrival_date: '2026-12-10', nights: 3 }, _raw: {} },
    { id: 't3', name: 'get_policy', arguments: { policy_key: 'salida_late_checkout_v1' }, _raw: {} },
    { id: 't4', name: 'search_commercial_knowledge', arguments: { topics: ['parking'] }, _raw: {} }
  ];
  const pedidos = [];
  const provider = { name: 'openai', model: 'modelo-de-prueba', structured: async (req) => { pedidos.push(JSON.stringify(req)); return (++n === 1
    ? { output: null, tool_calls: llamadas, usage: {}, meta: {} }
    : { output: V2_MINIMO, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } }); } };
  const router = createInterpretationRouter({ legacyAi: legacySpy(), provider,
    pmsClient: { conversationalTool: async (tool, args, context) => { vistos.push({ tool, args, context }); return { status: 'ok', data: {} }; } },
    env: ON, logger: silencio });
  await router.interpret({ text: 'quiero correr mis fechas al 10', phone: TEST_PHONE, today: '2026-12-02', context: { lead_id: 440 } });
  const por = Object.fromEntries(vistos.map((v) => [v.tool, v]));
  assert.equal(por.check_availability.context.lead_id, 440);
  assert.equal(por.check_availability.context.tramo_lead_id, 440);
  assert.equal(por.quote_stay.context.lead_id, 440);
  assert.equal(por.get_policy.context.lead_id, undefined);
  assert.equal(por.search_commercial_knowledge.context.lead_id, undefined);
  // El lead nunca va como argumento ni al modelo.
  assert.ok(vistos.every((v) => !('lead_id' in (v.args || {}))));
  assert.ok(pedidos.every((p) => !p.includes('440')), 'el modelo no ve el lead');
  // Revisión P2-4: la instrucción de reserva propia escrita para la llamada (pedir_persona) no llega al
  // intérprete del chat; el dato reserva_propia sí.
  vistos.length = 0; n = 0; pedidos.length = 0;
  const router2 = createInterpretationRouter({ legacyAi: legacySpy(), provider: { ...provider, structured: async (req) => { pedidos.push(JSON.stringify(req)); return (++n === 1
      ? { output: null, tool_calls: [llamadas[0]], usage: {}, meta: {} }
      : { output: V2_MINIMO, tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 } }); } },
    pmsClient: { conversationalTool: async () => ({ status: 'ok', data: { available: [], reserva_propia: { reserva_id: 7, apartment_code: 'LF-904' } },
      instruccion: 'Si quiere cambiar las fechas de su reserva, usa pedir_persona con motivo "cambio de fechas: "' }) },
    env: ON, logger: silencio });
  await router2.interpret({ text: 'quiero correr mis fechas', phone: TEST_PHONE, today: '2026-12-02', context: { lead_id: 440 } });
  assert.ok(pedidos.length >= 2);
  assert.ok(!pedidos[1].includes('pedir_persona'), 'el intérprete del chat no recibe la orden de la llamada');
  assert.ok(pedidos[1].includes('SU PROPIA reserva') && pedidos[1].includes('LF-904'));
  // Sin lead en el contexto: ninguna tool recibe lead_id.
  n = 0;
  vistos.length = 0; n = 0;
  await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-12-02', context: {} });
  assert.ok(vistos.length > 0 && vistos.every((v) => v.context.lead_id === undefined));
});

test('el ejecutor pasa el contexto del llamante, no el del modelo', async () => {
  let visto = null;
  const executor = createPmsToolExecutor({
    pmsClient: { conversationalTool: async (tool, args, context) => { visto = { tool, args, context }; return { status: 'ok' }; } },
    context: { as_of: '2026-09-22' }, logger: silencio
  });

  // El modelo intenta colar su propio `as_of` como argumento.
  await executor('quote_stay', { nights: 90, as_of: '2030-01-01' });
  assert.equal(visto.context.as_of, '2026-09-22');
  assert.equal(visto.tool, 'quote_stay');
});

test('un cliente sin puente no arranca', () => {
  assert.throws(() => createPmsToolExecutor({ pmsClient: {} }),
    /pms_client_without_conversational_bridge/);
});

// EL CONTRATO CON pms-lite, atado a su fuente.
//
// commercialInterpretationSchema es `.strict()`: una clave de mas rechaza el
// turno entero con 400. projectToLegacyInterpretation() adjunta `_v2` para
// observabilidad y publicInterpretation() no lo retira, asi que sin el filtro
// el PRIMER mensaje del telefono de prueba habria sido rechazado.
//
// Esta prueba lee el esquema del PMS en el disco. Si alguien cambia alli el
// contrato, falla aqui -- que es exactamente lo que debe pasar.
test('lo devuelto encaja EXACTAMENTE con el esquema estricto del PMS', async () => {
  const fs = require('node:fs');
  // Experimento (2026-09-24): la ruta del PMS se puede fijar por entorno --
  // el experimento vive en otro worktree -- y del bloque se retiran los
  // z.object() ANIDADOS antes de escanear: sus claves internas (field,
  // adults, status...) no son campos del contrato.
  const raiz = process.env.M0_PMS_SOURCE_ROOT || 'D:/DESARROLLOS/_WORKTREES/llm-pms';
  // El esquema se mudo en el PMS (CASO-0694 t54); la ruta vieja queda de respaldo para checkouts anteriores.
  const nueva = `${raiz}/src/modules/supervised-pilot/cami/conocimiento_y_contexto/part_1.js`;
  const ruta = fs.existsSync(nueva) ? nueva : `${raiz}/src/modules/supervised-pilot/m0-closed-pilot.service.js`;
  if (!fs.existsSync(ruta)) return; // el checkout del PMS puede no estar presente

  const fuente = fs.readFileSync(ruta, 'utf8');
  const desde = fuente.indexOf('const commercialInterpretationSchema');
  const finExterno = desde + fuente.slice(desde).search(/^\}\)\.strict\(\)/m); // cierre EXTERNO (columna 0), no el de un objeto anidado
  let bloque = fuente.slice(desde, finExterno);
  for (let i = 0; i < 5; i += 1) bloque = bloque.replace(/z\.object\(\{(?:[^{}]|\{[^{}]*\})*\}\)/g, 'z.object(...)');
  const declarados = [];
  const patron = /([a-z_]+)\s*:\s*z\./g;
  let encontrado;
  while ((encontrado = patron.exec(bloque)) !== null) declarados.push(encontrado[1]);

  assert.deepEqual(declarados.slice().sort(), PMS_INTERPRETATION_FIELDS.slice().sort(),
    'la lista del enrutador se desincronizo del esquema real del PMS');

  const router = createInterpretationRouter({ legacyAi: legacySpy(), provider: providerThatAnswers(V2_MINIMO),
    pmsClient: { conversationalTool: async () => ({ status: 'ok' }) }, env: ON, logger: silencio });
  const out = await router.interpret({ text: 'hola', phone: TEST_PHONE, today: '2026-09-22', context: {} });

  const sobran = Object.keys(out).filter((k) => !PMS_INTERPRETATION_FIELDS.includes(k)
    && !['_fallback', '_error_code', '_dependency'].includes(k));
  assert.deepEqual(sobran, [], 'estas claves harian que el PMS rechace el turno');
});
