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
// Topes: archivo 2 MB; cada entrada del zip descomprime a lo sumo 300 KB (zip
// bomb y XML malicioso); 2 hojas, 30 filas, 12 columnas, 60 caracteres por celda, 1800 en total.
// PII (revision 3-dic): falla cerrado, ver filtrarFilas: solo pasan encabezados de venta reconocidos, fechas y numeros;
// ningun texto libre ni el nombre de la hoja. Ademas correos, telefonos y 6+ digitos se tachan celda por celda.
// Palanca propia: solo se lee con begin.leer_hoja (lectura_imagenes_v1.hojas.habilitada, PMS). No hay formulas ni macros:
// solo se lee el valor guardado de cada celda. Nunca se escribe en logs.
// Revision 4 (auditor R3): fechas con lista cerrada de meses (pedido 1); del encabezado solo se imprimen las palabras
// del vocabulario (pedido 3); en precio, 7-9 digitos se tachan si la columna no trae formato de dinero (pedido 4); en
// habitacion, letras pegadas o con guion (pedido 5).
// RIESGOS CONOCIDOS, sin cambiar (auditor R3, pedidos 6, 8, 9 y 10):
//  - (6) "NIT" en una lectura de PDF/imagen la vuelve documento de identidad: una cotizacion de empresa con su NIT no
//    se lee (falla hacia lo seguro; inbound-image-reader.js).
//  - (8) Los datos de venta escritos como texto en una celda ("10 al 15 de diciembre", "2 adultos") se pierden; si
//    solo quedan fechas sueltas, Cami recibe fechas sin contexto.
//  - (9) Un CSV que llega con tipo text/csv nunca se pide; queda documentado, sin cambio.
//  - (10) Un documento repartido en celdas vecinas ("1032 | 456 | 789") pasa: cada celda es un numero corto.
//  - (consecuencia del 4) Excel guarda los numeros sin formato: una columna de precio de un .xlsx con valores de 7 a 9
//    digitos y sin ningun "$" ni separador de miles en texto sale tachada entera (falla hacia lo seguro).
// RIESGOS CONOCIDOS, sin cambiar (auditor R4, pedidos 5, 6 y 7):
//  - (R4-5) Precio: basta UN valor con "$" o separador de miles en la columna para que un numero de 7 a 9 digitos sin
//    formato de otra fila pase ("$ 450.000" en una fila y "10324567" en otra: pasa). "32.456.789" pasa y ademas
//    cuenta como formato de dinero.
//  - (R4-6) Fechas: "Julio 30", "Abril 12", "Mar 12", "June 5", "August 3" pasan como fecha y tambien pueden ser
//    nombres de persona. No tiene arreglo limpio.
//  - (R4-7) PENDIENTE DE JOSE antes de encender hojas (hojas.habilitada sigue en false): en un xlsx real un precio de
//    $1.000.000 o mas guardado sin formato ("2500000" en una columna sin "$") sale tachado. Con estadias por mes es lo
//    normal: Cami recibiria la fecha sin el valor. Decidir si se acepta.
// Nunca lanza: devuelve null si no se puede leer.

const zlib = require('node:zlib');

const HOJA_MAX_BYTES = 2 * 1024 * 1024;
// Tope del XML DESCOMPRIMIDO por entrada (revision 2-dic: un XML de 120 KB mal cerrado congelaba el hilo 2 s). 300 KB
// y lectura lineal (indexOf, sin expresiones con retroceso): una hoja de 30 filas cabe de sobra.
const ENTRADA_MAX_BYTES = 300 * 1024;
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
  try {
    return zlib.inflateRawSync(datos, { maxOutputLength: ENTRADA_MAX_BYTES }).toString('utf8');
  } catch (_) {
    return null; // pasa el tope (o esta corrupta): la entrada no se lee
  }
}


// Recorrido LINEAL de <tag ...>...</tag> y <tag .../> con indexOf (sin retroceso). Si una etiqueta no cierra, se
// detiene: nunca vuelve a escanear desde el principio.
function bloques(xml, tag, max = Infinity) {
  const s = String(xml);
  const salida = [];
  const abre = `<${tag}`;
  const cierra = `</${tag}>`;
  let p = 0;
  while (salida.length < max) {
    const i = s.indexOf(abre, p);
    if (i < 0) break;
    const sig = s.charCodeAt(i + abre.length);
    if (!(sig === 32 || sig === 62 || sig === 47 || sig === 9 || sig === 10 || sig === 13)) { p = i + 1; continue; }
    const gt = s.indexOf('>', i);
    if (gt < 0) break;
    const attrs = s.slice(i + abre.length, gt);
    if (attrs.endsWith('/')) { salida.push({ attrs: attrs.slice(0, -1), cuerpo: '' }); p = gt + 1; continue; }
    const fin = s.indexOf(cierra, gt + 1);
    if (fin < 0) break;
    salida.push({ attrs, cuerpo: s.slice(gt + 1, fin) });
    p = fin + cierra.length;
  }
  return salida;
}
const atributo = (attrs, nombre) => {
  const a = String(attrs);
  for (const q of ['"', "'"]) {
    const clave = ` ${nombre}=${q}`;
    const i = (' ' + a).indexOf(clave);
    if (i >= 0) { const ini = i + clave.length - 1; const fin = a.indexOf(q, ini); if (fin >= 0) return a.slice(ini, fin); }
  }
  return undefined;
};

const entidades = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10FFFF))).replace(/&amp;/g, '&');
const textosDe = (xml) => entidades(bloques(xml, 't').map((b) => b.cuerpo).join(''));

function columnaDe(ref) {
  let n = 0;
  for (const ch of String(ref).replace(/[^A-Za-z]/g, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

function filasDeHoja(xml, compartidas) {
  const filas = [];
  for (const fila of bloques(xml, 'row')) {
    if (filas.length >= MAX_FILAS) break;
    const celdas = [];
    for (const c of bloques(fila.cuerpo, 'c', 200)) {
      const col = columnaDe(atributo(c.attrs, 'r') || '');
      if (!(col >= 0) || col >= MAX_COLUMNAS) continue;
      const tipo = atributo(c.attrs, 't') || 'n';
      const v = bloques(c.cuerpo, 'v', 1)[0]?.cuerpo;
      let valor = '';
      if (tipo === 'inlineStr') valor = textosDe(c.cuerpo);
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
  const destinos = new Map(bloques(rels, 'Relationship').map((b) => [atributo(b.attrs, 'Id'), atributo(b.attrs, 'Target')]));
  const compartidasXml = mapa.has('xl/sharedStrings.xml') ? leerEntrada(buf, mapa, 'xl/sharedStrings.xml') : '';
  const compartidas = bloques(compartidasXml, 'si').map((b) => textosDe(b.cuerpo));
  const hojas = [];
  for (const h of bloques(libro, 'sheet', MAX_HOJAS)) {
    const nombre = entidades(atributo(h.attrs, 'name') || `Hoja ${hojas.length + 1}`);
    const rid = atributo(h.attrs, 'r:id');
    let destino = destinos.get(rid) || `worksheets/sheet${hojas.length + 1}.xml`;
    destino = destino.startsWith('/') ? destino.slice(1) : `xl/${destino}`;
    const xml = mapa.has(destino) ? leerEntrada(buf, mapa, destino) : null;
    if (xml) hojas.push({ nombre, filas: filasDeHoja(xml, compartidas) });
  }
  return hojas;
}

// ---- csv -------------------------------------------------------------------
// Cada linea se recorta antes de partirla y cada celda deja de crecer al pasar MAX_CELDA (revision 3-dic, pedido 6:
// un CSV de una sola linea de 2 MB ya no se recorre entero).
const MAX_LINEA = MAX_COLUMNAS * (MAX_CELDA + 8);
function filasCsv(texto) {
  const lineas = String(texto).replace(/^\uFEFF/, '').split(/\r?\n/, MAX_FILAS * 4).filter((l) => l.trim()).slice(0, MAX_FILAS)
    .map((l) => l.slice(0, MAX_LINEA));
  const primera = lineas[0] || '';
  const sep = [';', '\t', ','].map((s) => [s, primera.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  return lineas.map((l) => {
    const celdas = [];
    let actual = '';
    let entre = false;
    for (let i = 0; i < l.length && celdas.length < MAX_COLUMNAS; i += 1) {
      const ch = l[i];
      if (ch === '"') {
        if (entre && l[i + 1] === '"') { if (actual.length < MAX_CELDA) actual += '"'; i += 1; } else entre = !entre;
      } else if (ch === sep && !entre) { celdas.push(actual); actual = ''; } else if (actual.length < MAX_CELDA) actual += ch;
    }
    if (celdas.length < MAX_COLUMNAS) celdas.push(actual);
    return celdas;
  });
}

// Mismo criterio que sanearLectura (correos, telefonos, 9+ digitos agrupados) y ademas toda secuencia de 6+ digitos
// seguidos. Precios con puntos se conservan. Se aplica CELDA POR CELDA y los separadores son [ \t] (revision 3-dic,
// pedido 2: sobre la tabla junta, el valor de una fila se pegaba con el año de la fecha de la fila siguiente).
function tachar(texto) {
  const omitido = '[número omitido]';
  return String(texto || '')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[correo omitido]')
    .replace(/\+\d[\d \t().-]{7,}\d/g, omitido)
    .replace(/(?<![\d.])3\d{2}[ \t-]?\d{3}[ \t-]?\d{4}(?![\d.])/g, omitido)
    .replace(/(\$[ \t]?)?\d+(?:[. \t]\d+)+/g, (m, pesos) => (!pesos && m.replace(/\D/g, '').length >= 9 ? omitido : m))
    .replace(/\d{6,}/g, omitido);
}

// FALLA CERRADO (revision 3-dic, pedidos 1 y 4; decision 2026-10-23: de documentos de personas, solo la categoria).
// Ningun texto libre de la hoja llega al modelo: ni nombres, ni direcciones, ni observaciones, ni el nombre de la hoja.
// Pasan SOLO:
//  - el ENCABEZADO de una columna reconocida como de venta (todas sus palabras en el vocabulario de abajo). El
//    encabezado se busca en las primeras 5 filas (titulo arriba, lo normal en Excel); sin encabezado, ninguno pasa.
//  - celdas que sean fecha o numero (cantidad o valor), en cualquier columna; si/no solo en una columna reconocida; en
//    una columna de habitacion, ademas un codigo corto con digito ("A1", "LF-301") o un tipo ("doble", "suite").
// Lo demas queda vacio. Una columna sin encabezado reconocido y sin ninguna fecha o numero entero (solo tachados) se
// quita; al final se dice cuantas columnas se omitieron.
const sinTildes = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
// Revision 4 (pedido 3): toda letra (tambien cirilico, chino...) forma palabra, asi una palabra fuera del vocabulario
// invalida el encabezado; y del encabezado solo se imprimen las palabras del vocabulario.
const palabrasDe = (s) => sinTildes(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}$#%]+/u).filter(Boolean);
const VOCAB_FECHA = new Set(['fecha', 'fechas', 'llegada', 'salida', 'entrada', 'ingreso', 'egreso', 'checkin', 'checkout', 'check', 'in', 'out',
  'desde', 'hasta', 'inicio', 'fin', 'dia', 'mes', 'hora']);
const VOCAB_HABITACION = new Set(['habitacion', 'habitaciones', 'hab', 'cuarto', 'cuartos', 'apartamento', 'apartamentos', 'apto', 'aptos',
  'unidad', 'unidades', 'tipo', 'acomodacion', 'alojamiento']);
const VOCAB_PRECIO = new Set(['valor', 'valores', 'precio', 'precios', 'tarifa', 'tarifas', 'total', 'subtotal', 'monto', 'costo', 'costos',
  'abono', 'saldo', 'iva', 'descuento', 'cop', 'usd', '$']);
const VOCAB_CANTIDAD = new Set(['noches', 'noche', 'dias', 'meses', 'semanas', 'personas', 'persona', 'huespedes', 'huesped', 'adultos', 'ninos',
  'menores', 'pax', 'cantidad', 'cant', 'camas', 'cama', 'mascotas', 'mascota', 'parqueadero', 'parqueaderos', 'desayuno', 'estadia', 'duracion']);
const VOCAB_RELLENO = new Set(['de', 'del', 'la', 'el', 'las', 'los', 'por', 'en', 'a', 'y', 'n', 'no', 'num', 'numero', 'nro', '#', '%', 'x', 'total']);
const enVocabulario = (w) => VOCAB_FECHA.has(w) || VOCAB_HABITACION.has(w) || VOCAB_PRECIO.has(w) || VOCAB_CANTIDAD.has(w) || VOCAB_RELLENO.has(w);
// Se imprime cada palabra tal como vino (con su caja y tildes) solo si, normalizada, esta en el vocabulario.
const encabezadoImpreso = (celda) => String(celda || '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').split(/[^\p{L}\p{N}$#%]+/u)
  .filter((w) => w && palabrasDe(w).length === 1 && enVocabulario(palabrasDe(w)[0])).join(' ');
function claseDeEncabezado(celda) {
  const p = palabrasDe(celda);
  if (!p.length || String(celda).length > 40) return null;
  if (!p.every(enVocabulario)) return null;
  if (p.some((w) => VOCAB_HABITACION.has(w))) return 'habitacion';
  if (p.some((w) => VOCAB_PRECIO.has(w))) return 'precio';
  if (p.some((w) => VOCAB_FECHA.has(w))) return 'fecha';
  if (p.some((w) => VOCAB_CANTIDAD.has(w))) return 'cantidad';
  return null;
}
// Revision 4 (pedido 1): lista CERRADA de meses completos y abreviaturas exactas, delimitada por palabra: "12 Mariana",
// "3 Marcos", "Julian 30", "Martinez 12" o "Mayra 9" ya no son fechas.
const MESES = '(?:(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre'
  + '|january|february|march|april|june|july|august|september|october|november|december)'
  + '|(?:ene|feb|mar|abr|may|jun|jul|ago|sep|sept|set|oct|nov|dic|jan|apr|aug|dec)\\.?)(?![\\p{L}])';
const ES_FECHA = new RegExp(`^(?:\\d{4}-\\d{1,2}-\\d{1,2}(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2})?)?|\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{1,2}(?:\\s+de)?[\\s/-]+${MESES}(?:(?:\\s+de)?[\\s/-]+\\d{2,4})?|${MESES}\\s+\\d{1,2}(?:,?\\s+\\d{2,4})?|\\d{1,2}:\\d{2}(?:\\s?[ap]\\.?\\s?m\\.?)?)$`, 'iu');
const ES_NUMERO = /^(?:\$|cop|usd)?\s?[-+]?\d[\d.,\s]{0,18}\s?(?:\$|cop|usd|%|noches?|d[ií]as?|meses?|personas?|pax)?$/i;
const ES_SI_NO = /^(?:s[ií]|no|x|yes)$/i;
// Revision 4 (pedido 5): el codigo lleva letras PEGADAS o con guion ("LF-301", "301A", "A-12"); "Ana 12", "Eva 101" y
// "Cr 43A" no pasan. Tras la palabra "apto/hab/cuarto" si cabe un espacio ("apto 301").
const ES_HABITACION = /^(?:(?:apto|apartamento|hab(?:itaci[oó]n)?|cuarto)\.?\s*)?[a-z]{0,3}-?\d{1,4}[a-z]?$|^(?:sencilla|doble|triple|cu[aá]druple|suite|estudio|loft|familiar|king|queen|twin|compartida|privada)$/i;
const SERIAL_EXCEL = /^\d{5}(?:\.\d+)?$/;
function serialAFecha(t) {
  const n = Number(t);
  if (!(n >= 36526 && n <= 73051)) return null; // 2000-01-01 .. 2099-12-31
  return new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000).toISOString().slice(0, 10);
}
// Formato de dinero en una celda: "$" o separador de miles ("1.500.000", "1,500,000").
const CON_FORMATO_DINERO = /\$|(?<![\d.,])\d{1,3}(?:[.,]\d{3})+(?!\d)/;
// `precioSinFormato`: la columna de precio no trae NINGUN valor con formato de dinero (revision 4, pedido 4).
function celdaPermitida(texto, clase, { precioSinFormato = false } = {}) {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (clase === 'fecha' && SERIAL_EXCEL.test(t)) return serialAFecha(t) || '';
  if (ES_FECHA.test(t) || (clase && ES_SI_NO.test(t))) return t;
  if (ES_NUMERO.test(t)) {
    // Fuera de una columna de precio, un numero agrupado de 7+ digitos ("1.032.456") puede ser un documento.
    const digitos = t.replace(/\D/g, '').length;
    if (clase !== 'precio' && digitos >= 7) return '[número omitido]';
    // En una columna de precio un valor sin puntos ("450000") se conserva hasta 9 digitos; 10+ = documento o celular.
    // Revision 4 (pedido 4): de 7 a 9 digitos solo pasan si la columna trae algun valor con formato de dinero.
    if (clase === 'precio' && precioSinFormato && digitos >= 7) return '[número omitido]';
    if (clase === 'precio') return digitos >= 10 ||/(?<![\d.])3\d{2}[ 	-]?\d{3}[ 	-]?\d{4}(?![\d.])/.test(t) ? '[número omitido]' : t;
    return t;
  }
  if (clase === 'habitacion' && ES_HABITACION.test(t)) return t;
  return '';
}

const FILAS_BUSCA_ENCABEZADO = 5;
// -> { filas, omitidas } con las filas ya filtradas (texto final por celda).
function filtrarFilas(filasCrudas) {
  // Cada celda se recorta ANTES de filtrar (revision 3-dic, pedido 6).
  const filas = filasCrudas.map((f) => Array.from(f, (c) => String(c ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CELDA)));
  if (!filas.length) return { filas, omitidas: 0 };
  let cab = -1;
  let mejor = 0;
  filas.slice(0, FILAS_BUSCA_ENCABEZADO).forEach((f, r) => {
    const n = f.filter((c) => claseDeEncabezado(c)).length;
    if (n > mejor) { mejor = n; cab = r; }
  });
  const ancho = Math.max(...filas.map((f) => f.length));
  const clases = Array.from({ length: ancho }, (_, i) => (cab >= 0 ? claseDeEncabezado(filas[cab][i]) : null));
  const precioSinFormato = clases.map((c, i) => c === 'precio' && !filas.some((f, r) => r !== cab && CON_FORMATO_DINERO.test(f[i] || '')));
  const salida = filas.map((f, r) => Array.from({ length: ancho }, (_, i) => {
    if (r === cab) return clases[i] ? encabezadoImpreso(f[i]) : '';
    const celda = celdaPermitida(f[i], clases[i], { precioSinFormato: precioSinFormato[i] });
    return clases[i] === 'precio' ? celda : tachar(celda);
  }));
  const vivas = [];
  let omitidas = 0;
  for (let i = 0; i < ancho; i += 1) {
    // Una columna sin encabezado reconocido sigue solo si trae alguna fecha o numero que paso entero.
    const conDato = salida.some((f, r) => r !== cab && f[i] && !f[i].includes('omitido]'));
    if (clases[i] || conDato) vivas.push(i);
    else if (filas.some((f) => f[i])) omitidas += 1;
  }
  const final = salida.map((f) => vivas.map((i) => f[i])).filter((f) => f.some((c) => c));
  return { filas: final, omitidas };
}

// -> texto tabular corto ("Hoja 1:\nA | B | C\n...") o null. Nunca lanza.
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
    hojas.forEach((h, n) => {
      const { filas, omitidas } = filtrarFilas(h.filas);
      if (!filas.length) return;
      // El nombre de la hoja no pasa (puede ser el de una persona): solo su numero.
      if (tipo === 'xlsx') partes.push(`Hoja ${n + 1}:`);
      for (const fila of filas) partes.push(fila.join(' | ').replace(/(?: \|)+$/, ''));
      if (omitidas) partes.push(`(${omitidas} columna${omitidas === 1 ? '' : 's'} con texto libre o datos de personas, omitida${omitidas === 1 ? '' : 's'})`);
    });
    const texto = partes.join('\n').trim();
    return texto && /\d/.test(texto) ? texto.slice(0, MAX_TEXTO) : null;
  } catch (_) {
    return null;
  }
}

module.exports = { textoDeHoja, tipoDeHoja, tachar, filtrarFilas, celdaPermitida, claseDeEncabezado, HOJA_MAX_BYTES, MAX_FILAS, MAX_COLUMNAS, MAX_TEXTO };
