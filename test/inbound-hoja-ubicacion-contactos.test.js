'use strict';

// Excel/CSV entrante, ubicacion y contacto de un huesped como texto para Cami
// (José Manuel, 2026-12-02). Sin llamadas a la API.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { textoDeHoja, tipoDeHoja } = require('../lib/pilot/inbound-hoja');
const { InboundImageReader, createImageBurst, prepararTurnoImagen, iniciarLectura, MARCADOR_DOCUMENTO } = require('../lib/pilot/inbound-image-reader');
const { extractMetaMessages, textoParaCami, textoDeUbicacion, textoDeContactosHuesped, m0CommercialText } = require('../lib/pilot/meta-inbound');

const TEL = '573146892662';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SILENCIO = { info() {}, error() {} };

// zip minimo (deflate o stored) para armar un .xlsx de prueba.
function zip(entradas, metodo = 8) {
  const locales = [];
  const centrales = [];
  let offset = 0;
  for (const [nombre, texto] of Object.entries(entradas)) {
    const nom = Buffer.from(nombre);
    const crudo = Buffer.from(texto);
    const datos = metodo === 8 ? zlib.deflateRawSync(crudo) : crudo;
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(metodo, 8); l.writeUInt32LE(datos.length, 18);
    l.writeUInt32LE(crudo.length, 22); l.writeUInt16LE(nom.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(metodo, 10); c.writeUInt32LE(datos.length, 20);
    c.writeUInt32LE(crudo.length, 24); c.writeUInt16LE(nom.length, 28); c.writeUInt32LE(offset, 42);
    locales.push(l, nom, datos);
    centrales.push(c, nom);
    offset += 30 + nom.length + datos.length;
  }
  const cd = Buffer.concat(centrales);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(entradas).length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locales, cd, e]);
}

function xlsx(filas, metodo = 8) {
  const compartidas = [];
  const idx = (t) => {
    let i = compartidas.indexOf(t);
    if (i < 0) { compartidas.push(t); i = compartidas.length - 1; }
    return i;
  };
  const cols = 'ABCDEFGHIJKLMNOP';
  const rows = filas.map((f, r) => `<row r="${r + 1}">${f.map((v, c) => (typeof v === 'number'
    ? `<c r="${cols[c]}${r + 1}"><v>${v}</v></c>` : `<c r="${cols[c]}${r + 1}" t="s"><v>${idx(v)}</v></c>`)).join('')}</row>`).join('');
  return zip({
    'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="Huéspedes &amp; fechas" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<sst>${compartidas.map((t) => `<si><t>${t.replace(/&/g, '&amp;')}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${rows}</sheetData></worksheet>`
  }, metodo);
}

const adj = (buf, extra = {}) => ({ tipo: 'document', estado: 'guardado', mime_type: MIME_XLSX, filename: 'huespedes.xlsx',
  contenido_base64: buf.toString('base64'), ...extra });

test('xlsx: primeras filas como texto tabular, con el nombre de la hoja y los digitos largos tachados', () => {
  const filas = [['Cuarto', 'Llegada', 'Noches', 'Referencia'], ['A1', '2027-01-10', 30, '1032456789'], ['A2', '2027-01-10', 30, 'cc 9876543']];
  for (const metodo of [8, 0]) {
    const t = textoDeHoja(adj(xlsx(filas, metodo)));
    assert.match(t, /^Hoja "Huéspedes & fechas":/);
    assert.match(t, /Cuarto \| Llegada \| Noches \| Referencia/);
    assert.match(t, /A1 \| 2027-01-10 \| 30 \| \[número omitido\]/);
    assert.doesNotMatch(t, /1032456789|9876543/);
  }
});

test('xlsx: tope de filas, columnas y celdas; zip mal formado, .xls y archivo grande devuelven null', () => {
  const filas = Array.from({ length: 80 }, (_, i) => Array.from({ length: 14 }, (_, c) => (c === 0 ? `f${i}` : c === 1 && i === 0 ? 'x'.repeat(100) : 'y')));
  const t = textoDeHoja(adj(xlsx(filas)));
  assert.equal(t.split('\n').length, 31, '1 linea de hoja + 30 filas');
  assert.ok(t.length <= 1800);
  assert.doesNotMatch(t, /x{61}/);
  assert.equal(textoDeHoja(adj(Buffer.from('PK\x03\x04basura'))), null);
  const xls = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0]), Buffer.alloc(100)]);
  assert.equal(tipoDeHoja(adj(xls, { mime_type: 'application/vnd.ms-excel', filename: 'a.xls' })), null);
  assert.equal(tipoDeHoja(adj(Buffer.alloc(2.5 * 1024 * 1024, 1))), null, 'sobre 2 MB');
  assert.equal(tipoDeHoja({ ...adj(xlsx([['a']])), estado: 'no_descargado' }), null);
});

test('csv: separador ; o , y comillas; correos y telefonos tachados', () => {
  const csv = (txt, extra) => adj(Buffer.from(txt), { mime_type: 'text/csv', filename: 'x.csv', ...extra });
  const t = textoDeHoja(csv('Cuarto;Correo;Celular;Valor\n"A; 1";ana@correo.co;300 123 4567;$3.300.000\n'));
  assert.match(t, /Cuarto \| \[columna omitida\] \| \[columna omitida\] \| Valor/);
  assert.match(t, /A; 1 \|  \|  \| \$3\.300\.000/);
  assert.equal(textoDeHoja(csv('a,b\n1,2', { mime_type: 'application/vnd.ms-excel' })), 'a | b\n1 | 2');
});

test('hoja entra al turno como lectura (igual que PDF), sin llamar al modelo; sin flag no se lee', async () => {
  const client = { llamadas: [], messages: { async create() { this.llamadas.push(1); return {}; } } };
  const reader = new InboundImageReader({ client, model: 'm', logger: SILENCIO });
  const burst = createImageBurst();
  const a = adj(xlsx([['Cuarto', 'Noches'], ['Ana', 30]]));
  assert.equal(iniciarLectura({ reader, burst, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: a, begin: {} }), null);
  const entrada = iniciarLectura({ reader, burst, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: a, begin: { leer_imagen: true } });
  const turno = await prepararTurnoImagen({ burst, phone: TEL, raw: MARCADOR_DOCUMENTO, entrada });
  assert.match(turno.text, /\(hoja de cálculo\)\nHoja "Huéspedes & fechas":\nCuarto \| Noches\nAna \| 30/);
  assert.deepEqual(turno.lecturaImagen, { categoria: 'solicitud' });
  assert.equal(client.llamadas.length, 0);
  // Hoja ilegible: no se lee y queda el marcador de siempre.
  const mala = adj(Buffer.from('PK\x03\x04basura'));
  const b2 = createImageBurst();
  const e2 = iniciarLectura({ reader, burst: b2, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: mala, begin: { leer_imagen: true } });
  assert.deepEqual(await e2.promesa, { categoria: 'otro', lectura: null });
  const t2 = await prepararTurnoImagen({ burst: b2, phone: TEL, raw: MARCADOR_DOCUMENTO, entrada: e2 });
  assert.equal(t2.text, MARCADOR_DOCUMENTO);
});

function payload(message) {
  return { entry: [{ changes: [{ value: { metadata: { phone_number_id: '1' }, messages: [{ from: TEL, id: 'wamid.1', timestamp: '1760000000', ...message }] } }] }] };
}

test('ubicacion de un huesped: texto con lugar, direccion y coordenadas a 4 decimales; el PMS sigue recibiendo el marcador', () => {
  const [m] = extractMetaMessages(payload({ type: 'location', location: { latitude: 6.2108123, longitude: -75.5711987, name: 'Parque Lleras', address: 'Calle 9 #37' } }));
  const raw = m0CommercialText(m);
  assert.equal(raw, '[M0_UNSUPPORTED_INBOUND:location]');
  assert.equal(textoParaCami(m, raw),
    '[El cliente compartió una ubicación de WhatsApp: lugar "Parque Lleras"; coordenadas 6.2108, -75.5712; dirección "Calle 9 #37"]');
  assert.equal(textoDeUbicacion(null), null);
  const [sin] = extractMetaMessages(payload({ type: 'location', location: { latitude: 'x', longitude: 1 } }));
  assert.equal(textoParaCami(sin, m0CommercialText(sin)), '[M0_UNSUPPORTED_INBOUND:location]');
});

test('contacto de un huesped: nombre y telefono solo con los ultimos 4 digitos; nada mas cambia', () => {
  const [m] = extractMetaMessages(payload({ type: 'contacts', contacts: [{ name: { formatted_name: 'María López' },
    phones: [{ phone: '+57 300 123 4567', wa_id: '573001234567' }] }, { name: { first_name: 'Juan' }, phones: [] }] }));
  const t = textoParaCami(m, m0CommercialText(m));
  assert.match(t, /María López \(teléfono terminado en 4567\); Juan \(sin teléfono\)/);
  assert.doesNotMatch(t, /300|1234|57300/);
  assert.equal(textoDeContactosHuesped([]), null);
  assert.equal(textoParaCami({}, '[M0_UNSUPPORTED_INBOUND:image]'), '[M0_UNSUPPORTED_INBOUND:image]');
  assert.equal(textoParaCami({}, 'hola'), 'hola');
});

test('xlsx malicioso: XML sin cerrar de 1 MB no congela (tope 300 KB y lectura lineal)', () => {
  const sucio = '<worksheet><sheetData><row r="1">' + '<c r="A1" t="inlineStr"><is><t>'.repeat(20000);
  const grande = '<worksheet><sheetData>' + '<row><c '.repeat(150000);
  for (const hoja of [sucio, grande, '<worksheet><sheetData>' + '<c '.repeat(400000)]) {
    const buf = zip({
      'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="H" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': hoja
    });
    const inicio = Date.now();
    assert.equal(textoDeHoja(adj(buf)), null);
    assert.ok(Date.now() - inicio < 300, 'tardo ' + (Date.now() - inicio) + ' ms');
  }
  // XML bien formado de 300 KB+ se rechaza por el tope, sin lanzar.
  const filasGrandes = '<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>'.repeat(8000);
  const buf2 = zip({ 'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="H" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>' + filasGrandes + '</sheetData></worksheet>' });
  assert.equal(textoDeHoja(adj(buf2)), null);
});

test('hoja: las columnas de personas y las direcciones no pasan; documentos con puntos tampoco', () => {
  const filas = [['Nombre', 'Cédula', 'Teléfono', 'Llegada', 'Unidades', 'Notas'],
    ['Ana Pérez', '52.123.456', '3001234567', '2027-01-10', 2, 'Calle 10 #5-3'],
    ['Luis Gómez', '1.032.456.789', 'x', '2027-01-11', 1, 'quiere piso alto 52.123.456']];
  const t = textoDeHoja(adj(xlsx(filas)));
  assert.doesNotMatch(t, /Ana|Luis|Pérez|Gómez|52\.123|1\.032|3001234567|Calle/);
  assert.match(t, /2027-01-10 \| 2 \| \[omitido\]/);
  assert.match(t, /quiere piso alto \[número omitido\]/);
});

test('contacto: sin wa_id usa el telefono y deja los ultimos 4 digitos; la palanca apagada deja el marcador', () => {
  const [m] = extractMetaMessages(payload({ type: 'contacts', contacts: [{ name: { formatted_name: 'Ana' }, phones: [{ phone: '+57 300 123 4567' }] }] }));
  const raw = m0CommercialText(m);
  assert.match(textoParaCami(m, raw), /Ana \(teléfono terminado en 4567\)/);
  assert.equal(textoParaCami(m, raw, { activo: false }), raw);
  const [u] = extractMetaMessages(payload({ type: 'location', location: { latitude: 6.2, longitude: -75.5 } }));
  assert.equal(textoParaCami(u, m0CommercialText(u), { activo: false }), '[M0_UNSUPPORTED_INBOUND:location]');
});
