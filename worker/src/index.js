// ============================================================
// ELECTRONICS MÉXICO - BOT (Telegram + app web)
// Cloudflare Worker v8.6
// Fuentes: SOLO dos libros de Google Sheets:
//          Sheet Site (inventario, precios, Killers, Concentrado)
//          Venta Diaria Odoo 2026 (ventas, alertas, killers, sobreventa)
//          El bot NO usa Odoo, Checador, Traslados, Ventiapp ni Chatbot.
//
// SECRETOS: nada sensible vive en este archivo. Se cargan de env
// (wrangler secret put …) en cargarEnv() al inicio de cada request:
//   TELEGRAM_TOKEN · TELEGRAM_WEBHOOK_SECRET · GOOGLE_SA_JSON (opcional)
// ============================================================

// Sello de version. El GET de la raiz lo devuelve y 5-SUBIR-TODO.bat lo
// compara contra WORKER_VERSION de _config.bat: asi el verde solo sale si
// Cloudflare de verdad esta sirviendo este codigo y no el anterior.
const BOT_VERSION    = 'v8.20';

let TELEGRAM_API     = '';     // se arma en cargarEnv() con env.TELEGRAM_TOKEN
let GOOGLE_SA        = null;   // env.GOOGLE_SA_JSON parseado (cuenta de servicio)
const MAX_RES        = 20;     // Tope para Telegram (límite 4096 chars)
const UMBRAL_AVISO   = 200;    // Si un resultado supera esto → avisar posible filtro amplio

// Copia los secretos de env a variables de módulo. Se llama al inicio de
// fetch(); los isolates de Workers reutilizan el módulo, así que es barato.
function cargarEnv(env) {
  env = env || {};
  // .trim(): los secretos se suben por tuberia desde el .bat y un salto de
  // linea pegado al final rompia la URL de Telegram sin decir por que.
  const tok = String(env.TELEGRAM_TOKEN || '').trim();
  TELEGRAM_API = tok ? 'https://api.telegram.org/bot' + tok : '';
  if (env.GOOGLE_SA_JSON && !GOOGLE_SA) {
    try { GOOGLE_SA = JSON.parse(env.GOOGLE_SA_JSON); }
    catch (e) { console.error('GOOGLE_SA_JSON inválido: ' + e.message); }
  }
}

// ── Helpers de canal ────────────────────────────────────────
// La app web NO tiene límite de longitud → mostramos TODO.
// Telegram mantiene MAX_RES (20) + "...y X más".
function esWeb(chatId) { return String(chatId).indexOf('web:') === 0; }
function limCanal(chatId) { return esWeb(chatId) ? 999999 : MAX_RES; }

// Devuelve un banner de aviso (o '') cuando hay demasiados registros.
function avisoFiltroAmplio(total) {
  if (total <= UMBRAL_AVISO) return '';
  return '⚠️ <b>'+total+' registros</b> — ¿filtro demasiado amplio? '+
         'Prueba acotar por <b>fecha</b> o <b>nombre</b>.\n━━━━━━━━━━━━━━━━━\n\n';
}

// ── Sheet IDs (fuentes vivas, sept 2026) ────────────────────
const ID = {
  SITE:         '1Yjwyyv7EF5CJ3tJ2DgGzXO7QHxyrC0aCCSj1MHL5AKY', // Sheet Site: inventario, precios, Killers, Walmart
  VENTA_DIARIA: '1Yjwyyv7EF5CJ3tJ2DgGzXO7QHxyrC0aCCSj1MHL5AKY'  // (4-nov) Venta Diaria se retiro: TODO vive en Sheet Site
};


// Comandos que se dieron de baja (su fuente ya no existe). El router
// contesta con este texto en vez de mostrar datos viejos.
const RETIRADO = {
  gym:         '🏋️ El gym ya no se lleva. Comando retirado.',
  porRecibir:  '🚚 <i>Por recibir</i> se dio de baja: ya no hay fuente que lo actualice.',
  vendedor:    '👤 <i>Vendedor incorrecto</i> se dio de baja: Venta Diaria ya no lleva esa revisión.',
  entradas:    '📥 <i>Entradas</i> se dio de baja: su hoja dejó de actualizarse.',
  bodega:      '🏭 El inventario del Sheet Site ya no trae la bodega de cada SKU. Usa <code>stock [sku o nombre]</code>.',
  checador:    '⏰ El <i>Checador</i> (asistencia, bonos, vacaciones, turnos, cumpleaños) se retiró del bot: su hoja ya no existe. El bot solo lee Sheet Site.',
  traslados:   '🚛 <i>Traslados</i> se retiró del bot: su hoja ya no existe. El bot solo lee Sheet Site.',
  ventiapp:    '🛒 <i>Ventiapp</i> se retiró del bot: su hoja ya no existe. Para existencias usa <code>stock [sku o nombre]</code>.',
  interno:     '🛠️ Los comandos internos eran del Checador 6.0, que ya no se usa. Se retiraron.'
};








const INV = { REF:0, CAT:1, MARCA:2, NOMBRE:3, MODELO:4, COLOR:5, DISP:9, SKU:10, BODEGA:11 };

// ── Columnas hojas de canal de venta ────────────────────────
const CANAL = { ID_LINEA:0, SO:1, FECHA:2, CLIENTE:3, VENDEDOR:4,
                ESTADO:5, SKU:6, PRODUCTO:7, CANTIDAD:8,
                PRECIO:9, IMPORTE:10, TOTAL:11, PRECIO_REF:12 };








// Hojas de canal donde buscar por SO (excluye históricas)
// Venta Diaria Odoo 2026 (desde 21/09/2026) solo lleva dos hojas de venta:
//   WALMART      → ventas del cliente Walmart (A–L venta + M precio referencia)
//   PEDIDOS CVA  → ventas de SKUs -CVA de todas las plataformas (A–L)
// Las hojas por canal (ML, Liverpool, Coppel…) se eliminaron del libro.
const HOJAS_CANAL = ['WALMART', 'PEDIDOS CVA'];

const CANALES = {
  'walmart':  'WALMART',
  'cva':      'PEDIDOS CVA'
};
// Canales que antes tenían hoja y ya no: se avisa en vez de "sin ventas".
const CANALES_RETIRADOS = ['sears','liverpool','liv','sanborns','tiktok','coppel','mercado libre',
                           'ml','meli','tiendanube','tienda nube','elektra','totalplay'];

// ── Acceso a la app web ─────────────────────────────────────
// Opcional: si existe el secreto APP_PIN en Cloudflare (wrangler secret put APP_PIN),
// /api/query exige el header X-Access-Token con ese valor. Sin el secreto, queda abierto
// como hasta ahora. Ademas hay un limite de uso por IP (por instancia del worker).
const MAX_MENSAJE   = 600;
const LIMITE_POR_MIN = 40;
const _usoIP = new Map();
function limiteUso_(ip) {
  const ahora = Date.now();
  if (_usoIP.size > 500) { _usoIP.forEach(function (v, k) { if (ahora - v.t > 60000) _usoIP.delete(k); }); }
  const u = _usoIP.get(ip);
  if (!u || ahora - u.t > 60000) { _usoIP.set(ip, { t: ahora, n: 1 }); return true; }
  u.n++;
  return u.n <= LIMITE_POR_MIN;
}
function pinValido_(request, env) {
  const pin = String(env.APP_PIN || '').trim();
  if (!pin) return true;
  const dado = String(request.headers.get('X-Access-Token') || '');
  if (dado.length !== pin.length) return false;
  let d = 0;
  for (let i = 0; i < pin.length; i++) d |= pin.charCodeAt(i) ^ dado.charCodeAt(i);
  return d === 0;
}

// ── Memoria de conversación por usuario ─────────────────────
// Guarda los últimos mensajes por chatId con TTL de 10 minutos
const conversaciones = {};
const CONV_TTL     = 10 * 60 * 1000; // 10 minutos
const CONV_MAX_MSG = 6;               // máximo 6 mensajes (3 intercambios)

// ── Cloudflare AI (incluido en Workers, sin API key externa) ─
const CF_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct';
const WHATSAPP = [];
const USUARIOS = {};

// ============================================================
// ENTRY POINT
// ============================================================



export default {
  async fetch(request, env, ctx) {
    cargarEnv(env);
    const url = new URL(request.url);

    // ── CORS preflight para la app web ──
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Access-Token',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    // ── GET /api/empleados: ya no hay lista de empleados (se retiró el Checador).
    // Se deja contestando vacío para las apps web viejas que aún lo piden.
    if (url.pathname === '/api/empleados' && request.method === 'GET') {
      return jsonCors({ empleados: [] });
    }

    // ── Endpoint app web: POST /api/query { message: "..." } ──
    // Devuelve { messages: ["html1", "html2", ...] } con todas las respuestas
    if (url.pathname === '/api/query' && request.method === 'POST') {
      if (!pinValido_(request, env)) return jsonCors({ error: 'PIN requerido', pin: true }, 401);
      if (!limiteUso_(request.headers.get('CF-Connecting-IP') || 'x')) {
        return jsonCors({ error: 'Demasiadas consultas seguidas. Espera un minuto.' }, 429);
      }
      let body;
      try { body = await request.json(); } catch(e) {
        return jsonCors({ error: 'JSON inválido' }, 400);
      }
      const texto = String(body.message || '').trim();
      if (!texto) return jsonCors({ error: 'message vacío' }, 400);
      if (texto.length > MAX_MENSAJE) return jsonCors({ error: 'Mensaje muy largo (máximo ' + MAX_MENSAJE + ' caracteres).' }, 400);

      // chatId único para esta sesión web; el prefijo 'web:' activa el buffer
      const sesion = /^[A-Za-z0-9_-]{1,64}$/.test(String(body.session || '')) ? String(body.session) : Math.random().toString(36).slice(2);
      const chatId = 'web:' + sesion;
      const nombre = String(body.user || 'Web').slice(0, 40);

      // Limpiar buffer previo de esta sesión
      _webBuffer.delete(chatId);

      try {
        await router(chatId, texto, nombre, env);
      } catch(e) {
        console.error('router web: ' + e.message);
        return jsonCors({ error: 'El bot tuvo un problema con esa consulta. Intenta de nuevo.', messages: _webBuffer.get(chatId) || [] }, 500);
      }

      const messages = _webBuffer.get(chatId) || [];
      _webBuffer.delete(chatId);
      return jsonCors({ messages: messages });
    }

    // ── GET /api/resumen: conteos para la franja de monitores del inicio de la app web (v8.14).
    // Usa los MISMOS comandos del chat (killers, sobreventa, precios erroneos hoy) y lee el numero de su respuesta,
    // asi la cifra siempre coincide con lo que el bot contesta. Pide PIN igual que /api/query; cache de 90 s.
    if (url.pathname === '/api/resumen' && request.method === 'GET') {
      if (!pinValido_(request, env)) return jsonCors({ error: 'PIN requerido', pin: true }, 401);
      if (!limiteUso_((request.headers.get('CF-Connecting-IP') || 'x') + ':res')) {
        return jsonCors({ error: 'Demasiadas consultas seguidas.' }, 429);
      }
      return jsonCors(await resumenMonitores_());
    }

    // ── GET /api/reporte: la hoja "Reporte" de Sheet Site tal cual, para el inicio de la app web (v8.17).
    // Misma proteccion que /api/resumen (PIN + limite de uso). Cache de 45 s: el Sheet la reescribe cada pocos minutos.
    if (url.pathname === '/api/reporte' && request.method === 'GET') {
      if (!pinValido_(request, env)) return jsonCors({ error: 'PIN requerido', pin: true }, 401);
      if (!limiteUso_((request.headers.get('CF-Connecting-IP') || 'x') + ':rep')) {
        return jsonCors({ error: 'Demasiadas consultas seguidas.' }, 429);
      }
      const rep = await reporteHoja_();
      return jsonCors(rep, rep.error ? 502 : 200);
    }

    // ── GET /api/tablero: datos ya agregados (por dia) para el tablero del inicio de la app web (v8.19).
    if (url.pathname === '/api/tablero' && request.method === 'GET') {
      if (!pinValido_(request, env)) return jsonCors({ error: 'PIN requerido', pin: true }, 401);
      if (!limiteUso_((request.headers.get('CF-Connecting-IP') || 'x') + ':tab')) {
        return jsonCors({ error: 'Demasiadas consultas seguidas.' }, 429);
      }
      const tab = await tableroDatos_();
      return jsonCors(tab, tab.error ? 502 : 200);
    }

    if (request.method === 'GET') {
      return new Response('BOT_EM OK ' + BOT_VERSION, {
        status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status:405 });
    // Webhook de Telegram: si hay TELEGRAM_WEBHOOK_SECRET, solo se aceptan
    // peticiones que traigan ese secreto (Telegram lo manda en este header).
    const whSecret = String(env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (whSecret &&
        request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== whSecret) {
      return new Response('forbidden', { status:403 });
    }
    let body;
    try { body = await request.json(); } catch(e) { return ok200(); }
    ctx.waitUntil(procesarBody(body, env));
    return ok200();
  }
};

function ok200() {
  return new Response('{"ok":true}', { status:200, headers:{'Content-Type':'application/json'} });
}

function jsonCors(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

async function procesarBody(body, env) {
  try {
    // Mensaje de texto normal
    const msg = body.message || body.edited_message;
    if (msg && msg.text) {
      const chatId = String(msg.chat.id);
      const texto  = msg.text.trim();
      const nombre = msg.from.first_name || 'Usuario';
      console.log('['+chatId+']: '+texto);
      await router(chatId, texto, nombre, env);
      return;
    }

    // Callback de botón inline
    const cb = body.callback_query;
    if (cb) {
      const chatId  = String(cb.message.chat.id);
      const data    = cb.data || '';
      const nombre  = cb.from.first_name || 'Usuario';
      console.log('['+chatId+'] callback: '+data);
      await fetch(TELEGRAM_API+'/answerCallbackQuery', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ callback_query_id: cb.id })
      });
      if (data.startsWith('frase:')) {
        await router(chatId, data.replace('frase:', ''), nombre, env);
      }
    }
  } catch(e) { console.error('procesarBody:', e.message); }
}

// ============================================================
// ROUTER
// ============================================================

async function router(chatId, texto, nombre, env) {
  const cmd = texto.toLowerCase().trim();

  // Comandos slash de Telegram (puntuales)
  if (cmd === '/start' || cmd === '/ayuda') { await ayuda(chatId, nombre); return; }
  if (cmd === '/miid')    { await enviar(chatId, '🆔 <b>Chat ID:</b> <code>'+chatId+'</code>'); return; }
  if (cmd === '/stock')   { await stockBajo(chatId); return; }
  if (cmd === '/reporte') { await reporteInventario(chatId); return; }
  if (cmd === '/olvida' || cmd === 'olvida') { limpiarHistorial(chatId); await enviar(chatId, '🧹 Conversación borrada. Empezamos de cero.'); return; }

  // Comandos internos del Checador 6.0: retirados (el 6.0 ya no se usa)
  if (/\bcomando\s+interno\b/i.test(texto)) { await enviar(chatId, RETIRADO.interno); return; }

  // Normalizar texto para detección flexible (sin acentos, minúsculas)
  const tNorm = sinAcentos(texto.toLowerCase().trim());

  // ── Helpers de detección ──────────────────────────────────────────
  function tiene(re) { return re.test(tNorm); }

  // Extrae el argumento quitando las palabras clave del comando
  function args(...palabras) {
    let r = tNorm;
    palabras.forEach(function(p){ r = r.replace(new RegExp('\\b'+p+'\\b','g'),''); });
    return r.replace(/\s+/g,' ').trim();
  }

  // ── FUNCIONES DEL MENÚ DEL SHEET (v8.10) ───────────────────────────
  // "funciones" · "funciones killers" · "ejecuta 12" · "confirmar 85" · "estado corrida" · "probar funciones"
  // Va antes que AYUDA para que "menu sheet" y "funciones" no caigan en la ayuda general.
  if (/^(funciones?|acciones?)(\s|$)/.test(tNorm) || /^menu\s+(del\s+)?(sheet|site)\b/.test(tNorm) ||
      /^(ejecuta|ejecutar|corre|correr|confirmar|confirmo)(\s|$)/.test(tNorm) ||
      /^(estado|resultado)\s+(de\s+)?(la\s+)?(ultima\s+)?(corrida|funcion|tarea)\b/.test(tNorm) ||
      /^(probar|prueba|diagnostico)\s+(funciones|menu|conexion)\b/.test(tNorm)) {
    await cmdFuncionesSheet_(chatId, texto, env); return;
  }

  // ── AYUDA / COMANDOS — debe ir AL INICIO antes que cualquier otro patrón
  // para que "ayuda" no caiga a la IA ni al inventario. Atrapa muchas
  // variantes: "ayuda", "lista de comandos", "ver comandos", "todos los
  // comandos", "que puedes hacer", "help", "menu", etc.
  if (
    /^(ayuda|comandos?|help|menu|menú|opciones?)\b/.test(tNorm) ||
    /^(que|cuales)\s+(comandos?|funciones?|cosas)/.test(tNorm) ||
    /^(que|qué)\s+(puedes|sabes|podemos)\s+hacer/.test(tNorm) ||
    /^(ver|listar?|dame|muestra|mostrar)\s+(los\s+|todos\s+los\s+)?comandos?/.test(tNorm) ||
    /^lista\s+(de\s+|completa\s+(de\s+)?)?comandos?/.test(tNorm) ||
    /^todos\s+los\s+comandos?/.test(tNorm)
  ) {
    await ayuda(chatId, nombre || '');
    return;
  }

  // ── STOCK / INVENTARIO — "stock <termino>" limpia la palabra "stock"
  // y busca solo por el término. Sin término, va al inventario general.
  if (/^stock\b/.test(tNorm)) {
    const a = tNorm.replace(/^stock\s*/, '').trim();
    if (!a) { await cmdInventario(chatId, ''); return; }
    // Si trae operador de stock (mayor a, menor a, etc.) → cmdInventario completo
    if (/(mayor|menor|igual)\b|[<>=]/.test(a)) {
      await cmdInventario(chatId, texto); return;
    }
    // Si solo es término libre → búsqueda directa en inventario
    await cmdInventario(chatId, a); return;
  }

  // ── COMANDOS DIRECTOS POR PESTAÑA (cancelaciones, wfs, republicar, casos…) ──
  if (!tiene(/sobreventa/) || /^cancelaciones?\b/.test(tNorm)) {
    if (/^parrillas?\b/.test(tNorm)) { await cmdParrilla_(chatId, tNorm); return; }
    if (/^(envios?\s+wfs|envio)\b/.test(tNorm)) { await cmdEnvio_(chatId, tNorm); return; }
    const sc = SUBCMD_.find(function (d) { return d.re.test(tNorm); });
    if (sc) { await cmdTabla_(chatId, sc, tNorm); return; }
  }

  // ── COMANDOS RETIRADOS (su hoja ya no existe) ─────────────────────
  if (tiene(/\bgym\b/) || tiene(/\bgimnasio\b/)) { await enviar(chatId, RETIRADO.gym); return; }
  if (tiene(/\bcheck\b/) || tiene(/checador/) || tiene(/\bretardos?\b/) || tiene(/culpables/) ||
      tiene(/\bbonos?\b/) || tiene(/asistencia/) || tiene(/\bturno\b/) || tiene(/\bhorario\b/) ||
      tiene(/\bcumple(?:a[ñn]os)?\b/) || tiene(/\bbirthday\b/) || tiene(/\bdepartamentos?\b/) ||
      tiene(/\bdeptos?\b/) ||
      tiene(/^(faltas?|puntual(?:es)?|inhabil(?:es)?|vacaciones?|vacacion|enfermedades?|enfermedad|resumen)\b/) ||
      (tiene(/^alertas?(\s|$)/) && !tiene(/precios?/)) ||
      (tiene(/^reporte\b/))) {
    await enviar(chatId, RETIRADO.checador); return;
  }
  if (tiene(/rastreo/)) { await enviar(chatId, RETIRADO.traslados); return; }
  if (tiene(/ventiapp/) || tiene(/sin\s+publicar/) || tiene(/falta\s+poco/) || tiene(/urgente\s+publicar/) ||
      (tiene(/stock/) && tiene(/venti/))) {
    await enviar(chatId, RETIRADO.ventiapp); return;
  }

  // ── PESTAÑAS DE LOS DOS LIBROS ─────────────────────────────────────
  if (/^hojas?$/.test(tNorm) || /^pestanas?$/.test(tNorm)) { await cmdHojas(chatId); return; }
  if (/^columnas?\s/.test(tNorm)) { await cmdColumnas_(chatId, tNorm.replace(/^columnas?\s+/, '')); return; }
  if (/^hoja\s/.test(tNorm)) { await cmdHoja(chatId, tNorm.replace(/^hoja\s+/, '')); return; }
  if (/^buscar\s/.test(tNorm)) { await cmdBuscar(chatId, tNorm.replace(/^buscar\s+/, '')); return; }
  // Preguntas en español sobre los datos ("cuántos killers vigentes hay?")
  if (esPregunta_(texto) && !tiene(/sobreventa|precios?\s+err/)) {
    if (await preguntarHojas(chatId, texto, env)) return;
  }

  // KILLERS — "killers" / "killers 3027" / "killers Sony"
  if (tiene(/\bkillers?\b/)) {
    const a = args('killers','killer');
    await cmdKillers(chatId, a); return;
  }

  // ── BODEGA ─────────────────────────────────────────────────────────
  // "bodega A023" / "A023 bodega"
  if (tiene(/bodega/)) {
    await enviar(chatId, RETIRADO.bodega); return;
  }

  // ── SKU EXACTO ─────────────────────────────────────────────────────
  if (tiene(/^sku\s/)) {
    const a = args('sku');
    await buscarSKU(chatId, a); return;
  }

  // ── VENTAS ─────────────────────────────────────────────────────────
  // "venta walmart" / "walmart venta" / "ventas hoy walmart" / "venta 609107..."
  if (!tiene(/sobreventa/) && (tiene(/^ventas?\b/) || tiene(/venta/) && Object.keys(CANALES).some(function(k){ return tNorm.indexOf(k) !== -1; }))) {
    const a = args('venta','ventas');
    const tieneCanal = Object.keys(CANALES).some(function(k){ return a.indexOf(k) !== -1; }) ||
                       CANALES_RETIRADOS.some(function(k){ return new RegExp('\\b'+k+'\\b').test(a); });
    if (!tieneCanal && a.length > 3) { await cmdVentaBuscarSO(chatId, a); }
    else { await cmdVenta(chatId, a); }
    return;
  }

  // ── PRECIOS ERRÓNEOS ───────────────────────────────────────────────
  // "precios erroneos" / "erroneos precios" / "alertas precios"
  // (tolera faltas de ortografia: "erroneao", "erroneo", "erronea", "errones"...)
  if (tiene(/precios?\s+err[a-z]{3,9}\b/) || tiene(/\berr[a-z]{3,9}\s+precios?/) || tiene(/alertas?\s+(?:de\s+)?precios?/)) {
    const a = args('precios','precio','erroneos','erroneas','alertas','alerta','de').replace(/\berr[a-z]{3,9}\b/g, ' ').replace(/\s+/g, ' ').trim();
    await cmdPreciosErroneos(chatId, a); return;
  }

  // ── VENDEDORES INCORRECTOS ─────────────────────────────────────────
  // "vendedores incorrectos" / "incorrectos vendedores"
  if (tiene(/vendedores?\s+incorrectos?/) || tiene(/incorrectos?\s+vendedores?/)) {
    await enviar(chatId, RETIRADO.vendedor); return;
  }

  // ── SOBREVENTA ─────────────────────────────────────────────────────
  if (tiene(/sobreventa/)) {
    const a = args('sobreventa');
    await cmdSobreventa(chatId, a); return;
  }

  // ── POR RECIBIR ─────────────────────────────────────────────────────
  // "por recibir" / "recibir por" / "pendiente por recibir"
  if (tiene(/por\s+recibir/) || tiene(/recibir\s+por/) || (tiene(/recibir/) && tiene(/por/))) {
    await enviar(chatId, RETIRADO.porRecibir); return;
  }

  // ── PRECIOS ────────────────────────────────────────────────────────
  // "precio HP" / "HP precio" / "precio walmart Samsung" / "Samsung precio walmart"
  if (tiene(/\bprecios?\b/) && !tiene(/err[oe]neos?/)) {
    const a = args('precio','precios');
    await cmdPrecios(chatId, a); return;
  }

  // ── ENTRADAS ───────────────────────────────────────────────────────
  if (tiene(/^entradas?\b/)) {
    await enviar(chatId, RETIRADO.entradas); return;
  }

  // ── AUTOCORRECTOR DE COMANDOS ──────────────────────────────────────
  // Si la primera palabra del mensaje matchea APROXIMADAMENTE algún comando
  // conocido (ej. "vacasiones" → "vacaciones", "stok" → "stock"), avisamos
  // al usuario lo que entendimos y re-ejecutamos con la palabra corregida.
  // Solo aplica para palabras ≥4 chars (evita falsos positivos en palabras
  // cortas como "rh" o "ti").
  const COMANDOS_CONOCIDOS = [
    'ayuda','comandos','stock','venta','ventas','precio','precios',
    'sobreventa','killers','killer','sku','hojas','hoja','buscar',
    'cancelaciones','republicar','casos','traslados','parrilla','parrillas','oportunidades','promociones','comisiones','variantes','comparar','bloqueados','publicaciones','autorizaciones','restricciones','historico','columnas','kams','correo','choferes','camionetas','recoleccion','resumen','funciones','ejecutar','confirmar'
  ];
  const palabras1 = tNorm.split(/\s+/);
  const primeraP = palabras1[0] || '';
  if (primeraP.length >= 4) {
    // ¿Es ya un comando exacto? Si no llegamos aquí, claramente no era válido.
    // Buscar comando aproximado (Levenshtein ≤ tolerancia por longitud).
    const maxDist = distanciaPermitida(primeraP);
    if (maxDist > 0) {
      const candidatos = COMANDOS_CONOCIDOS
        .filter(function(c){ return Math.abs(c.length - primeraP.length) <= 2; })
        .map(function(c){ return { cmd: c, d: levenshtein(primeraP, c) }; })
        .filter(function(x){ return x.d > 0 && x.d <= maxDist; })
        .sort(function(a,b){ return a.d - b.d; });

      if (candidatos.length) {
        const mejor = candidatos[0].cmd;
        // Reconstruir el mensaje con la palabra corregida
        const textoCorregido = mejor + (palabras1.length > 1 ? ' '+palabras1.slice(1).join(' ') : '');
        await enviar(chatId, '💡 <i>Interpretando como:</i> <code>'+esc(textoCorregido)+'</code>');
        // Re-llamar al router con el texto corregido (un solo nivel de recursión)
        await router(chatId, textoCorregido, nombre, env);
        return;
      }
    }
  }

  // Fallback final: inventario → AI si inventario no encuentra nada
  if (texto.length >= 2 && !texto.startsWith('/')) {
    // Intentar inventario primero
    const hayResultados = await cmdInventarioBuscando(chatId, texto);
    if (!hayResultados) {
      // ¿habla de algo que está en las pestañas? responder con datos reales (sin enrutador de IA)
      if (await preguntarHojas(chatId, texto, env, false)) return;
      // Sin resultados en inventario → AI
      await preguntarGemini(chatId, texto, env);
    }
    return;
  }
  await enviar(chatId, '❓ No entendí. Escribe <b>ayuda</b>.');
}

// ============================================================
// INVENTARIO
// ============================================================

// ============================================================
// VENTIAPP — FALTA POCO (6-8 canales activos)
// ============================================================


// ============================================================
// VENTIAPP — URGENTE PUBLICAR (0 canales con stock significativo)
// ============================================================


// ============================================================
// VENTIAPP — CONCENTRADO (stock, precio, status por SKU)
// ============================================================


// ============================================================
// VENTIAPP — STOCK SIN CANAL
// ============================================================


// ============================================================
// VENTIAPP — MÁS STOCK VENTI QUE ODOO
// ============================================================


// ============================================================
// BODEGA — busca productos por ubicación en bodega
// ============================================================


// Versión silenciosa de inventario que devuelve true si encontró resultados
async function cmdInventarioBuscando(chatId, consulta) {
  const { termino, stockOp, stockVal } = parsearConsulta(consulta);

  // Si tiene filtros de stock explícitos → siempre es búsqueda de inventario
  if (stockOp) {
    await cmdInventario(chatId, consulta);
    return true;
  }

  const datos = await cargarInventario();
  if (!datos) return false;

  const tl = sinAcentos(termino);
  if (!tl || tl.length < 2) return false;

  const res = datos.slice(1).filter(function(r) {
    return [INV.REF, INV.CAT, INV.MARCA, INV.NOMBRE, INV.MODELO, INV.SKU].some(function(i) {
      const v = String(r[i]||'');
      return v !== '#N/A' && v !== 'NO ESTA' && contiene(v, tl);
    });
  });

  if (!res.length) return false; // no encontró nada → dejar pasar a AI

  // Sí encontró → mostrar resultados normales
  await cmdInventario(chatId, consulta);
  return true;
}

async function cmdInventario(chatId, consulta) {
  const { termino, stockOp, stockVal } = parsearConsulta(consulta);
  const terminos = splitTerminos(termino);

  // Si hay múltiples términos, ejecutar uno por uno
  if (terminos.length > 1) {
    for (const t of terminos) {
      const c = stockOp ? t + ' stock ' + (stockOp==='gt'?'mayor a':stockOp==='lt'?'menor a':'igual a') + ' ' + stockVal : t;
      await cmdInventario(chatId, c);
    }
    return;
  }
  const label = buildLabel(termino, stockOp, stockVal);
  await enviar(chatId, '🔍 Buscando <b>'+esc(label)+'</b>...');
  const datos = await cargarInventario();
  if (!datos) { await enviar(chatId,'❌ Sin acceso al inventario.'); return; }
  const tl = termino;
  let res = datos.slice(1).filter(function(r) {
    const d = num(r[INV.DISP]);
    if (!filtroStock(d, stockOp, stockVal)) return false;
    if (!tl) return true;
    return [INV.REF,INV.CAT,INV.MARCA,INV.NOMBRE,INV.MODELO,INV.SKU].some(function(i){
      const v=String(r[i]||'');
      return v!=='#N/A'&&v!=='NO ESTA'&&contiene(v, tl);
    });
  });
  console.log('Inv "'+consulta+'": '+res.length);
  if (!res.length) { await enviar(chatId,'😔 Sin resultados para <b>'+esc(label)+'</b>.'); return; }
  if (stockOp) res.sort(function(a,b){return num(b[INV.DISP])-num(a[INV.DISP]);});
  const top=res.slice(0, limCanal(chatId));
  let tg='📦 <b>'+esc(label)+'</b> — '+res.length+' resultado(s)\n━━━━━━━━━━━━━━━━━\n\n';
  let wa='📦 '+label+'\n'+res.length+' resultado(s)\n━━━━━━━━━━━━━━━━━\n\n';
  top.forEach(function(r,i){
    const d=num(r[INV.DISP]),ic=icon(d);
    const bodega = String(r[INV.BODEGA]||'').replace(/Almacén\/Existencias\//g,'').replace(/Almacen\/Existencias\//g,'').trim();
    tg+=(i+1)+'. <b>'+esc(r[INV.MARCA]||'-')+'</b> '+esc(r[INV.NOMBRE]||'-')+'\n'+
        '   📋 <code>'+esc(r[INV.REF]||'-')+'</code> | <code>'+esc(r[INV.SKU]||'-')+'</code>\n'+
        '   🎨 '+esc(r[INV.COLOR]||'-')+' | '+esc(r[INV.MODELO]||'-')+'\n'+
        (bodega?'   🏭 '+esc(bodega)+'\n':'')+
        '   '+ic+' Stock: <b>'+d.toLocaleString()+'</b>\n\n';
    wa+=(i+1)+'. '+(r[INV.MARCA]||'-')+' '+(r[INV.NOMBRE]||'-')+' | '+ic+' '+d.toLocaleString()+'\n';
  });
  if (res.length> limCanal(chatId)) tg+='...y '+(res.length- limCanal(chatId))+' más.';
  await enviar(chatId,tg); await wa_send(chatId,wa);
}

// ── Inventario (Sheet Site → hoja "Inventarios") ─────────────
// Encabezados actuales: REFERENCIA · CATEGORIA · MARCA · NOMBRE · MODELO ·
// COLOR · SKU · DISPONIBLE. Se leen por NOMBRE y se acomodan al layout que
// usan los comandos (INV): así mover columnas en el Sheet no rompe nada.
// DISPONIBLE = "Libre" de Inventario Actual (lo que se puede vender).
async function cargarInventario() {
  const datos = await csv(ID.SITE, 'Inventarios');
  const h = filaEncabezados(datos, ['SKU']);
  if (!h) return null;
  const c = {
    ref: colPor(h.fila, ['REFERENCIA','REF']), cat: colPor(h.fila, ['CATEGORIA']),
    marca: colPor(h.fila, ['MARCA']), nombre: colPor(h.fila, ['NOMBRE','PRODUCTO']),
    modelo: colPor(h.fila, ['MODELO']), color: colPor(h.fila, ['COLOR']),
    sku: colPor(h.fila, ['SKU']), disp: colPor(h.fila, ['DISPONIBLE','LIBRE','STOCK'])
  };
  const v = function(r, i) { return i === -1 ? '' : (r[i] == null ? '' : r[i]); };
  const out = [['REF','CAT','MARCA','NOMBRE','MODELO','COLOR','','','','DISP','SKU','BODEGA']];
  datos.slice(h.idx + 1).forEach(function(r) {
    const sku = String(v(r, c.sku)).trim();
    if (!sku) return;
    out.push([v(r,c.ref) || sku, v(r,c.cat), v(r,c.marca), v(r,c.nombre), v(r,c.modelo), v(r,c.color),
              '', '', '', v(r,c.disp), sku, '']);
  });
  return out;
}

async function stockBajo(chatId) {
  await enviar(chatId,'📊 Revisando stock...');
  const datos=await cargarInventario();
  if (!datos){await enviar(chatId,'❌ Sin acceso.');return;}
  const filas=datos.slice(1).filter(function(r){return String(r[0]||'').trim()&&r[0]!=='NO ESTA';});
  const sin=filas.filter(function(r){return num(r[INV.DISP])<=0;});
  const bajo=filas.filter(function(r){const d=num(r[INV.DISP]);return d>0&&d<=5;});
  if (!sin.length&&!bajo.length){await enviar(chatId,'✅ Todo el inventario con stock suficiente.');return;}
  let tg='⚠️ <b>ALERTA DE STOCK</b>\n━━━━━━━━━━━━━━━━━\n\n',wa='ALERTA DE STOCK\n\n';
  if (sin.length){
    tg+='🔴 <b>SIN STOCK ('+sin.length+'):</b>\n'; wa+='SIN STOCK ('+sin.length+'):\n';
    sin.slice(0,6).forEach(function(r){tg+='🔴 '+esc(r[INV.MARCA]||'-')+' '+esc(r[INV.NOMBRE]||'-')+'\n';wa+='🔴 '+(r[INV.MARCA]||'-')+' '+(r[INV.NOMBRE]||'-')+'\n';});
    if(sin.length>6)tg+='...y '+(sin.length-6)+' más\n';
    tg+='\n';wa+='\n';
  }
  if (bajo.length){
    tg+='🟡 <b>STOCK BAJO 1-5 ('+bajo.length+'):</b>\n'; wa+='STOCK BAJO 1-5 ('+bajo.length+'):\n';
    bajo.slice(0,8).forEach(function(r){const d=num(r[INV.DISP]);tg+='🟡 '+esc(r[INV.MARCA]||'-')+' '+esc(r[INV.NOMBRE]||'-')+' | '+d+' pzs\n';wa+='🟡 '+(r[INV.MARCA]||'-')+' | '+d+' pzs\n';});
    if(bajo.length>8)tg+='...y '+(bajo.length-8)+' más\n';
  }
  await enviar(chatId,tg);await wa_send(chatId,wa);
}

async function reporteInventario(chatId) {
  await enviar(chatId,'📊 Generando reporte...');
  const datos=await cargarInventario();
  if (!datos){await enviar(chatId,'❌ Sin acceso.');return;}
  const filas=datos.slice(1).filter(function(r){return String(r[0]||'').trim()&&r[0]!=='NO ESTA';});
  const total=filas.length,sin=filas.filter(function(r){return num(r[INV.DISP])<=0;}).length;
  const bajo=filas.filter(function(r){const d=num(r[INV.DISP]);return d>0&&d<=5;}).length;
  const ok=total-sin-bajo;
  const marcas=[...new Set(filas.map(function(r){return r[INV.MARCA];}).filter(Boolean))];
  const hora=new Date().toLocaleString('es-MX',{timeZone:'America/Mexico_City'});
  await enviar(chatId,'📊 <b>REPORTE DE INVENTARIO</b>\n📅 '+hora+'\n━━━━━━━━━━━━━━━━━\n\n'+
    '📦 Total: <b>'+total.toLocaleString()+'</b>\n'+
    '🟢 OK (&gt;5): <b>'+ok.toLocaleString()+'</b>\n'+
    '🟡 Bajo (1-5): <b>'+bajo.toLocaleString()+'</b>\n'+
    '🔴 Sin stock: <b>'+sin.toLocaleString()+'</b>\n\n'+
    '🏢 Marcas ('+marcas.length+'): '+marcas.slice(0,8).map(esc).join(', ')+(marcas.length>8?'...':''));
}

async function buscarSKU(chatId,sku){
  await enviar(chatId,'🔍 SKU <code>'+esc(sku)+'</code>...');
  const datos=await cargarInventario();
  if (!datos){await enviar(chatId,'❌ Sin acceso.');return;}
  const res=datos.slice(1).filter(function(r){return sinAcentos(r[INV.SKU])===sinAcentos(sku);});
  if (!res.length){await enviar(chatId,'😔 SKU no encontrado.');return;}
  const r=res[0],d=num(r[INV.DISP]),ic=icon(d);
  await enviar(chatId,'✅ <b>SKU Encontrado</b>\n\n'+
    '📋 Ref: <code>'+esc(r[INV.REF]||'-')+'</code>\n'+
    '🏷️ SKU: <code>'+esc(r[INV.SKU]||'-')+'</code>\n'+
    '🏢 <b>'+esc(r[INV.MARCA]||'-')+'</b>\n'+
    '📦 '+esc(r[INV.NOMBRE]||'-')+'\n'+
    '🔧 '+esc(r[INV.MODELO]||'-')+' | 🎨 '+esc(r[INV.COLOR]||'-')+'\n'+
    ic+' Stock: <b>'+d.toLocaleString()+'</b>');
}

// ============================================================
// VENTAS POR CANAL
// ============================================================

async function cmdVenta(chatId, consulta) {
  // Extraer fecha primero
  const {fechaISO, fechaISOFin, fechaLabel, resto: restoFecha} = extraerFecha(consulta);

  // Detectar todos los canales mencionados
  let restoLower = restoFecha.toLowerCase();
  const canalesEncontrados = [];
  const keys=Object.keys(CANALES).sort(function(a,b){return b.length-a.length;});
  for (const k of keys){
    if (restoLower.indexOf(k)!==-1){
      const hoja = CANALES[k];
      if (canalesEncontrados.indexOf(hoja)===-1) canalesEncontrados.push(hoja);
      restoLower=restoLower.replace(k,'').trim();
    }
  }

  if (!canalesEncontrados.length){
    const retirado = CANALES_RETIRADOS.find(function(k){ return new RegExp('\\b'+k+'\\b').test(sinAcentos(restoLower)); });
    if (retirado) {
      await enviar(chatId,'ℹ️ Las ventas solo llevan <b>Walmart</b> y <b>pedidos CVA</b>. '+
        'Las hojas de los demás canales se eliminaron del libro.\n\nEj: <code>venta walmart hoy</code> · <code>venta cva semana pasada</code>');
      return;
    }
    await enviar(chatId,'❓ Indica el canal: <b>walmart</b> o <b>cva</b>\n\nEj: <code>venta walmart 25/09/2026</code> · <code>venta cva hoy</code>');
    return;
  }

  // Ejecutar uno por uno si hay múltiples
  for (const hojaCanal of canalesEncontrados) {
    await enviar(chatId,'💰 <b>'+esc(hojaCanal)+'</b>'+(fechaLabel?' · <b>'+esc(fechaLabel)+'</b>':'')+'...');
    const datos=await csv(ID.SITE, canalTab_(hojaCanal));
    if (!datos){await enviar(chatId,'❌ Sin acceso a "'+hojaCanal+'".');continue;}

    let filas=datos.slice(1).filter(function(r){
      return normalizarFecha(r[CANAL.FECHA]).length === 10;
    });
    if (fechaISO) filas=filas.filter(function(r){return coincideFecha(r[CANAL.FECHA], fechaISO, fechaISOFin);});
    const terminoExtra=restoLower.trim();
    if (terminoExtra){
      filas=filas.filter(function(r){return[CANAL.SKU,CANAL.PRODUCTO,CANAL.SO].some(function(i){return contiene(r[i], terminoExtra);});});
    }

    console.log('Ventas '+hojaCanal+': '+filas.length);
    if (!filas.length){await enviar(chatId,'😔 Sin ventas en <b>'+esc(hojaCanal)+'</b>'+(fechaLabel?' del '+fechaLabel:'')+'.');continue;}

    let totalCant=0,totalImp=0,totalOrdenes=new Set();
    filas.forEach(function(r){
      totalCant+=num(r[CANAL.CANTIDAD]);
      totalImp+=parseFloat(String(r[CANAL.IMPORTE]||'0').replace(/[$,]/g,''))||0;
      totalOrdenes.add(String(r[CANAL.SO]||''));
    });

    // Siempre mostrar resumen consolidado + top SKUs
    const porSKU = {};
    filas.forEach(function(r) {
      const sku  = String(r[CANAL.SKU]||'-');
      const prod = String(r[CANAL.PRODUCTO]||'-').replace(/^\[.+?\]\s*/,'');
      if (!porSKU[sku]) porSKU[sku] = { prod, cant:0, imp:0 };
      porSKU[sku].cant += num(r[CANAL.CANTIDAD]);
      porSKU[sku].imp  += parseFloat(String(r[CANAL.IMPORTE]||'0').replace(/[$,]/g,''))||0;
    });
    const topSKU = Object.entries(porSKU)
      .sort(function(a,b){ return b[1].cant - a[1].cant; })
      .slice(0, 10);

    let tg = '💰 <b>'+esc(hojaCanal)+'</b>'+(fechaLabel?' · '+esc(fechaLabel):'')+'\n'+
             '📦 '+filas.length+' líneas | '+totalOrdenes.size+' órdenes\n'+
             '🛒 Qty total: <b>'+totalCant.toLocaleString()+'</b>\n'+
             '💵 Importe: <b>$'+totalImp.toLocaleString('es-MX',{minimumFractionDigits:2})+'</b>\n'+
             '━━━━━━━━━━━━━━━━━\n'+
             '🔝 Top productos por cantidad:\n\n';

    topSKU.forEach(function(entry, i) {
      const [sku, d] = entry;
      const prod = d.prod.substring(0,45)+(d.prod.length>45?'...':'');
      tg += (i+1)+'. <b>'+esc(sku)+'</b>\n'+
            '   '+esc(prod)+'\n'+
            '   Qty: <b>'+d.cant.toLocaleString()+'</b> | $'+d.imp.toLocaleString('es-MX',{minimumFractionDigits:2})+'\n\n';
    });
    if (Object.keys(porSKU).length > 10) tg += '...y '+(Object.keys(porSKU).length-10)+' SKUs más.';
  await enviar(chatId, tg);
  }
}

// ============================================================
// KILLERS — para no reportar como "erróneo" un precio que fue killer
// ============================================================
// Venta Diaria alerta cuando el precio de venta queda bajo el mínimo, SALVO
// que ese SKU tuviera un killer a ESE precio en la fecha de la venta
// (killerQueAplica_ de su Alertas.gs / Killers.gs). Pero el "Histórico de
// alertas" no se limpia nunca: las alertas de los días en que el killer aún
// no estaba cargado se quedan ahí, y reportarlas tal cual es lo que hacía
// ver "precios erróneos" que no lo eran (1 al 5/oct/2026: 122 de 139 alertas
// vendieron justo al NEGOCIADO de un killer de octubre).
//
// Aquí cada alerta se vuelve a validar con la MISMA regla que Venta Diaria:
// SKU (o su base / variante / grupo de SKU ASIGNADOS) + precio negociado
// exacto (±0.01) + fecha dentro del rango del killer, con un día de colchón.
// Fuentes, leídas siempre por ENCABEZADO (nunca por letra):
//   · VENTA_DIARIA › KILLERS HISTORICO  SKU · SKU GENERAL · PRECIO NEGOCIADO · INICIO · FIN
//   · SITE › Killers                    SKU · SKU BASE · NEGOCIADO · INICIA · TERMINA
//   · VENTA_DIARIA › SKU ASIGNADOS      un grupo de SKUs por renglón

const DIA_MS = 86400000;
const SKU_VARIANTE_RE = /-(MSI(-[2-9])?|[2-9])$/;

// Igual que skuBase_ / skuSinVariante_ de Venta Diaria (Utils.gs).
function skuBaseVD(s) {
  let v = String(s || '').trim().toUpperCase();
  v = v.replace(/-OB$/, '').replace(SKU_VARIANTE_RE, '').replace(/-CVA$/, '').replace(SKU_VARIANTE_RE, '');
  return v;
}
function skuSinVarianteVD(s) {
  return String(s || '').trim().toUpperCase().replace(/-MSI-[2-9]$/, '-MSI').replace(/-[2-9]$/, '');
}

// "$2,879.00" · "2879" · 2879 → 2879
function montoNum(v) {
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? 0 : n;
}

// "1/10/2026 10:27:19" · "2026-10-01 18:00" · "1/9/2026" → ms (hora de pared,
// sin zona: las dos fechas que se comparan vienen de hojas en hora de México).
// Sin hora: el inicio cuenta desde 00:00 y el fin hasta 23:59:59 (finDia).
function fechaMs(v, finDia) {
  const s = String(v || '').trim();
  if (!s) return NaN;
  let y, mo, d, hh, mm, ss;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; hh = m[4]; mm = m[5]; ss = m[6]; }
  else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return NaN;
    d = +m[1]; mo = +m[2]; y = +m[3]; hh = m[4]; mm = m[5]; ss = m[6];
  }
  if (hh === undefined) return Date.UTC(y, mo - 1, d, finDia ? 23 : 0, finDia ? 59 : 0, finDia ? 59 : 0);
  return Date.UTC(y, mo - 1, d, +hh, +mm, +(ss || 0));
}

// Lee una hoja por encabezado. `cols` = { clave: [alias…] }, `ancla` = alias
// que identifica la fila de encabezados, `requeridas` = claves sin las que la
// hoja no sirve. Devuelve { filas, c, h } o { error }.
async function leerHojaPorEncabezado(sheetId, hoja, ancla, cols, requeridas) {
  const datos = await csv(sheetId, hoja);
  if (!datos) return { error: 'sin acceso a "' + hoja + '"' };
  const h = filaEncabezados(datos, ancla);
  if (!h) return { error: 'en "' + hoja + '" no encuentro la columna "' + [].concat(ancla)[0] + '"' };
  const c = {};
  Object.keys(cols).forEach(function (k) { c[k] = colPor(h.fila, cols[k]); });
  const faltan = (requeridas || []).filter(function (k) { return c[k] < 0; });
  if (faltan.length) {
    return { error: 'en "' + hoja + '" faltan las columnas: ' + faltan.map(function (k) { return cols[k][0]; }).join(', ') };
  }
  return { filas: datos.slice(h.idx + 1), c: c, h: h, datos: datos };
}

// Todos los killers conocidos, indexados por SKU / SKU general / SKU base.
// Devuelve { mapa, grupos, n, fuentes, fallos } o null si no se pudo leer
// ninguna fuente (en ese caso NO se filtra nada).
async function cargarKillers() {
  const mapa = {};
  const grupos = {};
  let n = 0, fuentes = 0;
  const fallos = [];

  const agrega = function (sku, general, precio, ini, fin) {
    sku = String(sku || '').trim().toUpperCase();
    if (!sku || !(precio > 0)) return;
    // KILLERS HISTORICO muestra INICIO solo como fecha (sin hora): ahí no hay
    // colchón al inicio; KILLERS ACTIVOS (Venta Diaria) trae la hora y sí lo lleva.
    const e = { precio: precio, ini: fechaMs(ini, false), fin: fechaMs(fin, true),
                iniSinHora: !/\d{1,2}:\d{2}/.test(String(ini || '')) };
    const llaves = new Set([sku, String(general || '').trim().toUpperCase(), skuBaseVD(sku)]);
    llaves.forEach(function (k) { if (k) (mapa[k] = mapa[k] || []).push(e); });
    n++;
  };

  const fuentesKillers = [
    { id: ID.VENTA_DIARIA, hoja: 'KILLERS HISTORICO', ancla: 'PRECIO NEGOCIADO',
      cols: { sku: ['SKU'], general: ['SKU GENERAL'], precio: ['PRECIO NEGOCIADO'], ini: ['INICIO'], fin: ['FIN'] } },
    { id: ID.VENTA_DIARIA, hoja: 'KILLERS ACTIVOS', ancla: 'PRECIO NEGOCIADO',
      cols: { sku: ['SKU'], general: ['SKU GENERAL'], precio: ['PRECIO NEGOCIADO'], ini: ['INICIO DE LA OFERTA'], fin: ['FINALIZACION DE LA OFERTA'] } }
  ];
  const lecturas = await Promise.all(fuentesKillers.map(function (f) {
    return leerHojaPorEncabezado(f.id, f.hoja, f.ancla, f.cols, ['sku', 'precio', 'ini', 'fin']);
  }));
  lecturas.forEach(function (r, i) {
    if (r.error) { fallos.push(r.error); console.error('killers: ' + r.error); return; }
    fuentes++;
    r.filas.forEach(function (f) {
      agrega(f[r.c.sku], r.c.general >= 0 ? f[r.c.general] : '', montoNum(f[r.c.precio]), f[r.c.ini], f[r.c.fin]);
    });
  });
  if (!fuentes) return null;

  // SKU ASIGNADOS: cada renglón es un grupo; vale el killer de cualquiera.
  try {
    const g = await csv(ID.VENTA_DIARIA, 'SKU ASIGNADOS');
    if (g && g.length > 1) {
      g.slice(1).forEach(function (fila) {
        const miembros = fila.map(function (x) { return String(x || '').trim().toUpperCase(); }).filter(Boolean);
        if (miembros.length < 2) return;
        miembros.forEach(function (x) {
          [x, skuBaseVD(x)].forEach(function (k) { grupos[k] = (grupos[k] || []).concat(miembros); });
        });
      });
    }
  } catch (e) { console.error('SKU ASIGNADOS: ' + e.message); }

  return { mapa: mapa, grupos: grupos, n: n, fuentes: fuentes, fallos: fallos };
}

// ¿Había un killer de este SKU a este precio en esa fecha? (killerQueAplica_)
function killerAplica(K, sku, precio, fechaTxt) {
  const s = String(sku || '').trim().toUpperCase();
  if (!s || !(precio > 0)) return null;
  const t = fechaMs(fechaTxt, false);
  const llaves = [s, skuSinVarianteVD(s), skuBaseVD(s)];
  (K.grupos[s] || K.grupos[skuBaseVD(s)] || []).forEach(function (x) { llaves.push(x, skuBaseVD(x)); });
  for (let i = 0; i < llaves.length; i++) {
    const lista = K.mapa[llaves[i]];
    if (!lista) continue;
    for (let j = 0; j < lista.length; j++) {
      const e = lista[j];
      if (Math.abs(e.precio - precio) > 0.01) continue;
      if (!isNaN(t)) {
        if (!isNaN(e.ini) && t < e.ini - (e.iniSinHora ? 0 : DIA_MS)) continue;
        if (!isNaN(e.fin) && t > e.fin + DIA_MS) continue;
      }
      return e;
    }
  }
  return null;
}

// ============================================================
// PRECIOS ERRÓNEOS — con filtro de fecha
// ============================================================
// Fuente: "Histórico de alertas" de Venta Diaria (ventas de Walmart que
// quedaron bajo el mínimo del site), columnas por encabezado. Se descartan
// las que vendieron al precio de un killer vigente (ver arriba).

async function cmdPreciosErroneos(chatId, consulta) {
  const {fechaISO, fechaISOFin, fechaLabel, resto} = extraerFecha(consulta);
  const terminos = splitTerminos(resto.trim());

  if (terminos.length > 1) {
    for (const t of terminos) {
      await cmdPreciosErroneos(chatId, t + (fechaLabel ? ' ' + fechaLabel : ''));
    }
    return;
  }

  const termino = terminos[0] || '';
  await enviar(chatId,'⚠️ Precios erróneos'+(fechaLabel?' · <b>'+esc(fechaLabel)+'</b>':'')+(termino?' "'+esc(termino)+'"':'')+'...');

  const [lec, K] = await Promise.all([
    leerHojaPorEncabezado(ID.VENTA_DIARIA, 'Histórico de alertas', 'DIFERENCIA', {
      FECHA: ['FECHA ALERTA', 'FECHA', 'HORA', 'FECHA VENTA', 'VENTA DIARIA ODOO'], SO: ['SO', 'NUMERO SO', 'FOLIO'],
      CLIENTE: ['CLIENTE'], VENDEDOR: ['VENDEDOR'], SKU: ['SKU'], CANTIDAD: ['CANTIDAD'],
      VENTA: ['VENTA', 'PRECIO VENTA'], ERIK: ['ERIK', 'MINIMO'], DIFERENCIA: ['DIFERENCIA']
    }, ['FECHA', 'SKU', 'VENTA', 'ERIK', 'DIFERENCIA']),
    cargarKillers()
  ]);
  if (lec.error) {
    await enviar(chatId, lec.error.indexOf('sin acceso') === 0 ? '❌ Sin acceso.' : '❌ ' + esc(lec.error));
    return;
  }
  const c = lec.c;
  const g = function(r, k) { return c[k] >= 0 ? r[c[k]] : ''; };

  let filas = lec.filas.filter(function(r){
    const f = normalizarFecha(g(r,'FECHA'));
    return f.length === 10 && f.match(/^\d{4}-\d{2}-\d{2}$/);
  });

  // ── EXCLUSIONES ───────────────────────────────────────────
  // 1. SKU NIN-BR201CCO-NEG-2997: precio negociado para ganar Buy Box
  // 2. AMA-53034095-NEG-4699 en WALMART: idem
  // 3. Liverpool con centavos: descuentos legítimos (1ra compra, tarjeta Liverpool)
  filas = filas.filter(function(r) {
    const sku    = String(g(r,'SKU')||'').trim().toUpperCase();
    const venta  = montoNum(g(r,'VENTA'));
    const cliente= sinAcentos(String(g(r,'CLIENTE')||'').toLowerCase());
    if (sku === 'NIN-BR201CCO-NEG-2997') return false;
    if (sku === 'AMA-53034095-NEG-4699' && cliente.indexOf('walmart') !== -1) return false;
    const esLiverpool = cliente.indexOf('liv') !== -1;
    const tieneCentavos = Math.abs(venta - Math.round(venta)) > 0.001;
    if (esLiverpool && tieneCentavos) return false;
    return true;
  });

  if (fechaISO) filas=filas.filter(function(r){return coincideFecha(g(r,'FECHA'), fechaISO, fechaISOFin);});
  if (termino){
    const tl=termino;
    filas=filas.filter(function(r){return['SKU','CLIENTE','SO','VENDEDOR'].some(function(k){return contiene(g(r,k), tl);});});
  }

  // ── VALIDACIÓN CONTRA KILLERS ─────────────────────────────
  // Lo que vendió al precio de un killer vigente no es un precio erróneo.
  let descartadas = 0;
  if (K) {
    const antes = filas.length;
    filas = filas.filter(function(r){
      return !killerAplica(K, g(r,'SKU'), montoNum(g(r,'VENTA')), g(r,'FECHA'));
    });
    descartadas = antes - filas.length;
  }
  const notaKillers = K
    ? (descartadas ? 'ℹ️ Quité '+descartadas+' que vendieron al precio de un killer vigente.\n' : '') +
      (K.fallos.length ? '⚠️ Una fuente de killers no se pudo leer (' + esc(K.fallos[0]) + '): puede faltar alguno.\n' : '')
    : '⚠️ No pude leer los killers: salen TODAS las alertas, algunas pueden ser killers.\n';

  console.log('Precios erróneos "'+consulta+'": '+filas.length+' (killers quitados: '+descartadas+')');
  if (!filas.length){
    await enviar(chatId,'😔 Sin alertas de precios'+( fechaLabel||termino?' para los filtros indicados':'')+'.'+(notaKillers?'\n'+notaKillers.trim():''));
    return;
  }

  let totalDiff=0;
  filas.forEach(function(r){totalDiff+=montoNum(g(r,'DIFERENCIA'));});

  // Ordenar por fecha descendente (más reciente primero)
  filas.sort(function(a,b){ return normalizarFecha(g(b,'FECHA')).localeCompare(normalizarFecha(g(a,'FECHA'))); });
  const top=filas.slice(0, limCanal(chatId));
  let tg='⚠️ <b>Precios Erróneos</b>'+(fechaLabel?' · '+fechaLabel:'')+(termino?' · '+esc(termino):'')+'\n'+
         filas.length+' alertas | Diff total: <b>$'+totalDiff.toLocaleString('es-MX',{minimumFractionDigits:2})+'</b>\n'+
         notaKillers+'━━━━━━━━━━━━━━━━━\n\n';
  let wa='PRECIOS ERRÓNEOS'+(fechaLabel?' '+fechaLabel:'')+(termino?' - '+termino:'')+'\n'+filas.length+' alertas\n'+
         notaKillers.replace('ℹ️ ','').replace('⚠️ ','')+'\n';

  top.forEach(function(r,i){
    const fecha=normalizarFecha(g(r,'FECHA'));
    const diff=montoNum(g(r,'DIFERENCIA'));
    const so = String(g(r,'SO')||'').trim();
    tg+=(i+1)+'. <b>'+esc(g(r,'SKU')||'-')+'</b>'+(so?' · <code>'+esc(so)+'</code>':'')+'\n'+
        '   📅 '+esc(fecha)+' | 👤 '+esc(g(r,'CLIENTE')||'-')+'\n'+
        '   💵 Venta: '+String(g(r,'VENTA')||'-')+' | Erik: '+String(g(r,'ERIK')||'-')+' | <b>Diff: $'+Math.abs(diff).toFixed(2)+'</b>\n\n';
    wa+=(i+1)+'. '+(g(r,'SKU')||'-')+(so?' ['+so+']':'')+' | '+(g(r,'CLIENTE')||'-')+' | Diff:$'+Math.abs(diff).toFixed(2)+'\n';
  });
  if (filas.length> limCanal(chatId)) tg+='...y '+(filas.length- limCanal(chatId))+' más.';
  await enviar(chatId,tg);await wa_send(chatId,wa);
}

// ============================================================
// SOBREVENTA
// ============================================================
// Fuente: hojas "Sobreventa WFS" y "Sobreventa Pick" de Venta Diaria (foto de
// los pickings de Walmart sin surtir; se reescriben completas cada 30 min).
// Fila 1 = "Última actualización", fila 2 = encabezados. Todo por encabezado.

async function cmdSobreventa(chatId, consulta) {
  const {fechaISO, fechaISOFin, fechaLabel, resto} = extraerFecha(consulta);
  const terminos = splitTerminos(resto.trim());

  if (terminos.length > 1) {
    for (const t of terminos) {
      await cmdSobreventa(chatId, t + (fechaLabel ? ' ' + fechaLabel : ''));
    }
    return;
  }

  const termino = terminos[0] || '';
  await enviar(chatId,'🚨 Sobreventa'+(fechaLabel?' · <b>'+esc(fechaLabel)+'</b>':'')+(termino?' "'+esc(termino)+'"':'')+'...');

  const hojas = [{ hoja: 'Sobreventa WFS', tag: 'WFS' }, { hoja: 'Sobreventa Pick', tag: 'Pick' }];
  const cols = {
    REF: ['REFERENCIA'], CONTACTO: ['CONTACTO'], FECHA: ['FECHA PROGRAMADA'], DOC: ['DOCUMENTO ORIGEN'],
    ESTADO: ['ESTADO'], SKU: ['SKU'], NOMBRE: ['NOMBRE PRODUCTO'], QTY_DEM: ['QTY DEMANDADA'], QTY_REAL: ['QTY REALIZADA']
  };
  const lecturas = await Promise.all(hojas.map(function(h){
    return leerHojaPorEncabezado(ID.VENTA_DIARIA, h.hoja, 'QTY DEMANDADA', cols, ['REF', 'SKU', 'QTY_DEM', 'QTY_REAL']);
  }));
  if (lecturas.every(function(l){ return l.error; })) {
    const e = lecturas[0].error;
    await enviar(chatId, e.indexOf('sin acceso') === 0 ? '❌ Sin acceso.' : '❌ ' + esc(e));
    return;
  }

  let filas = [];
  let actualizada = '';
  lecturas.forEach(function(l, i){
    if (l.error) { console.error('sobreventa: ' + l.error); return; }
    const gg = function(r, k) { return l.c[k] >= 0 ? r[l.c[k]] : ''; };
    if (!actualizada && l.datos[0]) {
      const m = String(l.datos[0][0] || '').match(/actualizaci[oó]n:\s*(.+)$/i);
      if (m) actualizada = m[1].replace(/\s+Referencia\s*$/i, '').trim();
    }
    l.filas.forEach(function(r){
      const ref = String(gg(r,'REF') || '').trim();
      if (!ref) return;
      filas.push({ ref: ref, contacto: gg(r,'CONTACTO'), fecha: gg(r,'FECHA'), doc: gg(r,'DOC'),
                   estado: gg(r,'ESTADO'), sku: gg(r,'SKU'), nombre: gg(r,'NOMBRE'),
                   dem: montoNum(gg(r,'QTY_DEM')), real: montoNum(gg(r,'QTY_REAL')), tag: hojas[i].tag });
    });
  });

  if (fechaISO) filas=filas.filter(function(r){return coincideFecha(r.fecha, fechaISO, fechaISOFin);});
  if (termino){const tl=termino;filas=filas.filter(function(r){return[r.ref,r.contacto,r.doc,r.sku,r.nombre,r.estado].some(function(v){return contiene(v, tl);});});}
  if (!filas.length){await enviar(chatId,'😔 Sin sobreventas'+(fechaLabel||termino?' para los filtros indicados':'')+'.');return;}
  filas.sort(function(a,b){ return normalizarFecha(b.fecha).localeCompare(normalizarFecha(a.fecha)); });
  const top=filas.slice(0, limCanal(chatId));

  const nota = actualizada ? '🕒 Hoja al '+esc(actualizada)+'\n' : '';
  let tg='🚨 <b>Sobreventa</b>'+(fechaLabel?' · '+fechaLabel:'')+(termino?' · '+esc(termino):'')+'\n'+filas.length+' registros\n'+nota+'━━━━━━━━━━━━━━━━━\n\n';
  let wa='SOBREVENTA'+(fechaLabel?' '+fechaLabel:'')+(termino?' - '+termino:'')+'\n'+filas.length+' registros\n\n';
  top.forEach(function(r,i){
    const diff=r.real-r.dem;
    const doc=String(r.doc||'').trim();
    const sku=String(r.sku||'').trim();
    tg+=(i+1)+'. <b>'+esc(String(r.nombre||'-').replace(/^\[[^\]]+\]\s*/, ''))+'</b>\n'+
        (sku?'   🏷️ <code>'+esc(sku)+'</code>\n':'')+
        '   📋 '+esc(r.ref||'-')+' · '+r.tag+' | 👤 '+esc(r.contacto||'-')+'\n'+
        (doc?'   🗂️ Doc. origen: <code>'+esc(doc)+'</code>\n':'')+
        '   📦 Dem: '+r.dem+' | Real: '+r.real+(diff!==0?' | <b>Diff: '+diff+'</b>':'')+'\n'+
        '   '+esc(r.estado||'-')+'\n\n';
    wa+=(i+1)+'. '+String(r.nombre||'-').replace(/^\[[^\]]+\]\s*/, '')+' | '+(r.contacto||'-')+' | Dem:'+r.dem+' Real:'+r.real+'\n';
  });
  if (filas.length> limCanal(chatId)) tg+='...y '+(filas.length- limCanal(chatId))+' más.';
  await enviar(chatId,tg);await wa_send(chatId,wa);
}



// ============================================================
// CHECK CHOFERES — checadas del día por empleado
// ============================================================


// ============================================================
// KILLERS WALMART
// ============================================================

async function cmdKillers(chatId, termino) {
  // Fuente: Venta Diaria → "KILLERS ACTIVOS" (la regenera su script en cada
  // corrida). Trae killers VIGENTES, POR INICIAR y la promo de categoría.
  // H "Carga" es el precio que va al archivo de cambio de precios.
  await enviar(chatId, '🔪 Killers Walmart...');
  const datos = await csv(ID.VENTA_DIARIA, 'KILLERS ACTIVOS');
  const h = filaEncabezados(datos, ['SKU']);
  if (!h) { await enviar(chatId, '❌ Sin acceso a Killers activos (Sheet Site).'); return; }
  const c = {
    sku: colPor(h.fila,['SKU']), det: colPor(h.fila,['Detalles del articulo','DETALLES']),
    precio: colPor(h.fila,['PRECIO']), neg: colPor(h.fila,['Precio negociado']),
    cupon: colPor(h.fila,['Cupon de oferta','CUPON']), carga: colPor(h.fila,['Carga']),
    ini: colPor(h.fila,['Inicio de la oferta']), fin: colPor(h.fila,['Finalizacion de la oferta']),
    kam: colPor(h.fila,['KAM']), estado: colPor(h.fila,['ESTADO']), origen: colPor(h.fila,['ORIGEN'])
  };
  const val = function(r, i) { return i === -1 ? '' : String(r[i]==null?'':r[i]).trim(); };
  let filas = datos.slice(h.idx+1).filter(function(r){ return val(r, c.sku); });

  // Filtros: "killers por iniciar" / "killers vigentes" / término libre (SKU, nombre, KAM)
  // Los killers son solo de Walmart: "killers walmart" = todos
  let t = sinAcentos(String(termino||'').toLowerCase()).replace(/\b(walmart|wm)\b/g,' ').replace(/\s+/g,' ').trim();
  let estadoFiltro = null;
  if (/por\s+iniciar/.test(t)) { estadoFiltro = 'POR INICIAR'; t = t.replace(/por\s+iniciar/,'').trim(); }
  else if (/\bvigentes?\b/.test(t)) { estadoFiltro = 'VIGENTE'; t = t.replace(/\bvigentes?\b/,'').trim(); }
  if (estadoFiltro) filas = filas.filter(function(r){ return sinAcentos(val(r,c.estado)).toUpperCase().indexOf(estadoFiltro) !== -1; });
  if (t) filas = filas.filter(function(r){
    return contiene(val(r,c.sku), t) || contiene(val(r,c.det), t) || contiene(val(r,c.kam), t);
  });

  if (!filas.length) { await enviar(chatId, '😔 Sin killers'+(termino?' para "'+esc(termino)+'"':'')+'.'); return; }

  const cuenta = {};
  filas.forEach(function(r){ const e = val(r,c.estado) || 'SIN ESTADO'; cuenta[e] = (cuenta[e]||0)+1; });
  const top = filas.slice(0, limCanal(chatId));
  let tg = '🔪 <b>Killers Walmart</b>'+(termino?' · '+esc(termino):'')+'\n'+
           filas.length+' SKU(s) · '+Object.keys(cuenta).map(function(e){ return esc(e.toLowerCase())+' '+cuenta[e]; }).join(' · ')+
           '\n━━━━━━━━━━━━━━━━━\n\n';
  top.forEach(function(r, i) {
    const det = val(r,c.det); const nombre = det.split(' SKU :')[0].trim() || det.substring(0,60);
    const estado = val(r,c.estado);
    const icono = /POR INICIAR/i.test(estado) ? '⏳' : /VIGENTE/i.test(estado) ? '🟢' : '🏷️';
    tg += (i+1)+'. '+icono+' <b>'+esc(nombre.substring(0,70) || val(r,c.sku))+'</b>\n'+
          '   🔑 <code>'+esc(val(r,c.sku))+'</code>'+(val(r,c.kam)?' · '+esc(val(r,c.kam)):'')+'\n'+
          '   💰 Precio '+esc(val(r,c.precio)||'-')+' · Negociado <b>'+esc(val(r,c.neg)||'-')+'</b> · Cupón '+esc(val(r,c.cupon)||'-')+'\n'+
          '   📤 Carga: <b>'+esc(val(r,c.carga)||'-')+'</b>'+(val(r,c.fin)?' · vence '+esc(val(r,c.fin)):'')+'\n\n';
  });
  if (filas.length > top.length) tg += '...y '+(filas.length-top.length)+' más.\n';
  await enviar(chatId, tg);
}

// ============================================================
// RETARDOS POR QUINCENA — empleados que perdieron bono por retraso
// ============================================================


// ============================================================
// BONO DE PUNTUALIDAD
// ============================================================



// ============================================================
// BONOS — Consolidado: puntualidad + cumpleañeros
// Lee TURNOS_DEFAULT (cumpleaños) y las métricas diarias (puntualidad).
// ============================================================



// ============================================================
// REPORTE QUINCENAL DETALLADO POR EMPLEADO
// Replica getReporteQuincenalDetalle de Code.gs: muestra puntuales,
// tolerancia, retardos, sin bono, faltas, vacaciones, enfermedad,
// inhábiles, horas trabajadas, horas extra, excesos de comida y
// desayuno, y un detalle día por día de la quincena.
// ============================================================



// ============================================================
// CHECADOR — REPORTE GENERAL DE ASISTENCIA
// ============================================================


// ============================================================
// CHECADOR — ESTATUS DEL DÍA (faltas, retardos, puntual...)
// ============================================================


// ============================================================
// CHECADOR — ALERTAS
// ============================================================


// ============================================================
// CHECADOR — ASISTENCIA (MÉTRICAS_DIARIAS)
// ============================================================


// ============================================================
// CHECADOR — RESUMEN MENSUAL
// ============================================================


// ============================================================
// CHECADOR — VACACIONES
// ============================================================


// ============================================================
// CHECADOR — ENFERMEDADES
// ============================================================


// ============================================================
// CHECADOR — TURNOS Y HORARIOS
// ============================================================


// ============================================================
// BUSCAR POR NÚMERO SO EN TODOS LOS CANALES
// ============================================================

async function cmdVentaBuscarSO(chatId, termino) {
  const terminos = splitTerminos(termino);
  if (terminos.length > 1) {
    for (const t of terminos) await cmdVentaBuscarSO(chatId, t);
    return;
  }

  await enviar(chatId, '🔍 Buscando orden <b>'+esc(termino)+'</b> en todos los canales...');

  const tl = sinAcentos(termino);
  const resultados = [];

  // Buscar en paralelo en todas las hojas de canal
  await Promise.all(HOJAS_CANAL.map(async function(hojaCanal) {
    try {
      const datos = await csv(ID.SITE, canalTab_(hojaCanal));
      if (!datos || datos.length < 2) return;

      const filas = datos.slice(1).filter(function(r) {
        // Buscar en columna SO [1] y también en SKU [6] y producto [7]
        return [CANAL.SO, CANAL.SKU, CANAL.PRODUCTO].some(function(i) {
          return sinAcentos(String(r[i]||'')).indexOf(tl) !== -1;
        });
      });

      filas.forEach(function(r) {
        resultados.push({ canal: hojaCanal, row: r });
      });
    } catch(e) {
      console.error('Error buscando en '+hojaCanal+': '+e.message);
    }
  }));

  console.log('Búsqueda SO "'+termino+'": '+resultados.length+' resultados');

  if (!resultados.length) {
    await enviar(chatId, '😔 No se encontró la orden <b>'+esc(termino)+'</b> en ningún canal.');
    return;
  }

  const top = resultados.slice(0, limCanal(chatId));
  let tg = '🧾 <b>Orden: '+esc(termino)+'</b>\n'+resultados.length+' resultado(s)\n━━━━━━━━━━━━━━━━━\n\n';

  top.forEach(function(item, i) {
    const r     = item.row;
    const fecha = normalizarFecha(r[CANAL.FECHA]);
    const prod  = String(r[CANAL.PRODUCTO]||'-').replace(/^\[.+?\]\s*/,'');
    const imp   = '$'+String(r[CANAL.IMPORTE]||'0').replace(/[$,\s]/g,'');
    const total = '$'+String(r[CANAL.TOTAL]||'0').replace(/[$,\s]/g,'');

    tg += (i+1)+'. 🏪 <b>'+esc(item.canal)+'</b>\n'+
          '   📋 SO: <code>'+esc(String(r[CANAL.SO]||'-'))+'</code>\n'+
          '   📅 '+esc(fecha)+' | '+esc(String(r[CANAL.ESTADO]||'-'))+'\n'+
          '   🏷️ <code>'+esc(r[CANAL.SKU]||'-')+'</code>\n'+
          '   '+esc(prod.substring(0,55))+(prod.length>55?'...':'')+'\n'+
          '   Qty: '+String(r[CANAL.CANTIDAD]||'-')+' | Importe: '+imp+' | Total: '+total+'\n\n';
  });

  if (resultados.length > limCanal(chatId)) tg += '...y '+(resultados.length- limCanal(chatId))+' más.';
  await enviar(chatId, tg);
}
// ============================================================
// TRASLADOS — busca en TODAS las hojas del Sheet
// "traslados pick28870"  → WH/PICK/28870
// "traslados pack30281"  → WH/PACK/30281
// "traslados out88304"   → WH/OUT/88304
// "traslados S24527"     → por SO
// "traslados rastreo 46726640000" → por guía
// ============================================================





// ============================================================
// PRECIOS — busca SKU en CONCENTRADO + MINIMO + MAXIMO
// "precio HP" / "precio 2061" / "precio HP walmart" / "precio maximo Canon"
// ============================================================

async function cmdPrecios(chatId, consulta) {
  // Fuente: Sheet Site. Seis hojas "Precios {EM|CVA} {Minimo|Normal|Maximo}"
  // con Walmart Clásica / Premium (CVA Mínimo trae además Tienda Nube) y la
  // hoja "Concentrado" con lo publicado hoy en Walmart y el killer vigente.
  // Los precios del site ya vienen finales (comisión, IVA, ISR): no se recalcula nada.
  let q = sinAcentos(String(consulta||'').toLowerCase());
  let banda = null;
  const mB = q.match(/\b(minimo|normal|maximo)\b/);
  if (mB) { banda = mB[1]; q = q.replace(mB[0], ' '); }
  let master = null;
  if (/\bcva\b/.test(q)) { master = 'CVA'; q = q.replace(/\bcva\b/, ' '); }
  if (/\b(em|electronics)\b/.test(q)) { master = 'EM'; q = q.replace(/\b(em|electronics)\b/, ' '); }
  q = q.replace(/\b(walmart|wm|en|de|del)\b/g, ' ').replace(/,/g,' ').replace(/\s+/g,' ').trim();

  if (!q) {
    await enviar(chatId,
      '🏷️ Indica SKU, nombre o últimos 4 dígitos:\n'+
      '<code>precio 3093</code> · <code>precio HP victus</code>\n'+
      '<code>precio 3093 minimo</code> — solo una banda\n'+
      '<code>precio 4997 cva</code> — solo el master CVA');
    return;
  }

  await enviar(chatId, '🏷️ Precio <b>'+esc(q)+'</b>'+(banda?' · '+banda:'')+(master?' · '+master:'')+'...');

  const masters = master ? [master] : ['EM','CVA'];
  const bandas  = banda ? [banda] : ['minimo','normal','maximo'];
  const etiqueta = { minimo:'Minimo', normal:'Normal', maximo:'Maximo' };
  const pedidos = [];
  masters.forEach(function(m){ bandas.forEach(function(b){ pedidos.push({ m:m, b:b }); }); });
  const [hojas, conc] = await Promise.all([
    Promise.all(pedidos.map(function(p){ return csv(ID.SITE, 'Precios '+p.m+' '+etiqueta[p.b]); })),
    csv(ID.SITE, 'Concentrado')
  ]);
  if (hojas.every(function(h){ return !h; })) { await enviar(chatId, '❌ Sin acceso a las hojas de precios del Sheet Site.'); return; }

  function money(v) {
    const n = parseFloat(String(v==null?'':v).replace(/[$,\s]/g,''));
    return isNaN(n) || n === 0 ? null : '$'+n.toLocaleString('es-MX',{maximumFractionDigits:2});
  }
  const coincide = function(sku, nombre) { return contiene(sku, q) || contiene(nombre, q); };

  // Juntar por SKU: { sku, nombre, master, stock, bandas: {minimo:{cl,pr,tn}, ...} }
  const porSku = {};
  hojas.forEach(function(d, i) {
    const h = filaEncabezados(d, ['SKU']); if (!h) return;
    const c = { sku: colPor(h.fila,['SKU']), nom: colPor(h.fila,['Producto','NOMBRE']),
                st: colPor(h.fila,['Stock Odoo']), cl: colPor(h.fila,['Walmart Clasica']),
                pr: colPor(h.fila,['Walmart Premium']), tn: colPor(h.fila,['Tienda Nube']) };
    d.slice(h.idx+1).forEach(function(r) {
      const sku = String(r[c.sku]||'').trim(); const nom = String(r[c.nom]||'').trim();
      if (!sku || !coincide(sku, nom)) return;
      const k = sku.toUpperCase();
      if (!porSku[k]) porSku[k] = { sku: sku, nombre: nom, master: pedidos[i].m, stock: r[c.st], bandas: {} };
      porSku[k].bandas[pedidos[i].b] = { cl: r[c.cl], pr: r[c.pr], tn: c.tn !== -1 ? r[c.tn] : null };
    });
  });

  // Concentrado: publicaciones de Walmart por SKU BASE
  const pub = {};
  const hc = filaEncabezados(conc, ['SKU BASE']);
  if (hc) {
    const c = { sku: colPor(hc.fila,['SKU']), base: colPor(hc.fila,['SKU BASE']), est: colPor(hc.fila,['ESTATUS']),
                pwm: colPor(hc.fila,['PRECIO WM']), kil: colPor(hc.fila,['KILLER']), cup: colPor(hc.fila,['CUPON']),
                vend: colPor(hc.fila,['VENDEMOS']) };
    conc.slice(hc.idx+1).forEach(function(r) {
      const base = String(r[c.base]||'').trim().toUpperCase(); if (!base) return;
      (pub[base] = pub[base] || []).push({ sku: String(r[c.sku]||''), est: String(r[c.est]||''), pwm: r[c.pwm],
                                           kil: String(r[c.kil]||''), cup: r[c.cup], vend: r[c.vend] });
    });
  }

  const lista = Object.keys(porSku).map(function(k){ return porSku[k]; });
  if (!lista.length) { await enviar(chatId, '😔 Sin precios para <b>'+esc(q)+'</b> en el Sheet Site.'); return; }

  const top = lista.slice(0, limCanal(chatId));
  let tg = '🏷️ <b>Precios · '+esc(q)+'</b>\n'+lista.length+' SKU(s) · <i>precios finales del site</i>\n━━━━━━━━━━━━━━━━━\n\n';
  top.forEach(function(p, i) {
    tg += (i+1)+'. <b>'+esc(p.nombre.substring(0,70))+'</b>\n';
    tg += '   🔑 <code>'+esc(p.sku)+'</code> · '+p.master+' · 📦 Stock Odoo: <b>'+num(p.stock).toLocaleString()+'</b>\n';
    ['minimo','normal','maximo'].forEach(function(b) {
      const x = p.bandas[b]; if (!x) return;
      const partes = [];
      if (money(x.cl)) partes.push('Clásica '+money(x.cl));
      if (money(x.pr)) partes.push('Premium '+money(x.pr));
      if (x.tn != null && money(x.tn)) partes.push('Tienda Nube '+money(x.tn));
      if (partes.length) tg += '   '+(b==='minimo'?'🔻':b==='normal'?'⏺️':'🔺')+' '+etiqueta[b]+': '+partes.join(' · ')+'\n';
    });
    (pub[p.sku.toUpperCase()] || []).forEach(function(w) {
      let l = '   🛒 WM <code>'+esc(w.sku)+'</code> '+esc(w.est||'-');
      if (money(w.pwm)) l += ' · publicado '+money(w.pwm);
      if (/^si/i.test(w.kil)) l += ' · 🔪 killer'+(money(w.cup)?' (cupón '+money(w.cup)+')':'');
      tg += l+'\n';
    });
    tg += '\n';
  });
  if (lista.length > top.length) tg += '...y '+(lista.length-top.length)+' más.';
  await enviar(chatId, tg);
}

// ============================================================
// ENTRADAS — FECHA[0], SKU[1], REFERENCIA ODOO[2], LLEGARON[3]
// "entradas" / "entradas hoy" / "entradas CAN-EOS" / "entradas 1859"
// ============================================================

// ============================================================
// MENÚ DE INTENTS CON BOTONES INLINE
// ============================================================







async function enviarConBotones(chatId, texto, keyboard) {
  // App web: acumular en buffer (los botones se renderizan como links en HTML)
  if (String(chatId).indexOf('web:') === 0) {
    if (!_webBuffer.has(chatId)) _webBuffer.set(chatId, []);
    // Convertir keyboard inline en lista de "comandos sugeridos" al pie del texto
    let extra = '';
    if (keyboard && keyboard.length) {
      extra = '\n\n<i>Opciones:</i>\n';
      keyboard.forEach(function(row){
        row.forEach(function(btn){
          const cmd = btn.callback_data || btn.text;
          extra += '• <code>'+esc(btn.text)+'</code>\n';
        });
      });
    }
    _webBuffer.get(chatId).push(texto + extra);
    return;
  }
  try {
    await fetch(TELEGRAM_API+'/sendMessage', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({
        chat_id: chatId,
        text: texto,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard }
      })
    });
  } catch(e) { console.error('enviarConBotones:', e.message); }
}

// ============================================================
// AYUDA
// ============================================================

async function ayuda(chatId, nombre) {
  // El bot lee SOLO dos libros: Sheet Site y Venta Diaria Odoo 2026.
  await enviar(chatId,
    '👋 Hola <b>'+esc(nombre||'')+'</b>! Soy el bot de Electronics México 📊\n'+
    '<i>Comandos disponibles (todo viene de Sheet Site):</i>\n'+
    '━━━━━━━━━━━━━━━━━\n\n'+

    '<b>📦 INVENTARIO Y STOCK</b> <i>(Sheet Site)</i>\n'+
    '<code>Samsung</code> · <code>Canon laptop</code> — búsqueda libre por nombre\n'+
    '<code>stock</code> — inventario general\n'+
    '<code>stock mayor a 100</code> · <code>Samsung stock menor a 5</code>\n'+
    '<code>sku HP-15FD0113DX-PLA-3027</code> — SKU exacto\n\n'+

    '<b>💰 VENTAS</b> <i>(Sheet Site: Ventas Walmart y Pedidos CVA)</i>\n'+
    '<code>venta walmart</code> · <code>venta walmart hoy</code> · <code>venta walmart 25/09/2026</code>\n'+
    '<code>venta cva</code> · <code>venta cva semana pasada</code>\n'+
    '<code>venta walmart 01/09 - 25/09/2026</code> — rango de fechas\n'+
    '<code>venta 609107236567526</code> — busca la SO\n\n'+

    '<b>🏷️ PRECIOS</b> <i>(Sheet Site, precios finales)</i>\n'+
    '<code>precio HP</code> · <code>precio 2061</code> — por nombre o últimos 4 dígitos\n'+
    '<code>precio 2061 minimo</code> · <code>precio 4997 cva</code> — una banda o un master\n\n'+

    '<b>🔪 KILLERS WALMART</b> <i>(Sheet Site · Killers activos)</i>\n'+
    '<code>killers</code> — vigentes, por iniciar y promo de categoría\n'+
    '<code>killers por iniciar</code> · <code>killers vigentes</code> · <code>killer Samsung</code>\n\n'+

    '<b>⚠️ PRECIOS ERRÓNEOS</b> <i>(Sheet Site · Alertas de precio)</i>\n'+
    '<code>precios erroneos</code> · <code>precios erroneos hoy</code>\n'+
    '<code>precios erroneos Samsung 25/03/2026</code> — SKU + fecha\n\n'+

    '<b>🚨 SOBREVENTA</b> <i>(Sheet Site · Sobreventa WFS y Pick)</i>\n'+
    '<code>sobreventa</code> · <code>sobreventa hoy</code> · <code>sobreventa SONY</code>\n\n'+

    '<b>🧰 TODO SITE SHEET</b> <i>(comando directo por pestaña)</i>\n'+
    '🚫 <code>cancelaciones</code> · ♻️ <code>republicar</code> · 📈 <code>ventas 30 dias</code> · 🚛 <code>traslados</code>\n'+
    '🚚 <code>wfs</code> · <code>envio</code> · <code>historico envios</code> · <code>autorizaciones</code> · <code>restricciones</code>\n'+
    '📂 <code>casos walmart</code> · ⚖️ <code>comparar walmart</code> · 💸 <code>cobro distinto</code>\n'+
    '📉 <code>killers bajo minimo</code> · <code>killers sin minimo</code> · <code>killers fuera</code> · <code>estado killers</code> · <code>historico killers</code>\n'+
    '🧩 <code>parrilla audio</code> (también computacion, tv, fotografia…) · 💡 <code>oportunidades</code> · 🔗 <code>edi</code> · 🧬 <code>variantes</code>\n'+
    '🔁 <code>cambio walmart</code> · 🎁 <code>promociones</code> · 💰 <code>comisiones</code> · 🏷️ <code>catalogo cva</code> · 🔒 <code>bloqueados</code>\n'+
    '<i>Todos aceptan palabras para filtrar:</i> <code>cancelaciones sobreventa</code> · <code>casos por abrir</code>\n\n'+
    '<b>⚙️ FUNCIONES DEL MENÚ SITE SHEET</b> <i>(las 147 opciones del menú del Sheet, desde aquí)</i>\n'+
    '<code>funciones</code> — lista por familia (🔥 killers, 💲 precios, 📈 ventas, 🚚 logística…) · <code>funciones killers</code> · <code>funciones buscar salud</code>\n'+
    '<code>ejecuta 12</code> · <code>ejecuta salud del sheet</code> — corre una opción · <code>confirmar 85</code> — las ⚠️ lo piden antes\n'+
    '<code>ejecuta 40 con 2026-10</code> — si una opción pide un dato · <code>estado corrida</code> — resultado de la última\n'+
    '<code>funciones verificar</code> — compara esta lista con el Sheet en vivo · <code>probar funciones</code> — prueba inocua\n'+
    '<i>Credenciales y envíos con ventana de PRUEBA se quedan en el Sheet (el bot te dice dónde).</i>\n\n'+
    '<b>📚 CUALQUIER PESTAÑA</b> <i>(los dos libros)</i>\n'+
    '<code>hojas</code> — lista de pestañas consultables\n'+
    '<code>hoja killers activos vigente</code> — filas de una pestaña con filtro\n'+
    '<code>buscar 3027</code> — busca en las pestañas principales\n'+
    '💹 <code>ventas killers</code> · <code>ventas killers historico</code> · <code>resumen ventas</code> · <code>resumen cva</code> · <code>pedidos cva</code> · <code>historico ventas</code>\n'+
    '🚨 <code>historico alertas</code> · 📦 <code>en camino</code> · 🔎 <code>consulta pedidos</code> · 🚛 <code>recoleccion</code> · 🔥 <code>killers activos</code>\n'+
    '<code>columnas cancelaciones</code> — encabezados (con su letra), llenado y ejemplo de cualquier pestaña\n'+
    '<code>cancelaciones todo</code> · <code>cancelaciones pag 2</code> — ver más filas de cualquier comando\n'+
    '<code>log</code> · <code>kams</code> · <code>correo</code> · <code>envios killers</code> · <code>indice</code> · <code>guia</code> — también están expuestos\n'+
    '<code>cuántos killers vigentes hay?</code> — pregunta en español: la IA elige las pestañas, el bot calcula conteos y sumas exactos y razona la respuesta\n\n'+

    '━━━━━━━━━━━━━━━━━\n'+
    '💡 <b>Reglas generales:</b>\n'+
    '• <b>hoy</b>, <b>ayer</b>, <b>dd/mm/yyyy</b> funcionan en ventas, errores y sobreventa\n'+
    '• <b>esta semana</b>, <b>mes pasado</b> también\n'+
    '• <b>dd/mm/yyyy - dd/mm/yyyy</b> para rangos de fechas\n'+
    '• Sin acentos ni mayúsculas obligatorios · comas para varios términos'
  );
}


// ============================================================
// FUNCIONES DEL MENÚ SITE SHEET (v8.10)
// ============================================================
// SITE_MENU_ es una copia EXACTA del menú SITE SHEET del Sheet (onOpen de Setup.gs): 147 opciones, mismo orden,
// mismas etiquetas y funciones. Se generó leyendo ese código, no se inventó nada. Para comprobar que sigue igual
// que el Sheet en vivo: "funciones verificar" (compara contra la lista que devuelve Apps Script).
// Fila: [sección, etiqueta, función, modo (o=directo, c=confirmar, s=solo en el Sheet), motivo (s,e,v,r)].
const SITE_MENU_ = [
  ["","💲 Actualizar precios y killers (todo en orden)","actualizarPreciosTodo","o",""],
  ["🔥 Killers","📋 Actualizar parrillas por KAM","parrillasActualizar","o",""],
  ["🔥 Killers","⬇️ Bajar killers del site (y recalcular todo)","killersBajarYRecalcular","o",""],
  ["🔥 Killers › 🎯 Killers activos y Comparar Walmart","🔄 Actualizar Killers activos y Comparar Walmart","killersActivosActualizar","o",""],
  ["🔥 Killers › 🎯 Killers activos y Comparar Walmart","🎚️ Bandas de Comparar Walmart (DEJAR / REVISAR KAM)","compararBandas","o",""],
  ["🔥 Killers › ✉️ Envíos a KAMs","1 · Solicitud del mes (todo)","solicitudKillersEnviar","s","e"],
  ["🔥 Killers › ✉️ Envíos a KAMs","2 · Nuevos + faltantes (sin killer)","nuevosKillersEnviar","s","e"],
  ["🔥 Killers › ✉️ Envíos a KAMs","3 · SOLO los nuevos","soloNuevosKillersEnviar","s","e"],
  ["🔥 Killers › ✉️ Envíos a KAMs","4 · Bajo mínimo","kcEnviar","s","e"],
  ["🔥 Killers › ✉️ Envíos a KAMs","🔎 Revisar correos de killers enviados","killersRevisarEnviados","o",""],
  ["🔥 Killers › ✉️ Envíos a KAMs","✅ Verificar envíos en Gmail (columna en Envios killers)","kvVerificarMenu","o",""],
  ["🔥 Killers › 📉 Bajo mínimo","📊 Calcular killers bajo mínimo","kdBajar","o",""],
  ["🔥 Killers › 📉 Bajo mínimo","📋 Actualizar hoja Correo","kcActualizar","o",""],
  ["🔥 Killers › 📉 Bajo mínimo","📄 Archivo de promociones para el site","promosArchivoWalmart","o",""],
  ["💲 Precios","📤 Actualizar EXPORTAR, MINIMO y MAXIMO","exportarPreciosWalmart","o",""],
  ["💲 Precios","🔍 Revisar precios erróneos de ventas Walmart","preciosErroneosRevisar","o",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","1 · 🆕 Nuevo cambio","wmNuevoCambio","s","v"],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","1b · 📋 Pegar SKUs","wmPegarSkus","s","v"],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","2 · ✅ Marcar lo filtrado","wmMarcarFiltrados","s","v"],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","2 · 🔤 Marcar por texto","wmMarcarPorTexto","o",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","2 · ☑️ Marcar todo","wmMarcarTodo","o",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","2 · ⬜ Desmarcar todo","wmDesmarcarTodo","o",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","3 · ✖️ Aplicar factor de precio","wmAplicarFactor","c",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","4 · 📅 Aplicar fechas","wmAplicarFechas","c",""],
  ["💲 Precios › 🏷 Cambio de precios (pasos 1 a 5)","5 · 📄 GENERAR ARCHIVO WALMART","wmGenerarArchivo","s","v"],
  ["💲 Precios › ⬆️ Subir a Walmart (a mano)","1 · 📄 Archivo de precios (descargar)","spMenuArchivoPrecios","s","d"],
  ["💲 Precios › ⬆️ Subir a Walmart (a mano)","2 · 📄 Archivo de killers (descargar)","spMenuArchivoKillers","s","d"],
  ["💲 Precios › ⬆️ Subir a Walmart (a mano)","3 · ▶️ Probar el envío programado (precios, espera y killers)","spMenuProbarProgramado","s","e"],
  ["📈 Ventas","🗃️ Bajar histórico de ventas Walmart (site)","ventasHistoricoBajar","o",""],
  ["📈 Ventas","📈 Bajar ventas 30 dias","ventas30Bajar","o",""],
  ["📈 Ventas › 💰 Venta total y killers (resumen del mes)","💰 Actualizar ventas con killer","ventasKillersActualizar","o",""],
  ["📈 Ventas › 💰 Venta total y killers (resumen del mes)","🔁 Rehacer un mes cerrado","ventasKillersRehacerMes","s","v"],
  ["📈 Ventas › 🟣 Ventas CVA","🟣 Bajar ventas CVA (Odoo)","ventasCvaBajar","o",""],
  ["📈 Ventas › 🟣 Ventas CVA","✉️ Mandar correo CVA pendiente","ventasCvaCorreoAhora","c",""],
  ["📈 Ventas › 🧩 Combos","1 · Armar / actualizar candidatos (misma categoría)","combosCandidatosActualizar","o",""],
  ["📈 Ventas › 🧩 Combos","2 · Pasar los SI a depurados (para el site)","combosDepurar","c",""],
  ["🚫 Pedidos y casos","🔎 Consultar pedidos (site + guías)","cpConsultar","o",""],
  ["🚫 Pedidos y casos","🌐 Abrir rastreo de todos los pedidos","cpAbrirTodos","o",""],
  ["🚫 Pedidos y casos","💸 Bajar cobro distinto","cobroDistintoBajar","o",""],
  ["🚫 Pedidos y casos","📂 Casos Walmart (revisar)","casosWalmartRevisar","o",""],
  ["🚫 Pedidos y casos","📝 Casos: decidir y generar textos","casosDecidirMenu","o",""],
  ["🚫 Pedidos y casos","📬 Pedidos en riesgo (revisar)","pedidosRiesgoRevisar","o",""],
  ["🚫 Pedidos y casos › 📦 Sobreventa","📦 Revisar sobreventa (Walmart)","revisarSobreventa","o",""],
  ["🚫 Pedidos y casos › 📦 Sobreventa","👁 Ver qué cancelaría la sobreventa","cancelacionesSobreventaVer","o",""],
  ["🚫 Pedidos y casos › 📦 Sobreventa","❌ Cancelar en Odoo las marcadas de sobreventa","cancelacionesSobreventaMarcadas","c",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones","📥 Leer cancelaciones del correo","cancelacionesBajar","o",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones","📋 Pendientes de cancelar en el site","cancelacionesPendientesSite","o",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones","📦 Marcar paquetería avisada","cancelacionesMarcarAvisadas","s","y"],
  ["🚫 Pedidos y casos › ❌ Cancelaciones","🧾 Verificar cancelaciones en Odoo","cancelacionesVerificarOdoo","o",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones › ⚙️ Configurar","🔑 Guardar PIN y quién cancela","cancelacionesGuardarPin","s","s"],
  ["🚫 Pedidos y casos › ❌ Cancelaciones › ⚙️ Configurar","⏱️ Activar cancelaciones automáticas","cancelacionesActivarTrigger","c",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones › ⚙️ Configurar","🛑 Quitar cancelaciones de ESTA cuenta","cancelacionesQuitarTrigger","s","k"],
  ["🚫 Pedidos y casos › ❌ Cancelaciones › ⚙️ Configurar","🎨 Formato de cancelaciones","cancelacionesFormato","o",""],
  ["🚫 Pedidos y casos › ❌ Cancelaciones › ⚙️ Configurar","↔️ Ordenar columnas de cancelaciones","cancelacionesOrdenarColumnas","o",""],
  ["🚫 Pedidos y casos › 📄 Plantillas de caso Walmart","1 · Llenar datos (pedido o SKU)","plantillasCasoLlenar","o",""],
  ["🚫 Pedidos y casos › 📄 Plantillas de caso Walmart","2 · Descargar: no se generó la guía","plantillasCasoSinGuia","o",""],
  ["🚫 Pedidos y casos › 📄 Plantillas de caso Walmart","3 · Descargar: publicado y no visible (cualquier problema de publicación)","plantillasCasoNoVisible","o",""],
  ["🏬 Catálogo Walmart","⬇️ Bajar catálogo de Walmart","wmWalmartBajar","o",""],
  ["🏬 Catálogo Walmart","🔁 Actualizar hoja Republicar","republicarActualizar","o",""],
  ["🏬 Catálogo Walmart › ⬇️ Bajar del site (corre solo cada hora)","🏷️ Bajar promociones del site","promosBajar","o",""],
  ["🏬 Catálogo Walmart › ⬇️ Bajar del site (corre solo cada hora)","💰 Bajar comisiones del site","comisionesBajar","o",""],
  ["🏬 Catálogo Walmart › ⬇️ Bajar del site (corre solo cada hora)","📦 Bajar catalogo CVA","cvaCatalogoBajar","o",""],
  ["🏬 Catálogo Walmart › 📋 Walmart EDI","📋 Bajar lista Walmart EDI","ediBajar","o",""],
  ["🏬 Catálogo Walmart › 📋 Walmart EDI","🔀 Cruzar EDI vs Bloqueados","cruzarEdiBloqueados","o",""],
  ["🏬 Catálogo Walmart › 🧾 Listas para Walmart","📦 GTINs para convertir a WFS","wmGtinsParaConvertir","o",""],
  ["🏬 Catálogo Walmart › 🧾 Listas para Walmart","🚫 Productos inactivos","wmProductosInactivos","o",""],
  ["🏬 Catálogo Walmart › 🧾 Listas para Walmart","🧹 Publicaciones viejas a dar de baja","resParaDesactivar","o",""],
  ["🏬 Catálogo Walmart › 🧬 Concentrado y variantes","🧱 Armar Concentrado","armarConcentrado","o",""],
  ["🏬 Catálogo Walmart › 🧬 Concentrado y variantes","🧬 Armar Variantes","armarVariantes","o",""],
  ["🏬 Catálogo Walmart › 🧬 Concentrado y variantes","🔗 Asignar variante a mano","asignarVariante","s","v"],
  ["🏬 Catálogo Walmart › 🧬 Concentrado y variantes","💰 Buscar oportunidades","armarOportunidades","o",""],
  ["🚚 Logística › 🚚 Envíos WFS","📥 Actualizar ventas y calcular","wfsActualizarMenu","o",""],
  ["🚚 Logística › 🚚 Envíos WFS","▶ Calcular envío WFS (sin traer ventas)","wfsCalcularMenu","o",""],
  ["🚚 Logística › 🚚 Envíos WFS","🚚 Nuevo envío (hoja ENVIO)","wfsNuevoEnvio","s","v"],
  ["🚚 Logística › 🚚 Envíos WFS","✏️ Cambiar choferes y camionetas de un envío","wfsCambiarChoferes","s","v"],
  ["🚚 Logística › 🚚 Envíos WFS","📤 Copia para autorización","wfsAutorizaCopia","s","e"],
  ["🚚 Logística › 🚚 Envíos WFS","📥 Traer autorizado","wfsAutorizaTraer","s","e"],
  ["🚚 Logística › 🚚 Envíos WFS","📦 Crear traslado en Odoo (envío autorizado)","wfsTrasladoOdoo","s","e"],
  ["🚚 Logística › 🚚 Envíos WFS","📄 Archivo para importar el envío en Odoo","wfsArchivoImportarOdoo","o",""],
  ["🚚 Logística › 🚚 Envíos WFS","📄 Plantilla de Walmart (WFS)","wfsPlantillaWalmart","s","e"],
  ["🚚 Logística › 🚚 Envíos WFS","📑 PDF del envío (CATEGORIA, NOMBRE, SKU, AUTORIZADO, GTIN)","wfsPdfEnvio","o",""],
  ["🚚 Logística › 🚚 Envíos WFS","🗄 Archivar envíos y limpiar","wfsArchivarEnvios","c",""],
  ["🚚 Logística › 🚚 Envíos WFS › 🧰 Herramientas WFS","🗑 Quitar copias sobrantes","wfsAutorizaHuerfanas","s","v"],
  ["🚚 Logística › 🚚 Envíos WFS › 🧰 Herramientas WFS","🚫 Restricciones WFS","wfsRestricciones","o",""],
  ["🚚 Logística › 🚚 Envíos WFS › 🧰 Herramientas WFS","📊 Ver estado de WFS","wfsVerEstado","o",""],
  ["🚚 Logística › 🚚 Envíos WFS › 🧰 Herramientas WFS","⏰ Encender cálculo automático (cada hora)","wfsEncenderAuto","c",""],
  ["🚚 Logística › 🚚 Envíos WFS › 🧰 Herramientas WFS","🛑 Apagar cálculo automático","wfsApagarAuto","c",""],
  ["🚚 Logística › 🚛 Recolección Walmart","📊 Estado (envío diario y formulario)","recMenuEstado","o",""],
  ["🚚 Logística › 🚛 Recolección Walmart","🧪 Probar sin enviar","recMenuProbar","o",""],
  ["🚚 Logística › 🚛 Recolección Walmart","📨 Enviar ahora","recMenuEnviarAhora","c",""],
  ["🚚 Logística › 🚛 Recolección Walmart","📅 Pedir para otra fecha…","recMenuOtraFecha","s","e"],
  ["🚚 Logística › 🚛 Recolección Walmart","▶️ Instalar envío diario (L-V 7am)","recMenuInstalar","c",""],
  ["🚚 Logística › 🚛 Recolección Walmart","🛑 Quitar envío diario","recMenuQuitar","c",""],
  ["🧾 Cotizaciones","🆕 Nueva cotización","cotNueva","s","v"],
  ["🧾 Cotizaciones","🔎 Buscar productos","cotBuscar","s","v"],
  ["🧾 Cotizaciones","📄 Generar cotización","cotGenerar","o",""],
  ["🧾 Cotizaciones","📚 Abrir historial","cotAbrirHistorial","o",""],
  ["🧾 Cotizaciones","🧩 Reglas de búsqueda","cotReglas","o",""],
  ["🧾 Cotizaciones","🔗 Usar otro libro de historial","cotCambiarHistorial","c",""],
  ["🩺 Salud y diagnóstico","🩺 Salud del Sheet","saludMenu","o",""],
  ["🩺 Salud y diagnóstico","📋 Reporte del día (hoja)","reporteMenu","o",""],
  ["🩺 Salud y diagnóstico","🧪 Probar conexión","uiProbar","o",""],
  ["🩺 Salud y diagnóstico","👁 Ver qué está configurado","uiEstado","o",""],
  ["🩺 Salud y diagnóstico","📊 Consumo de UrlFetch hoy","uiConsumo","o",""],
  ["🩺 Salud y diagnóstico","♻️ Reintentar tras cuota agotada","limpiarFlagCuota","o",""],
  ["🩺 Salud y diagnóstico","🔑 Probar credenciales de killers","killersProbarCredenciales","o",""],
  ["🩺 Salud y diagnóstico","🧭 Revisar columnas de todas las hojas","revisarColumnas","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 Revisar Concentrado","revisarConcentrado","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 Revisar variantes","revisarVariantes","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 Revisar triggers de esta cuenta","revisarTriggers","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 SKUs del inventario que faltan en Odoo","revisarFaltantesEnCatalogo","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 Marcas y colores sin traducir","revisarSinTraducir","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🔍 Revisar encabezados de las hojas","revisarEncabezados","o",""],
  ["🩺 Salud y diagnóstico › 🔍 Revisiones de datos","🧬 Ver estructura de killers","killersVerEstructura","o",""],
  ["⚙️ Configuración y mantenimiento › ⏱ Corridas automáticas","🔍 Ver triggers de este proyecto","verTriggers","o",""],
  ["⚙️ Configuración y mantenimiento › ⏱ Corridas automáticas","▶️ Activar TODAS las corridas","instalarTriggers","c",""],
  ["⚙️ Configuración y mantenimiento › ⏱ Corridas automáticas","🛑 Quitar corridas","uiQuitarTriggers","c",""],
  ["⚙️ Configuración y mantenimiento › 📥 Históricos de una vez","📥 Traer septiembre y meses del archivo (una vez)","traerHistoricoSeptiembre","s","r"],
  ["⚙️ Configuración y mantenimiento › 📥 Históricos de una vez","📥 Traer TODO de Venta Diaria (una vez)","ventaDiariaTraerTodo","s","r"],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🔄 Bajar TODO ahora","uiBajarTodo","o",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🗂️ Ordenar hojas e índice","orgOrdenar","c",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","⬇️ Descargar una hoja como Excel","descargarHoja","o",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","💲 Solo precios (6 hojas)","uiPrecios","o",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","📦 Solo inventario","uiStock","o",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🗂 Bajar catálogo de Odoo","uiSincronizarCatalogo","o",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","♻️ Rehacer hoja Walmart (forzado)","wmWalmartBajarForzado","c",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🧩 Rehacer hoja Inventarios","uiRehacerInventarios","c",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","💥 Forzar rebajada completa","uiForzar","c",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🧹 Quitar respaldos y hojas viejas","limpiarHojasViejas","c",""],
  ["⚙️ Configuración y mantenimiento › 🛠 Mantenimiento","🧹 Limpiar Log","uiLimpiarLog","c",""],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","🔑 Configurar token API","uiSetToken","s","s"],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","🔐 Login automático del site","uiSetLogin","s","s"],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","🔁 Renovar cookie ahora","uiRenovarCookie","o",""],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","🍪 Actualizar cookie a mano","uiSetCookie","s","s"],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","🧩 Clave de la extensión","uiClaveExtension","s","s"],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","✏️ Poner ruta de precios a mano","uiSetRutaPrecios","c",""],
  ["⚙️ Configuración y mantenimiento › 🌐 Site y extensión","✏️ Poner ruta de killers a mano","killersRutaAMano","c",""],
  ["⚙️ Configuración y mantenimiento › 🗄 Odoo","🗄 Conectar Odoo","uiConectarOdoo","s","s"],
  ["⚙️ Configuración y mantenimiento › 🗄 Odoo","🔑 Guardar correo y contraseña de Odoo","uiOdooLogin","s","s"],
  ["⚙️ Configuración y mantenimiento › 🗄 Odoo","🔐 Estado de la sesión de Odoo","odooEstadoSesion","o",""],
  ["⚙️ Configuración y mantenimiento › 🗄 Odoo","🩺 Diagnóstico de permisos de Odoo","odooDiagnostico","o",""],
  ["⚙️ Configuración y mantenimiento › 🗄 Odoo","🧹 Borrar correo y contraseña de Odoo","uiOdooLoginBorrar","s","s"],
  ["⚙️ Configuración y mantenimiento › 📋 Este libro y avisos","🏬 Conectar Walmart Dashboard","wmDashboardConectar","s","s"],
  ["⚙️ Configuración y mantenimiento › 📋 Este libro y avisos","📋 Capturar ID del Sheet","uiSetSheetId","c",""],
  ["⚙️ Configuración y mantenimiento › 📋 Este libro y avisos","🔒 Password del dashboard","uiSetPassword","s","s"],
  ["⚙️ Configuración y mantenimiento › 📋 Este libro y avisos","📧 Poner correo de avisos","uiSetCorreoAvisos","c",""],
  ["⚙️ Configuración y mantenimiento › 📋 Este libro y avisos","🗑 Borrar TODAS las credenciales","uiBorrarTodo","s","s"]
];
const SITE_MOTIVOS_ = {
  s: 'Pide o borra credenciales: se captura en el Sheet, nunca por el bot.',
  e: 'Es un envío real (correo, Odoo o Walmart): se confirma en la ventana del Sheet, con PRUEBA primero y cuenta regresiva.',
  v: 'Necesita tu selección o una ventana con opciones dentro de la hoja.',
  r: 'Lee Venta Diaria Odoo, que ya se retiró: no se corre desde el bot.',
  y: 'Pide confirmación en una ventana del Sheet: se corre desde el menú del Sheet.',
  d: 'Abre una ventana con el enlace de descarga dentro de la hoja.',
  k: 'Borra triggers de la cuenta que lo corre: solo desde el menú del Sheet con la cuenta soporte.'
};
let _sfFilas = null;
function sfLimpia_(s) {
  return sinAcentos(String(s || '').toLowerCase()).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function sfFilas_() {
  if (_sfFilas) return _sfFilas;
  _sfFilas = SITE_MENU_.map(function (f, i) {
    const fam = f[0] ? f[0].split(' › ')[0] : '⚡ Atajo diario';
    return { n: i + 1, sec: f[0], fam: fam, etiqueta: f[1], fn: f[2],
             modo: f[3] === 's' ? 'sheet' : (f[3] === 'c' ? 'confirmar' : 'ok'), motivo: SITE_MOTIVOS_[f[4]] || '',
             clave: sfLimpia_(f[0] + ' ' + f[1] + ' ' + f[2]) };
  });
  return _sfFilas;
}
function sfFamilias_() {
  const out = [];
  sfFilas_().forEach(function (f) { if (out.indexOf(f.fam) < 0) out.push(f.fam); });
  return out;
}
// Fecha y hora en hora de Ciudad de Mexico, para que cada mensaje diga cuando se mando y cuando se contesto.
function sfHora_(ms) {
  const d = ms ? new Date(Number(ms)) : new Date();
  try {
    return new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d).replace(/\./g, '');
  } catch (e) { return d.toISOString(); }
}
function sfSello_(que, ms) { return '🕒 ' + que + ': ' + sfHora_(ms); }
function sfIcono_(modo) { return modo === 'ok' ? '✅' : (modo === 'confirmar' ? '⚠️' : '🖥'); }
function sfRuta_(f) { return 'SITE SHEET › ' + (f.sec ? f.sec + ' › ' : '') + f.etiqueta; }

// ¿Quién puede MANDAR a correr algo en el Sheet? Listar es libre; correr no.
//  · App web: solo con APP_PIN activo (el PIN ya se validó antes de llegar aquí).
//  · Telegram: solo los chats de EJECUTA_CHATS (ids separados por coma; el id sale con /miid).
function sfPuedeEjecutar_(chatId, env) {
  if (String(chatId).indexOf('web:') === 0) return !!String(env.APP_PIN || '').trim();
  const ok = String(env.EJECUTA_CHATS || '').split(/[\s,;]+/).filter(Boolean);
  return ok.indexOf(String(chatId)) >= 0;
}

function sfBuscar_(consulta) {
  const q = sfLimpia_(consulta);
  if (!q) return [];
  const filas = sfFilas_();
  if (/^\d+$/.test(q)) { const n = filas.filter(function (f) { return f.n === Number(q); }); return n; }
  const exacta = filas.filter(function (f) { return f.fn.toLowerCase() === String(consulta).trim().toLowerCase(); });
  if (exacta.length) return exacta;
  const pal = q.split(' ').filter(function (p) { return p.length > 0; });
  let r = filas.filter(function (f) { return pal.every(function (p) { return f.clave.indexOf(p) >= 0; }); });
  if (r.length > 1) {
    const igual = r.filter(function (f) { return sfLimpia_(f.etiqueta) === q; });
    if (igual.length === 1) return igual;
  }
  return r;
}

function sfLineas_(filas) {
  let sec = null, t = '';
  filas.forEach(function (f) {
    const s = f.sec ? f.sec.split(' › ').slice(1).join(' › ') : '';
    if (s !== sec) { sec = s; if (s) t += '\n<b>' + esc(s) + '</b>\n'; }
    t += '<code>' + f.n + '</code> ' + sfIcono_(f.modo) + ' ' + esc(f.etiqueta) + '\n';
  });
  return t;
}

async function sfResumen_(chatId, env) {
  const filas = sfFilas_();
  const ok = filas.filter(function (f) { return f.modo === 'ok'; }).length;
  const con = filas.filter(function (f) { return f.modo === 'confirmar'; }).length;
  const hoja = filas.length - ok - con;
  let t = '⚙️ <b>Funciones del menú SITE SHEET</b>\n<i>' + filas.length + ' opciones, copia exacta del menú del Sheet</i>\n\n' +
    '✅ ' + ok + ' corren directo\n⚠️ ' + con + ' piden confirmar\n🖥 ' + hoja + ' solo se hacen en el Sheet (credenciales, envíos con ventana de PRUEBA, selección en la hoja)\n\n' +
    '<b>Familias</b> <i>(escribe lo que va en el código)</i>\n';
  sfFamilias_().forEach(function (fam) {
    const n = filas.filter(function (f) { return f.fam === fam; }).length;
    const key = fam === '⚡ Atajo diario' ? 'atajo' : sfLimpia_(fam).split(' ').slice(0, 2).join(' ');
    t += '<code>funciones ' + esc(key) + '</code> — ' + esc(fam) + ' (' + n + ')\n';
  });
  t += '\n<b>Cómo correrlas</b>\n' +
    '<code>ejecuta 12</code> o <code>ejecuta salud del sheet</code> — corre una opción\n' +
    '<code>confirmar 85</code> — las ⚠️ piden esta palabra antes\n' +
    '<code>ejecuta 40 con 2026-10</code> — si pide un dato, va después de <i>con</i>\n' +
    '<code>estado corrida</code> — resultado de la última\n' +
    '<code>funciones buscar texto</code> — busca por nombre\n' +
    '<code>funciones verificar</code> — compara esta lista con el Sheet en vivo\n' +
    '<code>probar funciones</code> — prueba inocua de la conexión\n';
  if (!sfPuedeEjecutar_(chatId, env)) {
    t += '\n🔒 <i>Aquí puedes ver la lista, pero correr opciones está apagado para este chat' +
      (String(chatId).indexOf('web:') === 0 ? ' (activa el PIN de la app).' : ' (agrega tu id de <code>/miid</code> en EJECUTA_CHATS).') + '</i>';
  }
  await enviar(chatId, t);
}

// Llamada al Web App de Apps Script (Bot.gs). La clave nunca se escribe en mensajes ni en logs.
async function sfLlamar_(env, cuerpo) {
  const url = String(env.SITE_EXEC_URL || '').trim();
  const clave = String(env.SITE_CLAVE || '').trim();
  if (!url || !clave) return { ok: false, error: 'sin_config' };
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) return { ok: false, error: 'url_no_valida' };
  const ctl = new AbortController();
  const to = setTimeout(function () { ctl.abort(); }, 22000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ clave: clave }, cuerpo)), signal: ctl.signal, redirect: 'follow' });
    const txt = await r.text();
    try { return JSON.parse(txt); } catch (e) { return { ok: false, error: 'respuesta_no_json', http: r.status }; }
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? 'tiempo_agotado' : 'sin_conexion' };
  } finally { clearTimeout(to); }
}

function sfErrorTexto_(r) {
  const e = String((r && r.error) || 'desconocido');
  if (e === 'sin_config') return '🔌 Falta conectar el bot con el Sheet. En la carpeta <code>worker</code> corre <code>npx wrangler secret put SITE_EXEC_URL</code> (URL de la aplicación web de Apps Script, termina en <code>/exec</code>) y <code>npx wrangler secret put SITE_CLAVE</code> (la “Clave de la extensión” del menú ⚙️ Configuración › 🌐 Site y extensión). Las pega tú en esa ventana; no me las mandes por aquí.';
  if (e === 'url_no_valida') return '🔌 SITE_EXEC_URL no parece una URL de Apps Script (debe empezar con https://script.google.com/).';
  if (e === 'no_autorizado') return '🔑 El Sheet no aceptó la clave (SITE_CLAVE). Revisa que sea la “Clave de la extensión” vigente.';
  if (e === 'bloqueado_espera_10_min') return '⏳ El Sheet bloqueó la clave 10 minutos por intentos fallidos. Espera y vuelve a probar.';
  if (e === 'sin_clave_genera_en_el_menu') return '🔑 El Sheet todavía no tiene clave: en el menú ⚙️ Configuración y mantenimiento › 🌐 Site y extensión › 🧩 Clave de la extensión.';
  if (e === 'tiempo_agotado' || e === 'sin_conexion') return '📡 El Sheet no contestó a tiempo. Puede estar ocupado; prueba de nuevo en un minuto.';
  if (e === 'respuesta_no_json' || /^accion desconocida|^accion_bot_desconocida|sesion_invalida/.test(e)) return '🧩 El Sheet no conoce todavía esta función del bot: falta publicar el Site Sheet (su <code>5-SUBIR-TODO.bat</code>, que crea la versión nueva del Web App).';
  if (e === 'no_esta_en_el_menu') return '🧩 El Sheet no tiene esa opción en su lista (¿menú cambiado?). Corre <code>funciones verificar</code>.';
  if (e === 'la_funcion_no_existe') return '🧩 La opción está en la lista pero esa función no existe en el código publicado del Sheet. Publica el Site Sheet y reintenta.';
  if (e === 'sin_activador') return '⏱ El Sheet no pudo programar la corrida (límite de activadores de Google): ' + esc(r.detalle || '');
  return '❌ ' + esc(e) + (r && r.detalle ? ': ' + esc(r.detalle) : '');
}

function sfVista_(j) {
  const icono = { en_cola: '⏳', corriendo: '⏳', ok: '✅', necesita: '⚠️', error: '❌' }[j.estado] || '•';
  let t = icono + ' <b>' + esc(j.etiqueta) + '</b>';
  if (j.estado === 'en_cola') t += '\n<i>En cola: el Sheet la arranca en unos segundos (Google programa el arranque, puede tardar hasta un minuto).</i>';
  else if (j.estado === 'corriendo') t += '\n<i>Corriendo en el Sheet…</i>';
  else t += (j.seg ? ' · ' + j.seg + ' s' : '');
  const salida = String(j.salida || '').split('\n').filter(function (l) { return l.trim(); }).slice(0, 14);
  if (salida.length) t += '\n\n' + salida.map(function (l) { return '▸ ' + esc(l.slice(0, 300)); }).join('\n');
  if (j.retorno && String(j.salida || '').indexOf(String(j.retorno).slice(0, 60)) < 0) t += '\n\n' + esc(String(j.retorno).slice(0, 500));
  (j.necesita || []).slice(0, 3).forEach(function (n) {
    if (/^dato:/.test(n)) t += '\n\n⚠️ Pide un dato: <i>' + esc(n.slice(6)) + '</i>\nMándalo así: <code>ejecuta ' + esc(j.fn) + ' con (aquí tu dato)</code>';
    else if (/^dato sensible:/.test(n)) t += '\n\n🔒 ' + esc(n);
    else if (/^pregunta:/.test(n)) t += '\n\n⚠️ Quiso preguntar y no se contestó solo: <i>' + esc(n.slice(10)) + '</i>\nSi quieres que la conteste el bot, usa <code>confirmar ' + esc(j.fn) + '</code>; si no, hazla en el Sheet.';
    else t += '\n\n🖥 ' + esc(n);
  });
  if (j.error) t += '\n\n❌ ' + esc(j.error);
  if (j.estado === 'ok' || j.estado === 'necesita' || j.estado === 'error') t += '\n\n<i>Todo quedó también en la hoja Log (etapa BOT).</i>';
  t += '\n\n' + (j.creado ? sfSello_('Pedida', j.creado) + '\n' : '') + (j.inicio ? sfSello_('Inició', j.inicio) + '\n' : '') + (j.fin ? sfSello_('Terminó', j.fin) + '\n' : '') + sfSello_('Respuesta del bot');
  return t;
}

async function sfEsperarResultado_(chatId, env, id) {
  let j = null;
  for (let i = 0; i < 7; i++) {
    await new Promise(function (r) { setTimeout(r, 3000); });
    const r = await sfLlamar_(env, { accion: 'bot_estado', job: id });
    if (!r.ok) { await enviar(chatId, sfErrorTexto_(r)); return; }
    j = r.job;
    if (j.estado !== 'en_cola' && j.estado !== 'corriendo') break;
  }
  if (j && (j.estado === 'en_cola' || j.estado === 'corriendo')) {
    await enviar(chatId, sfVista_(j) + '\n\nSigue en curso. Cuando termine: <code>estado corrida ' + esc(id) + '</code>');
    return;
  }
  await enviar(chatId, sfVista_(j));
}

async function sfCorrer_(chatId, f, confirmado, entrada, env) {
  if (!sfPuedeEjecutar_(chatId, env)) {
    await enviar(chatId, '🔒 Correr opciones del Sheet está apagado para este chat. ' +
      (String(chatId).indexOf('web:') === 0 ? 'Activa el PIN de la app (<code>wrangler secret put APP_PIN</code> en <code>worker</code>).' : 'Agrega tu id (<code>/miid</code>) en el secreto EJECUTA_CHATS.'));
    return;
  }
  if (f.modo === 'sheet') {
    await enviar(chatId, '🖥 <b>' + esc(f.etiqueta) + '</b> se hace en el Sheet.\n' + esc(f.motivo) + '\n\n📍 <code>' + esc(sfRuta_(f)) + '</code>');
    return;
  }
  if (f.modo === 'confirmar' && !confirmado) {
    await enviar(chatId, '⚠️ <b>' + esc(f.etiqueta) + '</b> cambia cosas (correos, Odoo, activadores, hojas o configuración).\n📍 <code>' + esc(sfRuta_(f)) + '</code>\n\nSi estás seguro: <code>confirmar ' + f.n + '</code>' + (entrada.length ? ' <code>con ' + esc(entrada.join('; ')) + '</code>' : ''));
    return;
  }
  const r = await sfLlamar_(env, { accion: 'bot_ejecutar', fn: f.fn, confirmado: confirmado === true, entrada: entrada });
  if (!r.ok) {
    if (r.error === 'solo_desde_el_sheet') { await enviar(chatId, '🖥 <b>' + esc(f.etiqueta) + '</b> se hace en el Sheet.\n' + esc(r.motivo || f.motivo) + '\n\n📍 <code>' + esc(r.ruta || sfRuta_(f)) + '</code>'); return; }
    if (r.error === 'falta_confirmar') { await enviar(chatId, '⚠️ Esa pide confirmación: <code>confirmar ' + f.n + '</code>'); return; }
    if (r.error === 'ocupado') { await enviar(chatId, '⏳ Ya hay una corrida en curso (' + esc(r.etiqueta || '') + '). Espera a que termine: <code>estado corrida ' + esc(r.job || '') + '</code>'); return; }
    await enviar(chatId, sfErrorTexto_(r)); return;
  }
  await enviar(chatId, '▶️ <b>' + esc(f.etiqueta) + '</b> enviada al Sheet (corrida <code>' + esc(r.job) + '</code>).\n' + sfSello_('Enviada') + '\nEspero el resultado…');
  await sfEsperarResultado_(chatId, env, r.job);
}

async function sfVerificar_(chatId, env) {
  const r = await sfLlamar_(env, { accion: 'bot_menu' });
  if (!r.ok) { await enviar(chatId, sfErrorTexto_(r)); return; }
  const vivo = r.menu || [], mio = sfFilas_();
  const clave = function (x) { return (x.sec || '') + '|' + x.etiqueta + '|' + x.fn; };
  const a = {}, b = {};
  vivo.forEach(function (x) { a[clave(x)] = 1; });
  mio.forEach(function (x) { b[clave(x)] = 1; });
  const faltanAqui = vivo.filter(function (x) { return !b[clave(x)]; });
  const sobranAqui = mio.filter(function (x) { return !a[clave(x)]; });
  if (!faltanAqui.length && !sobranAqui.length) {
    await enviar(chatId, '✅ La lista del bot coincide con la del Sheet: ' + mio.length + ' opciones, mismas etiquetas y funciones.');
    return;
  }
  let t = '⚠️ La lista del bot y la del Sheet ya no coinciden.\n';
  if (faltanAqui.length) t += '\n<b>Nuevas en el Sheet</b> (' + faltanAqui.length + '):\n' + faltanAqui.slice(0, 8).map(function (x) { return '• ' + esc(x.etiqueta); }).join('\n');
  if (sobranAqui.length) t += '\n\n<b>Ya no están en el Sheet</b> (' + sobranAqui.length + '):\n' + sobranAqui.slice(0, 8).map(function (x) { return '• ' + esc(x.etiqueta); }).join('\n');
  t += '\n\nEl bot no usa IA: es un programa fijo y no se actualiza solo. Pídele a Claude, en el chat donde se arma Electrobot, que ponga la lista al día.';
  await enviar(chatId, t);
}

async function cmdFuncionesSheet_(chatId, texto, env) {
  const original = String(texto || '').trim();
  const t = sfLimpia_(original);
  // Estado de una corrida
  let m = /^(?:estado|resultado)\s+(?:de\s+)?(?:la\s+)?(?:ultima\s+)?(?:corrida|funcion|tarea)\s*([a-z0-9]*)$/.exec(t);
  if (m) {
    if (!sfPuedeEjecutar_(chatId, env)) { await enviar(chatId, '🔒 Correr opciones del Sheet está apagado para este chat.'); return; }
    const r = await sfLlamar_(env, { accion: 'bot_estado', job: m[1] || '' });
    if (!r.ok) { await enviar(chatId, r.error === 'no_existe' ? 'ℹ️ No hay corridas registradas con ese número.' : sfErrorTexto_(r)); return; }
    await enviar(chatId, sfVista_(r.job)); return;
  }
  // Prueba inocua
  if (/^(probar|prueba|diagnostico)\s+(funciones|menu|conexion)/.test(t)) {
    if (!sfPuedeEjecutar_(chatId, env)) { await enviar(chatId, '🔒 Correr opciones del Sheet está apagado para este chat.'); return; }
    const r = await sfLlamar_(env, { accion: 'bot_diagnostico' });
    if (!r.ok) { await enviar(chatId, r.error === 'ocupado' ? '⏳ Hay una corrida en curso. <code>estado corrida</code>' : sfErrorTexto_(r)); return; }
    await enviar(chatId, '▶️ Prueba enviada al Sheet.\n' + sfSello_('Enviada') + '\nEspero…'); await sfEsperarResultado_(chatId, env, r.job); return;
  }
  // Correr / confirmar: "ejecuta 12", "confirmar 85", "ejecuta 40 con 2026-10"
  m = /^(ejecuta|ejecutar|corre|correr|confirmar|confirmo)\b\s*(.*)$/.exec(t);
  if (m) {
    const confirmado = m[1] === 'confirmar' || m[1] === 'confirmo';
    // El dato (después de "con") se toma del texto ORIGINAL, sin quitarle mayúsculas ni signos.
    const mo = /^\S+\s+(.*?)(?:\s+con\s+(.+))?$/i.exec(original);
    const refTxt = mo ? mo[1] : m[2];
    const entrada = mo && mo[2] ? mo[2].split(';').map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 5) : [];
    if (!sfLimpia_(refTxt)) { await enviar(chatId, 'ℹ️ Dime cuál: <code>ejecuta 12</code> o <code>ejecuta salud del sheet</code>. La lista: <code>funciones</code>.'); return; }
    const r = sfBuscar_(refTxt);
    if (!r.length) { await enviar(chatId, '🔎 No encontré esa opción en el menú. Prueba <code>funciones buscar ' + esc(refTxt.slice(0, 40)) + '</code>.'); return; }
    if (r.length > 1) { await enviar(chatId, '🔎 Hay ' + r.length + ' opciones parecidas; dime el número:\n' + sfLineas_(r.slice(0, 10)) + (r.length > 10 ? '\n…y ' + (r.length - 10) + ' más.' : '')); return; }
    await sfCorrer_(chatId, r[0], confirmado, entrada, env); return;
  }
  // Verificar contra el Sheet en vivo
  if (/^funciones?\s+(verificar|sincronizar|comparar)/.test(t)) { await sfVerificar_(chatId, env); return; }
  // Lista
  const arg = t.replace(/^(funciones?|acciones?|menu|menu del|del)\s*/, '').replace(/^(del\s+)?(sheet|site|sheet site|site sheet)\b\s*/, '').replace(/^(buscar|busca)\s+/, '').trim();
  if (!arg || arg === 'todas' || arg === 'lista') { await sfResumen_(chatId, env); return; }
  const filas = sfFilas_();
  let sel = [];
  if (arg === 'atajo' || arg === 'atajo diario' || arg === 'diario') sel = filas.filter(function (f) { return f.fam === '⚡ Atajo diario'; });
  else {
    const fam = sfFamilias_().filter(function (fm) { return sfLimpia_(fm).indexOf(arg) >= 0; });
    if (fam.length === 1) sel = filas.filter(function (f) { return f.fam === fam[0]; });
    else sel = sfBuscar_(arg);
  }
  if (!sel.length) { await enviar(chatId, '🔎 No hay opciones del menú con “' + esc(arg.slice(0, 40)) + '”. <code>funciones</code> muestra las familias.'); return; }
  const titulo = sel.every(function (f) { return f.fam === sel[0].fam; }) ? esc(sel[0].fam) : 'Resultado';
  await enviar(chatId, '📋 <b>' + titulo + '</b> · ' + sel.length + ' opciones\n<i>✅ directo · ⚠️ pide confirmar · 🖥 solo en el Sheet</i>\n' + sfLineas_(sel) +
    '\nPara correr una, escribe <code>ejecuta</code> y el número de la izquierda. Ejemplo: <code>ejecuta ' + sel[0].n + '</code>');
}


// ============================================================
// PREGUNTAS SOBRE LAS DOS HOJAS (Sheet Site + Venta Diaria)
// ============================================================
// El bot puede consultar CUALQUIER pestaña útil de los dos libros:
//   hojas                      → lista de pestañas
//   hoja <pestaña> [filtro]    → filas de esa pestaña (todas las palabras del filtro deben aparecer)
//   buscar <texto>             → busca el texto en las pestañas principales
//   preguntas en español       → "cuántos killers vigentes hay?" (elige pestaña, trae los
//                                datos reales y la IA responde SOLO con ellos)
// No se exponen: Log, Índice, Guía, KAMS (correos), Correo, Envios killers, _Marcas, _Colores.

const LIBROS_BOT = {
  SITE: { nombre: 'Sheet Site',    alias: ['site', 'sheet site'] }
};
function idLibro_(k) { return ID.SITE; }

// [libro, pestaña, palabras clave (nombre + contenido) para elegirla al preguntar]
const HOJAS_BOT = [
  ['SITE', 'Killers bajo minimo', 'killers bajo minimo perdida falta cupon kam departamento'],
  ['SITE', 'Killers', 'killers negociado comision msi por vencer solo wfs vencen'],
  ['SITE', 'Promociones', 'promociones promo comision clasica premium minimo estado grupo puntos descuento'],
  ['SITE', 'Comisiones', 'comisiones comision normal categoria walmart promo aplica'],
  ['SITE', 'CVA Catalogo', 'cva catalogo clave marca grupo stock cedis sucursal transito garantia moneda'],
  ['SITE', 'Walmart', 'walmart publicaciones upc gtin estatus wfs inventario normal'],
  ['SITE', 'Bloqueados', 'bloqueados bloqueado walmart'],
  ['SITE', 'Walmart EDI', 'edi walmart item asignado stock odoo precio motivo sin precio fuente'],
  ['SITE', 'Cruce EDI', 'cruce edi diagnostico accion sugerida decision asignado'],
  ['SITE', 'Concentrado', 'concentrado publicado estatus minimo normal maximo killer cupon vendemos mkp disponible odoo'],
  ['SITE', 'Variantes', 'variantes familia hermanos canal rol alerta precio hoy principal asignacion'],
  ['SITE', 'Oportunidades', 'oportunidades valor parado publicaciones vivas caidas unpublished system problem accion situacion'],
  ['SITE', 'Cambio Walmart', 'cambio walmart precio final tachado factor manual calculado inicio fin carga'],
  ['SITE', 'Precios EM Minimo', 'precios em electronics minimo precio walmart clasica premium envio peso'],
  ['SITE', 'Precios EM Normal', 'precios em electronics normal precio walmart clasica premium envio peso'],
  ['SITE', 'Precios EM Maximo', 'precios em electronics maximo precio walmart clasica premium envio peso'],
  ['SITE', 'Precios CVA Minimo', 'precios cva minimo precio walmart clasica premium tienda nube'],
  ['SITE', 'Precios CVA Normal', 'precios cva normal precio walmart clasica premium'],
  ['SITE', 'Precios CVA Maximo', 'precios cva maximo precio walmart clasica premium'],
  ['SITE', 'Inventario Actual', 'inventario actual libre existencia reservado transito'],
  ['SITE', 'Inventario Negativo', 'inventario negativo serie ubicacion almacen cantidad'],
  ['SITE', 'Inventarios', 'inventarios stock disponible referencia marca modelo color existencias'],
  ['SITE', 'Killers sin minimo', 'killers sin minimo kam falta recibimos cupon dias restantes actual'],
  ['SITE', 'Ventas 30 dias', 'ventas 30 dias piezas vendidas ultimos mes sku producto'],
  ['SITE', 'Cobro distinto', 'cobro distinto comision cobrada debida causa categoria pedidos pesos promo'],
  ['SITE', 'Cobro distinto detalle', 'cobro distinto detalle pedido cobrado debido diferencia comision envio venta'],
  ['SITE', 'Cancelaciones', 'cancelaciones cancelar odoo pedido orden compra estado entrega correo'],
  ['SITE', 'Republicar', 'republicar sku viejo nuevo estado dias motivo origen fecha republicado'],
  ['SITE', 'Sobreventa WFS', 'sobreventa wfs referencia documento origen qty demandada realizada cancelar odoo'],
  ['SITE', 'Sobreventa Pick', 'sobreventa pick referencia documento origen qty demandada realizada cancelar odoo'],
  ['SITE', 'Estado Killers', 'estado killers decision kam vigente por iniciar parrilla solicitud'],
  ['SITE', 'SKU enviados killers', 'sku enviados killers kam envio correo'],
  ['SITE', 'WFS', 'wfs envio preparacion msi clasica enviar piezas stock ventas 30 dias gtin categoria'],
  ['SITE', 'ENVIO 21 03/11/26', 'envio wfs 21 hoja de envio chofer camioneta piezas sku'],
  ['SITE', 'HISTORICO ENVIOS', 'historico envios wfs envio fecha sku piezas'],
  ['SITE', 'HISTORICO CAMIONETAS', 'historico camionetas envio placas'],
  ['SITE', 'CATALOGO CAMIONETAS', 'catalogo camionetas placas color tipo'],
  ['SITE', 'Traslados Odoo', 'traslados odoo almacen transferencia origen destino estado referencia'],
  ['SITE', 'Autorizaciones WFS', 'autorizaciones wfs autorizado sku permiso'],
  ['SITE', 'Restricciones WFS', 'restricciones wfs restringido sku motivo'],
  ['SITE', 'Salud', 'salud libro revision automatica errores estado'],
  ['SITE', 'Parrilla AUDIO', 'parrilla audio killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla AUTOMOTRIZ', 'parrilla automotriz killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla BELLEZA', 'parrilla belleza killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla COMPUTACION', 'parrilla computacion killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla ELECTRODOMESTICOS', 'parrilla electrodomesticos killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla FERRETERIA', 'parrilla ferreteria killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla FOTOGRAFIA', 'parrilla fotografia killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla JUGUETERIA', 'parrilla jugueteria killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla TV', 'parrilla tv killers kam decision solicitud departamento'],
  ['SITE', 'Parrilla VIDEOJUEGOS', 'parrilla videojuegos killers kam decision solicitud departamento'],
  ['SITE', 'Log', 'log registro errores etapa nivel mensaje detalles json corridas automaticas'],
  ['SITE', '📑 Índice', 'indice libro lista de pestañas'],
  ['SITE', '📖 Guía del menú', 'guia menu opciones que hace cuando usarla nivel'],
  ['SITE', 'KAMS', 'kams grupo kam nombre correo confirmado'],
  ['SITE', 'KAMS Departamentos', 'kams departamentos departamento grupo kam categoria'],
  ['SITE', 'Correo', 'correo asunto plantilla cuerpo killers cambio de precio'],
  ['SITE', 'Envios killers', 'envios killers fecha modo grupo kam para killers estado correo enviado'],
  ['SITE', 'CATALOGO CHOFERES', 'catalogo choferes chofer curp contacto'],
  ['SITE', 'HISTORICO CHOFERES', 'historico choferes chofer envio curp contacto'],
  ['SITE', '_Marcas', 'marcas prefijo marca'],
  ['SITE', '_Marcas Excepciones', 'marcas excepciones prefijo nombre trae marca'],
  ['SITE', '_Colores', 'colores codigo color'],
  ['SITE', '_CancelOdoo', 'cancelodoo odoo campos modelo boton relacion cancelacion'],
  ['SITE', '_CatalogoTmp', 'catalogo temporal tmp sku gtin'],
  ['SITE', 'WFS RESPALDO 2026-10-26 1008', 'respaldo wfs 26 octubre'],
  ['SITE', 'WFS RESPALDO 2026-10-27 1135', 'respaldo wfs 27 octubre'],
  ['SITE', 'WFS RESPALDO 2026-10-28 1235', 'respaldo wfs 28 octubre'],
  ['SITE', 'Ventas Walmart', 'ventas walmart historico pedidos desde octubre 2026 sku importe wfs seller'],
  ['SITE', 'Ventas killers mes en curso', 'ventas killers mes en curso venta con killer al momento de la venta msi'],
  ['SITE', 'Ventas killers historico', 'ventas killers historico meses cerrados venta con killer'],
  ['SITE', 'Resumen venta y killers', 'resumen venta killers por mes wfs seller total diario'],
  ['SITE', 'Resumen venta CVA', 'resumen venta cva por mes total'],
  ['SITE', 'Pedidos CVA', 'pedidos cva ventas sku cva odoo correo por venta'],
  ['SITE', 'Alertas de precio', 'alertas de precio historico precios erroneos venta bajo el minimo diferencia'],
  ['SITE', 'Cancelada en camino', 'cancelada en camino salio cancelo odoo paquete regrese rastreo'],
  ['SITE', 'Consulta Pedidos', 'consulta pedidos venta sku guia estatus rastreo'],
  ['SITE', 'Categorias republicar', 'categorias republicar lista categorias'],
  ['SITE', 'Republicar respaldo', 'republicar respaldo copia'],
  ['SITE', 'Recoleccion Historial', 'recoleccion historial solicitudes fecha resultado'],
  ['SITE', 'Recoleccion Formulario', 'recoleccion formulario walmart cambio'],
  ['SITE', 'Casos Walmart', 'casos walmart folio caso abierto motivo estado seguimiento resolucion correo'],
  ['SITE', 'Comparar Walmart', 'comparar walmart decision minimo aplicable carga diferencia estado stock problema accion caso'],
  ['SITE', 'Killers bajo minimo', 'killers bajo minimo perdida falta cupon kam departamento accion'],
  ['SITE', 'Killers sin minimo', 'killers sin minimo dashboard site'],
  ['SITE', 'Killers activos', 'killers activos vigentes por iniciar kam carga cupon negociado'],
  ['SITE', 'Killers historico', 'killers historico fotos carga septiembre octubre noviembre'],
  ['SITE', 'Categoria revisar', 'categoria revisar kam departamento perdida'],
  ['SITE', 'Precios variaciones', 'precios variaciones a mano'],
  ['SITE', 'Cambio Walmart', 'cambio walmart hoja de trabajo cambio de precios'],
  ['SITE', 'EXPORTAR', 'exportar precio final carga walmart'],
  ['SITE', 'MINIMO', 'minimo precio minimo sku walmart'],
  ['SITE', 'MAXIMO', 'maximo precio maximo sku walmart'],
  ['SITE', 'Catalogo', 'catalogo sku referencia nombre categoria'],
];
// Catálogo vivo: si hay cuenta de servicio (GOOGLE_SA_JSON) el bot lee la lista
// real de pestañas de los dos libros (cada 5 min), así una pestaña nueva se
// puede consultar sin tocar el código. Sin cuenta de servicio usa la lista fija.
let CAT_ = HOJAS_BOT;
let _catTs = 0;
const TAB_OCULTA_ = /^$/;   // control total: no se oculta ninguna pestaña
async function refrescarCatalogo_() {
  if (Date.now() - _catTs < 300000) return;
  _catTs = Date.now();
  try {
    const tok = await googleToken();
    if (!tok) return;
    const nuevo = [];
    for (const k of ['SITE']) {
      const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + idLibro_(k) + '?fields=sheets.properties.title',
        { headers: { Authorization: 'Bearer ' + tok } });
      if (!r.ok) { console.error('catalogo ' + k + ': HTTP ' + r.status); return; }
      const j = await r.json();
      (j.sheets || []).forEach(function (sh) {
        const t = sh.properties && sh.properties.title; if (!t) return;
        const n = normEnc(t);
        if (TAB_OCULTA_.test(n)) return;
        const est = HOJAS_BOT.find(function (h) { return h[0] === k && normEnc(h[1]) === n; });
        nuevo.push([k, t, est ? est[2] : t]);
      });
    }
    if (nuevo.length) CAT_ = nuevo;
  } catch (e) { console.error('catalogo: ' + e.message); }
}

// Pestañas que 'buscar' recorre (acotado para no pasar el límite de subrequests).
const BUSCAR_EN = [['SITE','Concentrado'],['SITE','Variantes'],['SITE','Inventarios'],['SITE','Walmart EDI'],['SITE','Killers'],
                   ['SITE','Cancelaciones'],['SITE','Republicar'],['SITE','Cruce EDI'],['SITE','Estado Killers'],['SITE','WFS'],
                   ['SITE','Oportunidades'],['SITE','Ventas 30 dias'],['SITE','Bloqueados'],
                   ['SITE','Killers activos'],['SITE','Killers historico'],['SITE','Comparar Walmart'],['SITE','Casos Walmart'],
                   ['SITE','Killers bajo minimo'],['SITE','Alertas de precio'],['SITE','Ventas Walmart'],['SITE','Pedidos CVA']];

const STOP_ = new Set(['cuantos','cuantas','cuanto','cual','cuales','que','quien','quienes','como','donde','cuando','hay','tiene','tienen',
  'los','las','del','por','para','con','una','uno','unos','unas','dame','muestrame','lista','listame','dime','todos','todas','esta','este',
  'estan','son','sus','mas','menos','sin','entre','desde','hasta','sobre','hoy','tengo','tenemos','favor','pon','ver','dar','nos','les','ese',
  'esa','esos','esas','alguno','algunos','hacer','hizo','sido','fue','ser','muy','pero','tambien','solo','todo','nada','cada','otro','otra']);

function palabrasClave_(texto) {
  return normEnc(texto).split(' ').filter(function (w) { return w.length >= 3 && !STOP_.has(w); });
}
function raiz_(w) { return w.length > 5 ? w.replace(/(es|s)$/, '') : w; }

function tabsPorNombre_(norm) {
  return CAT_.filter(function (h) { return norm.indexOf(normEnc(h[1])) !== -1; });
}
// Puntúa cada pestaña contra las palabras de la pregunta.
function mejoresTabs_(pregunta, max) {
  const pal = palabrasClave_(pregunta);
  if (!pal.length) return [];
  const norm = normEnc(pregunta);
  const puntos = CAT_.map(function (h) {
    const claves = normEnc(h[1] + ' ' + h[2]).split(' ');
    let p = 0;
    pal.forEach(function (w) {
      const r = raiz_(w);
      if (claves.some(function (c) { return c === w || (r.length >= 4 && c.indexOf(r) === 0); })) p += 1;
    });
    if (norm.indexOf(normEnc(h[1])) !== -1) p += (h[1].indexOf(' ') !== -1 ? 4 : 1);          // dijo el nombre de la pestaña
    if (/\bsite\b/.test(norm) && h[0] === 'SITE') p += 1;
    return { h: h, p: p };
  }).filter(function (x) { return x.p > 0; });
  puntos.sort(function (a, b) { return b.p - a.p; });
  if (!puntos.length) return [];
  const mejor = puntos[0].p;
  return puntos.filter(function (x) { return x.p >= Math.max(2, mejor - 1); }).slice(0, max || 2).map(function (x) { return x.h; });
}

function filaEnc_(datos) {
  for (let i = 0; i < Math.min(5, datos.length); i++) {
    if (datos[i].filter(function (c) { return String(c || '').trim(); }).length >= 3) return i;
  }
  return 0;
}
function filaTexto_(h, r, max) {
  const partes = [];
  for (let i = 0; i < h.length && partes.length < (max || 12); i++) {
    const v = String(r[i] == null ? '' : r[i]).trim();
    if (!v || !String(h[i] || '').trim()) continue;
    partes.push(String(h[i]).trim() + ': ' + (v.length > 45 ? v.slice(0, 45) + '…' : v));
  }
  return partes.join(' · ');
}
// Para columnas con pocos valores distintos (ESTADO, KAM…): "ESTADO: VIGENTE 120, POR INICIAR 19"
function conteosColumnas_(h, filas) {
  if (filas.length < 4) return '';
  const out = [];
  for (let c = 0; c < h.length && out.length < 4; c++) {
    const nombre = String(h[c] || '').trim(); if (!nombre) continue;
    const cuenta = {}; let n = 0, distintos = 0;
    for (let i = 0; i < filas.length; i++) {
      const v = String(filas[i][c] == null ? '' : filas[i][c]).trim(); if (!v) continue;
      n++; if (!(v in cuenta)) { cuenta[v] = 0; distintos++; if (distintos > 8) break; }
      cuenta[v]++;
    }
    if (distintos < 1 || distintos > 8 || n < filas.length * 0.5) continue;
    if (distintos === 1 && n === filas.length && !/estado|situacion|tipo|decision|kam|estatus/i.test(nombre)) continue;
    out.push(nombre + ': ' + Object.keys(cuenta).map(function (k) { return k + ' ' + cuenta[k]; }).join(', '));
  }
  return out.join(' | ');
}
function coincideFila_(r, pal) {
  const t = normEnc(r.join(' '));
  return pal.every(function (w) { return t.indexOf(raiz_(w)) !== -1; });
}
async function cargarTab_(libro, pestana) {
  const datos = await csv(idLibro_(libro), pestana);
  if (!datos) return null;
  const i = filaEnc_(datos);
  return { enc: datos[i], filas: datos.slice(i + 1).filter(function (r) { return r.some(function (c) { return String(c || '').trim(); }); }) };
}

async function cmdHojas(chatId) {
  await refrescarCatalogo_();
  let tg = '📚 <b>Pestañas que puedo consultar</b>\n<i>hoja &lt;nombre&gt; [filtro]</i> · <i>buscar &lt;texto&gt;</i> · o pregúntame en español\n━━━━━━━━━━━━━━━━━\n';
  ['SITE'].forEach(function (k) {
    tg += '\n<b>' + LIBROS_BOT[k].nombre + '</b>\n';
    tg += CAT_.filter(function (h) { return h[0] === k; }).map(function (h) { return '<code>' + esc(h[1]) + '</code>'; }).join(' · ') + '\n';
  });
  tg += '\n<i>Ej:</i> <code>hoja killers activos vigente</code> · <code>hoja site oportunidades</code> · <code>buscar 3027</code>';
  await enviar(chatId, tg);
}

async function cmdHoja(chatId, consulta) {
  await refrescarCatalogo_();
  let norm = normEnc(consulta);
  let libro = null;
  if (/\b(site|sheet site)\b/.test(norm)) { libro = 'SITE'; norm = norm.replace(/\b(sheet site|site)\b/, ' '); }
  norm = norm.replace(/\s+/g, ' ').trim();
  const pg = parsePag_(norm); norm = pg.resto;
  if (!norm) { await cmdHojas(chatId); return; }

  let cand = tabsPorNombre_(norm);
  if (libro) cand = cand.filter(function (h) { return h[0] === libro; });
  if (!cand.length) {
    cand = mejoresTabs_(norm, 1);                                   // por palabras clave
    if (libro) cand = cand.filter(function (h) { return h[0] === libro; });
  }
  if (!cand.length) { await enviar(chatId, '😔 No encontré esa pestaña. Escribe <code>hojas</code> para ver la lista.'); return; }
  const largo = Math.max.apply(null, cand.map(function (h) { return h[1].length; }));
  cand = cand.filter(function (h) { return h[1].length === largo; });
  if (cand.length > 1) {
    await enviar(chatId, '🤔 Hay más de una con ese nombre: ' +
      cand.map(function (h) { return '<code>hoja ' + (h[0] === 'SITE' ? 'site' : 'vd') + ' ' + esc(h[1].toLowerCase()) + '</code>'; }).join(' · '));
    return;
  }
  const h = cand[0];
  const filtro = palabrasClave_(norm.replace(normEnc(h[1]), ' '));
  await enviar(chatId, '📄 <b>' + esc(h[1]) + '</b> · ' + LIBROS_BOT[h[0]].nombre + (filtro.length ? ' · filtro: ' + esc(filtro.join(' ')) : '') + '...');
  const t = await cargarTab_(h[0], h[1]);
  if (!t) { await enviar(chatId, '❌ Sin acceso a esa pestaña.'); return; }
  const res = filtro.length ? t.filas.filter(function (r) { return coincideFila_(r, filtro); }) : t.filas;
  if (!res.length) { await enviar(chatId, '😔 Sin filas con "' + esc(filtro.join(' ')) + '" en ' + esc(h[1]) + ' (' + t.filas.length + ' filas en total).'); return; }
  const lim = pg.todo ? (esWeb(chatId) ? 400 : 60) : (esWeb(chatId) ? 50 : 12);
  const ini = (pg.pag - 1) * lim;
  let tg = '📄 <b>' + esc(h[1]) + '</b> · ' + res.length + ' fila(s)' + (filtro.length ? ' de ' + t.filas.length : '') + '\n';
  const cnt = conteosColumnas_(t.enc, res);
  if (cnt) tg += '📊 <i>' + esc(cnt) + '</i>\n';
  tg += '━━━━━━━━━━━━━━━━━\n\n';
  res.slice(ini, ini + lim).forEach(function (r, i) { tg += (ini + i + 1) + '. ' + esc(filaTexto_(t.enc, r, 12)) + '\n\n'; });
  if (ini >= res.length) tg += 'No hay página ' + pg.pag + ' (son ' + Math.ceil(res.length / lim) + ').';
  else if (ini + lim < res.length) tg += '...mostrando ' + (ini + 1) + '–' + (ini + lim) + ' de ' + res.length + '. Agrega <code>pag ' + (pg.pag + 1) + '</code> para seguir o <code>todo</code> para verlas todas.';
  await enviar(chatId, tg);
}

async function cmdBuscar(chatId, texto) {
  const pal = palabrasClave_(texto);
  const crudo = String(texto || '').trim();
  const buscado = pal.length ? pal : (crudo.length >= 2 ? [normEnc(crudo)] : []);
  if (!buscado.length) { await enviar(chatId, '🔎 Escribe qué buscar: <code>buscar 3027</code> · <code>buscar samsung</code>'); return; }
  await enviar(chatId, '🔎 Buscando <b>' + esc(buscado.join(' ')) + '</b> en las pestañas principales...');
  const lecturas = await Promise.all(BUSCAR_EN.map(function (b) { return cargarTab_(b[0], b[1]).catch(function () { return null; }); }));
  let tg = '', total = 0;
  lecturas.forEach(function (t, i) {
    if (!t) return;
    const res = t.filas.filter(function (r) { return coincideFila_(r, buscado); });
    if (!res.length) return;
    total += res.length;
    tg += '\n📄 <b>' + esc(BUSCAR_EN[i][1]) + '</b> (' + LIBROS_BOT[BUSCAR_EN[i][0]].nombre + ') · ' + res.length + '\n';
    res.slice(0, esWeb(chatId) ? 5 : 3).forEach(function (r) { tg += '• ' + esc(filaTexto_(t.enc, r, 8)) + '\n'; });
  });
  if (!total) { await enviar(chatId, '😔 No encontré "' + esc(buscado.join(' ')) + '". Prueba <code>hoja &lt;pestaña&gt; ' + esc(buscado[0]) + '</code> para otras pestañas.'); return; }
  await enviar(chatId, '🔎 <b>' + esc(buscado.join(' ')) + '</b> · ' + total + ' coincidencia(s)\n━━━━━━━━━━━━━━━━━' + tg);
}

function esPregunta_(texto) {
  const t = normEnc(texto);
  if (t.length < 12) return false;
  return /[?¿]/.test(texto) ||
    /^(cuantos|cuantas|cuanto|cual|cuales|que|quien|quienes|como|donde|cuando|por que|dime|dame|muestrame|listame|lista|hay|tengo|tenemos|en que|a que)\b/.test(t);
}

// ============================================================
// RAZONAMIENTO SOBRE LAS DOS HOJAS (v8.6) · control total
// ============================================================
// preguntarHojas: 1) un "enrutador" de IA elige las pestañas y el filtro
// (si falla, se eligen por palabras clave), 2) el CÓDIGO calcula conteos,
// sumas, promedios, mínimos y máximos exactos, 3) una IA grande razona y
// responde SOLO con esos datos. Si la IA grande falla, usa la chica.
// Nada se guarda: cada pregunta lee las hojas en vivo.

const CF_AI_MODEL_GRANDE = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

async function aiCorrer_(env, mensajes, maxTokens) {
  try {
    const r = await env.AI.run(CF_AI_MODEL_GRANDE, { messages: mensajes, max_tokens: maxTokens });
    const t = String((r && r.response) || '').trim();
    if (t) return t;
  } catch (e) { console.error('IA grande: ' + e.message); }
  const r2 = await env.AI.run(CF_AI_MODEL, { messages: mensajes, max_tokens: maxTokens });
  return String((r2 && r2.response) || '').trim();
}

function parsePag_(norm) {
  let pag = 1, todo = false, r = String(norm || '');
  const m = r.match(/\bpag(?:ina)?\s*(\d+)\b/);
  if (m) { pag = Math.max(1, parseInt(m[1], 10)); r = r.replace(m[0], ' '); }
  if (/\b(todo|todos|todas|completo|completa)\b/.test(r)) { todo = true; r = r.replace(/\b(todo|todos|todas|completo|completa)\b/g, ' '); }
  return { pag: pag, todo: todo, resto: r.replace(/\s+/g, ' ').trim() };
}
function colLetra_(i) {
  let s = ''; i = i + 1;
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
  return s;
}
function redond_(x) { return Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 100) / 100; }

// Estadísticas numéricas exactas de las columnas que parecen montos o cantidades.
function estadisticasNum_(h, filas) {
  const out = [];
  for (let c = 0; c < h.length && out.length < 6; c++) {
    const nombre = String(h[c] || '').trim();
    if (!nombre || /\b(sku|id|upc|gtin|pedido|orden|folio|numero|referencia|documento|telefono|clave|item|curp)\b/.test(normEnc(nombre))) continue;
    let n = 0, nv = 0, suma = 0, mn = Infinity, mx = -Infinity;
    for (let i = 0; i < filas.length; i++) {
      const v = String(filas[i][c] == null ? '' : filas[i][c]).trim();
      if (!v) continue;
      nv++;
      if (!/^[-$]?\s*[\d,]+(\.\d+)?\s*%?$/.test(v)) continue;
      const x = parseFloat(v.replace(/[$,%\s]/g, ''));
      if (isNaN(x)) continue;
      n++; suma += x; if (x < mn) mn = x; if (x > mx) mx = x;
    }
    if (n < 2 || n < nv * 0.7) continue;
    out.push(nombre + ': suma ' + redond_(suma) + ' · prom ' + redond_(suma / n) + ' · min ' + mn + ' · max ' + mx + ' (n=' + n + ')');
  }
  return out.join('\n');
}

// Enrutador: la IA elige 1-3 pestañas y palabras de filtro.
async function planificarTabs_(pregunta, env) {
  if (!env || !env.AI) return null;
  const lista = CAT_.map(function (h, i) {
    return (i + 1) + '. ' + LIBROS_BOT[h[0]].nombre + ' > ' + h[1] + ' - ' + String(h[2]).split(' ').slice(0, 9).join(' ');
  }).join('\n');
  try {
    const t = await aiCorrer_(env, [
      { role: 'system', content:
        'Eres el enrutador de un bot de datos de Electronics Mexico. Dada una pregunta y una lista numerada de pestañas, ' +
        'responde SOLO un JSON: {"tabs":[1 a 3 numeros de pestaña necesarias],"filtro":["palabras que deben aparecer en las filas"]}. ' +
        'Usa filtro vacio [] si la pregunta es sobre toda la pestaña (conteos, totales). Sin texto extra.' },
      { role: 'user', content: 'Pregunta: ' + pregunta + '\n\nPestañas:\n' + lista }
    ], 150);
    const m = t.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    const tabs = (j.tabs || []).map(function (n) { return CAT_[parseInt(n, 10) - 1]; }).filter(Boolean).slice(0, 3);
    if (!tabs.length) return null;
    return { tabs: tabs, filtro: (j.filtro || []).map(function (x) { return normEnc(String(x)); }).filter(function (x) { return x.length >= 2; }).slice(0, 5) };
  } catch (e) { console.error('plan: ' + e.message); return null; }
}

// Devuelve true si respondió.
async function preguntarHojas(chatId, pregunta, env, usarPlan) {
  await refrescarCatalogo_();
  const pal = palabrasClave_(pregunta);
  let tabs = [], filtroLLM = null;
  if (usarPlan !== false) {
    const plan = await planificarTabs_(pregunta, env);
    if (plan) { tabs = plan.tabs; filtroLLM = plan.filtro; }
  }
  if (!tabs.length) tabs = mejoresTabs_(pregunta, 3);
  if (!tabs.length) return false;

  const lecturas = await Promise.all(tabs.map(function (h) { return cargarTab_(h[0], h[1]).catch(function () { return null; }); }));
  const ok = lecturas.map(function (t, i) { return t ? { h: tabs[i], t: t } : null; }).filter(Boolean);
  if (!ok.length) {
    await enviar(chatId, '❌ Sin acceso a ' + esc(tabs.map(function (h) { return h[1]; }).join(' / ')) +
      (tabs.some(function (h) { return h[0] === 'SITE'; }) ? '\n<i>Sheet Site tiene que estar compartido (cualquier persona con el enlace · lector) o con la cuenta de servicio.</i>' : ''));
    return true;
  }

  let contexto = '', fuentes = [];
  ok.forEach(function (x) {
    const claves = normEnc(x.h[1] + ' ' + x.h[2]).split(' ');
    const filtro = filtroLLM !== null ? filtroLLM
      : pal.filter(function (w) { const r = raiz_(w); return !claves.some(function (c) { return c === w || (r.length >= 4 && c.indexOf(r) === 0); }); });
    let sel = filtro.length ? x.t.filas.filter(function (r) { return coincideFila_(r, filtro); }) : x.t.filas;
    let nota = filtro.length ? 'filas que contienen "' + filtro.join(' ') + '"' : 'todas las filas';
    if (filtro.length && !sel.length) { sel = x.t.filas; nota = 'SIN coincidencias con "' + filtro.join(' ') + '"; se usan todas las filas'; }
    const cnt = conteosColumnas_(x.t.enc, sel);
    const est = estadisticasNum_(x.t.enc, sel);
    contexto += '### ' + LIBROS_BOT[x.h[0]].nombre + ' › ' + x.h[1] + '\n' +
      'Columnas: ' + x.t.enc.map(function (c) { return String(c || '').trim(); }).filter(Boolean).join(' | ') + '\n' +
      'Filas en la pestaña: ' + x.t.filas.length + ' · Filas seleccionadas: ' + sel.length + ' (' + nota + ')\n' +
      (cnt ? 'Conteos EXACTOS de las seleccionadas -> ' + cnt + '\n' : '') +
      (est ? 'Estadísticas EXACTAS de las seleccionadas:\n' + est + '\n' : '') +
      'Filas (' + Math.min(40, sel.length) + ' de ' + sel.length + '):\n' +
      sel.slice(0, 40).map(function (r, i) { return (i + 1) + ') ' + filaTexto_(x.t.enc, r, 14); }).join('\n') + '\n\n';
    fuentes.push(x.h[1] + ' (' + x.t.filas.length + ' filas)');
  });
  if (contexto.length > 14000) contexto = contexto.slice(0, 14000) + '\n[…recortado]';

  const pie = '\n\n<i>Fuente: ' + esc(fuentes.join(' + ')) + ' · en vivo</i>';
  if (!env || !env.AI) {
    await enviar(chatId, '📄 Pestañas que corresponden (sin IA disponible): ' + esc(fuentes.join(', ')) + '. Usa <code>hoja ' + esc(tabs[0][1].toLowerCase()) + '</code> para ver filas.');
    return true;
  }
  try {
    await enviar(chatId, '🔎 Revisando ' + esc(fuentes.join(' + ')) + '...');
    const txt = await aiCorrer_(env, [
      { role: 'system', content:
        'Eres el analista de datos de Electronics México (Sheet Site). Responde en español de México, directo y claro. ' +
        'Razona con los datos que te doy: usa los conteos y estadísticas EXACTOS cuando existan, compara, ordena y cruza pestañas si hace falta. ' +
        'No inventes cifras, SKUs ni fechas. Si solo ves una muestra de filas, dilo. Si los datos no alcanzan, dilo y sugiere "hoja <pestaña> <filtro>". ' +
        'Si piden un listado, dalo en lista corta; si piden un número, empieza con el número.' },
      { role: 'user', content: 'Pregunta: ' + pregunta + '\n\nDatos:\n' + contexto }
    ], 900);
    if (!txt) return false;
    await enviar(chatId, '🤖 ' + esc(txt) + pie);
    return true;
  } catch (e) {
    console.error('preguntarHojas: ' + e.message);
    await enviar(chatId, '😔 No pude armar la respuesta. Usa <code>hoja ' + esc(tabs[0][1].toLowerCase()) + ' &lt;filtro&gt;</code>.');
    return true;
  }
}

// Encuentra UNA pestaña por nombre (o por palabras clave). { h } | { amb } | { error }
function resolverTab_(norm) {
  let libro = null, n = String(norm || '');
  if (/\b(site|sheet site)\b/.test(n)) { libro = 'SITE'; n = n.replace(/\b(sheet site|site)\b/, ' '); }
  n = n.replace(/\s+/g, ' ').trim();
  if (!n) return { error: 'Falta el nombre de la pestaña.' };
  let cand = CAT_.filter(function (h) { return n.indexOf(normEnc(h[1])) !== -1; });
  if (libro) cand = cand.filter(function (h) { return h[0] === libro; });
  if (!cand.length) {
    cand = mejoresTabs_(n, 1);
    if (libro) cand = cand.filter(function (h) { return h[0] === libro; });
  }
  if (!cand.length) return { error: 'No encontré esa pestaña. Escribe hojas para ver la lista.' };
  const largo = Math.max.apply(null, cand.map(function (h) { return h[1].length; }));
  cand = cand.filter(function (h) { return h[1].length === largo; });
  if (cand.length > 1) return { amb: cand };
  return { h: cand[0] };
}

// columnas <pestaña>: encabezados con su letra, cuántas filas traen datos y un ejemplo.
async function cmdColumnas_(chatId, consulta) {
  await refrescarCatalogo_();
  const r = resolverTab_(normEnc(consulta));
  if (r.error) { await enviar(chatId, '😔 ' + esc(r.error)); return; }
  if (r.amb) {
    await enviar(chatId, '🤔 Hay más de una: ' + r.amb.map(function (h) { return '<code>columnas ' + (h[0] === 'SITE' ? 'site' : 'vd') + ' ' + esc(h[1].toLowerCase()) + '</code>'; }).join(' · '));
    return;
  }
  const h = r.h;
  const t = await cargarTab_(h[0], h[1]);
  if (!t) { await enviar(chatId, '❌ Sin acceso a <b>' + esc(h[1]) + '</b> (' + LIBROS_BOT[h[0]].nombre + ').'); return; }
  let tg = '📋 <b>' + esc(h[1]) + '</b> · ' + LIBROS_BOT[h[0]].nombre + ' · ' + t.filas.length + ' filas · ' + t.enc.length + ' columnas\n━━━━━━━━━━━━━━━━━\n';
  t.enc.forEach(function (c, i) {
    const nombre = String(c || '').trim();
    if (!nombre) return;
    let llenas = 0, ejemplo = '';
    for (let k = 0; k < t.filas.length; k++) {
      const v = String(t.filas[k][i] == null ? '' : t.filas[k][i]).trim();
      if (v) { llenas++; if (!ejemplo) ejemplo = v.length > 36 ? v.slice(0, 36) + '…' : v; }
    }
    tg += colLetra_(i) + ') <b>' + esc(nombre) + '</b> · ' + llenas + '/' + t.filas.length + (ejemplo ? ' · ej: ' + esc(ejemplo) : '') + '\n';
  });
  await enviar(chatId, tg);
}

// ============================================================
// COMANDOS DIRECTOS POR PESTAÑA (todo lo nuevo de los dos libros)
// ============================================================
// Cada comando lee su pestaña EN VIVO por encabezado, cuenta por estado,
// filtra con las palabras que escribas y muestra las filas más importantes.
//   cancelaciones [filtro]      · republicar · ventas 30 dias · traslados
//   cobro distinto [detalle]    · casos walmart · comparar walmart
//   killers bajo minimo / sin minimo / fuera · estado killers · historico killers
//   wfs · envio [n] · historico envios · autorizaciones · restricciones
//   parrilla <departamento> · oportunidades · edi · variantes · cambio walmart
//   promociones · comisiones · catalogo cva · catalogo · bloqueados · publicaciones
//   precio libre · precios variaciones · sku asignados · categoria revisar · salud
//   inventario actual · inventario negativo
// col. de cada 'cols' = alias del encabezado; si no existe se omite (no rompe).

const SUBCMD_ = [
  { re: /^ventas?\s+killers?\s+hist[a-z]*\b/, libro: 'SITE', tab: 'Ventas killers historico', icono: '🗄️', titulo: 'Ventas con killer · meses cerrados', resumen: [], cols: null },
  { re: /^ventas?\s+killers?\b/, libro: 'SITE', tab: 'Ventas killers mes en curso', icono: '🎯', titulo: 'Ventas con killer · mes en curso', resumen: [], cols: null },
  { re: /^hist[a-z]*\s+ventas?(?:\s+walmart)?\b/, libro: 'SITE', tab: 'Ventas Walmart', icono: '🛒', titulo: 'Ventas Walmart (desde oct-2026)', resumen: [], cols: null },
  { re: /^resumen\s+(?:de\s+)?cva\b|^resumen\s+venta\s+cva\b/, libro: 'SITE', tab: 'Resumen venta CVA', icono: '📊', titulo: 'Resumen venta CVA', resumen: [], cols: null },
  { re: /^resumen\s+(?:de\s+)?ventas?\b/, libro: 'SITE', tab: 'Resumen venta y killers', icono: '📊', titulo: 'Resumen venta y killers por mes', resumen: [], cols: null },
  { re: /^pedidos?\s+cva\b/, libro: 'SITE', tab: 'Pedidos CVA', icono: '🚚', titulo: 'Pedidos CVA', resumen: [], cols: null },
  { re: /^alertas?\s+(?:de\s+)?precios?\s+hist[a-z]*\b|^hist[a-z]*\s+alertas?\b/, libro: 'SITE', tab: 'Alertas de precio', icono: '🚨', titulo: 'Alertas de precio (historial)', resumen: [], cols: null },
  { re: /^(?:cancelada?s?\s+)?en\s+camino\b|^cancelada\s+en\s+camino\b/, libro: 'SITE', tab: 'Cancelada en camino', icono: '📦', titulo: 'Cancelada en camino', resumen: [], cols: null },
  { re: /^consulta\s+pedidos?\b/, libro: 'SITE', tab: 'Consulta Pedidos', icono: '🔎', titulo: 'Consulta Pedidos', resumen: [], cols: null },
  { re: /^recolecc[a-z]*\s+form[a-z]*\b/, libro: 'SITE', tab: 'Recoleccion Formulario', icono: '📝', titulo: 'Recolección · formulario', resumen: [], cols: null },
  { re: /^recolecc[a-z]*\b/, libro: 'SITE', tab: 'Recoleccion Historial', icono: '🚛', titulo: 'Recolección · historial', resumen: [], cols: null },
  { re: /^categorias?\s+republicar\b/, libro: 'SITE', tab: 'Categorias republicar', icono: '🗂️', titulo: 'Categorías para republicar', resumen: [], cols: null },
  { re: /^republicar\s+respaldo\b/, libro: 'SITE', tab: 'Republicar respaldo', icono: '🗃️', titulo: 'Republicar · respaldo', resumen: [], cols: null },
  { re: /^killers?\s+activos?\b/, libro: 'SITE', tab: 'Killers activos', icono: '🔥', titulo: 'Killers activos', resumen: ['ESTADO', 'ORIGEN', 'KAM'], cols: null },
  { re: /^log\b/, libro: 'SITE', tab: 'Log', icono: '🧾', titulo: 'Log de Sheet Site',
    resumen: ['NIVEL', 'ETAPA'], cols: ['Hora', 'Nivel', 'Etapa', 'Mensaje'], orden: 'Hora' },
  { re: /^kams?\s+departamentos?\b/, libro: 'SITE', tab: 'KAMS Departamentos', icono: '🧭', titulo: 'KAMS · departamentos', resumen: ['GRUPO KAM'], cols: null },
  { re: /^kams?\b/, libro: 'SITE', tab: 'KAMS', icono: '👥', titulo: 'KAMs', resumen: ['CONFIRMADO'], cols: null },
  { re: /^correos?\b/, libro: 'SITE', tab: 'Correo', icono: '✉️', titulo: 'Plantilla de correo', resumen: [], cols: null },
  { re: /^envios?\s+killers?\b/, libro: 'SITE', tab: 'Envios killers', icono: '📤', titulo: 'Envíos de killers a KAMs',
    resumen: ['ESTADO', 'MODO', 'GRUPO KAM'], cols: ['FECHA', 'MODO', 'GRUPO KAM', 'PARA', 'KILLERS', 'ESTADO'], orden: 'FECHA' },
  { re: /^historico\s+choferes\b/, libro: 'SITE', tab: 'HISTORICO CHOFERES', icono: '🧑‍✈️', titulo: 'Histórico de choferes', resumen: [], cols: null },
  { re: /^choferes\b/, libro: 'SITE', tab: 'CATALOGO CHOFERES', icono: '🧑‍✈️', titulo: 'Catálogo de choferes', resumen: [], cols: null },
  { re: /^historico\s+camionetas\b/, libro: 'SITE', tab: 'HISTORICO CAMIONETAS', icono: '🚐', titulo: 'Histórico de camionetas', resumen: [], cols: null },
  { re: /^camionetas?\b/, libro: 'SITE', tab: 'CATALOGO CAMIONETAS', icono: '🚐', titulo: 'Catálogo de camionetas', resumen: [], cols: null },
  { re: /^indice\b/, libro: 'SITE', tab: '📑 Índice', icono: '📑', titulo: 'Índice · Sheet Site', resumen: [], cols: null },
  { re: /^guia\b/, libro: 'SITE', tab: '📖 Guía del menú', icono: '📖', titulo: 'Guía del menú · Sheet Site', resumen: ['NIVEL', 'SECCION DEL MENU'], cols: null },
  { re: /^marcas\b/, libro: 'SITE', tab: '_Marcas', icono: '🏷️', titulo: 'Marcas (prefijos)', resumen: [], cols: null },
  { re: /^colores\b/, libro: 'SITE', tab: '_Colores', icono: '🎨', titulo: 'Colores (códigos)', resumen: [], cols: null },
  { re: /^cancelaciones?\b/, libro: 'SITE', tab: 'Cancelaciones', icono: '🚫', titulo: 'Cancelaciones',
    resumen: ['ORIGEN', 'ESTADO ODOO', 'CANCELAR EN ODOO'],
    cols: ['Pedido#', 'Orden de compra#', 'SKU COMPLETO', 'Qty.', 'ORIGEN', 'ESTADO ODOO', 'CANCELAR EN ODOO', 'FECHA CORREO', 'NOTA ODOO'],
    orden: 'FECHA CORREO' },
  { re: /^(republicar|republicados?|republicacion(?:es)?)\b/, libro: 'SITE', tab: 'Republicar', icono: '♻️', titulo: 'Republicar',
    resumen: ['ESTADO', 'MOTIVO', 'ORIGEN', 'ESTATUS NUEVO'],
    cols: ['SKU VIEJO', 'SKU NUEVO', 'ESTADO', 'DIAS AHI', 'MOTIVO', 'ESTATUS NUEVO', 'FECHA ENTRADA', 'FECHA REPUBLICADO'] },
  { re: /^ventas?\s*(?:de\s+)?30(?:\s*dias?)?\b/, libro: 'SITE', tab: 'Ventas 30 dias', icono: '📈', titulo: 'Ventas 30 días',
    resumen: [], cols: ['SKU', 'PRODUCTO', 'PIEZAS', 'DESDE', 'HASTA'], orden: 'PIEZAS' },
  { re: /^traslados?\b/, libro: 'SITE', tab: 'Traslados Odoo', icono: '🚛', titulo: 'Traslados Odoo',
    resumen: ['ESTADO', 'ESTATUS', 'TIPO DE OPERACION', 'ORIGEN', 'DESTINO'], cols: null },
  { re: /^cobros?\s+distintos?\s+detalle\b/, libro: 'SITE', tab: 'Cobro distinto detalle', icono: '💸', titulo: 'Cobro distinto · detalle',
    resumen: ['KILLER'], cols: ['SKU', 'PEDIDO', 'CORTE', 'COBRADO', 'DEBIDO', 'DIF', 'COM', 'ENVIO', 'VENTA'], orden: 'DIF' },
  { re: /^cobros?\s+distintos?\b/, libro: 'SITE', tab: 'Cobro distinto', icono: '💸', titulo: 'Cobro distinto',
    resumen: ['CAUSA', 'PUB'], cols: ['BASE', 'PEDIDOS', 'PESOS', 'CAT COBRA', 'CAT DEBIDA', 'COBRADO', 'DEBIDO', 'PUB', 'CAUSA'], orden: 'PESOS' },
  { re: /^casos?(?:\s+walmart)?\b/, libro: 'SITE', tab: 'Casos Walmart', icono: '📂', titulo: 'Casos con Walmart',
    resumen: ['ESTADO', 'TIPO', 'CORREO ENVIADO', 'DETECTADO'],
    cols: ['FOLIO WALMART', 'FECHA ABIERTO', 'SKU', 'TIPO', 'ESTADO', 'CORREO ENVIADO', 'SEGUIMIENTO', 'RESOLUCION', 'FECHA CIERRE'], orden: 'FECHA ABIERTO' },
  { re: /^comparar(?:\s+walmart)?\b/, libro: 'SITE', tab: 'Comparar Walmart', icono: '⚖️', titulo: 'Comparar killers vs Walmart',
    resumen: ['DECISION', 'PROBLEMA', 'TIPO', 'ESTADO EN WALMART'],
    cols: ['SKU', 'TIPO', 'DECISION', '% VS MINIMO', 'MINIMO APLICABLE', 'PRECIO EN WALMART', 'ESTADO EN WALMART', 'STOCK WALMART', 'PROBLEMA', 'ACCION SUGERIDA'] },
  { re: /^killers?\s+bajo\s+minimo\b/, libro: 'SITE', tab: 'Killers bajo minimo', icono: '📉', titulo: 'Killers bajo mínimo',
    resumen: ['CATEGORIA KAM', 'DEPARTAMENTO WALMART'],
    cols: ['SKU WALMART', 'PRODUCTO', 'PRECIO KILLER', 'MINIMO', 'FALTA', '% PERDIDA', 'TERMINA', 'CATEGORIA KAM', 'ACCION SUGERIDA'], orden: 'FALTA' },
  { re: /^killers?\s+sin\s+minimo\b/, libro: 'SITE', tab: 'Killers sin minimo', icono: '❔', titulo: 'Killers sin mínimo',
    resumen: ['KAM MINIMO', 'KAM FALTA'],
    cols: ['SKU', 'TITULO', 'ACTUAL', 'CUPON', 'RECIBIMOS', 'KAM FALTA', 'KAM MINIMO', 'DIAS RESTANTES', 'FIN'] },
  { re: /^estado\s+killers?\b/, libro: 'SITE', tab: 'Estado Killers', icono: '🔪', titulo: 'Estado de killers',
    resumen: ['ESTADO', 'DECISION', 'KAM', 'ESTATUS'], cols: null },
  { re: /^historico\s+killers?\b/, libro: 'SITE', tab: 'Killers historico', icono: '🗂️', titulo: 'Historial de killers',
    resumen: ['CARGA', 'ORIGEN'], cols: ['CARGA', 'SKU', 'DETALLES', 'PRECIO NEGOCIADO', 'CUPON', 'RECIBIMOS', 'INICIO', 'FIN'], orden: 'REGISTRADO' },
  { re: /^(?:sku\s+)?enviados?\s+killers?\b|^sku\s+enviados?\b/, libro: 'SITE', tab: 'SKU enviados killers', icono: '📨', titulo: 'SKU enviados en killers',
    resumen: [], cols: null },
  { re: /^historico\s+envios?\b/, libro: 'SITE', tab: 'HISTORICO ENVIOS', icono: '🚚', titulo: 'Histórico de envíos WFS',
    resumen: [], cols: null },
  { re: /^autorizaciones?(?:\s+wfs)?\b/, libro: 'SITE', tab: 'Autorizaciones WFS', icono: '✅', titulo: 'Autorizaciones WFS',
    resumen: [], cols: null },
  { re: /^restricciones?(?:\s+wfs)?\b/, libro: 'SITE', tab: 'Restricciones WFS', icono: '⛔', titulo: 'Restricciones WFS',
    resumen: [], cols: null },
  { re: /^wfs\b/, libro: 'SITE', tab: 'WFS', icono: '🚚', titulo: 'WFS (envío en preparación)',
    resumen: ['ESTATUS', 'ESTADO', 'TIPO'], cols: null },
  { re: /^salud\b/, libro: 'SITE', tab: 'Salud', icono: '🩺', titulo: 'Salud del libro',
    resumen: ['ESTADO', 'NIVEL'], cols: null },
  { re: /^oportunidades?\b/, libro: 'SITE', tab: 'Oportunidades', icono: '💡', titulo: 'Oportunidades',
    resumen: ['SITUACION', 'ACCION'],
    cols: ['FAMILIA (ODOO)', 'NOMBRE', 'STOCK ODOO', 'PRECIO', 'VALOR PARADO', 'SITUACION', 'PUBLICACIONES', 'VIVAS', 'CAIDAS', 'ACCION'], orden: 'VALOR PARADO' },
  { re: /^(?:cruce\s+)?edi\b/, libro: 'SITE', tab: 'Cruce EDI', icono: '🔗', titulo: 'Cruce EDI',
    resumen: ['DIAGNOSTICO', 'ACCION SUGERIDA', 'DECISION', 'ESTATUS'],
    cols: ['SKU WALMART', 'PRODUCTO', 'ESTATUS', 'STOCK ODOO', 'STOCK WALMART', 'PRECIO WALMART', 'DIAGNOSTICO', 'ACCION SUGERIDA', 'DECISION'] },
  { re: /^variantes?\b/, libro: 'SITE', tab: 'Variantes', icono: '🧬', titulo: 'Variantes',
    resumen: ['ALERTA', 'ROL', 'CANAL', 'ESTATUS'],
    cols: ['SKU WALMART', 'FAMILIA (ODOO)', 'CANAL', 'ROL', 'ESTATUS', 'PRECIO HOY', 'PRECIO PRINCIPAL', 'DISPONIBLE ODOO', 'ALERTA'] },
  { re: /^cambio\s+walmart\b/, libro: 'SITE', tab: 'Cambio Walmart', icono: '🔁', titulo: 'Cambio de precio Walmart',
    resumen: ['CANAL'], cols: ['SKU WALMART', 'PRODUCTO', 'CANAL', 'PRECIO SITE', 'FACTOR', 'PRECIO FINAL', 'TACHADO', 'INICIO (MX)', 'FIN (MX)'] },
  { re: /^promociones?\b/, libro: 'SITE', tab: 'Promociones', icono: '🎁', titulo: 'Promociones',
    resumen: ['ESTADO', 'APLICA', 'GRUPO NOMBRE'],
    cols: ['SKU', 'PRODUCTO', 'CATEGORIA', 'APLICA', 'COMISION NORMAL', 'PUNTOS DE DESCUENTO', 'COMISION CON PROMO', 'AVISO', 'ESTADO', 'INI', 'FIN'] },
  { re: /^comisiones?\b/, libro: 'SITE', tab: 'Comisiones', icono: '💰', titulo: 'Comisiones',
    resumen: [], cols: ['CATEGORIA WALMART', 'COMISION NORMAL', 'LA PROMO APLICA A', 'ACTUALIZADO'] },
  { re: /^(?:catalogo\s+cva|cva\s+catalogo)\b/, libro: 'SITE', tab: 'CVA Catalogo', icono: '🏷️', titulo: 'Catálogo CVA',
    resumen: ['GRUPO'], cols: ['CLAVE CVA', 'DESCRIPCION', 'MARCA', 'GRUPO', 'PRECIO CVA', 'STOCK TOTAL', 'EN TRANSITO', 'PRECIO PROMO', 'ACTUALIZADO CVA'] },
  { re: /^catalogo\b/, libro: 'SITE', tab: 'Catalogo', icono: '📚', titulo: 'Catálogo',
    resumen: ['CATEGORIA'], cols: ['SKU', 'REFERENCIA', 'NOMBRE', 'CATEGORIA'] },
  { re: /^(?:walmart\s+)?bloqueados?\b/, libro: 'SITE', tab: 'Bloqueados', icono: '🔒', titulo: 'Bloqueados en Walmart',
    resumen: ['DEPARTAMENTO', 'ESTATUS'], cols: ['SKU', 'DEPARTAMENTO', 'PRECIO', 'ESTATUS', 'NOMBRE', 'CATEGORIA'] },
  { re: /^publicaciones\b/, libro: 'SITE', tab: 'Walmart', icono: '🛒', titulo: 'Publicaciones de Walmart',
    resumen: ['ESTATUS', 'DEPARTAMENTO', 'ES WFS'], cols: ['SKU', 'DEPARTAMENTO', 'PRECIO', 'ESTATUS', 'WFS', 'INV NORMAL', 'NOMBRE'] },
  { re: /^precio\s+libre\b/, libro: 'SITE', tab: 'Precio libre', icono: '🆓', titulo: 'Precio libre',
    resumen: [], cols: ['SKU', 'MOTIVO', 'HASTA (OPCIONAL)'] },
  { re: /^precios?\s+variaciones?\b/, libro: 'SITE', tab: 'Precios variaciones', icono: '↕️', titulo: 'Precios variaciones',
    resumen: [], cols: null },
  { re: /^sku\s+asignados?\b/, libro: 'SITE', tab: 'SKU asignados', icono: '🧷', titulo: 'SKU asignados',
    resumen: [], cols: null },
  { re: /^categoria\s+revisar\b/, libro: 'SITE', tab: 'Categoria revisar', icono: '🧐', titulo: 'Categoría por revisar',
    resumen: ['ESTADO', 'KAM'], cols: null },
  { re: /^inventario\s+actual\b/, libro: 'SITE', tab: 'Inventario Actual', icono: '📦', titulo: 'Inventario actual (Odoo)',
    resumen: [], cols: ['SKU', 'PRODUCTO', 'LIBRE', 'EXISTENCIA', 'RESERVADO', 'EN TRANSITO'] },
  { re: /^inventario\s+negativo\b/, libro: 'SITE', tab: 'Inventario Negativo', icono: '➖', titulo: 'Inventario negativo',
    resumen: ['ALMACEN'], cols: ['SKU', 'PRODUCTO', 'CANTIDAD', 'SERIE', 'UBICACION', 'ALMACEN'] }
];

const PARRILLAS_ = ['AUDIO', 'AUTOMOTRIZ', 'BELLEZA', 'COMPUTACION', 'ELECTRODOMESTICOS', 'FERRETERIA', 'FOTOGRAFIA', 'JUGUETERIA', 'TV', 'VIDEOJUEGOS'];

function ordenValor_(v) {
  const t = String(v == null ? '' : v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t) || /^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(t)) return { s: t };
  const n = parseFloat(t.replace(/[$,%\s]/g, ''));
  return isNaN(n) ? { s: t } : { n: n };
}
function conteoCol_(h, filas, alias) {
  const i = colPor(h, alias);
  if (i < 0) return '';
  const cuenta = {};
  let n = 0;
  filas.forEach(function (r) {
    const v = String(r[i] == null ? '' : r[i]).trim();
    if (!v) return;
    const k = v.length > 28 ? v.slice(0, 28) + '…' : v;
    cuenta[k] = (cuenta[k] || 0) + 1; n++;
  });
  const claves = Object.keys(cuenta);
  if (!claves.length || claves.length > 14) return '';
  claves.sort(function (a, b) { return cuenta[b] - cuenta[a]; });
  return String(h[i]).trim() + ': ' + claves.slice(0, 8).map(function (k) { return k + ' ' + cuenta[k]; }).join(' · ');
}
function filaVals_(r, idxs) {
  return idxs.map(function (i) {
    const v = String(r[i] == null ? '' : r[i]).trim();
    return v ? (v.length > 42 ? v.slice(0, 42) + '…' : v) : '–';
  }).join(' · ');
}
function filaCols_(h, r, idxs, max) {
  const partes = [];
  idxs.forEach(function (i) {
    if (partes.length >= (max || 9)) return;
    const v = String(r[i] == null ? '' : r[i]).trim();
    if (!v) return;
    partes.push(String(h[i]).trim() + ': ' + (v.length > 42 ? v.slice(0, 42) + '…' : v));
  });
  return partes.join(' · ');
}

// def: { libro, tab, icono, titulo, resumen[], cols[]|null, orden }  ·  textoNorm: lo que escribió el usuario
async function cmdTabla_(chatId, def, textoNorm) {
  const pg = parsePag_(def.re ? textoNorm.replace(def.re, ' ') : textoNorm);
  // v8.16: fechas en cualquier pestana con columna de fecha: "cancelaciones hoy", "casos ayer", "cancelaciones 25/11/2026", rangos.
  const fe = extraerFecha(pg.resto);
  const resto = fe.resto;
  const filtro = palabrasClave_(resto);
  await enviar(chatId, def.icono + ' <b>' + esc(def.titulo) + '</b>' + (fe.fechaLabel ? ' · ' + esc(fe.fechaLabel) : '') + (filtro.length ? ' · filtro: ' + esc(filtro.join(' ')) : '') + '...');
  const t = await cargarTab_(def.libro, def.tab);
  if (!t) {
    const mot = _csvMotivo.get(def.tab) || '';
    const queFue = /timeout|abort/i.test(mot) ? 'Google tardó demasiado en contestar (libro grande). Vuelve a intentar en unos segundos.'
      : /HTTP 4(00|04)/.test(mot) ? 'Google no encontró o no pudo leer esa pestaña (' + esc(mot) + ').'
      : /HTTP 40[13]|sin permiso/i.test(mot) ? 'Google negó el permiso (' + esc(mot) + '). Revisa que Sheet Site siga compartido como lector con el enlace.'
      : mot ? 'Motivo: ' + esc(mot) : '';
    await enviar(chatId, '❌ No pude leer <b>' + esc(def.tab) + '</b> (' + LIBROS_BOT[def.libro].nombre + ').' + (queFue ? '\n<i>' + queFue + '</i>' : ''));
    return;
  }
  const h = t.enc;
  let filas = t.filas;
  const total = filas.length;
  if (fe.fechaISO) {
    let ifec = def.fecha ? colPor(h, def.fecha) : -1;
    if (ifec < 0 && def.orden && /fecha/i.test(def.orden)) ifec = colPor(h, def.orden);
    if (ifec < 0) ifec = h.findIndex(function (x) { return /fecha/i.test(String(x || '')); });
    if (ifec < 0) {
      await enviar(chatId, '❌ <b>' + esc(def.tab) + '</b> no tiene una columna de fecha, no puedo filtrar por ' + esc(fe.fechaLabel) + '. Escribe <code>columnas ' + esc(def.tab.toLowerCase()) + '</code> para ver sus columnas.');
      return;
    }
    const conFecha = filas;
    filas = filas.filter(function (r) { return coincideFecha(r[ifec], fe.fechaISO, fe.fechaISOFin); });
    if (!filas.length) {
      await enviar(chatId, '😔 Sin filas del ' + esc(fe.fechaLabel) + ' en ' + esc(def.tab) + ' (columna ' + esc(String(h[ifec]).trim()) + ', ' + conFecha.length + ' en total).');
      return;
    }
  }
  if (filtro.length) filas = filas.filter(function (r) { return coincideFila_(r, filtro); });
  if (!filas.length) {
    await enviar(chatId, '😔 Sin filas' + (filtro.length ? ' con "' + esc(filtro.join(' ')) + '"' : '') + ' en ' + esc(def.tab) + ' (' + total + ' en total).');
    return;
  }
  if (def.orden) {
    const io = colPor(h, def.orden);
    if (io >= 0) {
      filas = filas.slice().sort(function (a, b) {
        const x = ordenValor_(a[io]), y = ordenValor_(b[io]);
        if (x.n !== undefined && y.n !== undefined) return y.n - x.n;
        return String(y.s !== undefined ? y.s : '').localeCompare(String(x.s !== undefined ? x.s : ''));
      });
    }
  }
  let idxs = (def.cols || []).map(function (a) { return colPor(h, a); }).filter(function (i) { return i >= 0; });
  if (!idxs.length) {
    idxs = [];
    for (let i = 0; i < h.length && idxs.length < 9; i++) if (String(h[i] || '').trim()) idxs.push(i);
  }
  let tg = def.icono + ' <b>' + esc(def.titulo) + '</b> · ' + filas.length + ' fila(s)' + (filtro.length || fe.fechaISO ? ' de ' + total : '') + (fe.fechaLabel ? ' · ' + esc(fe.fechaLabel) : '') + '\n';
  const ia = colPor(h, ['ACTUALIZADO']) >= 0 ? colPor(h, ['ACTUALIZADO']) : colPor(h, ['ACTUALIZADO CVA']);
  if (ia >= 0) {
    let ult = '';
    t.filas.slice(0, 300).forEach(function (r) { const v = String(r[ia] || '').trim(); if (v > ult) ult = v; });
    if (ult) tg += '🕒 <i>hoja al ' + esc(ult) + '</i>\n';
  }
  const res = (def.resumen || []).map(function (a) { return conteoCol_(h, filas, a); }).filter(Boolean).slice(0, 3);
  res.forEach(function (x) { tg += '📊 <i>' + esc(x) + '</i>\n'; });
  tg += '━━━━━━━━━━━━━━━━━\n\n';
  const lim = pg.todo ? (esWeb(chatId) ? 400 : 60) : (esWeb(chatId) ? 40 : 12);
  const ini = (pg.pag - 1) * lim;
  // v8.15: el nombre de cada columna sale UNA vez (renglon "Columnas") y cada fila trae solo sus valores, en ese orden ("–" si esta vacio).
  const idxs9 = idxs.slice(0, 9);
  tg += '📋 <i>Columnas: ' + esc(idxs9.map(function (i) { return String(h[i]).trim(); }).join(' · ')) + '</i>\n\n';
  filas.slice(ini, ini + lim).forEach(function (r, i) { tg += (ini + i + 1) + '. ' + esc(filaVals_(r, idxs9)) + '\n\n'; });
  if (ini >= filas.length) tg += 'No hay página ' + pg.pag + ' (son ' + Math.ceil(filas.length / lim) + ').';
  else if (ini + lim < filas.length) {
    const base = textoNorm.replace(/\bpag(?:ina)?\s*\d+\b/, ' ').replace(/\b(todo|todos|todas|completo|completa)\b/g, ' ').replace(/\s+/g, ' ').trim();
    tg += '...mostrando ' + (ini + 1) + '–' + (ini + lim) + ' de ' + filas.length + '. Sigue con <code>' + esc(base) + ' pag ' + (pg.pag + 1) + '</code> · todas: <code>' + esc(base) + ' todo</code>';
  }
  await enviar(chatId, tg);
}

async function cmdParrilla_(chatId, textoNorm) {
  const resto = textoNorm.replace(/^parrillas?\b/, ' ');
  const dep = PARRILLAS_.find(function (d) { return new RegExp('\\b' + normEnc(d) + '\\b').test(normEnc(resto)); });
  if (!dep) {
    await enviar(chatId, '🧩 <b>Parrillas por departamento</b>\n' + PARRILLAS_.map(function (d) { return '<code>parrilla ' + d.toLowerCase() + '</code>'; }).join(' · '));
    return;
  }
  const sin = normEnc(resto).replace(new RegExp('\\b' + normEnc(dep) + '\\b'), ' ');
  await cmdTabla_(chatId, { libro: 'SITE', tab: 'Parrilla ' + dep, icono: '🧩', titulo: 'Parrilla ' + dep,
    resumen: ['DECISION', 'ESTADO', 'KAM', 'ESTATUS'], cols: null }, sin);
}

// "envio" = la hoja ENVIO N dd/mm/aa más reciente (o la N que pidas).
async function cmdEnvio_(chatId, textoNorm) {
  await refrescarCatalogo_();
  const hojasEnvio = CAT_.filter(function (h) { return h[0] === 'SITE' && /^envio \d+/.test(normEnc(h[1])); })
    .map(function (h) { return { h: h, n: parseInt(normEnc(h[1]).match(/^envio (\d+)/)[1], 10) }; })
    .sort(function (a, b) { return b.n - a.n; });
  if (!hojasEnvio.length) {
    await enviar(chatId, '🚚 No veo una hoja de envío (ENVIO N). Usa <code>wfs</code> para el envío en preparación o <code>historico envios</code>.');
    return;
  }
  const pedido = textoNorm.match(/\benvios?\s+(?:wfs\s+)?(\d+)/);
  const elegida = (pedido && hojasEnvio.find(function (x) { return x.n === parseInt(pedido[1], 10); })) || hojasEnvio[0];
  const sin = textoNorm.replace(/^envios?\s*(wfs)?\s*\d*/, ' ');
  await cmdTabla_(chatId, { libro: 'SITE', tab: elegida.h[1], icono: '🚚', titulo: elegida.h[1],
    resumen: ['ESTADO', 'ESTATUS', 'CATEGORIA'], cols: null }, sin);
}

// ============================================================
// CLOUDFLARE AI — respuesta IA para preguntas no cubiertas
// Incluido gratis en Cloudflare Workers — sin API key externa
// ============================================================

// ============================================================
// CLOUDFLARE AI — con memoria de conversación
// ============================================================

function obtenerHistorial(chatId) {
  const conv = conversaciones[chatId];
  if (!conv) return [];
  // Limpiar si expiró
  if (Date.now() - conv.ts > CONV_TTL) {
    delete conversaciones[chatId];
    return [];
  }
  return conv.mensajes;
}

function guardarMensaje(chatId, role, content) {
  if (!conversaciones[chatId]) {
    conversaciones[chatId] = { ts: Date.now(), mensajes: [] };
  }
  conversaciones[chatId].ts = Date.now(); // resetear TTL
  conversaciones[chatId].mensajes.push({ role, content });
  // Mantener solo los últimos N mensajes
  if (conversaciones[chatId].mensajes.length > CONV_MAX_MSG) {
    conversaciones[chatId].mensajes = conversaciones[chatId].mensajes.slice(-CONV_MAX_MSG);
  }
}

function limpiarHistorial(chatId) {
  delete conversaciones[chatId];
}

async function preguntarGemini(chatId, pregunta, env) {
  if (!env || !env.AI) return;

  try {
    await enviar(chatId, '🤖 Un momento...');

    // Recuperar historial de la conversación
    const historial = obtenerHistorial(chatId);

    const messages = [
      {
        role: 'system',
        content:
          'Eres el asistente interno de Electronics México, una empresa de electrónica en México. '+
          'Responde siempre en español mexicano · de forma concisa y amigable · máximo 3 párrafos. '+
          'Mantén el hilo de la conversación — recuerda lo que se habló antes en este chat. '+
          'Para matemáticas · ciencias · cultura general · emociones y preguntas generales responde directamente.'
      },
      ...historial,
      { role: 'user', content: pregunta }
    ];

    const respuesta = await env.AI.run(CF_AI_MODEL, {
      messages,
      max_tokens: 400
    });

    const texto = respuesta?.response || '';
    if (texto.trim()) {
      // Guardar pregunta y respuesta en el historial
      guardarMensaje(chatId, 'user', pregunta);
      guardarMensaje(chatId, 'assistant', texto.trim());
      await enviar(chatId, '🤖 '+texto.trim());
    }

  } catch(e) {
    console.error('CF AI:', e.message);
  }
}

// ============================================================
// HELPERS
// ============================================================

// Lee una hoja como CSV (endpoint gviz de Google Sheets).
//
// Con GOOGLE_SA_JSON configurado, la petición va firmada con la cuenta de
// servicio: así se leen libros PRIVADOS (solo hay que compartirlos con el
// correo de la cuenta de servicio como Lector). Sin ese secreto, solo se
// pueden leer libros con "cualquiera con el enlace".
//
// Cache por request: varios comandos piden la misma hoja en paralelo
// (TURNOS_DEFAULT, METRICAS…). _csvCache evita bajarla N veces.
const _csvCache = new Map();
const VD_A_SITE_ = {
  'KILLERS ACTIVOS': 'Killers activos', 'KILLERS HISTORICO': 'Killers historico', 'SKU ASIGNADOS': 'SKU asignados',
  'Histórico de alertas': 'Alertas de precio', 'PEDIDOS CVA': 'Pedidos CVA'
};
function canalTab_(h) { return h === 'WALMART' ? 'Ventas Walmart' : (VD_A_SITE_[h] || h); }
async function csv(sheetId, sheetName) {
  if (sheetId === ID.SITE && VD_A_SITE_[sheetName]) sheetName = VD_A_SITE_[sheetName];
  const clave = sheetId + '|' + sheetName;
  const enCache = _csvCache.get(clave);
  if (enCache && Date.now() - enCache.t < 20000) return enCache.p;
  const p = csvBajar_(sheetId, sheetName);
  _csvCache.set(clave, { t: Date.now(), p: p });
  const res = await p;
  if (!res) _csvCache.delete(clave);
  return res;
}

const _csvMotivo = new Map();   // pestaña -> último motivo de falla (para decirlo en el chat)
async function csvBajar_(sheetId, sheetName) {
  // Un reintento si fue tiempo agotado o error de Google (5xx/429): una falla suelta no debe parecer "sin acceso".
  let r1 = await csvBajar1_(sheetId, sheetName);
  if (!r1 && /timeout|abort|HTTP (429|5\d\d)/i.test(_csvMotivo.get(sheetName) || '')) {
    await new Promise(function (ok) { setTimeout(ok, 700); });
    r1 = await csvBajar1_(sheetId, sheetName);
  }
  return r1;
}
async function csvBajar1_(sheetId, sheetName) {
  try {
    const url = 'https://docs.google.com/spreadsheets/d/'+sheetId+'/gviz/tq?tqx=out:csv&sheet='+
                encodeURIComponent(sheetName)+'&_='+Date.now();
    const headers = { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' };
    const token = await googleToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000),
                                 cf: { cacheTtl: 0, cacheEverything: false }, headers: headers });
    if (!r.ok) throw new Error('HTTP '+r.status);
    const txt = await r.text();
    // Sin permiso, Google contesta 200 con la página de login en HTML.
    if (/^\s*<(!doctype|html)/i.test(txt)) throw new Error('sin permiso (HTML de login)');
    _csvMotivo.delete(sheetName);
    return parseCSV(txt);
  } catch(e) { _csvMotivo.set(sheetName, String(e && e.message || e)); console.error('csv ['+sheetName+']: '+e.message); return null; }
}

// ── Token OAuth de la cuenta de servicio (JWT RS256 con WebCrypto) ──
let _gTok = { v: '', exp: 0 };
async function googleToken() {
  if (!GOOGLE_SA || !GOOGLE_SA.private_key || !GOOGLE_SA.client_email) return '';
  if (_gTok.v && Date.now() < _gTok.exp - 60000) return _gTok.v;
  try {
    const ahora = Math.floor(Date.now() / 1000);
    const b64u = function(o) {
      const s = typeof o === 'string' ? o : JSON.stringify(o);
      return btoa(unescape(encodeURIComponent(s))).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
    };
    const enc = b64u({ alg: 'RS256', typ: 'JWT' }) + '.' + b64u({
      iss: GOOGLE_SA.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly https://www.googleapis.com/auth/drive.readonly',
      aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600
    });
    const pem = GOOGLE_SA.private_key.replace(/-----[^-]+-----/g,'').replace(/\s+/g,'');
    const der = Uint8Array.from(atob(pem), function(c){ return c.charCodeAt(0); });
    const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const firma = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(enc)));
    let bin = ''; firma.forEach(function(b){ bin += String.fromCharCode(b); });
    const jwt = enc + '.' + btoa(bin).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt
    });
    const j = await r.json();
    if (!j.access_token) throw new Error(JSON.stringify(j).substring(0, 200));
    _gTok = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return _gTok.v;
  } catch (e) { console.error('googleToken fallo - ' + e.message); return ''; }
}

// Índice de columna por ENCABEZADO (sin acentos, mayúsculas ni espacios
// de más). Recibe la fila de encabezados y una lista de alias; devuelve
// -1 si no está. Así mover columnas no rompe nada; renombrarlas sí.
function normEnc(s) { return sinAcentos(String(s||'').toLowerCase()).replace(/[^a-z0-9%]+/g,' ').trim(); }
function colPor(encabezados, alias) {
  const enc = (encabezados || []).map(normEnc);
  for (const a of [].concat(alias)) {
    const i = enc.indexOf(normEnc(a));
    if (i !== -1) return i;
  }
  // Google (gviz) a veces pega una fila de aviso con la fila de encabezados en
  // la 1a columna ("Ultima actualizacion: ... Referencia"): aceptar "termina en".
  for (const a of [].concat(alias)) {
    const n = normEnc(a);
    if (!n) continue;
    const j = enc.findIndex(function (e) { return e.length > n.length && e.slice(-(n.length + 1)) === ' ' + n && /actualizacion/.test(e); });
    if (j !== -1) return j;
  }
  return -1;
}
// Busca la fila de encabezados (la primera que contenga `ancla`) dentro de
// las primeras 5. Devuelve { fila, idx } o null.
function filaEncabezados(datos, ancla) {
  if (!datos) return null;
  for (let i = 0; i < Math.min(5, datos.length); i++) {
    if (colPor(datos[i], ancla) !== -1) return { fila: datos[i], idx: i };
  }
  return null;
}









function parseCSV(text) {
  return text.split('\n').map(function(line){
    const cols=[]; let inQ=false,cur='';
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(c==='"'){if(inQ&&line[i+1]==='"'){cur+='"';i++;}else inQ=!inQ;}
      else if(c===','&&!inQ){cols.push(cur.trim());cur='';}
      else cur+=c;
    }
    cols.push(cur.trim());
    return cols;
  }).filter(function(r){return r.length>1;});
}

// Extrae fecha o rango de fechas del texto
// Soporta: "hoy", "25/03/2026", "23/03/2026 - 25/03/2026",
//          "marzo", "marzo 2026", "primera quincena marzo", "segunda quincena marzo"
// Devuelve {fechaISO, fechaISOFin, fechaLabel, resto}
function extraerFecha(texto) {

  // Helper: fecha MX en ISO dado un offset de días
  function fechaMX(offsetDias) {
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const mx  = new Date(utc + (-6 * 60 * 60000) + (offsetDias * 86400000));
    const d   = String(mx.getDate()).padStart(2,'0');
    const mo  = String(mx.getMonth()+1).padStart(2,'0');
    const y   = mx.getFullYear().toString();
    return { iso: y+'-'+mo+'-'+d, display: d+'/'+mo+'/'+y };
  }

  // Detectar "ayer - hoy" / "hoy - ayer" (rango)
  if (/\bayer\s*[-–]\s*hoy\b|\bhoy\s*[-–]\s*ayer\b/i.test(texto)) {
    const ayer = fechaMX(-1);
    const hoy  = fechaMX(0);
    return { fechaISO: ayer.iso, fechaISOFin: hoy.iso,
             fechaLabel: ayer.display+' al '+hoy.display,
             resto: texto.replace(/\b(ayer\s*[-–]\s*hoy|hoy\s*[-–]\s*ayer)\b/i,'').replace(/\s+/g,' ').trim() };
  }

  // Detectar "ayer"
  if (/\bayer\b/i.test(texto)) {
    const ayer = fechaMX(-1);
    return { fechaISO: ayer.iso, fechaISOFin: null, fechaLabel: ayer.display,
             resto: texto.replace(/\bayer\b/i,'').replace(/\s+/g,' ').trim() };
  }

  // Detectar "hoy"
  if (/\bhoy\b/i.test(texto)) {
    const hoy = fechaMX(0);
    return { fechaISO: hoy.iso, fechaISOFin: null, fechaLabel: hoy.display,
             resto: texto.replace(/\bhoy\b/i,'').replace(/\s+/g,' ').trim() };
  }

  // Detectar "pasado mañana" (dos días) — revisar ANTES que "mañana"
  if (/\bpasado\s+mañana\b|\bpasado\s+manana\b/i.test(texto)) {
    const f = fechaMX(2);
    return { fechaISO: f.iso, fechaISOFin: null, fechaLabel: 'Pasado mañana ('+f.display+')',
             resto: texto.replace(/\bpasado\s+ma(ñ|n)ana\b/i,'').replace(/\s+/g,' ').trim() };
  }

  // Detectar "mañana" (con o sin acento)
  if (/\bmañana\b|\bmanana\b/i.test(texto)) {
    const f = fechaMX(1);
    return { fechaISO: f.iso, fechaISOFin: null, fechaLabel: 'Mañana ('+f.display+')',
             resto: texto.replace(/\bma(ñ|n)ana\b/i,'').replace(/\s+/g,' ').trim() };
  }

  // Detectar semanas: "siguiente semana" / "próxima semana" / "semana que viene"
  //                    "esta semana" / "semana actual"
  //                    "semana pasada" / "semana anterior"
  // Calcula rango Lunes-Domingo de la semana indicada
  const mSemana = texto.match(/\b(siguiente|proxima|próxima|esta|pasada|anterior)\s+semana\b|\bsemana\s+(que\s+viene|actual|pasada|anterior|siguiente|proxima|próxima)\b/i);
  if (mSemana) {
    const txtMatch = (mSemana[1] || mSemana[2] || '').toLowerCase();
    // Determinar offset de semanas (-1, 0, +1)
    let offsetSemanas = 0;
    if (/(siguiente|proxima|próxima|que\s+viene)/i.test(txtMatch)) offsetSemanas = 1;
    else if (/(pasada|anterior)/i.test(txtMatch)) offsetSemanas = -1;
    // "esta" / "actual" → 0

    // Calcular lunes de la semana objetivo
    // getDay(): 0=Dom, 1=Lun, ..., 6=Sáb
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const hoyMX = new Date(utc + (-6 * 60 * 60000));
    const diaSemana = hoyMX.getDay();
    // Días para llegar al lunes de ESTA semana: si es domingo (0), retroceder 6; si no, día-1
    const diasAlLunes = (diaSemana === 0) ? -6 : (1 - diaSemana);
    const lunes   = fechaMX(diasAlLunes + (offsetSemanas * 7));
    // Rango LABORAL: lunes a VIERNES (4 días después del lunes, no 6).
    // Antes incluía sábado y domingo, lo que metía días no laborales en
    // los resultados. Asistencia, vacaciones, retardos, faltas son todos
    // datos de días hábiles.
    const viernes = fechaMX(diasAlLunes + (offsetSemanas * 7) + 4);
    let labelPrefijo;
    if (offsetSemanas === 1) labelPrefijo = 'Próxima semana';
    else if (offsetSemanas === -1) labelPrefijo = 'Semana pasada';
    else labelPrefijo = 'Esta semana';
    return {
      fechaISO: lunes.iso, fechaISOFin: viernes.iso,
      fechaLabel: labelPrefijo+' ('+lunes.display+' al '+viernes.display+')',
      resto: texto.replace(mSemana[0],'').replace(/\s+/g,' ').trim()
    };
  }

  // Detectar mes relativo: "siguiente mes" / "próximo mes" / "mes que viene"
  //                        "este mes" / "mes pasado" / "mes anterior"
  const mMesRel = texto.match(/\b(siguiente|proximo|próximo|este|pasado|anterior)\s+mes\b|\bmes\s+(que\s+viene|actual|pasado|anterior|siguiente|proximo|próximo)\b/i);
  if (mMesRel) {
    const txtMatch = (mMesRel[1] || mMesRel[2] || '').toLowerCase();
    let offsetMeses = 0;
    if (/(siguiente|proximo|próximo|que\s+viene)/i.test(txtMatch)) offsetMeses = 1;
    else if (/(pasado|anterior)/i.test(txtMatch)) offsetMeses = -1;

    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const hoyMX = new Date(utc + (-6 * 60 * 60000));
    const target = new Date(hoyMX.getFullYear(), hoyMX.getMonth() + offsetMeses, 1);
    const y  = target.getFullYear();
    const mo = String(target.getMonth()+1).padStart(2,'0');
    const lastDay = new Date(y, target.getMonth()+1, 0).getDate();
    const ini = y+'-'+mo+'-01';
    const fin = y+'-'+mo+'-'+String(lastDay).padStart(2,'0');
    const mesNombres = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
    const label = mesNombres[target.getMonth()]+' '+y;
    return {
      fechaISO: ini, fechaISOFin: fin, fechaLabel: label,
      resto: texto.replace(mMesRel[0],'').replace(/\s+/g,' ').trim()
    };
  }

  // Detectar quincenas: "primera quincena marzo" / "segunda quincena marzo 2026"
  const mQ = texto.match(/\b(primera|segunda)\s+quincena\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(?:\s+(20\d{2}))?\b/i);
  if (mQ) {
    const q     = mQ[1].toLowerCase();
    const mesNom= mQ[2].toLowerCase();
    const meses = {enero:'01',febrero:'02',marzo:'03',abril:'04',mayo:'05',junio:'06',
                   julio:'07',agosto:'08',septiembre:'09',octubre:'10',noviembre:'11',diciembre:'12'};
    const mo  = meses[mesNom];
    const y   = mQ[3] || new Date().getFullYear().toString();
    const ini = q === 'primera' ? y+'-'+mo+'-01' : y+'-'+mo+'-16';
    const lastDay = new Date(parseInt(y), parseInt(mo), 0).getDate();
    const fin = q === 'primera' ? y+'-'+mo+'-15' : y+'-'+mo+'-'+lastDay;
    const label = (q==='primera'?'1a':'2a')+' quincena '+mesNom+' '+y;
    const resto = texto.replace(mQ[0],'').replace(/\s+/g,' ').trim();
    return { fechaISO: ini, fechaISOFin: fin, fechaLabel: label, resto };
  }

  // Detectar mes por nombre: "marzo" / "marzo 2026"
  const mMes = texto.match(/\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(?:\s+(20\d{2}))?\b/i);
  if (mMes) {
    const mesNom = mMes[1].toLowerCase();
    const meses  = {enero:'01',febrero:'02',marzo:'03',abril:'04',mayo:'05',junio:'06',
                    julio:'07',agosto:'08',septiembre:'09',octubre:'10',noviembre:'11',diciembre:'12'};
    const mo  = meses[mesNom];
    const y   = mMes[2] || new Date().getFullYear().toString();
    const lastDay = new Date(parseInt(y), parseInt(mo), 0).getDate();
    const ini = y+'-'+mo+'-01';
    const fin = y+'-'+mo+'-'+String(lastDay).padStart(2,'0');
    const label = mesNom+' '+y;
    const resto = texto.replace(mMes[0],'').replace(/\s+/g,' ').trim();
    return { fechaISO: ini, fechaISOFin: fin, fechaLabel: label, resto };
  }

  // Detectar rango: "23/03/2026 - 25/03/2026" o "23/03/2026 al 25/03/2026"
  const mRango = texto.match(
    /(\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?)\s*(?:-{1,3}|al)\s*(\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?)/i
  );
  if (mRango) {
    const f1 = parseFechaTexto(mRango[1]);
    const f2 = parseFechaTexto(mRango[2]);
    if (f1 && f2) {
      const resto = texto.replace(mRango[0],'').replace(/\s+/g,' ').trim();
      return { fechaISO: f1, fechaISOFin: f2,
               fechaLabel: isoADisplay(f1)+' al '+isoADisplay(f2), resto };
    }
  }

  // Fecha única
  const m = texto.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/);
  if (!m) return { fechaISO: null, fechaISOFin: null, fechaLabel: null, resto: texto };
  const iso = parseFechaTexto(m[0]);
  if (!iso) return { fechaISO: null, fechaISOFin: null, fechaLabel: null, resto: texto };
  const resto = texto.replace(m[0],'').replace(/\s+/g,' ').trim();
  return { fechaISO: iso, fechaISOFin: null, fechaLabel: isoADisplay(iso), resto };
}

// Convierte "25/03/2026" o "25/3/2026" a "2026-03-25"
function parseFechaTexto(s) {
  const m = String(s||'').match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/);
  if (!m) return null;
  const d  = m[1].padStart(2,'0');
  const mo = m[2].padStart(2,'0');
  const y  = m[3] ? (m[3].length===2?'20'+m[3]:m[3]) : new Date().getFullYear().toString();
  if (parseInt(mo)<1||parseInt(mo)>12) return null;
  return y+'-'+mo+'-'+d;
}

// Convierte "2026-03-25" a "25/03/2026"
function isoADisplay(iso) {
  if (!iso) return '';
  const p = iso.split('-');
  if (p.length !== 3) return iso;
  // Calcular día de la semana usando UTC para evitar problemas de timezone
  // (cuando el server está en UTC y la fecha es ISO sin hora).
  const d = new Date(Date.UTC(parseInt(p[0]), parseInt(p[1])-1, parseInt(p[2])));
  const diasSem = ['Dom','Lun','Mar','Mié','Jue','Vie','Sáb'];
  const dia = diasSem[d.getUTCDay()];
  // Formato: "Lun 15/06/2026" — el día va antes para que se identifique
  // inmediatamente sin tener que mirar todo el número.
  return dia+' '+p[2]+'/'+p[1]+'/'+p[0];
}

// ── Normaliza cualquier formato de fecha a YYYY-MM-DD ─────────
// Soporta:
//   "23/3/2026 21:48:47"  → "2026-03-23"  (Histórico alertas, Vendedor incorrecto - DD/M/YYYY)
//   "3/3/2026 15:14:14"   → "2026-03-03"  (mismo formato)
//   "2026-03-19 21:04"    → "2026-03-19"  (Por recibir, Sobreventa - ISO con hora)
//   "2026-03-22"          → "2026-03-22"  (Métricas diarias - ISO puro)
//   "2026-03-25 10:30:00" → "2026-03-25"  (Canales de venta gviz CSV)
function normalizarFecha(v) {
  const s = String(v || '').trim();
  if (!s) return '';

  // Ya es YYYY-MM-DD (con o sin hora): "2026-03-19" / "2026-03-19 21:04"
  const mISO = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mISO) return mISO[1]+'-'+mISO[2]+'-'+mISO[3];

  // Formato D/M/YYYY o DD/MM/YYYY con hora opcional: "23/3/2026 21:48:47"
  // El primer número es el DÍA (formato mexicano)
  const mMX = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mMX) {
    const dia = mMX[1].padStart(2,'0');
    const mes = mMX[2].padStart(2,'0');
    const anio = mMX[3];
    // Validar que mes sea 1-12 (si no, probablemente está invertido)
    if (parseInt(mes) >= 1 && parseInt(mes) <= 12) {
      return anio+'-'+mes+'-'+dia;
    }
    // Si mes > 12, intentar invertir (caso borde)
    return anio+'-'+dia+'-'+mes;
  }

  return s.substring(0, 10);
}


// Compara fecha de celda contra filtro — soporta fecha única y rango
function coincideFecha(valorCelda, fechaISO, fechaISOFin) {
  if (!fechaISO) return true;
  const f = normalizarFecha(valorCelda);
  if (!f) return false;
  if (fechaISOFin) return f >= fechaISO && f <= fechaISOFin;
  return f === fechaISO;
}

// ── Divide un texto en múltiples términos por coma o " y " ───
// "Ximena, Carlos, Rodrigo" → ["Ximena","Carlos","Rodrigo"]
// "walmart, ml" → ["walmart","ml"]
// "Samsung" → ["Samsung"]  (un solo término, sin split)
function splitTerminos(texto) {
  if (!texto) return [texto];
  // Separar por coma o " y " (con espacios)
  const partes = texto.split(/\s*,\s*|\s+y\s+/i)
    .map(function(p){ return p.trim(); })
    .filter(function(p){ return p.length > 0; });
  return partes.length > 0 ? partes : [texto];
}

function parsearConsulta(texto) {
  let termino=texto,stockOp=null,stockVal=null;
  const pat=/\bstock\s+(mayor\s+o\s+igual\s+a|menor\s+o\s+igual\s+a|mayor\s+a|menor\s+a|igual\s+a|>=|<=|>|<|=)\s*(\d+)/i;
  const m=texto.match(pat);
  if(m){
    const op=m[1].trim().toLowerCase();
    stockVal=parseInt(m[2]);
    if(op==='mayor o igual a'||op==='>=')stockOp='gte';
    else if(op==='mayor a'||op==='>')stockOp='gt';
    else if(op==='menor o igual a'||op==='<=')stockOp='lte';
    else if(op==='menor a'||op==='<')stockOp='lt';
    else if(op==='igual a'||op==='=')stockOp='eq';
    else stockOp='gt';
    termino=texto.replace(pat,'').replace(/\bcon\b|\bde\b|\by\b/gi,' ').replace(/\s+/g,' ').trim();
  }
  return {termino,stockOp,stockVal};
}

function filtroStock(d,op,val){if(!op||val===null)return true;switch(op){case'gt':return d>val;case'gte':return d>=val;case'lt':return d<val;case'lte':return d<=val;case'eq':return d===val;}return true;}
function buildLabel(t,op,val){const ops={gt:'mayor a',gte:'mayor o igual a',lt:'menor a',lte:'menor o igual a',eq:'igual a'};if(t&&op)return'"'+t+'" + stock '+(ops[op]||op)+' '+val;if(t)return'"'+t+'"';if(op)return'stock '+(ops[op]||op)+' '+val;return t;}
function num(v){return parseInt(String(v||'0').replace(/,/g,'').replace(/\./g,''))||0;}
function icon(d){return d<=0?'🔴':d<=5?'🟡':d<=20?'🟠':'🟢';}
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}

// Elimina acentos para búsqueda sin importar tildes
function sinAcentos(s) {
  return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
}

// Verifica si un valor contiene el término ignorando acentos (substring genérico)
function contiene(valor, termino) {
  return sinAcentos(valor).indexOf(sinAcentos(termino)) !== -1;
}

// Búsqueda de nombre de empleado: cada palabra del término debe ser
// palabra completa en el nombre (evita "eric" → "erick")
// ── Distancia de Levenshtein (errores de tipeo permitidos) ─────────────
// Cuenta cuántas operaciones (insertar/borrar/sustituir 1 char) hay entre
// dos palabras. Usado para tolerar errores: "vctor" vs "victor" → 1 op.
function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  // Matriz mínima usando solo 2 filas
  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1,        // insertar
        prev[j]     + 1,        // borrar
        prev[j - 1] + cost      // sustituir
      );
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[lb];
}

// Tolerancia por longitud de palabra. Palabras cortas (≤3 letras) deben
// matchear exacto; medianas permiten 1 error; largas permiten 2.
function distanciaPermitida(palabra) {
  const n = palabra.length;
  if (n <= 3) return 0;
  if (n <= 6) return 1;
  return 2;
}


// Buffer global para respuestas de la app web (clave = chatId 'web:UUID')
// Cuando una petición llega a /api/query, genera un chatId único, llama al
// router como si fuera Telegram, y al final lee este buffer para devolver JSON.
const _webBuffer = new Map();

// ============================================================
// RESUMEN PARA LA FRANJA DE MONITORES (v8.14)
// ============================================================
// ============================================================
// REPORTE DEL INICIO (v8.17): lee la hoja "Reporte" y la entrega ordenada (OK, AVISO, FALLA) + los pasos de ACCION
// ============================================================
function parseCSVMultilinea_(text) {
  const filas = []; let fila = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { fila.push(cur.trim()); cur = ''; }
    else if (c === '\n') { fila.push(cur.trim()); filas.push(fila); fila = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || fila.length) { fila.push(cur.trim()); filas.push(fila); }
  return filas.filter(function (f) { return f.length > 1; });
}
async function csvMultilinea_(sheetId, sheetName) {
  for (let intento = 0; intento < 2; intento++) {
    try {
      const url = 'https://docs.google.com/spreadsheets/d/' + sheetId + '/gviz/tq?tqx=out:csv&sheet=' +
                  encodeURIComponent(sheetName) + '&_=' + Date.now();
      const headers = { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' };
      const token = await googleToken();
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), cf: { cacheTtl: 0, cacheEverything: false }, headers: headers });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const txt = await r.text();
      if (/^\s*<(!doctype|html)/i.test(txt)) throw new Error('sin permiso (HTML de login)');
      return parseCSVMultilinea_(txt);
    } catch (e) {
      console.error('csvMultilinea [' + sheetName + ']: ' + e.message);
      if (intento === 0) await new Promise(function (ok) { setTimeout(ok, 700); });
    }
  }
  return null;
}
// ============================================================
// TABLERO DEL INICIO (v8.19): agrega por dia las hojas de ventas, cancelaciones, Seller Center y paqueteria.
// El cliente filtra por periodo/canal/estado sobre estos agregados (nunca recibe filas con datos de clientes).
// ============================================================
let _tableroCache = { t: 0, datos: null };
function fechaIsoTab_(v) {
  const x = String(v || '');
  let m = x.match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = x.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
  return '';
}
function numTab_(v) { const n = parseFloat(String(v || '').replace(/[^0-9.\-]/g, '')); return isNaN(n) ? 0 : n; }
async function tableroDatos_() {
  const ahora = Date.now();
  if (_tableroCache.datos && ahora - _tableroCache.t < 60000) return Object.assign({}, _tableroCache.datos, { cache: true });
  const hojas = ['Ventas Walmart', 'Seller Center', 'PAQUETERIA', 'Sobreventa WFS', 'Killers bajo minimo', 'Resumen venta y killers'];
  const L = await Promise.all(hojas.map(function (h) { return csvMultilinea_(ID.SITE, h); }));
  if (!L[0]) return { error: 'sin acceso a Ventas Walmart' };
  const col = function (datos, alias) { const h = datos && filaEncabezados(datos, alias); return h ? { fila: h.fila, idx: h.idx } : null; };
  const c = function (h, nombre) { return h ? colPor(h.fila, nombre) : -1; };
  // ---- ventas y cancelaciones
  const vw = L[0], hv = col(vw, 'FECHA');
  if (!hv) return { error: 'en Ventas Walmart no encuentro FECHA' };
  const iF = c(hv, 'FECHA'), iPz = c(hv, 'PIEZAS'), iM = c(hv, 'PRECIO'), iE = c(hv, 'ESTADO NORM'), iFu = c(hv, 'FULFILLMENT'),
        iSe = c(hv, 'SEMAFORO'), iMo = c(hv, 'CANCEL MOTIVO ES'),
        iSk = c(hv, ['SKU WALMART', 'SKU']), iNm = c(hv, ['NOMBRE PRODUCTO', 'PRODUCTO', 'DESCRIPCION', 'NOMBRE']);
  const cubo = {}, canc = {}, topm = {};
  vw.slice(hv.idx + 1).forEach(function (r) {
    const d = fechaIsoTab_(r[iF]); if (!d) return;
    const f = String(r[iFu] || '').toLowerCase() === 'fulfillment' ? 'w' : 's';
    const e = String(r[iE] || '').toLowerCase();
    if (e === 'cancelada') {
      const mo = (iMo >= 0 && r[iMo]) ? String(r[iMo]).slice(0, 40) : 'Sin motivo';
      const k = d + '|' + f + '|' + mo; (canc[k] = canc[k] || { d: d, f: f, mo: mo, n: 0 }).n++;
      return;
    }
    const st = e === 'espera' ? 'e' : 'p';
    const se = (iSe >= 0 && r[iSe]) ? String(r[iSe]).toUpperCase().slice(0, 20) : 'SIN DATO';
    const k = d + '|' + f + '|' + st + '|' + se;
    const o = cubo[k] = cubo[k] || { d: d, f: f, e: st, s: se, n: 0, pz: 0, m: 0 };
    o.n++; o.pz += numTab_(r[iPz]) || 1; o.m += numTab_(r[iM]);
    if (iSk >= 0 && r[iSk]) {
      const sk = String(r[iSk]).slice(0, 40), kk = d + '|' + f + '|' + sk;
      const t = topm[kk] = topm[kk] || { d: d, f: f, sku: sk, p: iNm >= 0 ? String(r[iNm] || '').slice(0, 60) : '', n: 0, m: 0 };
      t.n += numTab_(r[iPz]) || 1; t.m += numTab_(r[iM]);
    }
  });
  // top productos: se conservan solo los 120 SKU con mas venta total (el navegador filtra por periodo y canal)
  const totSku = {}; Object.keys(topm).forEach(function (k) { totSku[topm[k].sku] = (totSku[topm[k].sku] || 0) + topm[k].m; });
  const mejores = {}; Object.keys(totSku).sort(function (x, y) { return totSku[y] - totSku[x]; }).slice(0, 120).forEach(function (k) { mejores[k] = 1; });
  const top = Object.keys(topm).map(function (k) { return topm[k]; }).filter(function (t) { return mejores[t.sku]; });
  // ---- Seller Center y paqueteria (por dia de venta)
  const sc = {}, pq = {};
  const hs = col(L[1], 'ESTADO SELLER CENTER');
  if (hs) { const iD = c(hs, 'FECHA PEDIDO'), iS = c(hs, 'ESTADO SELLER CENTER');
    L[1].slice(hs.idx + 1).forEach(function (r) { const d = fechaIsoTab_(r[iD]); if (!d) return; const st = String(r[iS] || '').slice(0, 24) || 'Sin estado'; const k = d + '|' + st; (sc[k] = sc[k] || { d: d, st: st, n: 0 }).n++; }); }
  const hp = col(L[2], 'Estatus real');
  if (hp) { const iD = c(hp, 'Fecha venta'), iS = c(hp, 'Estatus real'), iQ = c(hp, 'Paqueteria');
    L[2].slice(hp.idx + 1).forEach(function (r) { const d = fechaIsoTab_(r[iD]); if (!d) return; const st = String(r[iS] || '').slice(0, 30) || 'Sin estatus'; const q = /fedex/i.test(r[iQ] || '') ? 'FedEx' : (/dedicada/i.test(r[iQ] || '') ? 'Dedicada' : 'Otra'); const k = d + '|' + st + '|' + q; (pq[k] = pq[k] || { d: d, st: st, q: q, n: 0 }).n++; }); }
  // ---- sobreventa WFS abiertas
  let sobre = { abiertas: 0, porQue: [] };
  const hsv = col(L[3], 'Referencia');
  if (hsv) { const iQ = c(hsv, 'QUE PASO'); const m = {};
    const fs = L[3].slice(hsv.idx + 1); sobre.abiertas = fs.length;
    fs.forEach(function (r) { const q = (iQ >= 0 && r[iQ]) ? String(r[iQ]).replace(/\s+/g, ' ').slice(0, 60) : 'Sin dato'; m[q] = (m[q] || 0) + 1; });
    sobre.porQue = Object.keys(m).map(function (k) { return { q: k, n: m[k] }; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 8); }
  // ---- killers bajo minimo (SKU, producto, falta, % perdida, dias)
  let killers = [];
  const hk = col(L[4], 'SKU WALMART');
  if (hk) { const iS = c(hk, 'SKU WALMART'), iP = c(hk, 'PRODUCTO'), iFa = c(hk, 'FALTA'), iPe = c(hk, '% PERDIDA'), iDi = c(hk, 'DIAS'), iK = c(hk, 'CATEGORIA KAM');
    killers = L[4].slice(hk.idx + 1).filter(function (r) { return r[iS]; }).map(function (r) {
      return { sku: r[iS], producto: String(r[iP] || '').slice(0, 70), falta: numTab_(r[iFa]), perdida: numTab_(r[iPe]), dias: numTab_(r[iDi]), kam: r[iK] || '' };
    }).sort(function (a, b) { return b.perdida - a.perdida; }).slice(0, 15); }
  // ---- resumen mensual
  let meses = [];
  const hr = col(L[5], 'MES');
  if (hr) { const g = function (r, n) { return numTab_(r[c(hr, n)]); };
    meses = L[5].slice(hr.idx + 1).filter(function (r) { return r[c(hr, 'MES')]; }).slice(0, 6).map(function (r) {
      return { mes: r[c(hr, 'MES')], wfs: g(r, 'WFS'), seller: g(r, 'SELLER'), killers: g(r, 'KILLERS'), total: g(r, 'TOTAL'), diario: g(r, 'DIARIO'), estado: r[c(hr, 'ESTADO')] || '' }; }); }
  const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
  const datos = { ventas: Object.keys(cubo).map(function (k) { return cubo[k]; }), cancel: Object.keys(canc).map(function (k) { return canc[k]; }),
    sc: Object.keys(sc).map(function (k) { return sc[k]; }), pq: Object.keys(pq).map(function (k) { return pq[k]; }),
    sobre: sobre, top: top, killers: killers, meses: meses, hoy: hoy, hora: new Date().toISOString(), cache: false };
  _tableroCache = { t: ahora, datos: datos };
  return datos;
}

let _reporteCache = { t: 0, datos: null };
async function reporteHoja_() {
  const ahora = Date.now();
  if (_reporteCache.datos && ahora - _reporteCache.t < 45000) return Object.assign({}, _reporteCache.datos, { cache: true });
  // La hoja Reporte trae celdas de varias lineas (ACCION, RESPUESTA): el lector comun parte por renglon, aqui no.
  const datos0 = await csvMultilinea_(ID.SITE, 'Reporte');
  if (!datos0) return { error: 'sin acceso a la hoja Reporte' };
  const h = filaEncabezados(datos0, 'PREGUNTA');
  if (!h) return { error: 'en la hoja Reporte no encuentro la columna PREGUNTA' };
  const cols = { area: ['AREA'], pregunta: ['PREGUNTA'], respuesta: ['RESPUESTA'], estado: ['ESTADO'], accion: ['ACCION'], act: ['ACTUALIZADO'] };
  const r = { filas: datos0.slice(h.idx + 1), c: {} };
  Object.keys(cols).forEach(function (k) { r.c[k] = colPor(h.fila, cols[k]); });
  if (r.c.pregunta < 0 || r.c.respuesta < 0) return { error: 'en la hoja Reporte faltan las columnas PREGUNTA o RESPUESTA' };
  const cel = function (f, k) { return r.c[k] >= 0 ? String(f[r.c[k]] || '').trim() : ''; };
  const tipo = function (e) { return e.indexOf('\u274C') !== -1 ? 'bad' : (e.indexOf('\u26A0') !== -1 ? 'warn' : (e.indexOf('\u2705') !== -1 ? 'ok' : '')); };
  const filas = [];
  let pasos = [], pasosTipo = '', act = '';
  r.filas.forEach(function (f) {
    const pregunta = cel(f, 'pregunta'), respuesta = cel(f, 'respuesta');
    if (!pregunta && !respuesta) return;
    const a = cel(f, 'act'); if (a > act) act = a;
    const area = cel(f, 'area');
    if (/^acci/i.test(area)) { pasos = respuesta.split(/\n+/).map(function (x) { return x.trim(); }).filter(Boolean); pasosTipo = tipo(cel(f, 'estado')); return; }
    filas.push({ area: area, pregunta: pregunta, respuesta: respuesta, estado: tipo(cel(f, 'estado')), accion: cel(f, 'accion') });
  });
  const cuenta = { ok: 0, warn: 0, bad: 0 };
  filas.forEach(function (x) { if (cuenta[x.estado] !== undefined) cuenta[x.estado]++; });
  const datos = { filas: filas, pasos: pasos, pasosTipo: pasosTipo, cuenta: cuenta, actualizado: act, hora: new Date().toISOString(), cache: false };
  _reporteCache = { t: ahora, datos: datos };
  return datos;
}

let _resumenCache = { t: 0, datos: null };
async function resumenMonitores_() {
  const ahora = Date.now();
  if (_resumenCache.datos && ahora - _resumenCache.t < 90000) return Object.assign({ cache: true }, _resumenCache.datos);
  const correr = async function (id, fn, extraer) {
    const chatId = 'web:res-' + id + '-' + Math.random().toString(36).slice(2, 8);
    try {
      await fn(chatId);
      const msgs = (_webBuffer.get(chatId) || []).map(function (m) { return String(m).replace(/<[^>]+>/g, ''); });
      return extraer(msgs);
    } catch (e) {
      console.error('resumen ' + id + ': ' + e.message);
      return null;
    } finally { _webBuffer.delete(chatId); }
  };
  const num = function (msgs, re) {
    for (const m of msgs) { const x = m.match(re); if (x) return parseInt(x[1], 10); }
    return undefined;
  };
  const hayError = function (msgs) { return msgs.some(function (m) { return m.indexOf('\u274C') === 0; }); };
  const [kil, sob, err] = await Promise.all([
    correr('k', function (c) { return cmdKillers(c, ''); }, function (msgs) {
      if (hayError(msgs)) return null;
      if (msgs.some(function (m) { return /^\S*\s*Sin killers/.test(m); })) return { vigentes: 0, porIniciar: 0 };
      const vig = num(msgs, /vigentes?\s+(\d+)/i), ini = num(msgs, /por iniciar\s+(\d+)/i);
      if (vig === undefined && ini === undefined) return null;
      return { vigentes: vig || 0, porIniciar: ini || 0 };
    }),
    correr('s', function (c) { return cmdSobreventa(c, ''); }, function (msgs) {
      if (hayError(msgs)) return null;
      if (msgs.some(function (m) { return m.indexOf('Sin sobreventas') !== -1; })) return 0;
      const n = num(msgs, /(\d+) registros/); return n === undefined ? null : n;
    }),
    correr('e', function (c) { return cmdPreciosErroneos(c, 'hoy'); }, function (msgs) {
      if (hayError(msgs)) return null;
      if (msgs.some(function (m) { return m.indexOf('Sin alertas de precios') !== -1; })) return 0;
      const n = num(msgs, /(\d+) alertas/); return n === undefined ? null : n;
    })
  ]);
  const datos = {
    killersVigentes: kil ? kil.vigentes : null,
    killersPorIniciar: kil ? kil.porIniciar : null,
    sobreventa: sob,
    erroneosHoy: err,
    hora: new Date().toISOString()
  };
  _resumenCache = { t: ahora, datos: datos };
  return Object.assign({ cache: false }, datos);
}


async function enviar(chatId,texto){
  // Si es petición de la app web, acumular en buffer y NO mandar a Telegram
  if (String(chatId).indexOf('web:') === 0) {
    if (!_webBuffer.has(chatId)) _webBuffer.set(chatId, []);
    _webBuffer.get(chatId).push(texto);
    return;
  }
  const partes = partirTexto_(String(texto), 3900);
  for (const parte of partes) {
    try{await fetch(TELEGRAM_API+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chatId,text:parte,parse_mode:'HTML'})});}
    catch(e){console.error('enviar:',e.message);}
  }
}
// Telegram corta a 4096 caracteres: partir por líneas.
function partirTexto_(t, max) {
  if (t.length <= max) return [t];
  const out = []; let cur = '';
  t.split('\n').forEach(function (l) {
    if (cur && (cur + '\n' + l).length > max) { out.push(cur); cur = l.slice(0, max); }
    else cur = cur ? cur + '\n' + l : l.slice(0, max);
  });
  if (cur) out.push(cur);
  return out;
}
async function wa_send(chatId,msg){
  const u=USUARIOS[chatId];
  if(u){await callMeBot(u.tel,u.key,msg);}
  else{await Promise.all(WHATSAPP.map(function(d){return callMeBot(d.tel,d.key,msg);}));}
}
async function callMeBot(tel,key,msg){
  try{await fetch('https://api.callmebot.com/whatsapp.php?phone='+tel+'&text='+encodeURIComponent(msg)+'&apikey='+key);}
  catch(e){console.error('callMeBot:',e.message);}
}