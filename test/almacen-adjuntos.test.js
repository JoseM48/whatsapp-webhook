'use strict';

// CASO-0857: almacén de adjuntos por partes (diseño + interfaz; modo local de prueba; R2 sin credencial).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { subirPorPartes, crearAlmacenLocal, crearAlmacenR2, almacenDesdeEnv, descargarAlAlmacen } = require('../lib/pilot/almacen-adjuntos');

const MB = 1024 * 1024;
// Flujo de `total` bytes en trozos de 64 KB, sin tener el archivo entero en memoria.
function flujo(total, trozo = 64 * 1024) {
  let dado = 0;
  return new Readable({ read() { if (dado >= total) return this.push(null); const n = Math.min(trozo, total - dado); dado += n; this.push(Buffer.alloc(n, dado % 251)); } });
}
async function sha256DeFlujo(r) { const h = crypto.createHash('sha256'); for await (const c of r) h.update(c); return h.digest('hex'); }
const carpeta = () => fs.mkdtempSync(path.join(os.tmpdir(), 'almacen-'));

function backendFalso() {
  const b = { partes: [], completado: null, abortado: false, mayorParte: 0,
    iniciar: async () => 'up-1',
    subirParte: async (_id, n, buf) => { b.partes.push(buf.length); b.mayorParte = Math.max(b.mayorParte, buf.length); return `e${n}`; },
    completar: async (_id, partes) => { b.completado = partes; },
    abortar: async () => { b.abortado = true; } };
  return b;
}

test('un video de 21,7 MB sube en partes de 8 MB: nunca hay más de una parte en memoria', async () => {
  const b = backendFalso();
  const total = Math.round(21.7 * MB);
  const r = await subirPorPartes(flujo(total), b, { maxBytes: 30 * MB });
  assert.equal(r.size_bytes, total);
  assert.deepEqual(b.partes, [8 * MB, 8 * MB, total - 16 * MB]);
  assert.ok(r.max_en_memoria <= 8 * MB);
  assert.equal(b.completado.length, 3);
  assert.equal(r.sha256, await sha256DeFlujo(flujo(total)));
});

test('contrario: al pasar maxBytes corta, aborta lo subido y no completa', async () => {
  const b = backendFalso();
  await assert.rejects(subirPorPartes(flujo(12 * MB), b, { maxBytes: 10 * MB }), { code: 'demasiado_grande' });
  assert.equal(b.abortado, true);
  assert.equal(b.completado, null);
});

test('un archivo vacío no se completa', async () => {
  const b = backendFalso();
  await assert.rejects(subirPorPartes(flujo(0), b), { code: 'archivo_vacio' });
  assert.equal(b.abortado, true);
});

test('almacén local: guarda, abre igual (sha256) y borra', async () => {
  const dir = carpeta();
  const a = crearAlmacenLocal({ dir });
  const ref = await a.guardarFlujo(flujo(3 * MB), { mimeType: 'video/mp4', maxBytes: 10 * MB, prefijo: 'equipo' });
  assert.equal(ref.almacen, 'local');
  assert.match(ref.clave, /^equipo\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{32}$/);
  assert.equal(ref.size_bytes, 3 * MB);
  assert.equal(await sha256DeFlujo(await a.abrir(ref.clave)), ref.sha256);
  await a.borrar(ref.clave);
  assert.equal(fs.existsSync(path.join(dir, ...ref.clave.split('/'))), false);
});

test('almacén local: lo que pasa el tope no deja archivo a medias', async () => {
  const dir = carpeta();
  const a = crearAlmacenLocal({ dir });
  await assert.rejects(a.guardarFlujo(flujo(2 * MB), { maxBytes: MB }), { code: 'demasiado_grande' });
  const quedan = fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  assert.deepEqual(quedan, []);
});

test('almacén local: una clave con .. no sale de la carpeta', async () => {
  const a = crearAlmacenLocal({ dir: carpeta() });
  await assert.rejects(a.abrir('../../etc/passwd'), { code: 'clave_invalida' });
});

test('R2 sin credencial: no disponible y lanza almacen_sin_credencial (el que llama sigue el camino de hoy)', async () => {
  const r2 = crearAlmacenR2({ env: {} });
  assert.equal(r2.disponible, false);
  await assert.rejects(r2.guardarFlujo(flujo(10)), { code: 'almacen_sin_credencial' });
});

test('R2 con credencial y firma falsas: arma el multipart de S3 (iniciar, partes, completar)', async () => {
  const llamadas = [];
  const fetchFalso = async (url, { method, body }) => {
    llamadas.push({ method, url: url.replace(/^https:\/\/[^/]+/, ''), bytes: body?.length ?? 0 });
    return { ok: true, status: 200, text: async () => '<InitiateMultipartUploadResult><UploadId>U1</UploadId></InitiateMultipartUploadResult>', headers: { get: () => '"etag"' } };
  };
  const env = { R2_ACCOUNT_ID: 'c', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' };
  const r2 = crearAlmacenR2({ env, firmar: async ({ headers }) => headers, fetch: fetchFalso, tamanoParte: 5 * MB });
  assert.equal(r2.disponible, true);
  const ref = await r2.guardarFlujo(flujo(11 * MB), { mimeType: 'video/mp4', maxBytes: 20 * MB, prefijo: 'meta' });
  assert.equal(ref.almacen, 'r2');
  assert.deepEqual(llamadas.map((l) => l.method), ['POST', 'PUT', 'PUT', 'PUT', 'POST']);
  assert.match(llamadas[0].url, /\?uploads$/);
  assert.match(llamadas[1].url, /partNumber=1&uploadId=U1/);
  assert.deepEqual(llamadas.slice(1, 4).map((l) => l.bytes), [5 * MB, 5 * MB, MB]);
});

test('almacenDesdeEnv: vacío = ninguno (camino de hoy); local con carpeta', () => {
  assert.equal(almacenDesdeEnv({}), null);
  assert.equal(almacenDesdeEnv({ ADJUNTOS_ALMACEN: 'local', ADJUNTOS_ALMACEN_DIR: carpeta() }).nombre, 'local');
  assert.equal(almacenDesdeEnv({ ADJUNTOS_ALMACEN: 'r2' }).disponible, false);
});

test('descargarAlAlmacen: pide a Meta como flujo y devuelve solo la referencia (sin base64)', async () => {
  const pedidos = [];
  const http = { get: async (url, opts) => { pedidos.push(opts.responseType); return { data: flujo(2 * MB) }; } };
  const r = await descargarAlAlmacen({ http, url: 'https://x', token: 't', almacen: crearAlmacenLocal({ dir: carpeta() }), mimeType: 'video/mp4', maxBytes: 10 * MB });
  assert.deepEqual(pedidos, ['stream']);
  assert.equal(r.estado, 'guardado');
  assert.equal(r.almacen_ref.size_bytes, 2 * MB);
  assert.equal(JSON.stringify(r).includes('contenido_base64'), false);
});

test('descargarAlAlmacen: grande -> demasiado_grande; sin almacén -> no_descargado; nunca lanza', async () => {
  const http = { get: async () => ({ data: flujo(12 * MB) }) };
  const grande = await descargarAlAlmacen({ http, url: 'u', token: 't', almacen: crearAlmacenLocal({ dir: carpeta() }), maxBytes: 10 * MB });
  assert.deepEqual(grande, { estado: 'demasiado_grande', motivo: 'supera 10 MB' });
  const sin = await descargarAlAlmacen({ http, url: 'u', token: 't', almacen: null, maxBytes: 10 * MB });
  assert.equal(sin.estado, 'no_descargado');
  const roto = await descargarAlAlmacen({ http: { get: async () => { throw Object.assign(new Error('x'), { response: { status: 404 } }); } },
    url: 'u', token: 't', almacen: crearAlmacenLocal({ dir: carpeta() }), maxBytes: MB });
  assert.deepEqual(roto, { estado: 'no_descargado', motivo: 'descarga fallida (404)' });
});
