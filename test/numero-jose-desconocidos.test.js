'use strict';

// CASO-0622 FASE 2 (Cami atiende a los desconocidos del 4425; PMS migración 3200). Números y tokens FALSOS; nada sale a Meta.
// Lo que se prueba: con la lista de atendidos vacía y sin WABA de José el ruteo es IDÉNTICO al de antes; los ecos de José se
// extraen sin texto; los avisos de calidad de la WABA de José salen del cuerpo de Miu; un remitente atendido se aparta como
// candidato con el phone_number_id de Miu; confirmarACami falla cerrada; la caché de atendidos cae a vacía si el PMS falla.
const test = require('node:test');
const assert = require('node:assert/strict');
const { separarPorNumero } = require('../lib/pilot/numero-entrante');
const { reportarEcos, reportarCalidad, crearCacheAtendidos, cargarAtendidos, confirmarACami, RUTA_ECO, RUTA_CALIDAD, RUTA_ATENDIDOS, RUTA_A_CAMI }
  = require('../lib/pilot/numero-jose');

const MIU = '111111111111111', JOSE = '333333333333333', WABA = '999999999999';
const CLIENTE = '573000000001', OTRO = '573000000002';
const silencio = { info() {}, warn() {}, error() {} };
const base = { miuId: MIU, tengoId: '222222222222222', joseId: JOSE };

const msgJose = (from, id = 'wamid.A') => ({ id: 'WABA-JOSE', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
  metadata: { phone_number_id: JOSE, display_phone_number: '573006774425' }, contacts: [{ wa_id: from, profile: { name: 'X' } }],
  messages: [{ from, id, timestamp: '1764800000', type: 'text', text: { body: 'hola' } }] } }] });
const ecoJose = (to) => ({ id: 'WABA-JOSE', changes: [{ field: 'smb_message_echoes', value: { messaging_product: 'whatsapp',
  metadata: { phone_number_id: JOSE }, message_echoes: [{ from: '573006774425', to, id: 'wamid.E', timestamp: '1764800100', type: 'text', text: { body: 'secreto' } }] } }] });
const calidad = () => ({ id: WABA, changes: [{ field: 'phone_number_quality_update', value: { event: 'FLAGGED', current_limit: 'TIER_1K' } }] });
const deMiu = () => ({ id: 'WABA-MIU', changes: [{ field: 'messages', value: { metadata: { phone_number_id: MIU }, messages: [{ from: OTRO, id: 'wamid.M' }] } }] });

test('sin lista ni WABA: el ruteo de antes, byte a byte (miuBody y entradas)', () => {
  const body = { object: 'whatsapp_business_account', entry: [deMiu(), msgJose(CLIENTE)] };
  const antes = separarPorNumero(body, base);
  const ahora = separarPorNumero(body, { ...base, joseWabaId: null, atendidosJose: new Set() });
  assert.deepEqual(JSON.stringify(ahora.miuBody), JSON.stringify(antes.miuBody));
  assert.deepEqual(ahora.joseEntradas, antes.joseEntradas);
  assert.deepEqual(ahora.joseACami, []);
  assert.deepEqual(ahora.joseCalidad, []);
});

test('un aviso de calidad de otra WABA no se toca; el de la WABA de José sale del cuerpo de Miu', () => {
  const body = { object: 'whatsapp_business_account', entry: [deMiu(), calidad()] };
  const sinWaba = separarPorNumero(body, base);
  assert.equal(sinWaba.miuBody.entry.length, 2);
  const r = separarPorNumero(body, { ...base, joseWabaId: WABA });
  assert.deepEqual(r.joseCalidad, [{ evento: 'FLAGGED', valor: 'TIER_1K', campo: 'phone_number_quality_update' }]);
  assert.equal(r.miuBody.entry.length, 1);
  assert.equal(r.miuBody.entry[0].id, 'WABA-MIU');
});

test('eco de José: destinatario, hora e id, sin texto; no entra al cuerpo de Miu', () => {
  const r = separarPorNumero({ object: 'whatsapp_business_account', entry: [ecoJose(CLIENTE)] }, base);
  assert.equal(r.joseEcos.length, 1);
  assert.deepEqual(Object.keys(r.joseEcos[0]).sort(), ['message_id', 'occurred_at', 'to']);
  assert.equal(r.joseEcos[0].to, CLIENTE);
  assert.ok(!JSON.stringify(r.joseEcos).includes('secreto'));
  assert.equal(r.miuBody, null);
});

test('remitente atendido: candidato con el phone_number_id de Miu y solo su contacto; los demás no', () => {
  const body = { object: 'whatsapp_business_account', entry: [msgJose(CLIENTE, 'wamid.C'), msgJose(OTRO, 'wamid.O')] };
  const r = separarPorNumero(body, { ...base, atendidosJose: new Set([CLIENTE]) });
  assert.equal(r.joseACami.length, 1);
  const c = r.joseACami[0];
  assert.equal(c.from, CLIENTE);
  assert.equal(c.message_id, 'wamid.C');
  assert.equal(c.change.value.metadata.phone_number_id, MIU);
  assert.deepEqual(c.change.value.contacts.map((x) => x.wa_id), [CLIENTE]);
  assert.equal(r.miuBody, null, 'el candidato NO entra solo al camino de Miu: lo confirma el PMS');
  assert.equal(r.joseEntradas.length, 2, 'la entrada (quién escribió) se reporta como siempre');
});

test('confirmarACami: pasa solo lo que el PMS confirma; si el PMS falla, no pasa nada', async () => {
  const llamadas = [];
  const pms = { postUrl: async (url, cuerpo) => { llamadas.push([url, cuerpo]); return { data: { atender: cuerpo.from === CLIENTE } }; } };
  const cand = [{ from: CLIENTE, message_id: 'a', change: { n: 1 } }, { from: OTRO, message_id: 'b', change: { n: 2 } }];
  const pasan = await confirmarACami(cand, { pms, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, logger: silencio });
  assert.deepEqual(pasan, [{ n: 1 }]);
  assert.ok(llamadas.every(([u]) => u === `http://pms${RUTA_A_CAMI}`));
  const caido = { postUrl: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } };
  assert.deepEqual(await confirmarACami(cand, { pms: caido, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, logger: silencio }), []);
});

test('caché de atendidos: lee del PMS; si falla queda vacía (el 4425 se comporta como antes)', async () => {
  let falla = false;
  const pms = { postUrl: async (url) => { assert.equal(url, `http://pms${RUTA_ATENDIDOS}`); if (falla) throw new Error('x'); return { data: { numeros: ['+57 300 000 0001'] } }; } };
  const cache = crearCacheAtendidos({ cargar: cargarAtendidos({ pms, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE }), ttlMs: 0, logger: silencio });
  assert.equal(cache.ids().size, 0);
  await cache.refrescarSiVencio();
  assert.ok(cache.ids().has(CLIENTE));
  falla = true;
  await cache.refrescarSiVencio();
  assert.equal(cache.ids().size, 0);
});

test('reportarEcos reintenta una vez; reportarCalidad va a su ruta', async () => {
  let n = 0;
  const pms = { postUrl: async (url) => { n += 1; if (url.endsWith(RUTA_ECO) && n === 1) throw new Error('x'); } };
  await reportarEcos([{ to: CLIENTE, occurred_at: null, message_id: 'e' }], { pms, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, logger: silencio });
  assert.equal(n, 2);
  const urls = [];
  await reportarCalidad([{ evento: 'FLAGGED' }], { pms: { postUrl: async (u) => { urls.push(u); } }, pmsBaseUrl: 'http://pms', phoneNumberId: JOSE, logger: silencio });
  assert.deepEqual(urls, [`http://pms${RUTA_CALIDAD}`]);
});
