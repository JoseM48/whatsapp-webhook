'use strict';

// ALMACÉN DE ADJUNTOS POR PARTES (CASO-0857, prevención de fondo; diseño + interfaz, sin desplegar).
//
// Hoy (inbound-media.js): el webhook baja el archivo de Meta ENTERO a memoria
// (`responseType: 'arraybuffer'`), lo pasa a base64 (+33 %) y lo manda en el JSON al PMS,
// que lo parsea entero y lo guarda en una columna `bytea`. Un video de 21,7 MB son ~29 MB
// de JSON, varias copias en memoria en cada lado y una fila enorme en una base de 256 MB:
// así cayó 38 veces (17-22 dic). El tope de 10 MB (rama fix/caso-0857-tope-video) contiene;
// esto es el fondo.
//
// Diseño:
// 1. El webhook baja de Meta como FLUJO (`responseType: 'stream'`) y lo pasa directo al
//    almacén, por partes de `tamanoParte` (8 MB por defecto; S3/R2 exige >= 5 MB salvo la
//    última). En memoria hay a lo sumo UNA parte. Se calcula sha256 y tamaño al vuelo y se
//    corta (y se aborta lo subido) al pasar `maxBytes`.
// 2. Al PMS viaja solo la REFERENCIA, nunca el contenido:
//      adjunto.almacen_ref = { almacen: 'r2'|'local', clave, sha256, size_bytes, mime_type }
//    El PMS guarda la referencia en la fila (sin `bytea`), y para servirlo pide al almacén un
//    enlace firmado de corta vida (o lo lee como flujo). Lado PMS: por construir en su Bloque
//    (adjuntoSchema de inbound-attachments.js acepta `almacen_ref` en lugar de `contenido_base64`).
// 3. Adaptadores con la misma interfaz:
//      guardarFlujo(readable, {mimeType, maxBytes, prefijo}) -> {almacen, clave, size_bytes, sha256, mime_type}
//      abrir(clave) -> Readable          borrar(clave) -> void          disponible: bool
//    - `local`: carpeta del disco, para pruebas y para el PC. Escribe a un .parcial y renombra.
//    - `r2`: Cloudflare R2 por la API de S3 (multipart: CreateMultipartUpload, UploadPart,
//      CompleteMultipartUpload, AbortMultipartUpload). NECESITA credencial de José
//      (R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY en Render). Sin ella,
//      `disponible=false` y guardarFlujo lanza `almacen_sin_credencial`: quien llama sigue con
//      el camino de hoy (adjunto sin contenido, «no se pudo guardar»), nunca pierde el mensaje.
//      La firma SigV4 se inyecta (`firmar`) para no meter el SDK de AWS hasta que haya credencial.
// 4. Nada de esto se enciende sin: credencial de R2 (José), lado PMS construido, prueba con un
//    video real de 20+ MB midiendo memoria de los dos servicios, y revisión independiente.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const TAMANO_PARTE = 8 * 1024 * 1024;
const MIN_PARTE_S3 = 5 * 1024 * 1024;
const fallo = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const claveNueva = (prefijo = 'adjunto') => `${String(prefijo).replace(/[^a-z0-9/_-]/gi, '').slice(0, 60) || 'adjunto'}/${new Date().toISOString().slice(0, 10)}/${crypto.randomBytes(16).toString('hex')}`;
const claveSegura = (clave) => { if (!/^[a-z0-9/_-]{1,160}$/i.test(String(clave)) || String(clave).includes('..')) throw fallo('clave_invalida'); return String(clave); };

/** Transform que cuenta bytes y sha256, y corta al pasar maxBytes. */
function medidor(maxBytes) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  const t = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (maxBytes && size > maxBytes) return cb(fallo('demasiado_grande', { size_bytes: size }));
      hash.update(chunk); return cb(null, chunk);
    }
  });
  t.resultado = () => ({ size_bytes: size, sha256: hash.digest('hex') });
  return t;
}

/**
 * Parte un flujo en trozos de `tamanoParte` y los entrega uno a uno a `subirParte`.
 * Nunca guarda más de una parte en memoria. Si algo falla, llama `abortar` y relanza.
 * backend: { iniciar() -> id, subirParte(id, n, buffer) -> etag, completar(id, partes), abortar(id) }
 */
async function subirPorPartes(readable, backend, { maxBytes = null, tamanoParte = TAMANO_PARTE } = {}) {
  const hash = crypto.createHash('sha256');
  const id = await backend.iniciar();
  const partes = [];
  let trozos = []; let enTrozo = 0; let size = 0; let maxEnMemoria = 0;
  const vaciar = async () => {
    if (!enTrozo) return;
    const buf = Buffer.concat(trozos, enTrozo);
    trozos = []; enTrozo = 0;
    const n = partes.length + 1;
    partes.push({ n, etag: await backend.subirParte(id, n, buf), bytes: buf.length });
  };
  try {
    for await (const chunk of readable) {
      size += chunk.length;
      if (maxBytes && size > maxBytes) throw fallo('demasiado_grande', { size_bytes: size });
      hash.update(chunk);
      let resto = chunk;
      while (resto.length) {
        const cabe = tamanoParte - enTrozo;
        const pedazo = resto.subarray(0, cabe);
        trozos.push(pedazo); enTrozo += pedazo.length; resto = resto.subarray(pedazo.length);
        maxEnMemoria = Math.max(maxEnMemoria, enTrozo);
        if (enTrozo >= tamanoParte) await vaciar();
      }
    }
    await vaciar();
    if (!partes.length) throw fallo('archivo_vacio');
    await backend.completar(id, partes.map(({ n, etag }) => ({ n, etag })));
    return { size_bytes: size, sha256: hash.digest('hex'), partes: partes.length, max_en_memoria: maxEnMemoria };
  } catch (error) {
    try { await backend.abortar(id); } catch (_e) { /* el error que vale es el primero */ }
    throw error;
  }
}

/** Adaptador local (pruebas y PC). */
function crearAlmacenLocal({ dir }) {
  if (!dir) throw fallo('almacen_local_sin_carpeta');
  const ruta = (clave) => path.join(dir, ...claveSegura(clave).split('/'));
  return {
    nombre: 'local', disponible: true,
    async guardarFlujo(readable, { mimeType = null, maxBytes = null, prefijo } = {}) {
      const clave = claveNueva(prefijo);
      const destino = ruta(clave);
      await fs.promises.mkdir(path.dirname(destino), { recursive: true });
      const parcial = `${destino}.parcial`;
      const m = medidor(maxBytes);
      try {
        await pipeline(readable, m, fs.createWriteStream(parcial));
      } catch (error) {
        await fs.promises.rm(parcial, { force: true });
        throw error;
      }
      const { size_bytes, sha256 } = m.resultado();
      if (!size_bytes) { await fs.promises.rm(parcial, { force: true }); throw fallo('archivo_vacio'); }
      await fs.promises.rename(parcial, destino);
      return { almacen: 'local', clave, size_bytes, sha256, mime_type: mimeType };
    },
    abrir: async (clave) => fs.createReadStream(ruta(clave)),
    borrar: async (clave) => fs.promises.rm(ruta(clave), { force: true })
  };
}

/**
 * Adaptador R2 (API de S3, multipart). Sin credencial: disponible=false.
 * `firmar({method, url, headers, body})` -> headers firmados (SigV4); `fetch` inyectable.
 * Por construir con la credencial: firmar (SigV4 o @aws-sdk/client-s3) y abrir con enlace firmado.
 */
function crearAlmacenR2({ env = process.env, firmar = null, fetch: fetchFn = globalThis.fetch, tamanoParte = TAMANO_PARTE } = {}) {
  const cuenta = env.R2_ACCOUNT_ID; const bucket = env.R2_BUCKET;
  const disponible = Boolean(cuenta && bucket && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && firmar);
  if (tamanoParte < MIN_PARTE_S3) throw fallo('parte_muy_pequena');
  const base = disponible ? `https://${cuenta}.r2.cloudflarestorage.com/${bucket}` : null;
  const pedir = async (method, url, body = null, headers = {}) => {
    const r = await fetchFn(url, { method, body, headers: await firmar({ method, url, headers, body }) });
    if (!r.ok) throw fallo('r2_error', { status: r.status });
    return r;
  };
  const etiqueta = (xml, tag) => (String(xml).match(new RegExp(`<${tag}>([^<]+)</${tag}>`)) || [])[1] || null;
  return {
    nombre: 'r2', disponible,
    async guardarFlujo(readable, { mimeType = null, maxBytes = null, prefijo } = {}) {
      if (!disponible) throw fallo('almacen_sin_credencial');
      const clave = claveNueva(prefijo);
      const url = `${base}/${clave}`;
      const r = await subirPorPartes(readable, {
        iniciar: async () => etiqueta(await (await pedir('POST', `${url}?uploads`, null, mimeType ? { 'content-type': mimeType } : {})).text(), 'UploadId'),
        subirParte: async (id, n, buf) => (await pedir('PUT', `${url}?partNumber=${n}&uploadId=${encodeURIComponent(id)}`, buf)).headers.get('etag'),
        completar: async (id, partes) => pedir('POST', `${url}?uploadId=${encodeURIComponent(id)}`,
          `<CompleteMultipartUpload>${partes.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`),
        abortar: async (id) => pedir('DELETE', `${url}?uploadId=${encodeURIComponent(id)}`)
      }, { maxBytes, tamanoParte });
      return { almacen: 'r2', clave, size_bytes: r.size_bytes, sha256: r.sha256, mime_type: mimeType };
    },
    abrir: async () => { throw fallo('r2_abrir_por_construir'); },
    borrar: async (clave) => { if (!disponible) throw fallo('almacen_sin_credencial'); await pedir('DELETE', `${base}/${claveSegura(clave)}`); }
  };
}

/** Elige el almacén por configuración: ADJUNTOS_ALMACEN = 'r2' | 'local' | (vacío = ninguno, el camino de hoy). */
function almacenDesdeEnv(env = process.env, deps = {}) {
  const modo = String(env.ADJUNTOS_ALMACEN || '').toLowerCase();
  if (modo === 'local') return crearAlmacenLocal({ dir: env.ADJUNTOS_ALMACEN_DIR || deps.dir });
  if (modo === 'r2') return crearAlmacenR2({ env, ...deps });
  return null;
}

/**
 * Baja un medio de Meta como flujo directo al almacén (sin buffer entero, sin base64).
 * -> referencia para el PMS, o {estado, motivo} con los mismos estados de inbound-media.js. Nunca lanza.
 */
async function descargarAlAlmacen({ http, url, token, almacen, mimeType = null, maxBytes, prefijo = 'meta', timeoutMs = 60000 }) {
  if (!almacen?.disponible) return { estado: 'no_descargado', motivo: 'almacén no disponible' };
  try {
    const r = await http.get(url, { responseType: 'stream', timeout: timeoutMs, headers: { Authorization: `Bearer ${token}` } });
    const ref = await almacen.guardarFlujo(r.data, { mimeType, maxBytes, prefijo });
    return { estado: 'guardado', almacen_ref: ref, size_bytes: ref.size_bytes, mime_type: mimeType };
  } catch (error) {
    if (error?.code === 'demasiado_grande') return { estado: 'demasiado_grande', motivo: `supera ${Math.round((maxBytes / 1048576) * 10) / 10} MB` };
    return { estado: 'no_descargado', motivo: `descarga fallida (${String(error?.response?.status || error?.code || 'error').slice(0, 40)})` };
  }
}

module.exports = { subirPorPartes, crearAlmacenLocal, crearAlmacenR2, almacenDesdeEnv, descargarAlAlmacen, medidor, TAMANO_PARTE, MIN_PARTE_S3 };
