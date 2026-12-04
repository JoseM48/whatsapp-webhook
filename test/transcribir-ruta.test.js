'use strict';

// CASO-0648: POST /internal/voz/transcribir (dictado del Contexto). Sin red: el transcriptor es un doble.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { crearManejadorTranscribir, crearPuertaTranscribir, firmar, MAX_AUDIO_BYTES, MAX_CUERPO_BYTES } = require('../lib/voz/transcribir-ruta');
const { firmar: firmarEmergencia } = require('../lib/voz/llamada-emergencia-ruta');
const { extensionForMimeType } = require('../lib/pilot/inbound-audio');

const SECRETO = 'secreto-de-prueba';
const AHORA = Date.parse('2026-12-03T15:00:00.000Z');
const TS = new Date(AHORA).toISOString();

function montar({ habilitada = true, texto = 'hola esto es un dictado', falla = null } = {}) {
  const llamadas = [];
  const manejar = crearManejadorTranscribir({
    transcribirBuffer: async (buf, mime) => { llamadas.push({ n: buf.length, mime }); if (falla) throw new Error(falla); return texto; },
    habilitada: () => habilitada, secret: () => SECRETO, now: () => AHORA
  });
  return { manejar, llamadas };
}
function pedir(manejar, cuerpo, { firma, ts = TS, secreto = SECRETO } = {}) {
  const raw = JSON.stringify(cuerpo);
  const headers = { 'x-pms-timestamp': ts, 'x-pms-signature': firma ?? firmar(secreto, ts, raw) };
  return manejar({ headers, rawBody: Buffer.from(raw), body: cuerpo });
}
const audio = (n = 1000, mime = 'audio/webm;codecs=opus') => ({ audio_base64: Buffer.alloc(n, 1).toString('base64'), mime_type: mime });

test('con firma buena devuelve solo el texto y transcribe en memoria', async () => {
  const { manejar, llamadas } = montar();
  const r = await pedir(manejar, audio());
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, texto: 'hola esto es un dictado' });
  assert.deepEqual(llamadas, [{ n: 1000, mime: 'audio/webm' }]);
});

test('sin firma, firma mala, firma de otra ruta, vieja o repetida: rechaza y no transcribe', async () => {
  const { manejar, llamadas } = montar();
  const cuerpo = audio();
  assert.equal((await manejar({ headers: {}, rawBody: Buffer.from('{}'), body: cuerpo })).status, 401);
  assert.equal((await pedir(manejar, cuerpo, { firma: 'ab'.repeat(32) })).status, 401);
  assert.equal((await pedir(manejar, cuerpo, { firma: firmarEmergencia(SECRETO, TS, JSON.stringify(cuerpo)) })).status, 401);
  assert.equal((await pedir(manejar, cuerpo, { ts: new Date(AHORA - 10 * 60 * 1000).toISOString() })).status, 401);
  assert.equal((await pedir(manejar, cuerpo)).status, 200);
  assert.equal((await pedir(manejar, cuerpo)).status, 409);
  assert.equal(llamadas.length, 1);
});

test('sin secreto configurado: 503', async () => {
  const m = crearManejadorTranscribir({ transcribirBuffer: async () => 'x', habilitada: () => true, secret: () => '', now: () => AHORA });
  assert.equal((await m({ headers: {}, rawBody: Buffer.from('{}'), body: {} })).status, 503);
});

test('transcripción apagada (M0_AUDIO_TRANSCRIPTION_ENABLED): 503 y no transcribe', async () => {
  const { manejar, llamadas } = montar({ habilitada: false });
  const r = await pedir(manejar, audio());
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'transcripcion_apagada');
  assert.equal(llamadas.length, 0);
});

test('rechaza tipos que no son audio, audio vacío y audio demasiado grande', async () => {
  const { manejar, llamadas } = montar();
  assert.equal((await pedir(manejar, audio(100, 'video/mp4'))).status, 415);
  assert.equal((await pedir(manejar, audio(100, 'application/pdf'))).status, 415);
  assert.equal((await pedir(manejar, { audio_base64: '', mime_type: 'audio/webm' })).status, 400);
  assert.equal((await pedir(manejar, audio(MAX_AUDIO_BYTES + 1))).status, 413);
  assert.equal((await pedir(manejar, audio(MAX_AUDIO_BYTES))).status, 200);
  assert.equal(llamadas.length, 1);
});

test('fallas del proveedor: 502 y 422 si no hay texto; el log no lleva audio ni texto', async () => {
  const logs = [];
  const info = console.info, warn = console.warn;
  console.info = (...a) => logs.push(a); console.warn = (...a) => logs.push(a);
  try {
    let m = montar({ falla: 'boom' }).manejar;
    assert.equal((await pedir(m, audio())).status, 502);
    m = montar({ falla: 'inbound_audio_transcription_empty' }).manejar;
    assert.equal((await pedir(m, audio())).status, 422);
    m = montar({ texto: 'TEXTO-SECRETO-DICTADO' }).manejar;
    await pedir(m, audio());
  } finally { console.info = info; console.warn = warn; }
  const todo = JSON.stringify(logs);
  assert.ok(!todo.includes('TEXTO-SECRETO-DICTADO'));
  assert.ok(!todo.includes('AQEB'));
});

test('webm: el archivo se nombra .webm para Whisper', () => {
  assert.equal(extensionForMimeType('audio/webm;codecs=opus'), 'webm');
  assert.equal(extensionForMimeType('audio/ogg; codecs=opus'), 'ogg');
});

// ---- Puerta antes del parser (pedido 1 del auditor, 3-dic) ----
async function levantar({ maxConcurrentes = 2, lento = null, maxLecturaMs } = {}) {
  const app = express();
  let leyeron = 0;
  const { manejar } = montar();
  app.post('/t', crearPuertaTranscribir({ secret: () => SECRETO, now: () => AHORA, maxConcurrentes, maxLecturaMs }),
    express.json({ limit: MAX_CUERPO_BYTES, verify: (req, _r, b) => { leyeron += 1; req.rawBody = Buffer.from(b); } }),
    async (req, res) => {
      if (lento) await lento;
      const r = await manejar({ headers: req.headers, rawBody: req.rawBody, body: req.body });
      res.status(r.status).json(r.body);
    });
  const srv = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
  return { srv, port: srv.address().port, leyeron: () => leyeron };
}
function post(port, cuerpo, headers) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/t', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(cuerpo), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => ok({ status: res.statusCode, body: d }));
    });
    req.on('error', fail); req.end(cuerpo);
  });
}
const firmado = (raw) => ({ 'x-pms-timestamp': TS, 'x-pms-signature': firmar(SECRETO, TS, raw) });

test('puerta: sin firma, hora vieja o firma mal formada se rechaza SIN leer el cuerpo', async () => {
  const { srv, port, leyeron } = await levantar();
  try {
    const raw = JSON.stringify(audio());
    assert.equal((await post(port, raw, {})).status, 401);
    assert.equal((await post(port, raw, { 'x-pms-timestamp': 'no-es-fecha', 'x-pms-signature': 'ab'.repeat(32) })).status, 401);
    assert.equal((await post(port, raw, { 'x-pms-timestamp': new Date(AHORA - 3600e3).toISOString(), 'x-pms-signature': 'ab'.repeat(32) })).status, 401);
    assert.equal((await post(port, raw, { 'x-pms-timestamp': TS, 'x-pms-signature': 'zz' })).status, 401);
    assert.equal(leyeron(), 0, 'el parser no debió leer ningún cuerpo');
    const bueno = await post(port, raw, firmado(raw));
    assert.equal(bueno.status, 200);
    assert.equal(leyeron(), 1);
  } finally { srv.close(); }
});

test('puerta: un Content-Length mayor al tope da 413 sin leer; sin secreto da 503', async () => {
  const { srv, port, leyeron } = await levantar();
  try {
    const grande = JSON.stringify({ audio_base64: 'A'.repeat(MAX_CUERPO_BYTES + 10), mime_type: 'audio/webm' });
    assert.equal((await post(port, grande, firmado(grande))).status, 413);
    assert.equal(leyeron(), 0);
  } finally { srv.close(); }
  const puerta = crearPuertaTranscribir({ secret: () => '' });
  let status = null;
  puerta({ headers: {} }, { set() {}, status(s) { status = s; return { json() {} }; } }, () => assert.fail('no debe pasar'));
  assert.equal(status, 503);
});

test('puerta: solo 2 a la vez, la tercera recibe 429 y el cupo se libera al terminar', async () => {
  let soltar; const lento = new Promise((ok) => { soltar = ok; });
  const { srv, port } = await levantar({ maxConcurrentes: 2, lento });
  try {
    const raw = JSON.stringify(audio());
    const a = post(port, raw, firmado(raw));
    const b = post(port, raw, { 'x-pms-timestamp': TS, 'x-pms-signature': firmar(SECRETO, TS, raw) });
    await new Promise((ok) => setTimeout(ok, 150));
    const c = await post(port, raw, firmado(raw));
    assert.equal(c.status, 429);
    soltar();
    await Promise.all([a, b]);
    const d = await post(port, JSON.stringify(audio(10)), firmado(JSON.stringify(audio(10))));
    assert.notEqual(d.status, 429);
  } finally { srv.close(); }
});

test('puerta: un cuerpo que no termina de llegar recibe 408 al vencer el tiempo y libera el cupo (auditor 4-dic, pedido 3)', async () => {
  const { MAX_LECTURA_MS } = require('../lib/voz/transcribir-ruta');
  assert.equal(MAX_LECTURA_MS, 25000);
  const { srv, port, leyeron } = await levantar({ maxConcurrentes: 1, maxLecturaMs: 200 });
  try {
    const raw = JSON.stringify(audio());
    // firma falsa bien formada y un cuerpo que se queda a la mitad
    const lenta = await new Promise((ok, fail) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/t', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), 'x-pms-timestamp': TS, 'x-pms-signature': 'ab'.repeat(32) } }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => ok({ status: res.statusCode, body: d }));
      });
      req.on('error', (e) => ok({ status: 'error', body: String(e.code || e) }));
      req.write(raw.slice(0, 50));
      setTimeout(() => fail(new Error('no venció')), 3000).unref();
    });
    assert.equal(lenta.status, 408);
    assert.match(lenta.body, /cuerpo_lento/);
    assert.equal(leyeron(), 0);
    // el único cupo quedó libre: una petición buena pasa
    const bueno = await post(port, raw, firmado(raw));
    assert.equal(bueno.status, 200);
  } finally { srv.close(); }
});

test('puerta: un cuerpo que llega a tiempo no recibe 408 aunque la transcripción tarde más que el reloj', async () => {
  let soltar; const lento = new Promise((ok) => { soltar = ok; });
  const { srv, port } = await levantar({ maxConcurrentes: 1, maxLecturaMs: 100, lento });
  try {
    const raw = JSON.stringify(audio());
    const a = post(port, raw, firmado(raw));
    await new Promise((ok) => setTimeout(ok, 300));
    soltar();
    assert.equal((await a).status, 200);
  } finally { srv.close(); }
});
