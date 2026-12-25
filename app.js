'use strict';

/* ============================================================
   Configuración
   ============================================================ */
const STORAGE_KEY = 'comics-pwa-v1';           // no cambiar: es donde ya están tus datos
const DATA_VERSION = 2;
const COLORS = ['#FFD23F', '#FF6B9A', '#4FE0C0', '#6FA2FF', '#B48CFF', '#FF9A4D'];
const MAX_PAGES = 50;                          // páginas de Metron por serie
const AUTO_REFRESH_MS = 24 * 60 * 60 * 1000;   // auto-actualizar series activas una vez al día
const DORMANT_REFRESH_MS = 7 * AUTO_REFRESH_MS; // series sin números nuevos: una vez por semana
const DORMANT_AFTER_DAYS = 180;                // sin nada nuevo en este tiempo = serie parada
const FETCH_TIMEOUT_MS = 15000;
const PARALLEL_REFRESHES = 3;
// Metron garantiza 20 peticiones por minuto (a veces deja más) y 5.000 al día.
const QUOTA_KEY = 'comics-pwa-cuota';
const QUOTA_WINDOW_MS = 62 * 1000;             // un minuto y un margen
const QUOTA_MAX = 20;
const QUOTA_MAX_AUTO = 16;                     // deja hueco para buscar o añadir mientras se actualiza
const QUOTA_RETRIES = 2;                       // reintentos tras un corte de Metron (429)
const LONG_WAIT_MS = 2 * 60 * 1000;            // esperas mayores no se hacen en silencio
const LONG_PAUSE_MS = 15 * 60 * 1000;          // pausa si Metron sigue cortando tras los reintentos
const TABS = ['lib', 'miss', 'cal', 'add', 'set'];
const SORTS = {
  next: 'Próximo lanzamiento',
  unread: 'Pendientes de leer',
  az: 'A–Z',
  added: 'Recién añadidas',
};

/* ============================================================
   Estado
   ============================================================ */
let state = loadState();
const now = new Date();
const ui = {
  tab: 'lib',
  openId: null,           // serie abierta en la biblioteca
  sheet: null,            // "serieId:numeroId" de la hoja inferior
  quick: false,           // modo rápido en la ficha de serie
  month: { y: now.getFullYear(), m: now.getMonth() },
  selectedDay: null,
  libScroll: 0,
  searchResults: [],
  refreshing: false,
  progress: null,         // { done, total } mientras se actualizan varias series
  unpainted: false,       // hay series actualizadas que aún no se han pintado
  lastOpened: null,       // última serie abierta (para la animación de vuelta)
  pop: null,              // elemento que debe rebotar en el próximo pintado
};

function defaultState() {
  return { api: '', v: DATA_VERSION, series: [], sort: 'next', filter: 'all', lastExport: 0 };
}

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && Array.isArray(saved.series)) return normalizeState(saved);
  } catch (e) { /* datos corruptos: se empieza de cero */ }
  return defaultState();
}

function normalizeState(raw) {
  const s = { ...defaultState(), ...raw, v: DATA_VERSION };
  if (!SORTS[s.sort]) s.sort = 'next';
  if (!['all', 'follow', 'paused'].includes(s.filter)) s.filter = 'all';
  s.series = s.series
    .filter(x => x && x.id != null)
    .map(x => ({ follow: true, issues: [], img: '', synced: 0, ...x, issues: Array.isArray(x.issues) ? x.issues : [] }));
  return s;
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    toast('No se pudo guardar: el almacenamiento está lleno o bloqueado');
  }
}

/* ============================================================
   Utilidades
   ============================================================ */
const $ = sel => document.querySelector(sel);
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ESCAPES[c]);

const isoDate = d =>
  d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const today = () => isoDate(new Date());
const toDate = iso => new Date(iso + 'T00:00:00');
const fmtLong = iso => toDate(iso).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtShort = iso => toDate(iso).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });

const fmtDay = iso => toDate(iso).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
const cap = str => str.charAt(0).toUpperCase() + str.slice(1);
const daysUntil = iso => Math.round((toDate(iso) - toDate(today())) / 864e5);

/** Cuenta atrás para el bocadillo: «Sale en 3 días», o versión corta «3 días». */
function countdown(issue, short) {
  const d = daysUntil(issue.date);
  const ap = issue.approx ? '~' : '';
  if (d <= 0) return short ? 'Hoy' : 'Sale hoy';
  if (d === 1) return short ? 'Mañana' : 'Sale mañana';
  return short ? `${ap}${d} días` : `Sale en ${ap}${d} días`;
}

/** Fecha de un número, con "~" si es la de portada (aproximada). */
const issueDate = (issue, long) =>
  issue.date ? (issue.approx ? '~' : '') + (long ? fmtLong(issue.date) : fmtShort(issue.date)) : 'Sin fecha';

/** Compara números de cómic ("1", "10", "1.MU", "½"...) de forma natural. */
const byNumber = (a, b) => String(a.n).localeCompare(String(b.n), 'es', { numeric: true });
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

const issueKey = (series, issue) => series.id + ':' + issue.id;
const findSeries = id => state.series.find(s => String(s.id) === String(id));
function findIssue(key) {
  if (!key) return null;
  const [sid, iid] = String(key).split(':');
  const series = findSeries(sid);
  const issue = series && series.issues.find(i => String(i.id) === iid);
  return issue ? { series, issue } : null;
}

const isReleased = (issue, t = today()) => !issue.date || issue.date <= t;

function seriesStats(series) {
  const t = today();
  const released = series.issues.filter(i => isReleased(i, t));
  const read = series.issues.filter(i => i.read).length;
  const upcoming = series.issues.filter(i => i.date && i.date > t).sort(byDate);
  const nextOut = series.issues.filter(i => i.date && i.date >= t).sort(byDate)[0] || null;
  return {
    total: series.issues.length,
    released: released.length,
    own: series.issues.filter(i => i.own).length,
    read,
    unread: released.filter(i => !i.read).length,
    upcoming: upcoming.length,
    next: nextOut,
    progress: released.length ? Math.min(1, read / released.length) : 0,
  };
}

function pickColor() {
  const used = new Map(COLORS.map(c => [c, 0]));
  state.series.forEach(s => used.has(s.color) && used.set(s.color, used.get(s.color) + 1));
  return COLORS.reduce((best, c) => (used.get(c) < used.get(best) ? c : best), COLORS[0]);
}

/** Portadas que ya se han cargado en esta sesión: se pintan al instante, sin lazy ni fundido. */
const loadedCovers = new Set();

function cover(img, name, color, inner = '', opts = {}) {
  let imgHtml = '';
  if (img) {
    imgHtml = loadedCovers.has(img)
      ? `<img src="${esc(img)}" alt="" decoding="sync" referrerpolicy="no-referrer">`
      : `<img src="${esc(img)}" alt="" loading="lazy" decoding="async" class="fade" referrerpolicy="no-referrer">`;
  }
  const vt = opts.vt ? `;view-transition-name:${opts.vt}` : '';
  return `<span class="cv${opts.pop ? ' pop' : ''}" style="--c:${esc(color)}${vt}"><b>${esc(name)}</b>${imgHtml}${inner}</span>`;
}

/** La portada desenfocada que ilumina el fondo de una pantalla. */
function backdrop(img, color) {
  return `<span class="backdrop" style="--c:${esc(color)}" aria-hidden="true">${
    img ? `<img src="${esc(img)}" alt="" decoding="async" referrerpolicy="no-referrer">` : ''}</span>`;
}

function toast(text, action) {
  const box = $('#msg');
  box.textContent = text;
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'btn sm';
    btn.style.marginLeft = '10px';
    btn.style.color = 'var(--ink)';
    btn.textContent = action.label;
    btn.onclick = () => { box.hidden = true; action.run(); };
    box.append(btn);
  }
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (box.hidden = true), action ? 7000 : 4000);
}

/* ============================================================
   API (Worker → Metron)
   ============================================================ */
const apiBase = () => state.api.replace(/\/+$/, '');

/** Error con un código para saber de dónde viene el fallo (http, 'net', 'timeout'...). */
class ApiError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** Explica en lenguaje claro qué significa cada código de error de Metron/Worker. */
function httpReason(status) {
  const known = {
    400: 'Metron no entendió la petición',
    401: 'Metron rechaza el token. Revísalo en el Worker de Cloudflare',
    403: 'Metron rechaza el token o ha bloqueado el acceso. Revísalo en el Worker',
    404: 'Metron ya no encuentra esta serie (puede haberse borrado o fusionado con otra)',
    429: 'Metron ha cortado por hacer demasiadas peticiones. La app lo reintentará sola en unos minutos',
  };
  const text = known[status] || (status >= 500
    ? 'Fallo en el servidor de Metron o en el Worker. Suele ser temporal'
    : 'Respuesta inesperada del servidor');
  return `${text} (error ${status})`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Peticiones del último minuto y pausa pedida por Metron. Se guarda para que recargar no lo ponga a cero. */
function loadQuota() {
  let q = null;
  try { q = JSON.parse(localStorage.getItem(QUOTA_KEY)); } catch (e) { /* se empieza de cero */ }
  const t = Date.now();
  return {
    hits: (q && Array.isArray(q.hits) ? q.hits : []).filter(h => h <= t && t - h < QUOTA_WINDOW_MS),
    until: (q && q.until) || 0,
  };
}

function saveQuota(q) {
  try { localStorage.setItem(QUOTA_KEY, JSON.stringify(q)); } catch (e) { /* sin espacio: solo se pierde el ritmo */ }
}

function pauseQuota(ms) {
  const q = loadQuota();
  q.until = Math.max(q.until, Date.now() + ms);
  saveQuota(q);
}

/** Espera a que haya hueco en el cupo de Metron y lo reserva. `auto`: petición que no ha pedido el usuario. */
async function takeTurn(auto) {
  const max = auto ? QUOTA_MAX_AUTO : QUOTA_MAX;
  let warned = false;
  for (;;) {
    const q = loadQuota();
    const t = Date.now();
    const paused = q.until - t;
    if (paused > LONG_WAIT_MS) {
      const at = new Date(q.until).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      throw new ApiError(`Metron ha agotado el cupo de peticiones. Se podrá seguir a partir de las ${at}`, 429);
    }
    const full = q.hits.length >= max ? q.hits[q.hits.length - max] + QUOTA_WINDOW_MS - t : 0;
    const wait = Math.max(paused, full);
    if (wait <= 0) {
      q.hits.push(t);
      saveQuota(q);
      return;
    }
    if (auto && ui.unpainted) render();             // se aprovecha la espera para enseñar lo ya actualizado
    if (!auto && !warned && wait > 2000) {
      warned = true;
      toast(`Metron limita las peticiones por minuto. Sigo solo en ${Math.ceil(wait / 1000)} s`);
    }
    await sleep(wait + 50);
  }
}

/** Pide datos a Metron respetando su cupo; si aun así corta, espera y reintenta sin molestar. */
async function api(path, base = apiBase(), auto = false) {
  for (let attempt = 0; ; attempt++) {
    if (base) await takeTurn(auto);
    try {
      return await request(path, base);
    } catch (e) {
      if (e.code !== 429) throw e;
      const last = attempt >= QUOTA_RETRIES;
      pauseQuota(e.retryAfter || (last ? LONG_PAUSE_MS : QUOTA_WINDOW_MS));
      if (last) throw e;
    }
  }
}

async function request(path, base) {
  if (!base) throw new ApiError('Falta la URL del Worker en Ajustes', 'config');
  if (!navigator.onLine) throw new ApiError('El móvil no tiene conexión a internet', 'offline');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(base + path, { signal: ctrl.signal });
    if (!res.ok) {
      const err = new ApiError(httpReason(res.status), res.status);
      // Solo se puede leer si el Worker deja pasar la cabecera; si no, se usa una espera fija.
      const secs = Number(res.headers.get('Retry-After'));
      if (secs > 0) err.retryAfter = (secs + 1) * 1000;
      throw err;
    }
    return await res.json();
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.name === 'AbortError') throw new ApiError(`Metron no respondió en ${FETCH_TIMEOUT_MS / 1000} s (suele estar saturado)`, 'timeout');
    if (e instanceof TypeError) throw new ApiError('No se pudo contactar con el Worker: conexión inestable, Worker caído o URL incorrecta', 'net');
    if (e instanceof SyntaxError) throw new ApiError('El Worker devolvió una respuesta que no se puede leer', 'bad');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllPages(path, auto) {
  let items = [];
  let pages = 0;
  while (path && pages < MAX_PAGES) {
    const data = await api(path, undefined, auto);
    items = items.concat(data.results || []);
    pages++;
    if (data.next) {
      const u = new URL(data.next);
      path = u.pathname.replace(/^\/api/, '') + u.search;
    } else {
      path = null;
    }
  }
  return { items, truncated: !!path };
}

async function refreshSeries(series, auto = false) {
  let result;
  try {
    result = await fetchAllPages(`/series/${series.id}/issue_list/`, auto);
  } catch (e) {
    // Se guarda el motivo para enseñarlo en la Biblioteca.
    series.err = { msg: e.message, code: e.code || '', at: Date.now() };
    throw e;
  }
  delete series.err;
  const { items, truncated } = result;
  const previous = new Map(series.issues.map(i => [String(i.id), i]));
  const fresh = items.map(it => {
    const prev = previous.get(String(it.id));
    previous.delete(String(it.id));
    return {
      id: it.id,
      n: String(it.number ?? ''),
      date: it.store_date || it.cover_date || '',
      approx: !it.store_date && !!it.cover_date,
      img: it.image || '',
      own: !!(prev && prev.own),
      read: !!(prev && prev.read),
    };
  });
  // Si Metron deja de listar un número que ya tenías o habías leído, no se pierde.
  previous.forEach(i => { if (i.own || i.read) fresh.push(i); });
  series.issues = fresh;
  const firstWithCover = fresh.slice().sort(byNumber).find(i => i.img);
  series.img = firstWithCover ? firstWithCover.img : '';
  series.truncated = truncated;
  series.synced = Date.now();
}

/** Fallos pasajeros: merece la pena otro intento al final de la cola. */
const isTransient = code => code === 'timeout' || code === 'net' || code >= 500;

async function refreshMany(list) {
  const errors = [];
  const queue = list.slice();
  const retried = new Set();
  let stop = null;   // si Metron corta o no hay red, no se siguen gastando peticiones
  ui.progress = { done: 0, total: list.length };
  paintProgress();
  async function worker() {
    while (queue.length) {
      const series = queue.shift();
      // La cola puede durar minutos: la serie puede haberse quitado o pausado mientras tanto.
      if (state.series.includes(series) && series.follow) {
        if (stop) {
          series.err = { msg: 'No se llegó a intentar: ' + stop, code: 'skip', at: Date.now() };
          errors.push(series.err);
        } else {
          try {
            await refreshSeries(series, true);
            ui.unpainted = true;
          } catch (e) {
            if (isTransient(e.code) && !retried.has(series)) {
              retried.add(series);
              queue.push(series);
              continue;
            }
            errors.push(e);
            if (e.code === 429) stop = 'Metron ya había cortado por exceso de peticiones';
            else if (e.code === 'offline' || e.code === 'config') stop = e.message.charAt(0).toLowerCase() + e.message.slice(1);
          }
          saveState();                                // si se cierra la app, la próxima vez sigue por donde iba
        }
      }
      ui.progress.done++;
      paintProgress();
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_REFRESHES, list.length) }, worker));
  ui.progress = null;
  saveState();
  return errors;
}

/** ¿Toca actualizar esta serie sola? Las paradas se miran menos y las que fallaron, cuanto antes. */
function isStale(series) {
  const since = ts => Date.now() - (ts || 0);
  if (series.err) return series.err.code !== 404 || since(series.err.at) >= AUTO_REFRESH_MS;
  const newest = series.issues.reduce((max, i) => (i.date > max ? i.date : max), '');
  const dormant = newest && daysUntil(newest) < -DORMANT_AFTER_DAYS;
  return since(series.synced) >= (dormant ? DORMANT_REFRESH_MS : AUTO_REFRESH_MS);
}

const progressText = () => (ui.progress ? `Actualizando ${ui.progress.done} de ${ui.progress.total}…` : 'Actualizando…');

/** Cambia solo el texto del progreso, sin repintar la pantalla. */
function paintProgress() {
  document.querySelectorAll('[data-progress]').forEach(el => { el.textContent = progressText(); });
  if (ui.refreshing) $('#refresh-all').textContent = progressText();
}

/** Si Metron ha impuesto una pausa larga, la actualización se reanuda sola al terminar. */
function resumeAfterPause() {
  clearTimeout(resumeAfterPause.timer);
  const wait = loadQuota().until - Date.now();
  if (wait > 0) resumeAfterPause.timer = setTimeout(() => refreshAll(true), Math.min(wait + 1000, AUTO_REFRESH_MS));
}

/** Series seguidas cuya última actualización falló. */
const failedSeries = () => state.series.filter(s => s.follow && s.err);

async function refreshAll(quiet, onlyFailed) {
  if (ui.refreshing) return;
  if (quiet) {
    if (!state.api || !navigator.onLine) return;     // al volver la conexión se intenta otra vez
    if (loadQuota().until - Date.now() > LONG_WAIT_MS) { resumeAfterPause(); return; }
  }
  const list = state.series.filter(s => s.follow && (onlyFailed
    ? s.err
    : !quiet || isStale(s)));
  if (!list.length) {
    if (!quiet) toast('No hay series seguidas que actualizar');
    return;
  }
  ui.refreshing = true;
  render();
  const errors = await refreshMany(list);
  ui.refreshing = false;
  if (errors.some(e => e.code === 429)) resumeAfterPause();
  render();
  const truncated = list.filter(s => s.truncated).length;
  if (errors.length) {
    const n = errors.length;
    toast(n === 1 ? '1 serie no se pudo actualizar. Tienes el motivo en Biblioteca'
      : `${n} de ${list.length} series no se pudieron actualizar. Tienes los motivos en Biblioteca`);
  }
  else if (truncated) toast(`${truncated} serie(s) tienen tantos números que no se cargaron todos`);
  else if (!quiet) toast(onlyFailed ? 'Todas las series se han actualizado' : 'Fechas actualizadas');
}

/** Hace cuánto pasó algo, en corto: «hace 5 min», «hace 3 h», «hace 2 d». */
function ago(ts) {
  const min = Math.round((Date.now() - ts) / 6e4);
  if (min < 1) return 'ahora mismo';
  if (min < 60) return `hace ${min} min`;
  if (min < 1440) return `hace ${Math.round(min / 60)} h`;
  return `hace ${Math.round(min / 1440)} d`;
}

/* ============================================================
   Navegación (con historial: el botón atrás de Android funciona)
   ============================================================ */
const navSnapshot = () => ({ tab: ui.tab, openId: ui.openId, sheet: ui.sheet });

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Ejecuta un cambio de vista con transición animada si el navegador la soporta. */
function withTransition(update) {
  if (!document.startViewTransition || reduceMotion.matches) { update(); return; }
  document.startViewTransition(update);
}

function clearCoverNames() {
  document.querySelectorAll('.cv').forEach(c => c.style.removeProperty('view-transition-name'));
}

function navigate(changes, fromCover) {
  const big = 'tab' in changes || 'openId' in changes;
  const apply = () => {
    if (changes.openId && !ui.openId) ui.libScroll = window.scrollY;
    if (changes.openId) ui.lastOpened = changes.openId;
    Object.assign(ui, changes);
    history.pushState(navSnapshot(), '');
    render();
    if ('tab' in changes || changes.openId) window.scrollTo(0, 0);
  };
  if (!big) { apply(); return; }
  clearCoverNames();
  if (fromCover) fromCover.style.viewTransitionName = 'hero-cover';
  withTransition(apply);
}

window.addEventListener('popstate', e => {
  const st = e.state || {};
  const next = {
    tab: TABS.includes(st.tab) ? st.tab : 'lib',
    openId: st.openId && findSeries(st.openId) ? st.openId : null,
    sheet: st.sheet && findIssue(st.sheet) ? st.sheet : null,
  };
  const wasOpen = ui.openId;
  const hadSheet = ui.sheet;
  const big = next.tab !== ui.tab || String(next.openId) !== String(ui.openId);
  const apply = () => {
    Object.assign(ui, next);
    if (!ui.openId) ui.quick = false;
    render();
    if (wasOpen && !ui.openId) window.scrollTo(0, ui.libScroll);
  };
  if (big) {
    clearCoverNames();
    const heroCover = document.querySelector('.hero .cv');
    if (heroCover && wasOpen && !next.openId && next.tab === 'lib') heroCover.style.viewTransitionName = 'hero-cover';
    withTransition(apply);
  } else {
    apply();
  }
  if (hadSheet && !next.sheet) restoreFocus(hadSheet);
});

/** Cierra la capa superior usando el historial si fue abierta con navigate(). */
function goBack(fallback) {
  const st = history.state || {};
  const matches = fallback === 'sheet' ? !!st.sheet : !!st.openId && !st.sheet;
  if (matches) { history.back(); return; }
  if (fallback === 'sheet') ui.sheet = null; else ui.openId = null;
  history.replaceState(navSnapshot(), '');
  render();
}

function restoreFocus(key) {
  const el = document.querySelector(`[data-issue="${CSS.escape(key)}"]`);
  if (el) el.focus({ preventScroll: true });
}

/* ============================================================
   Biblioteca
   ============================================================ */
function sortedSeries() {
  let list = state.series.slice();
  if (state.filter === 'follow') list = list.filter(s => s.follow);
  if (state.filter === 'paused') list = list.filter(s => !s.follow);
  const name = (a, b) => a.name.localeCompare(b.name, 'es');
  const stats = new Map(list.map(s => [s, seriesStats(s)]));
  switch (state.sort) {
    case 'az': return list.sort(name);
    case 'added': return list.reverse();
    case 'unread': return list.sort((a, b) => stats.get(b).unread - stats.get(a).unread || name(a, b));
    default: return list.sort((a, b) => {
      const na = a.follow && stats.get(a).next, nb = b.follow && stats.get(b).next;
      if (na && nb) return byDate(na, nb) || name(a, b);
      if (na) return -1;
      if (nb) return 1;
      return name(a, b);
    });
  }
}

function toBuy() {
  const t = today();
  const out = [];
  state.series.forEach(series =>
    series.issues.forEach(issue => { if (!issue.own && issue.date && issue.date <= t) out.push({ series, issue }); }));
  return out.sort((a, b) => byDate(b.issue, a.issue));
}

/** Pestaña «Faltan»: lo ya publicado que no tienes, agrupado por serie. */
function renderMissing() {
  const el = $('#v-miss');
  const buy = toBuy();
  if (!buy.length) {
    el.innerHTML = `<h1>Te faltan</h1><div class="empty"><span class="bubble big">¡Al día!</span>
      <p class="mu">Tienes todos los números publicados de tus series.</p></div>`;
    return;
  }
  // toBuy() ya viene del más reciente al más antiguo: el primer número de cada serie marca su orden.
  const groups = new Map();
  buy.forEach(({ series, issue }) => {
    if (!groups.has(series)) groups.set(series, []);
    groups.get(series).push(issue);
  });
  const intro = buy.length === 1 ? '1 número ya publicado que aún no tienes.' : `${buy.length} números ya publicados que aún no tienes.`;
  el.innerHTML = `<h1>Te faltan</h1><p class="mu" style="margin:-12px 0 20px">${intro}</p>` +
    [...groups].map(([s, list]) => `<div class="grp" style="--c:${esc(s.color)}">
      <button class="grp-h" data-action="open-series" data-id="${esc(s.id)}"><span class="t">${esc(s.name)}</span>
        <span class="mu">${list.length === 1 ? '1 número' : list.length + ' números'}${s.follow ? '' : ' · pausada'}</span></button>
      ${list.sort(byNumber).map(issue => {
        const key = issueKey(s, issue);
        return `<div class="mrow"><button class="li" data-action="open-issue" data-issue="${esc(key)}">
          ${cover(issue.img || s.img, '#' + issue.n, s.color)}
          <span><span class="t">#${esc(issue.n)}</span><span class="mu blk">Salió ${issueDate(issue, true)}</span></span></button>
          <button class="btn sm" data-action="have" data-issue="${esc(key)}">Lo tengo</button></div>`;
      }).join('')}</div>`).join('');
}

/** Aviso con las series que no se han podido actualizar y el porqué. */
function renderFailures() {
  const bad = failedSeries();
  if (!bad.length) return '';
  const title = bad.length === 1 ? '1 serie no se ha podido actualizar' : `${bad.length} series no se han podido actualizar`;
  const busy = ui.refreshing ? ' disabled' : '';
  return `<details class="alert"><summary><span class="alert-i" aria-hidden="true">!</span>${title}</summary>
    ${bad.map(s => `<div class="alert-row"><div>
        <span class="t">${esc(s.name)}</span>
        <p>${esc(s.err.msg)}</p>
        <span class="mu blk">Falló ${ago(s.err.at)}${s.synced ? ' · última vez bien ' + ago(s.synced) : ''}</span></div>
      <button class="btn sm" data-action="retry" data-id="${esc(s.id)}"${busy}>Reintentar</button></div>`).join('')}
    ${bad.length > 1 ? `<button class="btn sm" data-action="retry" data-id="all"${busy}>${ui.refreshing ? 'Reintentando…' : 'Reintentar todas'}</button>` : ''}
  </details>`;
}

function renderLibrary() {
  const el = $('#v-lib');
  const series = ui.openId && findSeries(ui.openId);
  if (!series) {
    ui.openId = null;
    el.innerHTML = renderShelf();
    return;
  }
  el.innerHTML = renderSeriesDetail(series);
}

/** El próximo número que sale entre las series que sigues. */
function featuredRelease() {
  const t = today();
  let best = null;
  state.series.forEach(series => {
    if (!series.follow) return;
    series.issues.forEach(issue => {
      if (issue.date && issue.date >= t && (!best || issue.date < best.issue.date)) best = { series, issue };
    });
  });
  return best;
}

/** Series empezadas con el siguiente número publicado por leer, las más recientes primero. */
function continueReading() {
  const out = [];
  state.series.forEach(series => {
    const read = series.issues.filter(i => i.read);
    if (!read.length) return;
    const released = series.issues.filter(i => isReleased(i)).sort(byNumber);
    let lastRead = -1;
    released.forEach((i, k) => { if (i.read) lastRead = k; });
    const next = released.slice(lastRead + 1).find(i => !i.read) || released.find(i => !i.read);
    if (!next) return;
    out.push({ series, issue: next, last: Math.max(0, ...read.map(i => i.readAt || 0)) });
  });
  return out.sort((a, b) => b.last - a.last);
}

function readingStats() {
  const month = today().slice(0, 7);
  let total = 0, thisMonth = 0, upToDate = 0;
  state.series.forEach(s => {
    const st = seriesStats(s);
    total += st.read;
    if (st.released && !st.unread) upToDate++;
    s.issues.forEach(i => { if (i.read && i.readAt && isoDate(new Date(i.readAt)).slice(0, 7) === month) thisMonth++; });
  });
  return { total, thisMonth, upToDate };
}

function renderShelf() {
  if (!state.series.length) {
    return `<h1>Biblioteca</h1><div class="empty">
      <span class="bubble big">¡Empieza tu colección!</span>
      <p class="mu" style="margin-bottom:18px">Busca una serie para seguir sus lanzamientos y marcar lo que lees.</p>
      <button class="btn pri" data-action="go-add">Buscar series</button></div>`;
  }
  const feat = featuredRelease();
  const stats = readingStats();
  const cont = continueReading();
  let html = '';

  if (feat) {
    const { series: s, issue: i } = feat;
    const img = i.img || s.img;
    html += `<div class="feat-wrap">${backdrop(img, s.color)}<h1>Biblioteca</h1>
      <div class="feat" style="--c:${esc(s.color)}">
        <button class="feat-cover" data-action="open-series" data-id="${esc(s.id)}" aria-label="Ver ${esc(s.name)}">${cover(img, s.name + ' #' + i.n, s.color)}</button>
        <div class="feat-info">
          <span class="bubble big">${countdown(i)}</span>
          <h2>${esc(s.name)} #${esc(i.n)}</h2>
          <p class="mu">${cap(fmtDay(i.date))}${i.approx ? ', fecha aproximada' : ''}</p>
          <button class="btn pri sm" data-action="open-series" data-id="${esc(s.id)}">Ver serie</button>
        </div>
      </div></div>`;
  } else {
    html += '<h1>Biblioteca</h1>';
  }

  if (ui.refreshing) html += `<p class="mu" style="margin:0 0 16px" data-progress>${progressText()}</p>`;
  html += renderFailures();

  if (stats.total) {
    html += `<div class="stats">
      <div><strong>${stats.total}</strong><span>leídos</span></div>
      <div><strong>${stats.thisMonth}</strong><span>este mes</span></div>
      <div><strong>${stats.upToDate}</strong><span>${stats.upToDate === 1 ? 'serie al día' : 'series al día'}</span></div></div>`;
  }

  if (cont.length) {
    html += `<h2>Continuar leyendo</h2><div class="rail">${cont.map(({ series, issue }) =>
      `<button class="up" data-action="open-issue" data-issue="${esc(issueKey(series, issue))}">
        ${cover(issue.img || series.img, series.name + ' #' + issue.n, series.color)}
        <span class="n">${esc(series.name)}</span><span class="mu blk">Siguiente: #${esc(issue.n)}</span></button>`).join('')}</div>`;
  }

  html += `<h2 style="margin-top:${cont.length ? 4 : 22}px">Series (${state.series.length})</h2>`;

  const filters = { all: 'Todas', follow: 'Siguiendo', paused: 'Pausadas' };
  html += `<div class="tools">
    ${Object.entries(filters).map(([k, v]) =>
      `<button class="chip ${state.filter === k ? 'on' : ''}" data-action="filter" data-filter="${k}" aria-pressed="${state.filter === k}">${v}</button>`).join('')}
    <select id="sort" aria-label="Ordenar">${Object.entries(SORTS).map(([k, v]) =>
      `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
  </div>`;

  const list = sortedSeries();
  if (!list.length) return html + '<p class="mu">No hay series con este filtro.</p>';
  return html + `<div class="shelf">${list.map(s => {
    const st = seriesStats(s);
    const bubble = (st.next && s.follow ? `<span class="bubble">${countdown(st.next, true)}</span>` : '')
      + (s.follow && s.err ? '<span class="err-dot" title="No se pudo actualizar">!</span>' : '');
    const sub = s.follow
      ? `${st.read} de ${st.released} leídos`
      : `Pausada, ${st.read} de ${st.released} leídos`;
    const vt = String(s.id) === String(ui.lastOpened) ? 'hero-cover' : '';
    return `<button class="bk${s.follow ? '' : ' paused'}" style="--c:${esc(s.color)}" data-action="open-series" data-id="${esc(s.id)}">
      ${cover(s.img, s.name, s.color, bubble, { vt })}
      <span class="t">${esc(s.name)}</span><span class="mu blk">${sub}</span>
      <span class="pg"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span></button>`;
  }).join('')}</div>`;
}

function renderSeriesDetail(s) {
  const st = seriesStats(s);
  const issues = s.issues.slice().sort((a, b) => byNumber(b, a));
  const tile = i => {
    const key = issueKey(s, i);
    const pill = i.read ? '<em class="pill ok">Leído</em>' : i.own ? '<em class="pill">Tengo</em>' : '';
    const label = `#${i.n}, ${i.read ? 'leído' : i.own ? 'lo tienes' : 'no lo tienes'}`;
    return `<button class="is${i.own ? '' : ' miss'}" data-action="issue-tile" data-issue="${esc(key)}" aria-label="${esc(label)}">
      ${cover(i.img, s.name + ' #' + i.n, s.color, pill, { pop: ui.pop === key })}<span class="n">#${esc(i.n)}</span><span class="mu blk">${issueDate(i)}</span></button>`;
  };
  const facts = [
    s.year ? `Desde ${esc(s.year)}.` : '',
    `Tienes ${st.own} y has leído ${st.read} de ${st.released}.`,
  ].join(' ');
  const c = esc(s.color);
  return `<div class="series" style="--c:${c};--acc:${c}">${backdrop(s.img, s.color)}
    <button class="back" data-action="back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>Biblioteca</button>
    <div class="hero">
      ${cover(s.img, s.name, s.color, '', { vt: 'hero-cover' })}
      <h1>${esc(s.name)}</h1>
      <p class="mu">${facts}</p>
      <span class="pg"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span>
      ${st.next && s.follow ? `<span class="bubble big">${countdown(st.next)} el #${esc(st.next.n)}</span>` : ''}
      <button class="switch" role="switch" aria-checked="${!!s.follow}" data-action="toggle-follow"><span class="tr"></span>Seguir novedades</button>
    </div>
    <div class="actions">
      <button class="btn" data-action="refresh-series">Actualizar</button>
      <button class="btn ${ui.quick ? 'on' : ''}" data-action="toggle-quick" aria-pressed="${ui.quick}">Modo rápido</button>
      <button class="btn" data-action="remove-series">Quitar</button>
    </div>
    ${s.err ? `<div class="alert open"><span class="t">No se pudo actualizar</span><p>${esc(s.err.msg)}</p>
      <span class="mu blk">Falló ${ago(s.err.at)}${s.synced ? ' · última vez bien ' + ago(s.synced) : ''}</span></div>` : ''}
    ${s.truncated ? '<p class="mu warn" style="margin-bottom:14px">Esta serie es muy larga y no se han cargado todos sus números.</p>' : ''}
    ${ui.quick ? '<p class="quickhint">Modo rápido: cada toque en una portada pasa de nada a «Tengo», luego a «Leído» y vuelta a empezar.</p>' : ''}
    ${issues.length ? `<div class="issues">${issues.map(tile).join('')}</div>` : '<p class="mu">Sin números cargados. Pulsa Actualizar.</p>'}
  </div>`;
}

function issueRow({ series, issue }) {
  const future = issue.date && issue.date > today();
  const status = future ? countdown(issue) : issue.read ? 'Leído' : issue.own ? 'Lo tienes' : 'Pendiente';
  return `<button class="li" data-action="open-issue" data-issue="${esc(issueKey(series, issue))}">
    ${cover(issue.img || series.img, '#' + issue.n, series.color)}
    <span><span class="t">${esc(series.name)} #${esc(issue.n)}</span><span class="mu blk">${status}</span></span>
    <span class="r mu">${issueDate(issue)}</span></button>`;
}

/* ============================================================
   Calendario
   ============================================================ */
function releasesByDay() {
  const days = {};
  state.series.forEach(series => {
    if (!series.follow) return;
    series.issues.forEach(issue => { if (issue.date) (days[issue.date] = days[issue.date] || []).push({ series, issue }); });
  });
  return days;
}

function renderCalendar() {
  const days = releasesByDay();
  const { y, m } = ui.month;
  const first = new Date(y, m, 1);
  const offset = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const t = today();

  const upcoming = Object.keys(days).filter(k => k >= t).sort().flatMap(k => days[k]);
  $('#rail').innerHTML = upcoming.length
    ? upcoming.slice(0, 12).map(({ series, issue }) =>
      `<button class="up" data-action="open-issue" data-issue="${esc(issueKey(series, issue))}">
        ${cover(issue.img || series.img, series.name + ' #' + issue.n, series.color, `<span class="bubble">${countdown(issue, true)}</span>`)}
        <span class="n">${esc(series.name)} #${esc(issue.n)}</span><span class="mu blk">${issueDate(issue)}</span></button>`).join('')
    : '<p class="mu" style="padding:0 0 8px">No hay lanzamientos próximos en las series que sigues.</p>';

  const title = first.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
  $('#month-title').textContent = title.charAt(0).toUpperCase() + title.slice(1);

  let html = ['L', 'M', 'X', 'J', 'V', 'S', 'D'].map(d => `<div class="wd" aria-hidden="true">${d}</div>`).join('');
  const cells = Math.ceil((offset + daysInMonth) / 7) * 7;
  for (let i = 0; i < cells; i++) {
    const d = new Date(y, m, 1 - offset + i);
    const key = isoDate(d);
    const list = days[key] || [];
    const cls = ['d', d.getMonth() !== m && 'off', key === t && 'today', key === ui.selectedDay && 'sel'].filter(Boolean).join(' ');
    const dots = list.slice(0, 3).map(e => `<i class="dot${e.issue.own ? ' done' : ''}" style="--c:${esc(e.series.color)}"></i>`).join('')
      + (list.length > 3 ? `<span>+${list.length - 3}</span>` : '');
    const label = fmtLong(key) + (list.length ? `, ${list.length} lanzamiento${list.length > 1 ? 's' : ''}` : '');
    html += `<button class="${cls}" data-action="pick-day" data-day="${key}" aria-label="${label}" aria-pressed="${key === ui.selectedDay}"><span>${d.getDate()}</span><span class="dots">${dots}</span></button>`;
  }
  $('#grid').innerHTML = html;

  const sel = ui.selectedDay;
  $('#daylist').innerHTML = sel
    ? ((days[sel] || []).map(issueRow).join('') || `<p class="mu" style="padding:10px 0">Sin lanzamientos el ${fmtLong(sel)}.</p>`)
    : '';
}

/* ============================================================
   Hoja inferior de un número
   ============================================================ */
function renderSheet() {
  const el = $('#sheet');
  const found = findIssue(ui.sheet);
  if (!found) {
    ui.sheet = null;
    document.body.classList.remove('lock');
    if (el.hidden || !el.innerHTML || reduceMotion.matches) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    if (el.classList.contains('closing')) return;
    el.classList.add('closing');                    // animación de salida
    clearTimeout(renderSheet.timer);
    renderSheet.timer = setTimeout(() => {
      el.classList.remove('closing');
      if (!ui.sheet) { el.hidden = true; el.innerHTML = ''; }
    }, 220);
    return;
  }
  clearTimeout(renderSheet.timer);
  el.classList.remove('closing');
  const { series: s, issue: i } = found;
  const wasOpen = !el.hidden && !!el.querySelector('.sh');
  const still = wasOpen ? ' still' : '';            // sin repetir la subida al repintar
  const c = esc(s.color);
  const future = i.date && i.date > today();
  el.hidden = false;
  document.body.classList.add('lock');
  el.innerHTML = `<div class="bd${still}" data-action="sheet-close"></div>
    <div class="sh${still}" role="dialog" aria-modal="true" aria-label="${esc(s.name)} #${esc(i.n)}" style="--c:${c};--acc:${c}">
      <span class="glow" aria-hidden="true"></span>
      ${cover(i.img || s.img, s.name + ' #' + i.n, s.color)}
      <div>
        <div><h3>${esc(s.name)} #${esc(i.n)}</h3>
          <p class="mu" style="margin-top:4px">${i.date ? cap(fmtDay(i.date)) + (i.approx ? ', fecha aproximada' : '') : 'Sin fecha'}</p></div>
        ${future ? `<span class="bubble" style="align-self:flex-start">${countdown(i)}</span>` : ''}
        <button class="btn ${i.own ? 'on' : ''}${ui.pop === 'own' ? ' pop' : ''}" data-action="sheet-toggle" data-field="own" aria-pressed="${i.own}">Lo tengo</button>
        <button class="btn ${i.read ? 'on' : ''}${ui.pop === 'read' ? ' pop' : ''}" data-action="sheet-toggle" data-field="read" aria-pressed="${i.read}">Leído</button>
        <div class="bulk">
          <p class="mu">Todo hasta el #${esc(i.n)}:</p>
          <div class="row">
            <button class="btn sm" data-action="sheet-bulk" data-field="own">Tengo</button>
            <button class="btn sm" data-action="sheet-bulk" data-field="read">Leído</button>
          </div>
        </div>
        <button class="btn" data-action="sheet-close">Cerrar</button>
      </div>
    </div>`;
  if (!wasOpen) el.querySelector('[data-action="sheet-toggle"]').focus({ preventScroll: true });
}

/** Aplica un estado a un número respetando que leído ⇒ lo tienes. */
function setIssue(issue, field, value) {
  issue[field] = value;
  if (field === 'read') {
    if (value) { issue.own = true; issue.readAt = issue.readAt || Date.now(); }
    else delete issue.readAt;
  }
  if (field === 'own' && !value) { issue.read = false; delete issue.readAt; }
}

function snapshotIssues(series) {
  return series.issues.map(i => ({ id: i.id, own: i.own, read: i.read, readAt: i.readAt }));
}

function restoreIssues(series, snap) {
  const byId = new Map(snap.map(x => [String(x.id), x]));
  series.issues.forEach(i => {
    const x = byId.get(String(i.id));
    if (!x) return;
    i.own = x.own;
    i.read = x.read;
    if (x.readAt) i.readAt = x.readAt; else delete i.readAt;
  });
}

/* ============================================================
   Ajustes
   ============================================================ */
function renderSettings() {
  const info = state.lastExport
    ? `Última copia: ${new Date(state.lastExport).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })}.`
    : 'Aún no has hecho ninguna copia.';
  $('#backup-info').textContent = info + (renderSettings.persisted === false ? ' El navegador podría borrar los datos si se queda sin espacio.' : '');
  const btn = $('#refresh-all');
  btn.disabled = ui.refreshing;
  btn.textContent = ui.refreshing ? progressText() : 'Actualizar todo';
}

function exportBackup() {
  const payload = { app: 'mis-comics', version: DATA_VERSION, exported: new Date().toISOString(), data: state };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `comics-copia-${today()}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  state.lastExport = Date.now();
  saveState();
  renderSettings();
}

async function importBackup(file) {
  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch (e) {
    toast('Ese archivo no es una copia válida');
    return;
  }
  const data = parsed && parsed.data ? parsed.data : parsed;
  if (!data || !Array.isArray(data.series)) {
    toast('Ese archivo no es una copia de Mis cómics');
    return;
  }
  const incoming = normalizeState(data);
  const msg = `¿Sustituir tu colección (${state.series.length} series) por la de la copia (${incoming.series.length} series)?`;
  if (!confirm(msg)) return;
  if (!incoming.api) incoming.api = state.api;
  incoming.lastExport = state.lastExport;
  state = incoming;
  saveState();
  $('#api').value = state.api;
  Object.assign(ui, { openId: null, sheet: null });
  history.replaceState(navSnapshot(), '');
  render();
  toast('Copia importada');
}

async function saveApiUrl() {
  const raw = $('#api').value.trim();
  if (!raw) {
    state.api = '';
    saveState();
    toast('URL borrada');
    return;
  }
  let url;
  try {
    url = new URL(raw);
    if (url.protocol !== 'https:') throw new Error();
  } catch (e) {
    toast('Escribe una dirección completa que empiece por https://');
    return;
  }
  const clean = (url.origin + url.pathname).replace(/\/+$/, '');
  $('#api').value = clean;
  state.api = clean;
  saveState();
  const btn = $('#save-api');
  btn.disabled = true;
  btn.textContent = 'Probando…';
  try {
    await api('/series/?name=batman', clean);
    toast('Guardada. El Worker responde correctamente');
    refreshAll(true);
  } catch (e) {
    toast('Guardada, pero no responde: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Guardar y probar';
  }
}

/* ============================================================
   Añadir serie
   ============================================================ */
async function search() {
  const q = $('#q').value.trim();
  if (!q) return;
  const box = $('#res');
  box.innerHTML = '<p class="mu">Buscando…</p>';
  try {
    const data = await api('/series/?name=' + encodeURIComponent(q));
    ui.searchResults = data.results || [];
    renderSearch();
  } catch (e) {
    box.innerHTML = '';
    toast(e.message);
  }
}

function renderSearch() {
  const box = $('#res');
  const results = ui.searchResults;
  if (!results.length) {
    box.innerHTML = '<p class="mu">Sin resultados. La búsqueda es literal: revisa guiones y el título exacto.</p>';
    return;
  }
  box.innerHTML = results.map((r, idx) => {
    const followed = !!findSeries(r.id);
    const meta = [r.volume ? 'Vol. ' + r.volume : '', r.year_began || '', r.issue_count ? r.issue_count + ' números' : '']
      .filter(Boolean).join(' · ');
    return `<div class="panel res"><div><h3>${esc(r.series || r.name)}</h3><p class="mu">${esc(meta)}</p></div>
      <button class="btn" data-action="follow-result" data-idx="${idx}" ${followed ? 'disabled' : ''}>${followed ? 'Ya la sigues' : 'Seguir'}</button></div>`;
  }).join('');
}

async function followResult(btn) {
  const r = ui.searchResults[+btn.dataset.idx];
  if (!r || findSeries(r.id)) return;
  const series = {
    id: r.id,
    name: (r.series || r.name) + (r.volume ? ' vol. ' + r.volume : ''),
    year: r.year_began || '',
    color: pickColor(),
    follow: true,
    issues: [],
    img: '',
    synced: 0,
  };
  btn.disabled = true;
  btn.textContent = 'Cargando…';
  try {
    await refreshSeries(series);
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = 'Seguir';
    return;                       // no se añade una serie a medias
  }
  if (findSeries(series.id)) return;
  state.series.push(series);
  saveState();
  persistStorage();
  toast(series.truncated ? 'Serie añadida (es muy larga: faltan números)' : 'Serie añadida');
  renderSearch();
  navigate({ tab: 'lib', openId: series.id, sheet: null });
}

async function persistStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      renderSettings.persisted = await navigator.storage.persist();
      renderSettings();
    }
  } catch (e) { /* no soportado */ }
}

/* ============================================================
   Acciones (delegación de eventos)
   ============================================================ */
const actions = {
  'open-series': el => {
    const from = el.querySelector('.cv') || (el.closest('.feat') && el.closest('.feat').querySelector('.cv'));
    navigate({ openId: el.dataset.id, sheet: null }, from);
  },
  'go-add': () => navigate({ tab: 'add', openId: null, sheet: null }),
  'back': () => goBack('series'),
  'have': el => {
    const found = findIssue(el.dataset.issue);
    if (!found) return;
    const { series, issue } = found;
    setIssue(issue, 'own', true);
    saveState();
    render();
    toast(`${series.name} #${issue.n}: lo tienes`, {
      label: 'Deshacer', run: () => { setIssue(issue, 'own', false); saveState(); render(); },
    });
  },
  'retry': async el => {
    if (el.dataset.id === 'all') { await refreshAll(false, true); return; }
    const s = findSeries(el.dataset.id);
    if (!s || ui.refreshing) return;
    el.disabled = true;
    el.textContent = 'Reintentando…';
    try {
      await refreshSeries(s);
      toast(`${s.name} actualizada`);
    } catch (e) {
      toast('Sigue fallando: ' + e.message);
    }
    saveState();
    render();
  },
  'filter': el => { state.filter = el.dataset.filter; saveState(); renderLibrary(); },
  'open-issue': el => navigate({ sheet: el.dataset.issue }),
  'issue-tile': el => {
    if (!ui.quick) return actions['open-issue'](el);
    const found = findIssue(el.dataset.issue);
    if (!found) return;
    const i = found.issue;
    if (i.read) setIssue(i, 'own', false);           // leído → nada
    else if (i.own) setIssue(i, 'read', true);       // tengo → leído
    else setIssue(i, 'own', true);                   // nada → tengo
    saveState();
    ui.pop = el.dataset.issue;
    renderLibrary();
    ui.pop = null;
    restoreFocus(el.dataset.issue);
  },
  'toggle-follow': () => {
    const s = findSeries(ui.openId);
    s.follow = !s.follow;
    saveState();
    render();
  },
  'toggle-quick': () => { ui.quick = !ui.quick; renderLibrary(); },
  'refresh-series': async el => {
    const s = findSeries(ui.openId);
    el.disabled = true;
    el.textContent = 'Actualizando…';
    try {
      await refreshSeries(s);
      toast(s.truncated ? 'Actualizada (faltan números: serie muy larga)' : 'Serie actualizada');
    } catch (e) {
      toast(e.message);
    }
    saveState();
    render();
  },
  'remove-series': () => {
    const s = findSeries(ui.openId);
    if (!confirm(`¿Quitar “${s.name}” y su progreso?`)) return;
    const index = state.series.indexOf(s);
    state.series.splice(index, 1);
    saveState();
    ui.quick = false;
    goBack('series');
    toast('Serie quitada', { label: 'Deshacer', run: () => { state.series.splice(index, 0, s); saveState(); render(); } });
  },
  'pick-day': el => { ui.selectedDay = ui.selectedDay === el.dataset.day ? null : el.dataset.day; renderCalendar(); },
  'sheet-close': () => goBack('sheet'),
  'sheet-toggle': el => {
    const { issue } = findIssue(ui.sheet);
    setIssue(issue, el.dataset.field, !issue[el.dataset.field]);
    saveState();
    ui.pop = el.dataset.field;
    render();
    ui.pop = null;
  },
  'sheet-bulk': el => {
    const { series, issue } = findIssue(ui.sheet);
    const field = el.dataset.field;
    const snap = snapshotIssues(series);
    const targets = series.issues.filter(i => byNumber(i, issue) <= 0 && !i[field]);
    targets.forEach(i => setIssue(i, field, true));
    saveState();
    render();
    const word = field === 'read' ? 'leídos' : 'como “Tengo”';
    toast(targets.length ? `${targets.length} números marcados ${word}` : 'Ya estaban todos marcados',
      targets.length ? { label: 'Deshacer', run: () => { restoreIssues(series, snap); saveState(); render(); } } : undefined);
  },
  'follow-result': el => followResult(el),
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (el && !el.disabled && actions[el.dataset.action]) actions[el.dataset.action](el, e);
});

document.querySelector('nav').addEventListener('click', e => {
  const btn = e.target.closest('[data-tab]');
  if (!btn) return;
  const tab = btn.dataset.tab;
  if (tab === ui.tab && !ui.openId && !ui.sheet) { window.scrollTo(0, 0); return; }
  ui.quick = false;
  navigate({ tab, openId: null, sheet: null });
});

document.addEventListener('change', e => {
  if (e.target.id === 'sort') { state.sort = e.target.value; saveState(); renderLibrary(); }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ui.sheet) goBack('sheet');
});

// Cuando una portada nueva termina de cargar, aparece con un fundido suave y se recuerda.
document.addEventListener('load', e => {
  const img = e.target;
  if (img.tagName !== 'IMG' || !img.closest('.cv')) return;
  loadedCovers.add(img.getAttribute('src'));
  img.classList.add('in');
}, true);

// Si una portada no carga, se quita y queda el fondo de color con el título.
document.addEventListener('error', e => {
  if (e.target.tagName === 'IMG' && e.target.closest('.cv, .backdrop')) e.target.remove();
}, true);

$('#prev').addEventListener('click', () => {
  ui.month.m--;
  if (ui.month.m < 0) { ui.month.m = 11; ui.month.y--; }
  renderCalendar();
});
$('#next').addEventListener('click', () => {
  ui.month.m++;
  if (ui.month.m > 11) { ui.month.m = 0; ui.month.y++; }
  renderCalendar();
});

$('#go').addEventListener('click', search);
$('#q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
$('#save-api').addEventListener('click', saveApiUrl);
$('#refresh-all').addEventListener('click', () => refreshAll(false));
$('#export').addEventListener('click', exportBackup);
$('#import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) importBackup(file);
});
$('#wipe').addEventListener('click', () => {
  if (!state.series.length) { toast('No hay nada que borrar'); return; }
  if (confirm('¿Quieres exportar una copia de seguridad antes de borrar?')) exportBackup();
  if (!confirm('¿Borrar toda tu colección? No se puede deshacer.')) return;
  state = { ...defaultState(), api: state.api, lastExport: state.lastExport };
  saveState();
  Object.assign(ui, { openId: null, sheet: null, quick: false });
  history.replaceState(navSnapshot(), '');
  render();
  toast('Colección borrada');
});

/* ============================================================
   Render general y arranque
   ============================================================ */
function render() {
  ui.unpainted = false;
  TABS.forEach(t => ($('#v-' + t).hidden = t !== ui.tab));
  document.querySelectorAll('nav [data-tab]').forEach(b => {
    const on = b.dataset.tab === ui.tab;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  // Solo se pinta la pestaña visible (menos trabajo y sin recrear portadas ocultas).
  if (ui.tab === 'lib') renderLibrary();
  if (ui.tab === 'miss') renderMissing();
  if (ui.tab === 'cal') renderCalendar();
  const missing = toBuy().length;
  const badge = $('#miss-badge');
  badge.hidden = !missing;
  badge.textContent = missing > 99 ? '99+' : missing;
  renderSheet();
  renderSettings();
}

$('#api').value = state.api;
if (!state.api) ui.tab = 'set';
history.replaceState(navSnapshot(), '');
render();
refreshAll(true);
// Al volver a la app o recuperar la conexión se actualiza lo que toque, sin recargar.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(true); });
window.addEventListener('online', () => refreshAll(true));
if (state.series.length) persistStorage();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
