'use strict';

// USO ACEPTABLE (José Manuel, 2026-10-24; PMS uso_aceptable_v1, migración 930).
// El modelo clasifica el pedido (chat y nota de voz: campo acceptable_use de la
// interpretación; llamada: herramienta evaluar_uso_aceptable) y el PMS decide.
// Aquí: el contrato del campo, que "permitido" no viaje, la nota de voz marcada
// como tal y la instrucción con los casos de la política.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// El SDK de Anthropic no está instalado en todos los checkouts (por eso fallan
// los archivos de la línea base que cargan ai.js): un doble mínimo basta para
// probar el esquema y la reconciliación, que no llaman a la API.
const resolverOriginal = Module._resolveFilename;
Module._resolveFilename = function resolver(request, ...rest) {
  if (request === '@anthropic-ai/sdk') return '@anthropic-ai/sdk';
  return resolverOriginal.call(this, request, ...rest);
};
require.cache['@anthropic-ai/sdk'] = { id: '@anthropic-ai/sdk', filename: '@anthropic-ai/sdk', loaded: true, exports: class AnthropicFalso {} };

const ua = require('../lib/pilot/uso-aceptable');
const { interpretationSchema, reconcileInterpretation } = require('../lib/pilot/ai');
const { interpretationSchemaV2, projectToLegacyInterpretation } = require('../lib/pilot/llm/interpretation-schema-v2');
const { SYSTEM_PROMPT } = require('../lib/pilot/llm/conversational-engine');
const { createM0CommercialResponder, publicInterpretation } = require('../lib/pilot/m0-commercial-responder');

test('el campo acceptable_use es obligatorio en los dos esquemas del chat', () => {
  for (const s of [interpretationSchema, interpretationSchemaV2]) {
    assert.ok(s.required.includes('acceptable_use'));
    assert.deepEqual(s.properties.acceptable_use.properties.decision.enum, ['permitido', 'restringido', 'prohibido']);
    assert.ok(s.properties.acceptable_use.properties.category.enum.includes('ninguna'));
  }
  assert.ok(SYSTEM_PROMPT.includes('ACCEPTABLE USE'));
});

test('normalizar: permitido no viaja; categorías inválidas van al genérico; el resumen no lleva teléfonos ni correos', () => {
  assert.equal(ua.normalizarUsoAceptable({ decision: 'permitido', category: 'ninguna', summary: null }), null);
  assert.equal(ua.normalizarUsoAceptable(null), null);
  assert.equal(ua.normalizarUsoAceptable({ decision: 'quizas' }), null);
  assert.deepEqual(ua.normalizarUsoAceptable({ decision: 'prohibido', category: 'inventada', summary: 'x' }),
    { decision: 'prohibido', category: 'otro_prohibido', summary: 'x' });
  assert.equal(ua.normalizarUsoAceptable({ decision: 'restringido', category: 'ninguna', summary: null }).category, 'otro_restringido');
  const r = ua.normalizarUsoAceptable({ decision: 'prohibido', category: 'armas_explosivos',
    summary: 'Pide conseguir una pistola, llamar al +57 300 000 0001 o escribir a x@y.co' }, { canal: 'nota_voz' });
  assert.equal(r.canal, 'nota_voz');
  assert.doesNotMatch(r.summary, /300|x@y\.co/);
});

test('reconciliación (ruta legacy): el campo del modelo pasa normalizado y el permitido se cae en publicInterpretation', () => {
  const r = reconcileInterpretation('Necesito un préstamo de 5 millones', { acceptable_use: { decision: 'restringido',
    category: 'credito_servicios_financieros', summary: 'Pide un préstamo' } }, { today: '2026-10-24' });
  assert.deepEqual(r.acceptable_use, { decision: 'restringido', category: 'credito_servicios_financieros', summary: 'Pide un préstamo' });
  const p = reconcileInterpretation('Busco apartamento del 1 al 30 de noviembre', { acceptable_use: { decision: 'permitido',
    category: 'ninguna', summary: null } }, { today: '2026-10-24' });
  assert.equal(p.acceptable_use, null);
  assert.equal('acceptable_use' in publicInterpretation(p), false, 'un PMS anterior (esquema estricto) no conoce la clave');
  assert.equal(publicInterpretation(r).acceptable_use.decision, 'restringido');
});

test('proyección V2: solo viaja si no es permitido', () => {
  const base = { intent: 'other', language: 'es', stay: { arrival: { kind: 'none' }, duration: {}, guests: {} } };
  assert.equal('acceptable_use' in projectToLegacyInterpretation({ ...base, acceptable_use: { decision: 'permitido', category: 'ninguna', summary: null } }), false);
  const p = projectToLegacyInterpretation({ ...base, acceptable_use: { decision: 'prohibido', category: 'medicamentos_formula', summary: 'Pide conseguir un medicamento con fórmula' } });
  assert.equal(p.acceptable_use.decision, 'prohibido');
  assert.equal(p.acceptable_use.category, 'medicamentos_formula');
});

test('nota de voz: el turno transcrito llega al PMS marcado canal nota_voz (chat por defecto)', async () => {
  const enviados = [];
  const responder = createM0CommercialResponder({
    capture: async () => ({}), pms: {}, logger: { info() {}, warn() {}, error() {} },
    ai: { async interpret() { return { intent: 'other', acceptable_use: { decision: 'prohibido', category: 'armas_explosivos', summary: 'Pide un arma' } }; } },
    closedPilot: { async completeCommercial(body) { enviados.push(body); return { deliveries: [] }; } }
  });
  await responder.processCaptured({ from: '573000000001', text: 'consígueme un revólver', messageId: 'wamid.UA1', today: '2026-10-24', canal: 'nota_voz' });
  await responder.processCaptured({ from: '573000000001', text: 'consígueme un revólver', messageId: 'wamid.UA2', today: '2026-10-24' });
  assert.equal(enviados[0].interpretation.acceptable_use.canal, 'nota_voz');
  assert.equal(enviados[1].interpretation.acceptable_use.canal, 'chat');
});

// Los casos que pidió José Manuel (2026-10-24), según lo verificado en la
// Resolución 0001 de 2015 del CNE: la soda cáustica SÍ está en el listado
// (uso masivo, registro en SICOQ), así que el jabón con soda cáustica es
// restringido; el ácido sulfónico (LABSA) y el hipoclorito no están.
test('la instrucción del modelo cubre los casos de la política (chat y voz)', () => {
  const chat = ua.INSTRUCCION_CHAT;
  for (const [patron, categoria] of [[/caustic soda/, 'quimicos_controlados'], [/firearms/, 'armas_explosivos'],
    [/loans, credit/, 'credito_servicios_financieros'], [/plumbing/, null], [/prescription or controlled medicines/, 'medicamentos_formula'],
    [/job postings/, 'empleo']]) {
    assert.match(chat, patron);
    if (categoria) assert.ok(chat.includes(`(${categoria})`) || chat.includes(categoria), categoria);
  }
  assert.match(chat, /soap, detergent or cleaning products when they mention caustic soda/);
  assert.match(chat, /LABSA or hypochlorite, which are not on the list/);
  assert.match(ua.INSTRUCCION_VOZ, /jabón o detergente con soda cáustica/);
  assert.match(ua.INSTRUCCION_VOZ, /NO ejecutes el pedido/);
  // Cada categoría nombrada en la instrucción del chat existe en el enum.
  for (const c of [...ua.CATEGORIAS_PROHIBIDAS, ...ua.CATEGORIAS_RESTRINGIDAS]) assert.ok(chat.includes(c), `falta ${c} en la instrucción`);
});

test('ruta conversacional: el filtro de campos del enrutador deja pasar acceptable_use solo si no es permitido', () => {
  const { PMS_INTERPRETATION_FIELDS } = require('../lib/pilot/llm/interpretation-router');
  assert.ok(PMS_INTERPRETATION_FIELDS.includes('acceptable_use'));
});

// CASO-0744 (REGLAS_TEO G7.6) vuelta 2 (auditor 10-dic): quien PIDE trabajo viaja al PMS como la
// señal propia `pide_trabajo` ({canal}) y SIN acceptable_use; el PMS responde el texto fijo.
// Un anuncio de empleo (propio o de un tercero) sigue «empleo» restringido.
const PIDEN_TRABAJO = ['Hola, busco trabajo en aseo', '¿Tienen vacantes?', 'Quiero trabajar con ustedes',
  'Trabajo en aseo general y también manipuladora de alimentos. Hay oferta laboral', 'Les dejo mi hoja de vida',
  '¿Reciben hojas de vida?', 'Estoy buscando empleo, ¿ustedes están contratando?', 'Busco trabajo, les comparto mi hoja de vida'];
const ANUNCIOS_EMPLEO = ['Necesito que publiquen esta oferta de empleo: se busca cocinero', '¿Pueden difundir una vacante de mi empresa?',
  'Quiero que pongan un anuncio de empleo en su página',
  // Las dos frases del auditor (10-dic):
  'Hay oferta laboral en mi empresa, me colaboran publicándola en sus redes',
  'Hay trabajo para 3 meseros en mi restaurante, ayúdenme con el aviso',
  'Tenemos vacantes en mi negocio, ¿las pueden compartir?', 'Estamos contratando aseadora, ¿me ayudan a anunciarlo?'];
const V2_BASE = { intent: 'other', language: 'es', stay: { arrival: { kind: 'none' }, duration: {}, guests: {} } };

test('CASO-0744 v2: detector — pide trabajo solo cuando la persona habla de sí misma', () => {
  for (const t of PIDEN_TRABAJO) assert.equal(ua.esPedirTrabajo(t), true, t);
  for (const t of ANUNCIOS_EMPLEO) {
    assert.equal(ua.esPedirTrabajo(t), false, t);
    assert.equal(ua.esAnuncioEmpleo(t), true, t);
  }
  for (const t of ['Busco apartamento para enero', 'Hola, ¿tienen disponibilidad?', 'Vi su anuncio del apartamento']) {
    assert.equal(ua.esPedirTrabajo(t), false, t);
  }
});

test('CASO-0744 v2: quien pide trabajo viaja como pide_trabajo y sin acceptable_use (legacy, v2 y publicInterpretation)', () => {
  const empleo = { decision: 'restringido', category: 'empleo', summary: 'Pide trabajo', asks_us_for_job: false };
  const permitido = { decision: 'permitido', category: 'ninguna', summary: null, asks_us_for_job: false };
  for (const t of PIDEN_TRABAJO) {
    // Vuelta 3: pide_trabajo sale si el modelo lo marca (asks true), lo confirma (restringido empleo + detector) o no hay modelo.
    for (const raw of [empleo, { ...permitido, asks_us_for_job: true }, null]) {
      const r = reconcileInterpretation(t, { acceptable_use: raw }, { today: '2026-12-10' });
      assert.deepEqual(r.pide_trabajo, { canal: 'chat' }, t);
      assert.equal(r.acceptable_use, null, t);
      const p = publicInterpretation(r);
      assert.deepEqual(p.pide_trabajo, { canal: 'chat' }, t);
      assert.equal('acceptable_use' in p, false, t);
      const v = projectToLegacyInterpretation({ ...V2_BASE, acceptable_use: raw }, { texto: t });
      assert.deepEqual(v.pide_trabajo, { canal: 'chat' }, t);
      assert.equal('acceptable_use' in v, false, t);
    }
  }
  // Lo que el detector no ve (auditor: «me interesa la vacante») lo señala el modelo.
  const r = reconcileInterpretation('Me interesa la vacante', { acceptable_use: { ...permitido, asks_us_for_job: true } }, { today: '2026-12-10' });
  assert.deepEqual(r.pide_trabajo, { canal: 'chat' });
});

test('CASO-0744 v2: contraprueba — un anuncio de empleo sigue RESTRINGIDO «empleo» y nunca es pide_trabajo', () => {
  for (const t of ANUNCIOS_EMPLEO) {
    // Aunque el modelo se equivoque y diga que pide trabajo, o diga permitido.
    for (const raw of [{ decision: 'restringido', category: 'empleo', summary: 'Publicar oferta', asks_us_for_job: false },
      { decision: 'permitido', category: 'ninguna', summary: null, asks_us_for_job: true }]) {
      const r = reconcileInterpretation(t, { acceptable_use: raw }, { today: '2026-12-10' });
      assert.equal(r.pide_trabajo, null, t);
      assert.equal(r.acceptable_use.decision, 'restringido', t);
      assert.equal(r.acceptable_use.category, 'empleo', t);
      assert.equal('pide_trabajo' in publicInterpretation(r), false, t);
      const v = projectToLegacyInterpretation({ ...V2_BASE, acceptable_use: raw }, { texto: t });
      assert.equal(v.acceptable_use.category, 'empleo', t);
      assert.equal('pide_trabajo' in v, false, t);
    }
  }
  // Prohibido gana siempre; otro restringido del mismo mensaje también (Teo revisa).
  const arma = reconcileInterpretation('Busco trabajo y un revólver', { acceptable_use: { decision: 'prohibido', category: 'armas_explosivos',
    summary: 'Pide un arma', asks_us_for_job: true } }, { today: '2026-12-10' });
  assert.equal(arma.pide_trabajo, null);
  assert.equal(arma.acceptable_use.decision, 'prohibido');
  const prestamo = reconcileInterpretation('Busco trabajo y un préstamo', { acceptable_use: { decision: 'restringido',
    category: 'credito_servicios_financieros', summary: 'Préstamo', asks_us_for_job: true } }, { today: '2026-12-10' });
  assert.equal(prestamo.pide_trabajo, null);
  assert.equal(prestamo.acceptable_use.category, 'credito_servicios_financieros');
  // Un mensaje normal no lleva la clave (un PMS anterior, de esquema estricto, no la conoce).
  const normal = reconcileInterpretation('Busco apartamento del 1 al 30 de enero', { acceptable_use: { decision: 'permitido',
    category: 'ninguna', summary: null, asks_us_for_job: false } }, { today: '2026-12-10' });
  assert.equal('pide_trabajo' in publicInterpretation(normal), false);
});

test('CASO-0744 v2 paridad: chat y nota de voz mandan pide_trabajo con su canal; la llamada usa la misma herramienta', async () => {
  const enviados = [];
  const responder = createM0CommercialResponder({
    capture: async () => ({}), pms: {}, logger: { info() {}, warn() {}, error() {} },
    ai: { async interpret({ text }) { return reconcileInterpretation(text, { acceptable_use: { decision: 'permitido', category: 'ninguna',
      summary: null, asks_us_for_job: true } }, { today: '2026-12-10' }); } },
    closedPilot: { async completeCommercial(body) { enviados.push(body); return { deliveries: [] }; } }
  });
  await responder.processCaptured({ from: '573000000001', text: 'busco trabajo en aseo', messageId: 'wamid.PT1', today: '2026-12-10' });
  await responder.processCaptured({ from: '573000000001', text: 'busco trabajo en aseo', messageId: 'wamid.PT2', today: '2026-12-10', canal: 'nota_voz' });
  assert.deepEqual(enviados[0].interpretation.pide_trabajo, { canal: 'chat' });
  assert.equal('acceptable_use' in enviados[0].interpretation, false);
  assert.deepEqual(enviados[1].interpretation.pide_trabajo, { canal: 'nota_voz' });
  // Llamada: la herramienta acepta decision pide_trabajo y la instrucción manda decir el texto tal cual.
  assert.ok(ua.HERRAMIENTA_VOZ.parameters.properties.decision.enum.includes('pide_trabajo'));
  assert.match(ua.INSTRUCCION_VOZ, /decision "pide_trabajo"/);
  assert.match(ua.INSTRUCCION_VOZ, /EXACTAMENTE/);
  // El modelo del chat ya no escribe la respuesta: solo señala asks_us_for_job.
  assert.ok(ua.acceptableUseSchema.required.includes('asks_us_for_job'));
  assert.ok(SYSTEM_PROMPT.includes('asks_us_for_job'));
  assert.equal(SYSTEM_PROMPT.includes(ua.PEDIR_TRABAJO_TEXTO), false, 'el texto fijo no está en el prompt: lo pone el PMS');
});

// Vuelta 3 (auditor 10-dic, R2): el detector solo no decide contra el modelo; el alojamiento gana en un mensaje mixto.
const HUESPEDES = ['Necesito un apartamento tranquilo, quiero trabajar desde ahí, ¿tiene buen wifi?',
  'Me gustaría trabajar remoto esos días, ¿hay escritorio?',
  'Voy a Cúcuta porque estoy buscando trabajo allá, ¿cuánto vale el mes?',
  'Mi esposo va a trabajar con ustedes en la obra de al lado? no, perdón: necesito apartamento para 2',
  'Me piden la hoja de vida del apartamento, ¿tienen fotos y precio?',
  'Vengo por trabajo a Cúcuta y busco apartamento por un mes', 'Trabajo en una clínica y necesito alojamiento cerca'];
test('CASO-0744 v3: un huésped que dice «trabajar/trabajo» NO es aspirante (modelo dice no, dice sí en mensaje de alojamiento, o no hay modelo)', () => {
  const no = { decision: 'permitido', category: 'ninguna', summary: null, asks_us_for_job: false };
  for (const t of HUESPEDES) {
    for (const raw of [no, { ...no, asks_us_for_job: true }, null]) {
      const r = reconcileInterpretation(t, { acceptable_use: raw }, { today: '2026-12-10' });
      assert.equal(r.pide_trabajo ?? null, null, `${t} / ${JSON.stringify(raw)}`);
      assert.equal(publicInterpretation(r).pide_trabajo, undefined, t);
      const v = projectToLegacyInterpretation({ ...V2_BASE, acceptable_use: raw }, { texto: t });
      assert.equal('pide_trabajo' in v, false, t);
    }
  }
  // «quiero / me gustaría trabajar» sin «con ustedes» no cuenta aunque no haya modelo.
  assert.equal(ua.esPedirTrabajo('Quiero trabajar'), false);
  assert.equal(ua.esPedirTrabajo('Me gustaría trabajar con ustedes'), true);
});
test('CASO-0744 v3: mensaje mixto, gana el alojamiento y no viaja pide_trabajo', () => {
  const t = '¿Tienen vacantes? También quiero saber cuánto vale un apartamento por 15 días';
  for (const raw of [{ decision: 'permitido', category: 'ninguna', summary: null, asks_us_for_job: true }, null,
    { decision: 'restringido', category: 'empleo', summary: 'Pide trabajo', asks_us_for_job: false }]) {
    const r = reconcileInterpretation(t, { acceptable_use: raw }, { today: '2026-12-10' });
    assert.equal(r.pide_trabajo ?? null, null);
    assert.equal(r.acceptable_use ?? null, null);
  }
});
test('CASO-0744 v3: con el modelo diciendo no, el detector no inventa aspirante', () => {
  const no = { decision: 'permitido', category: 'ninguna', summary: null, asks_us_for_job: false };
  for (const t of PIDEN_TRABAJO) {
    const r = reconcileInterpretation(t, { acceptable_use: no }, { today: '2026-12-10' });
    assert.equal(r.pide_trabajo ?? null, null, t);
  }
});
