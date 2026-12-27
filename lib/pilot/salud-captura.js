'use strict';

// ¿SE ESTÁN GUARDANDO LOS MENSAJES? (CASO-0694 t65). Con la clave mal puesta el PMS contesta 401 a todo,
// el webhook responde 503 y /health seguía diciendo que todo estaba bien. Aquí se lleva la cuenta para que
// /health lo diga y el vigilante externo avise. Sin datos de clientes. La cuenta vive en memoria.
const MINIMO_MS = 10 * 60e3;
const MINIMO_FALLOS = 3;
// Fallos de UN mensaje (el PMS está arriba y lo rechaza): se abandonan y avisan por su propio camino.
const DE_UN_MENSAJE = [400, 409, 413, 415, 422];

function claseHttp(error) {
  const status = Number(error?.response?.status);
  if (status >= 500) return '5xx';
  if (status) return String(status);
  return error?.code || error?.isAxiosError || error?.request ? 'sin_respuesta' : 'error_interno';
}

function saludDeCaptura({ ahora = () => Date.now() } = {}) {
  // Dos rachas: la de las capturas y la del monitor de cada 60 s. Un monitor bueno no borra la de capturas
  // (la ruta de captura puede fallar sola); una captura buena borra las dos.
  let captura = null;
  let monitor = null;
  let comprobada = false;
  let pmsCaido = false;
  const sumar = (racha, error) => ({ desde: racha?.desde ?? ahora(), seguidas: (racha?.seguidas || 0) + 1, clase: claseHttp(error) });
  const vencida = (racha) => Boolean(racha) && racha.seguidas >= MINIMO_FALLOS && ahora() - racha.desde >= MINIMO_MS;
  return {
    capturaBien() { captura = null; monitor = null; comprobada = true; },
    capturaMal(error) {
      if (!DE_UN_MENSAJE.includes(Number(error?.response?.status))) captura = sumar(captura, error);
    },
    /** `error` null = el monitor llegó al PMS. Del monitor solo cuenta la clave rechazada; lo demás ya lo ve /health del PMS. */
    monitor(error = null) {
      if (!error) {
        // El PMS volvió de una caída: la cuenta de capturas empieza de nuevo (lo de la caída no es una señal aparte).
        if (pmsCaido) captura = null;
        pmsCaido = false;
        monitor = null;
        comprobada = true;
        return;
      }
      if ([401, 403].includes(Number(error?.response?.status))) monitor = sumar(monitor, error);
      else if (['5xx', 'sin_respuesta'].includes(claseHttp(error))) pmsCaido = true;
    },
    estado() {
      const [origen, racha] = vencida(captura) ? ['captura', captura]
        : vencida(monitor) ? ['monitor', monitor]
          : captura ? ['captura', captura] : monitor ? ['monitor', monitor] : [null, null];
      return {
        estado: vencida(racha) ? 'fallando' : 'ok',
        desde: racha ? new Date(racha.desde).toISOString() : null,
        seguidas: racha?.seguidas || 0,
        clase: racha?.clase || null,
        origen,
        // false = desde que arrancó no ha habido ni una captura ni un monitor buenos: 'ok' todavía no prueba nada.
        comprobada
      };
    }
  };
}

module.exports = { saludDeCaptura, claseHttp };
