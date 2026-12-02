'use strict';

// CONTENIDO DEL 4425 (CASO-0622). Números, textos y tokens FALSOS.
// Lo que se prueba: del 4425 salen al ruteo los mensajes y los ecos (en memoria); el PMS decide antes de bajar nada; un
// contacto privado nunca se baja ni se transcribe; el video se transcribe y sus bytes nunca viajan; foto y documento viajan
// en base64; si el PMS no tiene la ruta (o falla), no se guarda nada; los logs nunca llevan texto ni teléfonos.
const test = require('node:test');
const assert = require('node:assert/strict');
const { separarPorNumero } = require('../lib/pilot/numero-entrante');
const { atenderContenidoJose, itemsDeCambio, RUTA_CONSULTA, RUTA_CONTENIDO } = require('../lib/pilot/celular-jose');

const MIU = '111111111111111', JOSE = '333333333333333';
const AMIGA = '573001110001', PRIVADO = '573001110002';

function logs() {
  const lineas = [];
  const f = (nivel) => (...a) => lineas.push(JSON.stringify([nivel, ...a]));
  return { logger: { info: f('info'), warn: f('warn'), error: f('error') }, lineas };
}

const cambio = (value, field = 'messages') => ({ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: JOSE }, ...value } });
const cuerpo = (...changes) => ({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes }] });

test('ruteo: los mensajes y ecos del 4425 quedan en joseContenido; nunca van a Miu', () => {
  const r = separarPorNumero(cuerpo(
    cambio({ contacts: [{ wa_id: AMIGA, profile: { name: 'Amiga Falsa' } }], messages: [{ id: 'wamid.a1', from: AMIGA, timestamp: '1764600000', type: 'text', text: { body: 'hola secreto' } }] }),
    cambio({ message_echoes: [{ id: 'wamid.e1', from: '573000000000', to: AMIGA, timestamp: '1764600010', type: 'text', text: { body: 'respuesta' } }] }, 'smb_message_echoes')
  ), { miuId: MIU, joseId: JOSE });
  assert.equal(r.miuBody, null);
  assert.equal(r.joseContenido.length, 2);
  assert.deepEqual(r.joseContenido.map((i) => [i.direccion, i.contacto, i.nombre]), [['entrante', AMIGA, 'Amiga Falsa'], ['saliente', AMIGA, null]]);
  assert.equal(r.joseEntradas.length, 1);
});

test('itemsDeCambio ignora cambios sin mensajes', () => {
  assert.deepEqual(itemsDeCambio(cambio({ statuses: [{ id: 'x' }] })), []);
});

function montar({ decision = null, falla = false } = {}) {
  const posts = [], bajados = [], transcritos = [];
  const pms = { async postUrl(url, body, op) {
    posts.push({ url, body, op });
    if (url.endsWith(RUTA_CONSULTA)) {
      if (falla) throw Object.assign(new Error('404'), { response: { status: 404 } });
      return { contactos: (decision ?? body.contactos.map(() => ({ guardar: true }))) };
    }
    return { guardado: true };
  } };
  const descargar = async (media) => { bajados.push(media.id); return { estado: 'guardado', mime_type: 'image/jpeg', contenido_base64: Buffer.from('bytes').toString('base64'), sha256: 'ab' }; };
  const transcribir = async (id, op) => { transcritos.push({ id, op }); return 'transcripción falsa'; };
  return { pms, posts, bajados, transcritos, descargar, transcribir };
}
const msg = (id, from, extra) => ({ direccion: 'entrante', contacto: from, nombre: null, message: { id, from, timestamp: '1764600000', ...extra } });

test('guarda texto, audio transcrito, foto con bytes y video SIN bytes; consulta una vez por contacto', async () => {
  const m = montar();
  const { logger, lineas } = logs();
  const r = await atenderContenidoJose([
    msg('w1', AMIGA, { type: 'text', text: { body: 'texto privado de prueba' } }),
    msg('w2', AMIGA, { type: 'audio', audio: { id: 'm-aud', mime_type: 'audio/ogg' } }),
    msg('w3', AMIGA, { type: 'image', image: { id: 'm-img', mime_type: 'image/jpeg', caption: 'factura' } }),
    msg('w4', AMIGA, { type: 'video', video: { id: 'm-vid', mime_type: 'video/mp4' } }),
    msg('w5', AMIGA, { type: 'reaction', reaction: { emoji: 'x' } })
  ], { pms: m.pms, pmsBaseUrl: 'https://pms.test/', phoneNumberId: JOSE, descargar: m.descargar, transcribir: m.transcribir, logger });
  assert.deepEqual(r, { consultados: 1, enviados: 4, omitidos: 1, fallidos: 0 });
  assert.equal(m.posts.filter((p) => p.url.endsWith(RUTA_CONSULTA)).length, 1);
  const enviados = m.posts.filter((p) => p.url.endsWith(RUTA_CONTENIDO)).map((p) => p.body);
  assert.deepEqual(enviados.map((b) => b.tipo), ['texto', 'audio', 'imagen', 'video']);
  assert.equal(enviados[1].texto, 'transcripción falsa');
  assert.ok(enviados[2].archivo.contenido_base64);
  assert.equal(enviados[3].archivo, undefined, 'los bytes del video nunca viajan');
  assert.deepEqual(m.bajados, ['m-img'], 'el video no pasa por el descargador');
  assert.equal(m.transcritos.find((t) => t.id === 'm-vid').op.maxBytes, 25 * 1024 * 1024);
  assert.ok(enviados.every((b) => b.phone_number_id === JOSE));
  const todo = lineas.join('\n');
  for (const s of ['texto privado', 'transcripción', AMIGA, 'factura', 'm-img']) assert.ok(!todo.includes(s), `log sin ${s}`);
});

test('contacto privado: no se baja, no se transcribe, no se envía nada', async () => {
  const m = montar({ decision: [{ guardar: false, motivo: 'privado' }] });
  const r = await atenderContenidoJose([msg('w9', PRIVADO, { type: 'audio', audio: { id: 'm-x' } }), msg('w10', PRIVADO, { type: 'image', image: { id: 'm-y' } })],
    { pms: m.pms, pmsBaseUrl: 'https://pms.test', phoneNumberId: JOSE, descargar: m.descargar, transcribir: m.transcribir, logger: logs().logger });
  assert.equal(r.enviados, 0);
  assert.deepEqual(m.bajados, []);
  assert.deepEqual(m.transcritos, []);
});

test('PMS sin la ruta de consulta (versión vieja): fail-closed, nada se guarda ni se baja', async () => {
  const m = montar({ falla: true });
  const r = await atenderContenidoJose([msg('w11', AMIGA, { type: 'image', image: { id: 'm-z' } })],
    { pms: m.pms, pmsBaseUrl: 'https://pms.test', phoneNumberId: JOSE, descargar: m.descargar, transcribir: m.transcribir, logger: logs().logger });
  assert.equal(r.enviados, 0);
  assert.deepEqual(m.bajados, []);
});

test('si el PMS rechaza la foto con bytes, reintenta sin bytes', async () => {
  const m = montar();
  let primera = true;
  const orig = m.pms.postUrl;
  m.pms.postUrl = async (url, body, op) => {
    if (url.endsWith(RUTA_CONTENIDO) && body.archivo && primera) { primera = false; throw Object.assign(new Error('413'), { response: { status: 413 } }); }
    return orig(url, body, op);
  };
  const r = await atenderContenidoJose([msg('w12', AMIGA, { type: 'document', document: { id: 'm-d', filename: 'x.pdf' } })],
    { pms: m.pms, pmsBaseUrl: 'https://pms.test', phoneNumberId: JOSE, descargar: m.descargar, transcribir: m.transcribir, logger: logs().logger });
  assert.equal(r.enviados, 1);
  const ult = m.posts.filter((p) => p.url.endsWith(RUTA_CONTENIDO)).pop().body;
  assert.equal(ult.archivo, undefined);
  assert.match(ult.sin_archivo_motivo, /captura_rechazada_413/);
});

test('cola: un lote a la vez y lo que pasa del tope se descarta (nunca compite por memoria con Miu)', async () => {
  const { crearCola } = require('../lib/pilot/celular-jose');
  let activos = 0, maxActivos = 0;
  const atendidos = [];
  const atender = async (items) => { activos += 1; maxActivos = Math.max(maxActivos, activos); await new Promise((r) => setTimeout(r, 5)); atendidos.push(items.length); activos -= 1; return { enviados: items.length }; };
  const encolar = crearCola({ max: 3, atender });
  const silencio = { info() {}, warn() {}, error() {} };
  const r = await Promise.all([encolar([1, 2], { logger: silencio }), encolar([3, 4], { logger: silencio }), encolar([5], { logger: silencio })]);
  assert.equal(maxActivos, 1);
  assert.deepEqual(atendidos, [2, 1]);
  assert.equal(r[1].descartadas, 1);
  assert.equal(r[2].descartadas, 1);
  assert.equal((await encolar([6], { logger: silencio })).enviados, 1, 'la cola se libera');
});
