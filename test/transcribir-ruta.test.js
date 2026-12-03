'use strict';

// CASO-0648: POST /internal/voz/transcribir (dictado del Contexto). Sin red: el transcriptor es un doble.
const test = require('node:test');
const assert = require('node:assert/strict');
const { crearManejadorTranscribir, firmar, MAX_AUDIO_BYTES } = require('../lib/voz/transcribir-ruta');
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
