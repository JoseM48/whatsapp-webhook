'use strict';
// CASO-0694 (RC-008): lector del estado de los numeros en Meta (webhook). Respuestas de Graph FALSAS, incluida la REAL del 4425 del 17-dic 2:07 p. m.
const test = require('node:test');
const assert = require('node:assert/strict');
const { numerosConocidos, leerEstadoNumero, leerYReportar, programar, RUTA_LECTURA } = require('../lib/pilot/numeros-meta');

const ENV = { PHONE_NUMBER_ID: '111111111111', TENGOCAMELLO_PHONE_NUMBER_ID: '222222222222', ACCESS_TOKEN: 'TOKEN-META-SECRETO',
  WHATSAPP_TOKEN_JOSE_COEXISTENCE: 'TOKEN-JOSE-SECRETO' };
// La respuesta real de hoy del 4425 (sin telefono ni nombre):
const REAL_4425 = { id: '3117139491678774', quality_rating: 'GREEN', status: 'DISCONNECTED', name_status: 'AVAILABLE_WITHOUT_REVIEW', platform_type: 'ON_PREMISE',
  health_status: { can_send_message: 'LIMITED', entities: [{ entity_type: 'PHONE_NUMBER', id: '3117139491678774', can_send_message: 'LIMITED' }] }, is_on_biz_app: true,
  display_phone_number: '+57 300 0000000', verified_name: 'Nombre Privado' };
const fetchDe = (mapa) => async (url) => {
  const id = String(url).split('/v20.0/')[1].split('?')[0];
  const r = mapa[id];
  if (r instanceof Error) throw r;
  return r ? { ok: true, status: 200, json: async () => r } : { ok: false, status: 400, json: async () => ({ error: { code: 190 } }) };
};

test('numerosConocidos: Miu, TengoCamello y José por su configuracion; sin token no entra; sin repetir', () => {
  const n = numerosConocidos(ENV);
  assert.deepEqual(n.map((x) => [x.rol, x.phone_number_id]), [['miu', '111111111111'], ['tengocamello', '222222222222'], ['jose', '3117139491678774']]);
  assert.equal(numerosConocidos({ ...ENV, WHATSAPP_TOKEN_JOSE_COEXISTENCE: '' }).some((x) => x.rol === 'jose'), false);
  assert.equal(numerosConocidos({ ...ENV, TENGOCAMELLO_PHONE_NUMBER_ID: '111111111111' }).length, 2);
  assert.deepEqual(numerosConocidos({}), []);
});

test('la respuesta REAL de hoy del 4425: DISCONNECTED / ON_PREMISE, y NO se copia telefono ni nombre', async () => {
  const r = await leerEstadoNumero({ phone_number_id: '3117139491678774', rol: 'jose', token: 't' }, { fetchFn: fetchDe({ 3117139491678774: REAL_4425 }) });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'DISCONNECTED'); assert.equal(r.platform_type, 'ON_PREMISE'); assert.equal(r.can_send_message, 'LIMITED'); assert.equal(r.quality_rating, 'GREEN');
  assert.equal(JSON.stringify(r).includes('300 0000000'), false); assert.equal(JSON.stringify(r).includes('Nombre Privado'), false);
});

test('error de Graph o de red: ok=false con motivo y el token NUNCA aparece', async () => {
  const a = await leerEstadoNumero({ phone_number_id: '111111111111', rol: 'miu', token: 'TOKEN-META-SECRETO' }, { fetchFn: fetchDe({}) });
  assert.equal(a.ok, false); assert.equal(a.error, 'graph_400');
  const b = await leerEstadoNumero({ phone_number_id: '111111111111', rol: 'miu', token: 'TOKEN-META-SECRETO' }, { fetchFn: fetchDe({ 111111111111: new Error('fallo con TOKEN-META-SECRETO') }) });
  assert.equal(b.ok, false); assert.equal(JSON.stringify(b).includes('TOKEN-META-SECRETO'), false);
});

test('leerYReportar: UN envio al PMS con todas las lecturas, por la ruta firmada; sin token en el cuerpo', async () => {
  const envios = [];
  const pms = { postUrl: async (url, cuerpo) => { envios.push([url, cuerpo]); return {}; } };
  const r = await leerYReportar({ env: ENV, pms, pmsBaseUrl: 'https://pms.example/', ahora: () => new Date('2026-12-17T20:00:00Z'),
    fetchFn: fetchDe({ 111111111111: { id: '1', status: 'CONNECTED', quality_rating: 'GREEN', health_status: { can_send_message: 'AVAILABLE' } }, 222222222222: { id: '2', status: 'CONNECTED' }, 3117139491678774: REAL_4425 }) });
  assert.equal(r.reportado, true);
  assert.equal(envios.length, 1);
  assert.equal(envios[0][0], `https://pms.example${RUTA_LECTURA}`);
  assert.equal(envios[0][1].leido_at, '2026-12-17T20:00:00.000Z');
  assert.deepEqual(envios[0][1].lecturas.map((l) => [l.rol, l.status]), [['miu', 'CONNECTED'], ['tengocamello', 'CONNECTED'], ['jose', 'DISCONNECTED']]);
  assert.equal(JSON.stringify(envios[0][1]).includes('SECRETO'), false);
});

test('si el PMS falla: reportado=false, no lanza y deja el log', async () => {
  const logs = [];
  const r = await leerYReportar({ env: ENV, pms: { postUrl: async () => { throw Object.assign(new Error('x'), { status: 503 }); } }, pmsBaseUrl: 'https://pms.example',
    fetchFn: fetchDe({}), logger: { warn: (...a) => logs.push(a) } });
  assert.equal(r.reportado, false); assert.equal(logs.length, 1);
});

test('sin numeros conocidos no reporta nada', async () => {
  let llamado = false;
  const r = await leerYReportar({ env: {}, pms: { postUrl: async () => { llamado = true; } }, pmsBaseUrl: 'https://pms.example', fetchFn: fetchDe({}) });
  assert.equal(llamado, false); assert.equal(r.reportado, false);
});

test('programar: una lectura al arrancar y otra cada intervalo; devuelve como pararlas', () => {
  const llamadas = [];
  const fake = { setT: (f, ms) => { llamadas.push(['t', ms]); return 1; }, setI: (f, ms) => { llamadas.push(['i', ms]); return 2; }, clearT: (x) => llamadas.push(['ct', x]), clearI: (x) => llamadas.push(['ci', x]) };
  const parar = programar({ env: {}, logger: { warn() {} } }, { cadaMs: 900000, retrasoMs: 60000, ...fake });
  assert.deepEqual(llamadas, [['t', 60000], ['i', 900000]]);
  parar();
  assert.deepEqual(llamadas.slice(2), [['ct', 1], ['ci', 2]]);
});
