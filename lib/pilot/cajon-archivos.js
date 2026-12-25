'use strict';

// CAJÓN DE ARCHIVOS (paso 13, P3, CASO-0858): el archivo va DIRECTO a la bodega (Cloudflare R2) con un enlace temporal que da el PMS, y a la
// captura llega solo su ficha. Las llaves de la bodega viven en el PMS; aquí solo pasa un enlace que vence, atado al tamaño y a la huella.
//
// APAGADO (lo dice el PMS): el mensaje sigue el camino de siempre, sin esperar nada. Lo único nuevo es una pregunta en segundo plano
// («¿está activo?»), al llegar un archivo y como mucho cada 5 minutos. Por eso el primer archivo después de encender va todavía como siempre.
//
// La foto no se pierde (auditor 24-dic, pedidos 1 y 3): los bytes siguen en memoria hasta el final y el mensaje solo se captura con la ficha
// si el PMS comprobó que quedó «guardado». En cualquier otro caso va por el camino de siempre, con el archivo adentro, y después se cierra
// la ficha en el PMS, que borra lo que haya llegado a la bodega. Si este servicio muere a mitad, el reloj del PMS vuelve a bajarlo de Meta.
// Nunca se escribe en registros la dirección del enlace, el teléfono ni el nombre del archivo.

const { capturarConRespaldo } = require('./inbound-media');

const REVISAR_CADA_MS = 5 * 60 * 1000;
const TOPE_SUBIDA_MS = 12000; // para los dos intentos juntos: Meta espera la respuesta
const ESPERA_CIERRE_MS = 5000; // entre los intentos de cierre, que van en segundo plano

const codigo = (error) => ({ status: error?.response?.status || null, code: error?.code || null });

function crearCapturaConCajon({ pms, http, logger = console, ahora = Date.now, topeSubidaMs = TOPE_SUBIDA_MS, esperaCierreMs = ESPERA_CIERRE_MS }) {
  let activo = false;
  let revisado = -Infinity;

  function revisar() {
    if (ahora() - revisado < REVISAR_CADA_MS) return;
    revisado = ahora();
    Promise.resolve().then(() => pms.archivoActivo()).then((r) => { activo = r === true; }, () => { activo = false; });
  }

  // -> true si la bodega lo recibió. Nunca lanza.
  async function poner(subida, contenido) {
    const signal = AbortSignal.timeout(topeSubidaMs);
    for (let intento = 1; intento <= 2 && !signal.aborted; intento += 1) {
      try {
        await http.put(subida.url, contenido, { headers: subida.headers, timeout: topeSubidaMs, signal,
          maxRedirects: 0, maxBodyLength: Infinity });
        return true;
      } catch (error) {
        logger.error('[archivo-cajon] subida_fallo', { intento, ...codigo(error) });
      }
    }
    return false;
  }

  // -> {conFicha, abierta}. conFicha: el adjunto con su ficha y sin el archivo, solo si quedó «guardado». abierta: el PMS pudo haber creado
  // una ficha; si el mensaje no se captura con ella, hay que cerrarla. Nunca lanza.
  async function subir(payload, adjunto) {
    let reserva;
    let contenido;
    try {
      contenido = Buffer.from(adjunto.contenido_base64, 'base64');
      reserva = await pms.archivoReservar({ external_message_id: payload.messageId, telefono: payload.from, tipo: adjunto.tipo,
        mime_type: adjunto.mime_type, meta_media_id: adjunto.meta_media_id, bytes: contenido.length, sha256: adjunto.sha256 });
    } catch (error) {
      logger.error('[archivo-cajon] reserva_fallo', codigo(error));
      return { abierta: true }; // pudo crearla y perderse la respuesta
    }
    if (reserva?.destino !== 'cajon' || !reserva.ficha_id) return { abierta: false };
    let estado = reserva.ya_guardado ? 'guardado' : 'sin_subir';
    if (!reserva.ya_guardado && reserva.subida?.forma === 'simple' && await poner(reserva.subida, contenido)) {
      try {
        estado = (await pms.archivoConfirmar(reserva.ficha_id))?.estado || 'sin_confirmar';
      } catch (error) {
        estado = 'sin_confirmar';
        logger.error('[archivo-cajon] confirmacion_fallo', codigo(error));
      }
    }
    logger.info('[archivo-cajon] ficha', { ficha_id: reserva.ficha_id, estado, bytes: contenido.length });
    if (estado !== 'guardado') return { abierta: true };
    const { contenido_base64: _enLaBodega, ...resto } = adjunto;
    return { conFicha: { ...resto, ficha_id: reserva.ficha_id }, abierta: true };
  }

  // En segundo plano: el mensaje ya quedó capturado y no espera esto.
  async function cerrar(payload, adjunto, enBase) {
    for (let intento = 1; intento <= 3; intento += 1) {
      try {
        const r = await pms.archivoCerrar({ external_message_id: payload.messageId, sha256: adjunto.sha256, en_base: enBase });
        logger.info('[archivo-cajon] cierre', { cierre: r?.cierre || null, en_base: enBase });
        return;
      } catch (error) {
        logger.error('[archivo-cajon] cierre_fallo', { intento, ...codigo(error) });
        if (intento < 3) await new Promise((r) => { setTimeout(r, intento * esperaCierreMs).unref?.(); });
      }
    }
  }

  // El `adjunto` que recibe quien llama no se toca: Cami sigue leyendo la imagen con los bytes que ya están en memoria.
  return async function capturar(capture, payload) {
    const campo = payload?.adjunto?.contenido_base64 ? 'adjunto' : payload?.audioEquipo?.contenido_base64 ? 'audioEquipo' : null;
    // Lo que llega a un número de otra propiedad (A22) no entra al cajón.
    let usar = false;
    if (campo && !payload.phoneNumberId) {
      usar = activo;
      revisar();
    }
    if (!usar) return capturarConRespaldo(capture, payload, logger);
    const { conFicha, abierta } = await subir(payload, payload[campo]);
    if (conFicha) {
      try {
        return await capture({ ...payload, [campo]: conFicha });
      } catch (error) {
        logger.error('[archivo-cajon] captura_con_ficha_fallo', codigo(error));
      }
    }
    // Si ninguna captura entra, esto lanza y la ficha sigue abierta: Meta entrega otra vez el mensaje y la reutiliza.
    let enBase = false;
    const resultado = await capturarConRespaldo(async (p) => {
      const r = await capture(p);
      enBase = Boolean(p[campo]?.contenido_base64);
      return r;
    }, payload, logger);
    if (abierta) cerrar(payload, payload[campo], enBase);
    return resultado;
  };
}

module.exports = { crearCapturaConCajon };
