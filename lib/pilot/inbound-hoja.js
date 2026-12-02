'use strict';

// HOJA DE CALCULO ENTRANTE (José Manuel, 2026-12-02: "además del PDF, Excel").
// Un cliente manda un .xlsx o .csv (lista de huespedes, fechas, requisitos de
// una empresa): se vuelve texto tabular corto que entra al turno igual que la
// lectura de una imagen o un PDF (inbound-image-reader.js).
//
// SIN DEPENDENCIAS NUEVAS: el repo no trae lector de xlsx (package.json). Un
// .xlsx es un zip de XML: se lee con node:zlib (entradas 'stored' o 'deflate') y
// expresiones regulares. El .xls binario (OLE) NO se lee: queda el marcador de
// siempre y Cami pide el dato en texto.
//
// Topes: archivo 2 MB; cada entrada del zip descomprime a lo sumo 6 MB (zip
// bomb); 2 hojas, 30 filas, 12 columnas, 60 caracteres por celda, 1800 en total.
// PII: correos, telefonos y toda secuencia de 6+ digitos seguidos se tachan
// (mismas reglas de la imagen y el PDF, mas estricta). No hay formulas ni macros:
// solo se lee el valor guardado de cada celda. Nunca se escribe en logs.
// Nunca lanza: devuelve null si no se puede leer.

const zlib = require('node:zlib');

const HOJA_MAX_BYTES = 2 * 1024 * 1024;
const ENTRADA_MAX_BYTES = 6 * 1024 * 1024;
const MAX_HOJAS = 2;
const MAX_FILAS = 30;
const MAX_COLUMNAS = 12;
const MAX_CELDA = 60;
const MAX_TEXTO = 1800;

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const mimeBase = (m) => String(m || '').toLowerCase().split(';')[0].trim();

// -> 'xlsx' | 'csv' | null segun mime, nombre y firma del archivo.
function tipoDeHoja(adjunto) {
  if (adjunto?.tipo !== 'document' || adjunto?.estado !== 'guardado' || !adjunto?.contenido_base64) return null;
  if (Math.floor(String(adjunto.contenido_base64).length * 3 / 4) > HOJA_MAX_BYTES) return null;
  const mime = mimeBase(adjunto.mime_type);
  const nombre = String(adjunto.filename || '').toLowerCase();
  const cabeza = Buffer.from(String(adjunto.contenido_base64).slice(0, 16), 'base64');
  if (cabeza.length >= 4 && cabeza.readUInt32BE(0) === 0xD0CF11E0) return null; // .xls binario
  if (cabeza.length >= 4 && cabeza.readUInt32LE(0) === 0x04034b50) {
    return mime === MIME_XLSX || nombre.endsWith('.xlsx') ? 'xlsx' : null;
  }
  if (mime === 'text/csv' || nombre.endsWith('.csv')) return 'csv';
  return null;
}

const pareceTexto = (buf) => !buf.subarray(0, 4096).includes(0);

// ---- zip minimo ------------------------------------------------------------
function entradasZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const mapa = new Map();
  for (let n = 0; n < total && n < 2000; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const metodo = buf.readUInt16LE(p + 10);
    const comp = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28);
    const el = buf.readUInt16LE(p + 30);
    const cl = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    mapa.set(buf.toString('utf8', p + 46, p + 46 + nl), { metodo, comp, local });
    p += 46 + nl + el + cl;
  }
  return mapa;
}

function leerEntrada(buf, mapa, nombre) {
  const e = mapa.get(nombre);
  if (!e || e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) return null;
  const inicio = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
  const datos = buf.subarray(inicio, inicio + e.comp);
  if (e.metodo === 0) return datos.length <= ENTRADA_MAX_BYTES ? datos.toString('utf8') : null;
  if (e.metodo !== 8) return null;
  return zlib.inflateRawSync(datos, { maxOutputLength: ENTRADA_MAX_BYTES }).toString('utf8');
}

const entidades = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10FFFF))).replace(/&amp;/g, '&');
const textosDe = (xml) => entidades([...String(xml).matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));

function columnaDe(ref) {
  let n = 0;
  for (const ch of String(ref).replace(/[^A-Za-z]/g, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

function filasDeHoja(xml, compartidas) {
  const filas = [];
  for (const fila of String(xml).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (filas.length >= MAX_FILAS) break;
    const celdas = [];
    for (const c of fila[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const col = columnaDe((/\br="([^"]+)"/.exec(attrs) || [])[1] || '');
      if (!(col >= 0) || col >= MAX_COLUMNAS) continue;
      const tipo = (/\bt="([^"]+)"/.exec(attrs) || [])[1] || 'n';
      const cuerpo = c[2] || '';
      const v = (/<v>([\s\S]*?)<\/v>/.exec(cuerpo) || [])[1];
      let valor = '';
      if (tipo === 'inlineStr') valor = textosDe(cuerpo);
      else if (v == null) valor = '';
      else if (tipo === 's') valor = compartidas[Number(v)] || '';
      else if (tipo === 'b') valor = v === '1' ? 'sí' : 'no';
      else valor = entidades(v);
      celdas[col] = valor;
    }
    if (celdas.some((x) => x)) filas.push(Array.from(celdas, (x) => x || ''));
  }
  return filas;
}

function hojasXlsx(buf) {
  const mapa = entradasZip(buf);
  if (!mapa || !mapa.has('xl/workbook.xml')) return null;
  const libro = leerEntrada(buf, mapa, 'xl/workbook.xml') || '';
  const rels = leerEntrada(buf, mapa, 'xl/_rels/workbook.xml.rels') || '';
  const destinos = new Map([...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [
    (/\bId="([^"]+)"/.exec(m[0]) || [])[1], (/\bTarget="([^"]+)"/.exec(m[0]) || [])[1]]));
  const compartidasXml = mapa.has('xl/sharedStrings.xml') ? leerEntrada(buf, mapa, 'xl/sharedStrings.xml') : '';
  const compartidas = [...String(compartidasXml).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textosDe(m[1]));
  const hojas = [];
  for (const h of libro.matchAll(/<sheet\b[^>]*>/g)) {
    if (hojas.length >= MAX_HOJAS) break;
    const nombre = entidades((/\bname="([^"]*)"/.exec(h[0]) || [])[1] || `Hoja ${hojas.length + 1}`);
    const rid = (/\br:id="([^"]+)"/.exec(h[0]) || [])[1];
    let destino = destinos.get(rid) || `worksheets/sheet${hojas.length + 1}.xml`;
    destino = destino.startsWith('/') ? destino.slice(1) : `xl/${destino}`;
    const xml = mapa.has(destino) ? leerEntrada(buf, mapa, destino) : null;
    if (xml) hojas.push({ nombre, filas: filasDeHoja(xml, compartidas) });
  }
  return hojas;
}

// ---- csv -------------------------------------------------------------------
function filasCsv(texto) {
  const lineas = String(texto).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim()).slice(0, MAX_FILAS);
  const primera = lineas[0] || '';
  const sep = [';', '\t', ','].map((s) => [s, primera.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  return lineas.map((l) => {
    const celdas = [];
    let actual = '';
    let entre = false;
    for (let i = 0; i < l.length; i += 1) {
      const ch = l[i];
      if (ch === '"') {
        if (entre && l[i + 1] === '"') { actual += '"'; i += 1; } else entre = !entre;
      } else if (ch === sep && !entre) { celdas.push(actual); actual = ''; } else actual += ch;
    }
    celdas.push(actual);
    return celdas.slice(0, MAX_COLUMNAS);
  });
}

// Mismo criterio que sanearLectura (correos, telefonos, 9+ digitos agrupados) y
// ademas toda secuencia de 6+ digitos seguidos. Precios con puntos se conservan.
function tachar(texto) {
  const omitido = '[número omitido]';
  return String(texto || '')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[correo omitido]')
    .replace(/\+\d[\d\s().-]{7,}\d/g, omitido)
    .replace(/(?<![\d.])3\d{2}[\s-]?\d{3}[\s-]?\d{4}(?![\d.])/g, omitido)
    .replace(/(\$\s?)?\d+(?:[.\s]\d+)+/g, (m, pesos) => (!pesos && m.replace(/\D/g, '').length >= 9 ? omitido : m))
    .replace(/\d{6,}/g, omitido);
}

// -> texto tabular corto ("Hoja X:\nA | B | C\n...") o null. Nunca lanza.
function textoDeHoja(adjunto) {
  try {
    const tipo = tipoDeHoja(adjunto);
    if (!tipo) return null;
    const buf = Buffer.from(adjunto.contenido_base64, 'base64');
    let hojas;
    if (tipo === 'xlsx') hojas = hojasXlsx(buf);
    else hojas = pareceTexto(buf) ? [{ nombre: null, filas: filasCsv(buf.toString('utf8')) }] : null;
    if (!hojas?.length) return null;
    const partes = [];
    for (const h of hojas) {
      if (!h.filas.length) continue;
      if (h.nombre) partes.push(`Hoja "${h.nombre.slice(0, 40)}":`);
      for (const fila of h.filas) {
        partes.push(fila.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CELDA)).join(' | ').replace(/(?: \|)+$/, ''));
      }
    }
    const texto = tachar(partes.join('\n')).trim();
    return texto ? texto.slice(0, MAX_TEXTO) : null;
  } catch (_) {
    return null;
  }
}

module.exports = { textoDeHoja, tipoDeHoja, tachar, HOJA_MAX_BYTES, MAX_FILAS, MAX_COLUMNAS, MAX_TEXTO };
