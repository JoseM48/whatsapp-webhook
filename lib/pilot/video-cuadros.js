'use strict';

// CUADROS DE UN VIDEO, EN MEMORIA (CASO-0622 fase 1b; DECISIONES_LOG 2026-12-02 "4425: los videos se ven (no solo su audio)…").
//
// La API de Claude no recibe video: se sacan 3-5 cuadros (JPEG) y se analizan con visión. No hay ffmpeg en el servicio y
// no se instala nada del sistema: se usa el Chrome que ya trae la dependencia `puppeteer` (Chrome for Testing decodifica
// H.264/MP4, el formato de WhatsApp). `.puppeteerrc.cjs` deja ese Chrome DENTRO del proyecto para que el build de Render
// lo lleve al runtime.
//
// Privacidad: el video nunca toca el disco. Chrome lo recibe por intercepción de red desde un Buffer en memoria
// (http://video.local/v), dibuja cada cuadro en un canvas y devuelve JPEG en base64. Al terminar se cierra el navegador.
// Uno a la vez (la cola de celular-jose ya es serial) y con plazo total. Si algo falla: [] y el llamador sigue solo con
// el audio. Los logs no llevan nada del video.

const URL_VIDEO = 'http://video.local/v';
const ANCHO_MAX = 768;

/** ¿Hay Chrome en este proceso? 'chrome' | null. Se calcula una vez. (ffmpeg por tubería no sirve: los MP4 de WhatsApp
 *  traen el índice al final y por stdin no se puede volver atrás; escribirlo a disco está prohibido.) */
let metodoCache;
async function metodoDisponible({ forzar = false } = {}) {
  if (metodoCache !== undefined && !forzar) return metodoCache;
  metodoCache = null;
  try {
    const puppeteer = (await import('puppeteer')).default;
    const ruta = await puppeteer.executablePath({ headless: 'shell' });
    if (ruta && require('node:fs').existsSync(ruta)) metodoCache = 'chrome';
  } catch { /* sin puppeteer o sin Chrome descargado */ }
  return metodoCache;
}

// --- Chrome (puppeteer): <video> + canvas, todo en memoria ---
async function cuadrosChrome(buffer, { mime, n, plazoMs }) {
  const puppeteer = (await import('puppeteer')).default;
  // Un solo proceso de Chrome (menos memoria) y SIN las variables de entorno del webhook (tokens y llaves): un video
  // malicioso no las encuentra. --no-sandbox es obligatorio en Render (sin namespaces): riesgo anotado para José.
  const navegador = await puppeteer.launch({ headless: 'shell', env: { PATH: process.env.PATH || '', HOME: require('node:os').tmpdir() },
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--single-process', '--no-zygote', '--renderer-process-limit=1',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-extensions', '--js-flags=--max-old-space-size=128'] });
  // Si algo se cuelga, el navegador se cierra igual al vencer el plazo (no queda Chrome vivo junto a Miu).
  const matar = setTimeout(() => { navegador.close().catch(() => {}); }, plazoMs + 2000);
  try {
    const pagina = await navegador.newPage();
    await pagina.setRequestInterception(true);
    pagina.on('request', (r) => {
      if (r.url() === URL_VIDEO) r.respond({ status: 200, contentType: mime || 'video/mp4', body: buffer, headers: { 'Accept-Ranges': 'none' } });
      else if (r.url().startsWith('http://video.local/')) r.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><title>v</title>' });
      else r.abort();
    });
    await pagina.goto('http://video.local/', { timeout: plazoMs });
    return await pagina.evaluate(async ({ url, n, ancho, plazo }) => {
      const v = document.createElement('video');
      // Blob en memoria: con él Chrome puede buscar (seek) a cualquier instante; la URL interceptada no admite rangos.
      const blob = await (await fetch(url)).blob();
      v.muted = true; v.preload = 'auto'; v.src = URL.createObjectURL(blob);
      const esperar = (ev) => new Promise((ok, mal) => { const t = setTimeout(() => mal(new Error('plazo_' + ev)), plazo);
        v.addEventListener(ev, () => { clearTimeout(t); ok(); }, { once: true }); v.addEventListener('error', () => { clearTimeout(t); mal(new Error('video_error')); }, { once: true }); });
      await esperar('loadeddata');
      // MP4 fragmentado: la duración llega como Infinity hasta buscar al final.
      if (!Number.isFinite(v.duration)) { const s = esperar('seeked'); v.currentTime = 1e9; await s.catch(() => {}); }
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
      const c = document.createElement('canvas');
      const escala = Math.min(1, ancho / (v.videoWidth || ancho));
      c.width = Math.max(2, Math.round((v.videoWidth || ancho) * escala)); c.height = Math.max(2, Math.round((v.videoHeight || ancho) * escala));
      const ctx = c.getContext('2d');
      const out = [];
      for (let i = 0; i < n; i += 1) {
        const t = Math.min(dur - 0.05, Math.max(0, dur * (i + 0.5) / n));
        if (Math.abs(v.currentTime - t) > 0.01) { const s = esperar('seeked'); v.currentTime = t; await s; }
        ctx.drawImage(v, 0, 0, c.width, c.height);
        out.push(c.toDataURL('image/jpeg', 0.7).split(',')[1]);
      }
      return out;
    }, { url: URL_VIDEO, n, ancho: ANCHO_MAX, plazo: Math.max(3000, Math.floor(plazoMs / 2)) });
  } finally {
    clearTimeout(matar);
    await navegador.close().catch(() => {});
  }
}

/**
 * Saca n cuadros (3-5) de un video en memoria. -> {metodo, cuadros: [base64 JPEG]} ; cuadros=[] si no se pudo.
 * Nunca lanza.
 */
// Memoria (revisión independiente P2.1): Render mata el contenedor entero (Node + Chrome) y ahí vive también Miu. Se mide
// la memoria del CONTENEDOR (cgroup) cuando se puede; si no, la del proceso. Con más de USO_MAX en uso, o un video de más
// de VIDEO_MAX, no se abre Chrome (el video sigue con su audio).
const USO_MAX = 200 * 1024 * 1024;
const VIDEO_MAX = 12 * 1024 * 1024;
function memoriaEnUso() {
  for (const f of ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']) {
    try { const v = Number(require('node:fs').readFileSync(f, 'utf8').trim()); if (Number.isFinite(v) && v > 0) return v; } catch { /* no es Linux con cgroup */ }
  }
  return process.memoryUsage().rss;
}
async function sacarCuadros(buffer, { mime = 'video/mp4', n = 4, plazoMs = 45000, logger = console, rss = memoriaEnUso } = {}) {
  const cuantos = Math.min(5, Math.max(1, Number(n) || 4));
  if (buffer?.length > VIDEO_MAX) { logger.warn('[celular-jose] cuadros_video_omitidos', { motivo: 'video_grande' }); return { metodo: null, cuadros: [] }; }
  if (rss() > USO_MAX) { logger.warn('[celular-jose] cuadros_video_omitidos', { motivo: 'memoria' }); return { metodo: null, cuadros: [] }; }
  const metodo = await metodoDisponible();
  if (!metodo || !buffer?.length) return { metodo, cuadros: [] };
  const inicio = Date.now();
  try {
    const cuadros = await Promise.race([cuadrosChrome(buffer, { mime, n: cuantos, plazoMs }),
      new Promise((_, mal) => setTimeout(() => mal(new Error('plazo_total')), plazoMs))]);
    logger.info('[celular-jose] cuadros_video', { metodo, cuadros: cuadros.length, ms: Date.now() - inicio });
    return { metodo, cuadros: cuadros.filter(Boolean) };
  } catch (error) {
    logger.warn('[celular-jose] cuadros_video_fallo', { metodo, code: String(error?.code || error?.message || 'error').slice(0, 60), ms: Date.now() - inicio });
    return { metodo, cuadros: [] };
  }
}

module.exports = { sacarCuadros, metodoDisponible, ANCHO_MAX, USO_MAX, VIDEO_MAX };
