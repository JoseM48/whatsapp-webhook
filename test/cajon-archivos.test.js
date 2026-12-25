'use strict';

// Paso 13, P3 (CASO-0858): el archivo sube directo a la bodega con un enlace del PMS. Apagado = como siempre. Todo inventado.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const axios = require('axios');
const { crearCapturaConCajon } = require('../lib/pilot/cajon-archivos');
const { capturarConRespaldo } = require('../lib/pilot/inbound-media');
const { crearManejadorBajar, firmar } = require('../lib/pilot/cajon-bajar');
const { PmsPilotClient } = require('../lib/pilot/pms-client');

const BYTES = crypto.randomBytes(200 * 1024);
const huella = (b) => crypto.createHash('sha256').update(b).digest('hex');
const adjunto = (extra = {}) => ({ tipo: 'image', meta_media_id: '111222333', mime_type: 'image/jpeg', filename: 'foto.jpg', caption: 'sala',
  estado: 'guardado', size_bytes: BYTES.length, sha256: huella(BYTES), contenido_base64: BYTES.toString('base64'), ...extra });
const mensaje = (extra = {}) => ({ from: '573000000301', text: '[M0_UNSUPPORTED_INBOUND:image]', messageId: 'wamid.inventado', adjunto: adjunto(), ...extra });
const ENLACE = 'https://bodega.example/obj?X-Amz-Signature=secreta';
const dormir = () => new Promise((r) => { setImmediate(r); });

function montar({ activo = true, reserva, confirmar, cerrar, put, captura } = {}) {
  const v = { preguntas: 0, reservas: [], puestos: [], confirmadas: [], cierres: [], capturas: [], logs: [], reloj: 0 };
  const pms = {
    archivoActivo: async () => { v.preguntas += 1; if (activo instanceof Error) throw activo; return activo; },
    archivoReservar: async (b) => { v.reservas.push(b); return reserva ? reserva(b) : { destino: 'cajon', ficha_id: 7, subida: { forma: 'simple', url: ENLACE, headers: { 'content-type': 'image/jpeg' } } }; },
    archivoConfirmar: async (id) => { v.confirmadas.push(id); return confirmar ? confirmar(id) : { estado: 'guardado' }; },
    archivoCerrar: async (b) => { v.cierres.push(b); return cerrar ? cerrar(b) : { cierre: 'cerrada' }; }
  };
  const cliente = { put: async (url, cuerpo, cfg) => { v.puestos.push({ url, cuerpo, cfg }); if (put) return put(v.puestos.length); return { status: 200 }; } };
  const anota = (...a) => v.logs.push(a);
  const capturar = crearCapturaConCajon({ pms, http: cliente, esperaCierreMs: 5, ahora: () => v.reloj, logger: { info: anota, error: anota } });
  const capture = async (p) => { v.capturas.push(p); if (captura) return captura(p, v.capturas.length); return { ok: v.capturas.length }; };
  v.mandar = (p) => capturar(capture, p);
  v.encender = async () => { await v.mandar(mensaje()); await dormir(); v.capturas.length = 0; };
  return v;
}
const falla = (status) => Object.assign(new Error('x'), { response: { status }, config: { url: ENLACE } });

test('apagado: la captura recibe exactamente lo mismo que hoy, sin reservar ni subir', async () => {
  for (const activo of [false, falla(404), falla(500), 'true']) {
    const v = montar({ activo });
    const sueltas = [];
    for (const p of [mensaje(), mensaje({ adjunto: null, audioEquipo: adjunto({ tipo: 'audio' }) }), mensaje({ adjunto: adjunto({ contenido_base64: undefined, estado: 'no_descargado' }) }), mensaje({ adjunto: null })]) {
      await v.mandar(p);
      await capturarConRespaldo(async (x) => { sueltas.push(x); }, p);
      await dormir();
      assert.equal(v.capturas.at(-1), p); // el mismo objeto, sin copiar ni tocar
    }
    assert.deepEqual(v.capturas, sueltas);
    assert.equal(v.reservas.length + v.puestos.length, 0);
    assert.equal(v.preguntas, 1);
  }
});

test('la pregunta no frena el mensaje aunque el PMS no conteste nunca', async () => {
  const v = montar();
  const capturar = crearCapturaConCajon({ pms: { archivoActivo: () => new Promise(() => {}) }, http: {}, logger: { info() {}, error() {} } });
  assert.deepEqual(await capturar(async () => 'ok', mensaje()), 'ok');
  assert.equal(v.preguntas, 0);
});

test('sin archivo no pregunta; con archivo, como mucho una vez cada 5 minutos; al apagarse vuelve solo', async () => {
  let activo = true;
  const v = montar({ reserva: () => (activo ? { destino: 'cajon', ficha_id: 7, ya_guardado: true } : { destino: 'base', motivo: 'apagado' }) });
  await v.mandar({ from: 'x', text: 'hola', messageId: 'w' });
  assert.equal(v.preguntas, 0);
  await v.encender();
  await v.mandar(mensaje());
  assert.equal(v.preguntas, 1);
  assert.equal(v.capturas.at(-1).adjunto.ficha_id, 7);
  activo = false; // el PMS apaga: la reserva ya dice que no, sin esperar los 5 minutos
  await v.mandar(mensaje());
  assert.ok(v.capturas.at(-1).adjunto.contenido_base64);
  v.reloj = 5 * 60 * 1000;
  await v.mandar(mensaje());
  assert.equal(v.preguntas, 2);
});

test('encendido: sube los bytes exactos, confirma y captura con la ficha y sin el archivo; quien llama conserva los bytes', async () => {
  for (const campo of ['adjunto', 'audioEquipo']) {
    const v = montar();
    await v.encender();
    const p = mensaje({ adjunto: null, [campo]: adjunto() });
    await v.mandar(p);
    assert.deepEqual(v.reservas[0], { external_message_id: 'wamid.inventado', telefono: '573000000301', tipo: 'image', mime_type: 'image/jpeg',
      meta_media_id: '111222333', bytes: BYTES.length, sha256: huella(BYTES) });
    assert.ok(v.puestos[0].cuerpo.equals(BYTES));
    assert.deepEqual(v.puestos[0].cfg.headers, { 'content-type': 'image/jpeg' });
    assert.deepEqual(v.confirmadas, [7]);
    const { contenido_base64: _x, ...sinBytes } = adjunto();
    assert.deepEqual(v.capturas, [{ ...p, [campo]: { ...sinBytes, ficha_id: 7 } }]);
    assert.ok(p[campo].contenido_base64); // Cami la sigue leyendo
    assert.doesNotMatch(JSON.stringify(v.logs), /bodega\.example|secreta|573000000301|foto\.jpg|wamid/);
  }
});

test('la bodega falla una vez: reintenta y queda con su ficha, sin cerrar nada', async () => {
  const una = montar({ put: (n) => { if (n === 1) throw falla(503); return {}; } });
  await una.encender();
  await una.mandar(mensaje());
  await dormir();
  assert.equal(una.puestos.length, 2);
  assert.equal(una.capturas[0].adjunto.ficha_id, 7);
  assert.equal(una.cierres.length, 0);
});

test('si no quedó «guardado», el mensaje va con el archivo adentro y la ficha se cierra sin aviso', async () => {
  const casos = [
    { put: () => { throw falla(503); } }, // la bodega falla las dos veces
    { confirmar: () => { throw falla(503); } }, // subió, pero el PMS no confirma
    { confirmar: () => ({ estado: 'fallo_subida' }) }, { confirmar: () => ({ estado: 'pendiente' }) }, { confirmar: () => undefined },
    { reserva: () => ({ destino: 'cajon', ficha_id: 7, subida: { forma: 'partes' } }) },
    { reserva: () => { throw falla(500); } } // pudo crear la ficha y perderse la respuesta
  ];
  for (const caso of casos) {
    const v = montar(caso);
    await v.encender();
    const p = mensaje();
    await v.mandar(p);
    await dormir();
    assert.equal(v.capturas.length, 1);
    assert.equal(v.capturas[0], p); // el mismo mensaje de siempre
    assert.deepEqual(v.cierres, [{ external_message_id: 'wamid.inventado', sha256: huella(BYTES), en_base: true }]);
    assert.doesNotMatch(JSON.stringify(v.logs), /bodega\.example|secreta|573000000301|wamid/);
  }
});

test('si el PMS niega el enlace no hay ficha que cerrar', async () => {
  for (const reserva of [() => ({ destino: 'base', motivo: 'no_es_del_equipo' }), () => undefined]) {
    const v = montar({ reserva });
    await v.encender();
    const p = mensaje();
    await v.mandar(p);
    await dormir();
    assert.equal(v.capturas[0], p);
    assert.equal(v.puestos.length + v.cierres.length, 0);
  }
});

test('la captura con ficha falla: se repite con el archivo adentro y se cierra; si tampoco entra, se cierra con aviso', async () => {
  const v = montar({ captura: (p) => { if (p.adjunto.ficha_id) throw falla(400); return 'ok'; } });
  await v.encender();
  const p = mensaje();
  assert.equal(await v.mandar(p), 'ok');
  await dormir();
  assert.equal(v.capturas.length, 2);
  assert.equal(v.capturas[1], p);
  assert.deepEqual(v.cierres.map((c) => c.en_base), [true]);
  const peor = montar({ captura: (x) => { if (x.adjunto.ficha_id || x.adjunto.contenido_base64) throw falla(413); return 'ok'; } });
  await peor.encender();
  assert.equal(await peor.mandar(mensaje()), 'ok');
  await dormir();
  assert.equal(peor.capturas.length, 3);
  assert.equal(peor.capturas[2].adjunto.estado, 'no_descargado');
  assert.deepEqual(peor.cierres.map((c) => c.en_base), [false]);
});

test('si ninguna captura entra, lanza como hoy y la ficha queda abierta para la siguiente entrega de Meta', async () => {
  let caido = false;
  const v = montar({ captura: () => { if (caido) throw falla(500); return 'ok'; } });
  await v.encender();
  caido = true;
  await assert.rejects(v.mandar(mensaje()));
  await dormir();
  assert.equal(v.cierres.length, 0);
});

test('el cierre no demora el mensaje, insiste hasta tres veces y nunca lanza', async () => {
  let soltar;
  const v = montar({ put: () => { throw falla(503); }, cerrar: () => new Promise((r) => { soltar = r; }) });
  await v.encender();
  assert.deepEqual(await v.mandar(mensaje()), { ok: 1 }); // el cierre sigue sin contestar
  soltar();
  const terco = montar({ put: () => { throw falla(503); }, cerrar: () => { throw falla(500); } });
  await terco.encender();
  await terco.mandar(mensaje());
  await new Promise((r) => { setTimeout(r, 60); });
  assert.equal(terco.cierres.length, 3);
});

test('lo que llega a otra propiedad (A22) no entra al cajón', async () => {
  const v = montar();
  await v.encender();
  const p = mensaje({ phoneNumberId: '123456789' });
  await v.mandar(p);
  assert.equal(v.capturas[0], p);
  assert.equal(v.reservas.length, 0);
});

test('por la red de verdad: llegan los bytes exactos con su content-length; una bodega que no contesta se corta en el tope', async () => {
  let recibido;
  let contestar = true;
  const s = http.createServer((req, res) => { const t = []; req.on('data', (x) => t.push(x)); req.on('end', () => { recibido = { h: req.headers, m: req.method, b: Buffer.concat(t) }; if (contestar) res.end(); }); });
  await new Promise((r) => { s.listen(0, '127.0.0.1', r); });
  try {
    const grande = crypto.randomBytes(12 * 1024 * 1024); // por encima del tope de fábrica de axios
    const pms = { archivoActivo: async () => true, archivoConfirmar: async () => ({ estado: 'guardado' }), archivoCerrar: async () => ({ cierre: 'cerrada' }),
      archivoReservar: async () => ({ destino: 'cajon', ficha_id: 9, subida: { forma: 'simple', url: `http://127.0.0.1:${s.address().port}/o`, headers: { 'content-type': 'video/mp4', 'x-amz-checksum-sha256': 'abc' } } }) };
    const capturar = crearCapturaConCajon({ pms, http: axios, logger: { info() {}, error() {} }, topeSubidaMs: 2000 });
    const p = mensaje({ adjunto: adjunto({ tipo: 'video', contenido_base64: grande.toString('base64') }) });
    await capturar(async () => {}, mensaje()); await dormir();
    const r = await capturar(async (x) => x, p);
    assert.equal(r.adjunto.ficha_id, 9);
    assert.equal(recibido.m, 'PUT');
    assert.ok(recibido.b.equals(grande));
    assert.equal(recibido.h['content-length'], String(grande.length));
    assert.equal(recibido.h['content-type'], 'video/mp4');
    assert.equal(recibido.h['x-amz-checksum-sha256'], 'abc');
    contestar = false;
    const t = Date.now();
    assert.ok((await capturar(async (x) => x, mensaje())).adjunto.contenido_base64);
    assert.ok(Date.now() - t < 3500);
  } finally { s.closeAllConnections(); s.close(); }
});

test('el cliente del PMS firma las cuatro llamadas con plazos cortos; la captura con ficha espera lo mismo que con archivo', async () => {
  const posts = [];
  const cliente = new PmsPilotClient({ http: { post: async (url, body, cfg) => { posts.push({ url, body, cfg }); return { data: { data: { activas: true } } }; } },
    baseUrl: 'https://pms.example', inboundUrl: 'https://pms.example/i', secret: 's' });
  assert.equal(await cliente.archivoActivo(), true);
  await cliente.archivoReservar({ a: 1 });
  await cliente.archivoConfirmar(7);
  await cliente.archivoCerrar({ b: 1 });
  await cliente.capture({ adjunto: { ficha_id: 7 } });
  assert.deepEqual(posts.map((p) => [p.url, p.cfg.timeout]), [['https://pms.example/api/archivo/subidas/activas', 3000], ['https://pms.example/api/archivo/subidas', 3000],
    ['https://pms.example/api/archivo/subidas/7/confirmar', 8000], ['https://pms.example/api/archivo/subidas/cerrar', 8000], ['https://pms.example/i', 30000]]);
  assert.ok(posts.every((p) => p.cfg.headers['X-PMS-Signature']));
});

// ── Volver a bajar de Meta (lo pide el reloj del PMS) ──
const T = Date.parse('2026-12-24T20:00:00.000Z');
function pedir(manejar, cuerpo = { media_id: '111222333', bytes: BYTES.length }, { ts = new Date(T).toISOString(), secreto = 's3', firma } = {}) {
  const raw = JSON.stringify(cuerpo);
  return manejar({ headers: { 'x-pms-timestamp': ts, 'x-pms-signature': firma ?? firmar(secreto, ts, raw) }, rawBody: Buffer.from(raw), body: cuerpo });
}
const manejador = (descargar = async () => ({ buffer: BYTES }), secret = 's3') => crearManejadorBajar({ descargar, secret: () => secret, now: () => T });

test('bajar: entrega los bytes con firma buena, con el tamaño de la ficha como tope; la misma firma no sirve dos veces', async () => {
  const vistos = [];
  const m = manejador(async (media, o) => { vistos.push([media, o]); return { buffer: BYTES }; });
  const r = await pedir(m);
  assert.equal(r.status, 200);
  assert.ok(r.buffer.equals(BYTES));
  assert.deepEqual(vistos, [[{ id: '111222333' }, { maxBytes: BYTES.length }]]);
  assert.equal((await pedir(m)).status, 409);
});

test('bajar: sin firma buena no toca Meta', async () => {
  let llamadas = 0;
  const m = manejador(async () => { llamadas += 1; return { buffer: BYTES }; });
  assert.equal((await pedir(m, undefined, { secreto: 'otro' })).status, 401);
  assert.equal((await pedir(m, undefined, { firma: 'zz' })).status, 401);
  assert.equal((await pedir(m, undefined, { ts: new Date(T - 6 * 60000).toISOString() })).status, 401);
  assert.equal((await pedir(m, undefined, { ts: 'ayer' })).status, 401);
  assert.equal((await m({ headers: {}, rawBody: Buffer.from('{}'), body: {} })).status, 401);
  assert.equal((await pedir(manejador(undefined, ''))).status, 503);
  // Una firma de otra ruta (sin el propósito) tampoco.
  const ts = new Date(T).toISOString();
  const raw = JSON.stringify({ media_id: '1', bytes: 1 });
  assert.equal((await pedir(m, { media_id: '1', bytes: 1 }, { firma: crypto.createHmac('sha256', 's3').update(`${ts}.${raw}`).digest('hex') })).status, 401);
  for (const media_id of ['../me', 'a/b', 'a?b', '', null]) assert.equal((await pedir(m, { media_id, bytes: 5 })).status, 400);
  for (const bytes of [0, -1, 1.5, 26 * 1024 * 1024, 'x']) assert.equal((await pedir(m, { media_id: '1', bytes })).status, 400);
  assert.equal(llamadas, 0);
});

test('bajar: 422 solo si Meta dijo que no; permiso, carga, red o Meta caída es 503', async () => {
  for (const [error, status] of [['descarga_404', 422], ['descarga_400', 422], ['vacio', 422], ['sin_url', 422], ['demasiado_grande', 422],
    ['descarga_401', 503], ['descarga_403', 503], ['descarga_429', 503], ['descarga_500', 503], ['descarga_ECONNABORTED', 503], ['sin_token', 503]]) {
    assert.deepEqual(await pedir(manejador(async () => ({ error }))), { status, error });
  }
});

test('bajar: uno a la vez, y el cupo se suelta aunque falle', async () => {
  let soltar;
  let n = 0;
  const m = manejador(() => { n += 1; return n === 1 ? new Promise((_r, no) => { soltar = no; }) : Promise.resolve({ buffer: BYTES }); });
  const primero = pedir(m);
  assert.deepEqual(await pedir(m, { media_id: '2', bytes: 5 }), { status: 503, error: 'ocupado' });
  soltar(new Error('x'));
  await assert.rejects(primero);
  assert.equal((await pedir(m, { media_id: '3', bytes: 5 })).status, 200);
});

test('la firma es la misma que calcula el PMS (vector fijo; está igual en tests/archivo-subida-webhook.test.js)', () => {
  assert.equal(firmar('secreto-inventado', '2026-12-24T20:00:00.000Z', '{"media_id":"1","bytes":2}'),
    crypto.createHmac('sha256', 'secreto-inventado').update('archivo-bajar.v1.2026-12-24T20:00:00.000Z.{"media_id":"1","bytes":2}').digest('hex'));
});
