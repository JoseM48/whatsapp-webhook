'use strict';

// CUADROS DE VIDEO EN MEMORIA (CASO-0622 fase 1b). Video SINTÉTICO (colores y "cuadro N", generado con Chrome).
// Usa el Chrome de puppeteer de verdad; si en esta máquina no hay (p. ej. sin descargar), la prueba se salta.
// Para correrla con el Chrome de la máquina: PUPPETEER_CACHE_DIR=<carpeta> node --test test/video-cuadros.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sacarCuadros, metodoDisponible } = require('../lib/pilot/video-cuadros');

const silencio = { info() {}, warn() {}, error() {} };

test('saca 4 cuadros distintos (JPEG) de un MP4 H.264 sin tocar el disco', async (t) => {
  if (!(await metodoDisponible())) return t.skip('sin Chrome de puppeteer en esta máquina');
  const video = fs.readFileSync(path.join(__dirname, 'fixtures', 'video-sintetico.mp4'));
  const r = await sacarCuadros(video, { n: 4, logger: silencio });
  assert.equal(r.metodo, 'chrome');
  assert.equal(r.cuadros.length, 4);
  for (const c of r.cuadros) assert.equal(Buffer.from(c, 'base64').subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.equal(new Set(r.cuadros.map((c) => crypto.createHash('sha256').update(c).digest('hex'))).size, 4, 'cuadros de instantes distintos');
});

test('con el proceso pesado no abre Chrome; con basura no lanza', async () => {
  const r = await sacarCuadros(Buffer.from('x'), { logger: silencio, rss: () => 400 * 1024 * 1024 });
  assert.deepEqual(r.cuadros, []);
  const grande = await sacarCuadros(Buffer.alloc(13 * 1024 * 1024), { logger: silencio, rss: () => 0 });
  assert.deepEqual(grande.cuadros, [], 'un video de más de 12 MB sigue solo con su audio');
  const r2 = await sacarCuadros(Buffer.from('no es un video'), { logger: silencio, plazoMs: 8000 });
  assert.deepEqual(r2.cuadros, []);
});
