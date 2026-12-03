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

test('xlsx: filas como texto tabular, sin el nombre de la hoja y con los digitos largos tachados', () => {
  const filas = [['Cuarto', 'Llegada', 'Noches', 'Referencia'], ['A1', '2027-01-10', 30, '1032456789'], ['A2', '2027-01-10', 30, 'cc 9876543']];
  for (const metodo of [8, 0]) {
    const t = textoDeHoja(adj(xlsx(filas, metodo)));
    assert.match(t, /^Hoja 1:\n/);
    assert.doesNotMatch(t, /Huéspedes/, 'el nombre de la hoja no pasa: puede ser el de una persona');
    assert.match(t, /Cuarto \| Llegada \| Noches\nA1 \| 2027-01-10 \| 30\nA2 \| 2027-01-10 \| 30\n/);
    assert.match(t, /\(1 columna con texto libre o datos de personas, omitida\)$/, 'la columna de solo documentos se quita');
    assert.doesNotMatch(t, /1032456789|9876543|Referencia/);
  }
});

test('xlsx: tope de filas, columnas y celdas; zip mal formado, .xls y archivo grande devuelven null', () => {
  const filas = Array.from({ length: 80 }, (_, i) => Array.from({ length: 14 }, (_, c) => (c === 0 ? i + 1 : c === 1 && i === 0 ? '9'.repeat(100) : 7)));
  const t = textoDeHoja(adj(xlsx(filas)));
  assert.equal(t.split('\n').length, 31, '1 linea de hoja + 30 filas');
  assert.ok(t.length <= 1800);
  assert.equal(t.split('\n')[2].split(' | ').length, 12, '12 columnas');
  assert.doesNotMatch(t, /9{61}/);
  assert.equal(textoDeHoja(adj(Buffer.from('PK\x03\x04basura'))), null);
  const xls = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0]), Buffer.alloc(100)]);
  assert.equal(tipoDeHoja(adj(xls, { mime_type: 'application/vnd.ms-excel', filename: 'a.xls' })), null);
  assert.equal(tipoDeHoja(adj(Buffer.alloc(2.5 * 1024 * 1024, 1))), null, 'sobre 2 MB');
  assert.equal(tipoDeHoja({ ...adj(xlsx([['a']])), estado: 'no_descargado' }), null);
});

test('csv: separador ; o , y comillas; correos y telefonos no pasan', () => {
  const csv = (txt, extra) => adj(Buffer.from(txt), { mime_type: 'text/csv', filename: 'x.csv', ...extra });
  const t = textoDeHoja(csv('Cuarto;Correo;Celular;Valor\n"A; 1";ana@correo.co;300 123 4567;$3.300.000\n"LF-301";b@c.co;3001234567;450000\n'));
  assert.match(t, /^Cuarto \| Valor\n \| \$3\.300\.000\nLF-301 \| 450000\n\(2 columnas con texto libre o datos de personas, omitidas\)$/);
  assert.doesNotMatch(t, /ana@|correo\.co|300 123|3001234567/);
  assert.equal(textoDeHoja(csv('noches,personas\n1,2', { mime_type: 'application/vnd.ms-excel' })), 'noches | personas\n1 | 2');
});

test('hoja entra al turno como lectura (igual que PDF), sin llamar al modelo; sin leer_imagen o sin leer_hoja no se lee', async () => {
  const client = { llamadas: [], messages: { async create() { this.llamadas.push(1); return {}; } } };
  const reader = new InboundImageReader({ client, model: 'm', logger: SILENCIO });
  const burst = createImageBurst();
  const a = adj(xlsx([['Cuarto', 'Noches'], ['Ana', 30]]));
  assert.equal(iniciarLectura({ reader, burst, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: a, begin: {} }), null);
  // Palanca propia de las hojas (CASO-0629, auditor 3-dic): leer_imagen sin leer_hoja (PMS anterior, clave ausente o
  // apagada) = no se lee, categoria no_leida y el marcador de siempre.
  for (const begin of [{ leer_imagen: true }, { leer_imagen: true, leer_hoja: false }, { leer_imagen: true, leer_hoja: 'true' }]) {
    const b0 = createImageBurst();
    const e0 = iniciarLectura({ reader, burst: b0, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: a, begin });
    assert.deepEqual(await e0.promesa, { categoria: 'no_leida', lectura: null, motivo: 'hojas_apagadas' });
    const t0 = await prepararTurnoImagen({ burst: b0, phone: TEL, raw: MARCADOR_DOCUMENTO, entrada: e0 });
    assert.equal(t0.text, MARCADOR_DOCUMENTO);
    assert.deepEqual(t0.lecturaImagen, { categoria: 'no_leida' });
  }
  const entrada = iniciarLectura({ reader, burst, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: a, begin: { leer_imagen: true, leer_hoja: true } });
  const turno = await prepararTurnoImagen({ burst, phone: TEL, raw: MARCADOR_DOCUMENTO, entrada });
  assert.match(turno.text, /\(hoja de cálculo\)\nHoja 1:\nCuarto \| Noches\n \| 30/);
  assert.doesNotMatch(turno.text, /Ana/, 'un nombre en la columna de habitacion no pasa');
  assert.deepEqual(turno.lecturaImagen, { categoria: 'solicitud' });
  assert.equal(client.llamadas.length, 0);
  // Hoja ilegible: no se lee y queda el marcador de siempre.
  const mala = adj(Buffer.from('PK\x03\x04basura'));
  const b2 = createImageBurst();
  const e2 = iniciarLectura({ reader, burst: b2, phone: TEL, raw: MARCADOR_DOCUMENTO, adjunto: mala, begin: { leer_imagen: true, leer_hoja: true } });
  assert.deepEqual(await e2.promesa, { categoria: 'otro', lectura: null });
  const t2 = await prepararTurnoImagen({ burst: b2, phone: TEL, raw: MARCADOR_DOCUMENTO, entrada: e2 });
  assert.equal(t2.text, MARCADOR_DOCUMENTO);
  // La palanca no toca imagenes ni PDF: un PDF con leer_imagen sin leer_hoja se sigue leyendo con el modelo.
  const pdfClient = { messages: { async create() { return { content: [{ type: 'text', text: JSON.stringify({ categoria: 'solicitud', lectura: '2 noches en enero', nit: null, razon_social: null }) }] }; } } };
  const r2 = new InboundImageReader({ client: pdfClient, model: 'm', logger: SILENCIO });
  const pdf = { tipo: 'document', estado: 'guardado', mime_type: 'application/pdf', contenido_base64: Buffer.from('%PDF-1.4 x').toString('base64') };
  assert.deepEqual(await r2.leer(pdf), { categoria: 'solicitud', lectura: '(PDF) 2 noches en enero' });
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

test('hoja: falla cerrado; ningun nombre, direccion, documento ni texto libre llega al modelo (revision 3-dic, pedidos 1 y 4)', () => {
  const csv = (txt) => textoDeHoja(adj(Buffer.from(txt), { mime_type: 'text/csv', filename: 'x.csv' }));
  const NOMBRES = /Ana|Luis|Pérez|Gómez|Bea|Carl|Dan|Eve|Fay|Hal|Juan|María|Pedro|Ruiz|Empresa|Cr 43A|Calle|Laureles/;
  // Encabezados de personas conocidos y desconocidos; documentos con puntos; direccion en la primera fila.
  const filas = [['Nombre', 'Cédula', 'Teléfono', 'Llegada', 'Unidades', 'Notas'],
    ['Ana Pérez', '52.123.456', '3001234567', '2027-01-10', 2, 'Calle 10 #5-3'],
    ['Luis Gómez', '1.032.456.789', 'x', '2027-01-11', 1, 'quiere piso alto 52.123.456']];
  const t = textoDeHoja(adj(xlsx(filas)));
  assert.doesNotMatch(t, NOMBRES);
  assert.doesNotMatch(t, /52\.123|1\.032|3001234567|piso alto/);
  assert.match(t, /Llegada \| Unidades\n2027-01-10 \| 2\n2027-01-11 \| 1/);
  // Titulo arriba del encabezado (lo normal en Excel) y encabezado "Cliente".
  const titulo = csv('Reserva grupo Empresa Juan Pérez;;\nCliente;Llegada;Noches;Personas;Valor\nAna María Gómez;2027-01-10;30;2;$3.300.000\nPedro Ruiz;2027-02-01;15;1;1800000');
  assert.doesNotMatch(titulo, NOMBRES);
  assert.equal(titulo, 'Llegada | Noches | Personas | Valor\n2027-01-10 | 30 | 2 | $3.300.000\n2027-02-01 | 15 | 1 | 1800000\n(1 columna con texto libre o datos de personas, omitida)');
  // Sin encabezado.
  const sin = csv('Ana María Gómez;2027-01-10;30\nPedro Ruiz;2027-02-01;15');
  assert.doesNotMatch(sin, NOMBRES);
  assert.match(sin, /^2027-01-10 \| 30\n2027-02-01 \| 15/);
  // Encabezados que la lista fija anterior no conocia; observaciones con nombres; direcciones sin "#" ni "calle".
  const raros = csv('Responsable,Empleado,Participante,Name,Guest,Nombre_completo,NombreCompleto,Observaciones,Dirección rara,Fecha\nAna,Bea,Carl,Dan,Eve,Fay Gil,Hal Ito,viene con Juan Pérez,Cr 43A 10 20,10/01/2027\nLuis,Bea,Carl,Dan,Eve,Fay,Hal,Laureles,Dg 75 # 2,2027-01-11');
  assert.doesNotMatch(raros, NOMBRES);
  assert.doesNotMatch(raros, /Dg 75|Gil|Ito/);
  assert.match(raros, /^Fecha\n10\/01\/2027\n2027-01-11\n\(9 columnas/);
  // Habitacion: codigo o tipo pasa; un nombre en esa columna no.
  assert.equal(csv('Habitación;Llegada\nLF-301;2027-01-10\nJuan;2027-01-11\ndoble;2027-01-12'), 'Habitación | Llegada\nLF-301 | 2027-01-10\n | 2027-01-11\ndoble | 2027-01-12');
  // "Personas" es la cantidad de huespedes (pedido 4): pasa como numero; CC, C.C., Doc, ID, Móvil: sus numeros no.
  const docs = csv('Fecha;Personas;CC;C.C.;Doc;ID;Móvil\n2027-01-10;3;1032456789;79.123.456;AB123456;1.032.456;300 123 4567');
  assert.equal(docs, 'Fecha | Personas\n2027-01-10 | 3\n(5 columnas con texto libre o datos de personas, omitidas)');
  assert.doesNotMatch(docs, /1032456789|79\.123|AB123|1\.032|300 123/);
  // Serial de fecha de Excel en una columna de fecha: se vuelve fecha.
  assert.match(textoDeHoja(adj(xlsx([['Llegada', 'Noches'], [46397, 3]]))), /2027-01-10 \| 3/);
});

test('hoja: el tachado va celda por celda; las fechas de la fila siguiente no se rompen (revision 3-dic, pedido 2)', () => {
  const csv = (txt) => textoDeHoja(adj(Buffer.from(txt), { mime_type: 'text/csv', filename: 'x.csv' }));
  assert.equal(csv('Fecha;Noches;Valor\n2027-01-10;3;450.000\n2027-12-11;2;300 000\n2028-01-05;4;1.200.000'),
    'Fecha | Noches | Valor\n2027-01-10 | 3 | 450.000\n2027-12-11 | 2 | 300 000\n2028-01-05 | 4 | 1.200.000');
});

test('hoja: cada celda se recorta antes de filtrar; un CSV de 2 MB en una linea no tarda (revision 3-dic, pedido 6)', () => {
  const csv = (txt) => textoDeHoja(adj(Buffer.from(txt), { mime_type: 'text/csv', filename: 'x.csv' }));
  for (const linea of ['a;' + 'x'.repeat(1.9e6), '9'.repeat(1.9e6), ('1;'.repeat(950000))]) {
    const inicio = Date.now();
    csv(linea);
    assert.ok(Date.now() - inicio < 100, 'tardo ' + (Date.now() - inicio) + ' ms');
  }
});

test('contacto: sin wa_id usa el telefono y deja los ultimos 4 digitos; la palanca apagada deja el marcador', () => {
  const [m] = extractMetaMessages(payload({ type: 'contacts', contacts: [{ name: { formatted_name: 'Ana' }, phones: [{ phone: '+57 300 123 4567' }] }] }));
  const raw = m0CommercialText(m);
  assert.match(textoParaCami(m, raw), /Ana \(teléfono terminado en 4567\)/);
  assert.equal(textoParaCami(m, raw, { activo: false }), raw);
  const [u] = extractMetaMessages(payload({ type: 'location', location: { latitude: 6.2, longitude: -75.5 } }));
  assert.equal(textoParaCami(u, m0CommercialText(u), { activo: false }), '[M0_UNSUPPORTED_INBOUND:location]');
});

// ---- Revision 4 (auditor externo R3, CASO-0629): entradas exactas del auditor ----
const { celdaPermitida, filtrarFilas } = require('../lib/pilot/inbound-hoja');
const { pareceDocumentoDePersona, razonSocialLimpia } = require('../lib/pilot/inbound-image-reader');

test('R3 pedido 1: fechas con lista cerrada de meses; nombres que empiezan como un mes no pasan', () => {
  for (const t of ['12 Mariana', '3 Marcos', 'Julian 30', 'Martinez 12', 'Mayra 9']) {
    assert.equal(celdaPermitida(t, null), '', t);
    assert.equal(celdaPermitida(t, 'fecha'), '', t);
  }
  for (const t of ['12 mar', '3 de julio', 'jul 30', '15 de diciembre de 2026', 'Dic. 5']) assert.equal(celdaPermitida(t, null), t, t);
  const { filas } = filtrarFilas([['12 Mariana', 'Martinez 12', '12 mar']]);
  assert.deepEqual(filas, [['12 mar']]);
});

test('R3 pedido 3: del encabezado solo se imprimen palabras del vocabulario; letras no latinas no pasan', () => {
  const texto = filtrarFilas([['Fecha Иван', 'Valor 王伟', 'Noches'], ['12/12/2026', '450000', '3']]).filas.flat().join(' ');
  assert.doesNotMatch(texto, /Иван|王伟/);
  assert.match(texto, /Noches/);
  const { filas } = filtrarFilas([['Fecha de llegada', 'Noches'], ['2027-01-10', '30']]);
  assert.deepEqual(filas[0], ['Fecha de llegada', 'Noches']);
});

test('R3 pedido 5: en habitacion, letras pegadas o con guion; "Ana 12", "Eva 101" y "Cr 43A" no pasan', () => {
  for (const t of ['Ana 12', 'Eva 101', 'Cr 43A']) assert.equal(celdaPermitida(t, 'habitacion'), '', t);
  for (const t of ['LF-301', '301A', 'A-12']) assert.equal(celdaPermitida(t, 'habitacion'), t, t);
});

test('R3 pedido 4: precio de 7 a 9 digitos se tacha si la columna no tiene ningun valor con formato de dinero', () => {
  assert.deepEqual(filtrarFilas([['Fecha', 'Valor'], ['12/12/2026', '10324567'], ['13/12/2026', '450000']]).filas,
    [['Fecha', 'Valor'], ['12/12/2026', '[número omitido]'], ['13/12/2026', '450000']]);
  assert.deepEqual(filtrarFilas([['Fecha', 'Valor'], ['12/12/2026', '3500000'], ['13/12/2026', '$450.000']]).filas,
    [['Fecha', 'Valor'], ['12/12/2026', '3500000'], ['13/12/2026', '$450.000']]);
  assert.deepEqual(filtrarFilas([['Valor'], ['1.500.000'], ['3500000']]).filas, [['Valor'], ['1.500.000'], ['3500000']]);
});

test('R3 pedido 2: la cara de una cedula o pasaporte delata aunque el modelo diga "solicitud"', () => {
  for (const t of [
    'Cédula de ciudadanía\nNombre Apellido\nFecha de nacimiento 12 mar 1990',
    'CEDULA DE NOMBRE APELLIDO',
    'PASAPORTE REPÚBLICA DE COLOMBIA Apellidos Perez Nombres Juan',
    'Cédula: Nombre',
    'cédula del titular Nombre Apellido',
    'CÉDULA DE EXTRANJERÍA',
    'República\nde Colombia\nNombres Ana',
    'APELLIDOS\nGOMEZ\nNOMBRES\nANA',
    'Fecha de\nnacimiento'
  ]) assert.equal(pareceDocumentoDePersona(t), true, t);
  for (const t of ['presentar cédula al ingreso', 'Requisitos: presentar cédula de cada huésped, 2 adultos, del 10 al 15 de diciembre'])
    assert.equal(pareceDocumentoDePersona(t), false, t);
});

test('R3 pedido 2: lectura "solicitud" con texto de cedula -> documento_identidad, sin texto', async () => {
  const client = { messages: { create: async () => ({ content: [{ type: 'text', text: JSON.stringify({
    categoria: 'solicitud', lectura: 'CEDULA DE NOMBRE APELLIDO\nFecha de nacimiento 1990', nit: null, razon_social: null }) }] }) } };
  const lector = new InboundImageReader({ client, model: 'm', logger: SILENCIO });
  const r = await lector.leer({ tipo: 'image', estado: 'guardado', mime_type: 'image/jpeg', contenido_base64: Buffer.from('x').toString('base64') });
  assert.deepEqual(r, { categoria: 'documento_identidad', lectura: null });
});

test('R3 pedido 7: el corte de razon social actua sobre la ultima forma juridica; abreviaturas de via solo con numero', () => {
  assert.equal(razonSocialLimpia('Trans Caribe SAS'), 'Trans Caribe SAS');
  assert.equal(razonSocialLimpia('Constructora CR SAS'), 'Constructora CR SAS');
  assert.equal(razonSocialLimpia('Inversiones ABC SAS Juan Perez'), 'Inversiones ABC SAS');
  assert.equal(razonSocialLimpia('Inversiones Cr 43 SAS'), null);
  assert.equal(razonSocialLimpia('Hoteles XYZ SAS Cr 43A # 12-34'), 'Hoteles XYZ SAS');
});

// ---- Revision 5 (auditor externo R4, CASO-0629): regla de documentos invertida ----
test('R4 pedidos 1 y 3: toda mencion de documento de identidad bloquea, en cualquier caja y cruzando renglon', () => {
  for (const t of [
    'Cédula\nAna Gomez\n10 ENE 1990', 'Cedula Ana Gomez',
    'Pasaporte: Ana Gomez', 'Pasaporte Ana Gomez nacionalidad colombiana',
    'Cédula de identidad Ana Gomez', 'REPÚBLICA BOLIVARIANA DE VENEZUELA CÉDULA DE IDENTIDAD ANA GOMEZ',
    'cedula de la señora Ana Gomez', 'Cédula de su esposa Ana Gomez', 'Titular: Ana Gomez, pasaporte colombiano',
    'PASSPORT P COL Surname DOE Given names JOHN', 'Documento Nacional de Identidad Apellido PEREZ Nombre JUAN',
    'Tarjeta de identidad Ana Gomez', 'Licencia de conducción Ana Gomez', 'Permiso por protección temporal Ana Gomez',
    'Carné de extranjería Ana Gomez', 'PPT Ana Gomez', 'DNI Ana Gomez', 'Date of birth 01 JAN 1990',
    // las 4 de la revision 3
    'Cédula de ciudadanía\nNombre Apellido\nFecha de nacimiento 12 mar 1990', 'CEDULA DE NOMBRE APELLIDO',
    'PASAPORTE REPÚBLICA DE COLOMBIA Apellidos Perez Nombres Juan', 'Cédula: Nombre',
    // frase de requisito seguida de un nombre o de dos puntos
    'presentar cédula Ana Gomez', 'presentar cédula: Ana Gomez', 'presentar cédula\nAna Gomez', 'cédula de cada huésped: Ana Gomez'
  ]) assert.equal(pareceDocumentoDePersona(t), true, t);
  for (const t of ['presentar cédula al ingreso', 'Requisitos: cédula de cada huésped', 'cédula o pasaporte al llegar',
    'CÉDULA O PASAPORTE AL INGRESO', 'presentar copia de la cédula. Llegamos el 12', 'pasaporte de mascotas requerido'])
    assert.equal(pareceDocumentoDePersona(t), false, t);
});

test('R4 pedido 4: nombres, apellidos y republica solo delatan de a dos', () => {
  for (const t of ['Nombres de los huéspedes: por confirmar', 'Favor indicar nombres y apellidos de quienes se alojan'])
    assert.equal(pareceDocumentoDePersona(t), false, t);
  for (const t of ['APELLIDOS GOMEZ NOMBRES ANA', 'República de Colombia Nombres Ana', 'Nombres y apellidos: Ana Gomez'])
    assert.equal(pareceDocumentoDePersona(t), true, t);
});

test('R4 pedido 2: corte en la primera forma juridica con nombre delante; otra forma despues = rechazo', () => {
  for (const t of ['Acme SAS Juan Perez S.A.', 'Hotel Sol SAS Ana Gomez Ltda', 'Acme SAS Ana María Gomez EU', 'Acme SAS Pedro Sa'])
    assert.equal(razonSocialLimpia(t), null, t);
  assert.equal(razonSocialLimpia('Trans Caribe SAS'), 'Trans Caribe SAS');
  assert.equal(razonSocialLimpia('Constructora CR SAS'), 'Constructora CR SAS');
  assert.equal(razonSocialLimpia('Empresas Públicas S.A. E.S.P.'), 'Empresas Públicas S.A. E.S.P.');
});

// ---- Revision 6 (auditor externo R5, CASO-0629) ----
test('R5 pedido 1: "copia/foto de la cedula" sin verbo de requisito, o con un nombre despues de la puntuacion, bloquea', () => {
  for (const t of [
    'Foto de la cédula. Ana Gomez', 'Copia de la cédula, Ana Gomez, Bogotá', 'Fotocopia del pasaporte; titular Ana Gomez',
    'Copia de cédula. Nombre: Ana Gomez', 'Copia de la cédula.\nAna Gomez\n10 ENE 1990', 'enviar pasaporte. John Doe',
    'cédula de cada huésped, Ana Gomez y Luis Perez',
    // sin nada detras: asi describiria un modelo la foto de una cedula
    'Foto de la cédula', 'Copia de la cédula', 'copia de la cédula. Llegamos el 12'
  ]) assert.equal(pareceDocumentoDePersona(t), true, t);
  for (const t of ['presentar cédula al ingreso', 'Requisitos: cédula de cada huésped', 'cédula o pasaporte al llegar',
    'adjuntar copia de la cédula de cada huésped', 'Requisitos: presentar cédula al ingreso, llegada 3 pm, 2 personas'])
    assert.equal(pareceDocumentoDePersona(t), false, t);
});

test('R5 pedido 3: mas documentos de identidad bloquean', () => {
  for (const t of ['C.C. Ana Gomez', 'CC Ana Gomez', 'Céd. 12', 'NUIP', 'Registro civil de nacimiento', 'Tarjeta de extranjería',
    'Pase de conducción', "Driver's license", 'Driver’s License', 'ID card', 'Passeport'])
    assert.equal(pareceDocumentoDePersona(t), true, t);
  for (const t of ['Del 10 al 15 de diciembre, 2 adultos', 'Procedimiento de ingreso: llegada 3 pm', 'Accidental, cedro y roble'])
    assert.equal(pareceDocumentoDePersona(t), false, t);
});
