'use strict';

// CAJÓN DE ARCHIVOS (paso 13, P3, CASO-0858): el archivo va DIRECTO a la bodega (Cloudflare R2) con un enlace temporal que da el PMS, y a la
// captura llega solo su ficha. Las llaves de la bodega viven en el PMS; aquí solo pasa un enlace que vence, atado al tamaño y a la huella.
//
// APAGADO (lo dice el PMS): el mensaje sigue el camino de siempre, sin esperar nada. Lo único nuevo es una pregunta en segundo plano
// («¿está activo?»), al llegar un archivo y como mucho cada 5 minutos. Por eso el primer archivo después de encender va todavía como siempre.
//
// La foto no se pierde:
//   - el PMS no contesta, niega el enlace o es una versión vieja -> el camino de siempre (base64);
//   - ya hay ficha y la subida falla (dos veces) -> se confirma igual: el PMS ve que no llegó y su reloj la vuelve a bajar de Meta;
//   - ya hay ficha y el PMS no confirma -> la ficha queda pendiente y la revisa su barrido;
//   - la captura con ficha falla -> se repite con el archivo adentro, que sigue en memoria hasta el final.
// Nunca se escribe en registros la dirección del enlace, el teléfono ni el nombre del archivo.

const { capturarConRespaldo } = require('./inbound-media');

const REVISAR_CADA_MS = 5 * 60 * 1000;
const TOPE_SUBIDA_MS = 12000; // para los dos intentos juntos: Meta espera la respuesta

const codigo = (error) => ({ status: error?.response?.status || null, code: error?.code || null });

function crearCapturaConCajon({ pms, http, logger = console, ahora = Date.now, topeSubidaMs = TOPE_SUBIDA_MS }) {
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

  // -> el adjunto con su ficha y sin el archivo, o null (sigue el camino de siempre).
  async function subir(payload, adjunto) {
    let reserva;
    let contenido;
    try {
      contenido = Buffer.from(adjunto.contenido_base64, 'base64');
      reserva = await pms.archivoReservar({ external_message_id: payload.messageId, telefono: payload.from, tipo: adjunto.tipo,
        mime_type: adjunto.mime_type, meta_media_id: adjunto.meta_media_id, bytes: contenido.length, sha256: adjunto.sha256 });
    } catch (error) {
      logger.error('[archivo-cajon] reserva_fallo', codigo(error));
      return null;
    }
    if (reserva?.destino !== 'cajon' || !reserva.ficha_id || !(reserva.ya_guardado || reserva.subida?.forma === 'simple')) return null;
    let estado = 'guardado';
    if (!reserva.ya_guardado) {
      await poner(reserva.subida, contenido);
      try {
        estado = (await pms.archivoConfirmar(reserva.ficha_id))?.estado || null;
      } catch (error) {
        estado = 'sin_confirmar';
        logger.error('[archivo-cajon] confirmacion_fallo', codigo(error));
      }
    }
    logger.info('[archivo-cajon] ficha', { ficha_id: reserva.ficha_id, estado, bytes: contenido.length });
    const { contenido_base64: _enLaBodega, ...resto } = adjunto;
    return { ...resto, ficha_id: reserva.ficha_id };
  }

  // El `adjunto` que recibe quien llama no se toca: Cami sigue leyendo la imagen con los bytes que ya están en memoria.
  return async function capturar(capture, payload) {
    const campo = payload?.adjunto?.contenido_base64 ? 'adjunto' : payload?.audioEquipo?.contenido_base64 ? 'audioEquipo' : null;
    // Lo que llega a un número de otra propiedad (A22) no entra al cajón.
    if (campo && !payload.phoneNumberId) {
      const usar = activo;
      revisar();
      const conFicha = usar ? await subir(payload, payload[campo]) : null;
      if (conFicha) {
        try {
          return await capture({ ...payload, [campo]: conFicha });
        } catch (error) {
          logger.error('[archivo-cajon] captura_con_ficha_fallo', codigo(error));
        }
      }
    }
    return capturarConRespaldo(capture, payload, logger);
  };
}

module.exports = { crearCapturaConCajon };
