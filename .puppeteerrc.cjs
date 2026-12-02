// CASO-0622 fase 1b (cuadros de los videos del 4425): el Chrome que baja `puppeteer` en `npm ci` queda DENTRO del proyecto,
// para que el build de Render lo lleve al runtime (en ~/.cache no llega). Sin instalar nada del sistema.
// Revertir: borrar este archivo (los videos vuelven a analizarse solo por su audio).
const { join } = require('node:path');

module.exports = {
  cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
  // Solo hace falta el modo sin ventana: no se baja el Chrome completo.
  chrome: { skipDownload: true },
  'chrome-headless-shell': { skipDownload: false }
};
