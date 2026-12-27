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
  lib: { q: '' },         // texto del buscador de la biblioteca
  searchResults: [],
  refreshing: false,
  progress: null,         // { done, total } mientras se actualizan varias series
  unpainted: false,       // hay series actualizadas que aún no se han pintado
  lastOpened: null,       // última serie abierta (para la animación de vuelta)
  picked: new Set(),      // resultados de búsqueda marcados para juntar en un evento
  draft: null,            // { name, total } del evento que se está creando
  picker: null,           // { q, results, found, busy } al añadir especiales a una ficha
  edit: null,             // { name, total } al editar una ficha agrupada
  pop: null,              // elemento que debe rebotar en el próximo pintado
};

function defaultState() {
  return { api: '', v: DATA_VERSION, series: [], groups: [], sort: 'next', filter: 'all', lastExport: 0 };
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
  s.groups = normalizeGroups(s.groups, s.series);
  return s;
}

/** Quita de los grupos las series que ya no existen o están repetidas, y los grupos que ya no juntan nada. */
function normalizeGroups(groups, series) {
  const ids = new Map(series.map(x => [String(x.id), x.id]));
  const taken = new Set();
  return (Array.isArray(groups) ? groups : [])
    .filter(g => g && g.id != null && Array.isArray(g.members))
    .map(g => {
      const members = g.members.map(String).filter(id => ids.has(id) && !taken.has(id) && taken.add(id)).map(id => ids.get(id));
      return {
        ...g,
        name: String(g.name || 'Evento'),
        members,
        main: members.some(id => String(id) === String(g.main)) ? g.main : null,
        total: toTotal(g.total),
        q: String(g.q || ''),
        seen: Array.isArray(g.seen) ? g.seen.map(String) : [],
        sugg: Array.isArray(g.sugg) ? g.sugg.filter(r => r && r.id != null) : [],
      };
    })
    .filter(g => g.members.length > (g.main != null ? 1 : 0));
}

/** Total de números escrito por el usuario; 0 si no lo sabe. */
function toTotal(v) {
  const n = Math.floor(Number(v));
  return n > 0 && n < 10000 ? n : 0;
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

/* ============================================================
   Fichas: una serie suelta, o varias juntas (evento, o serie con sus especiales)
   Cada serie se sigue guardando y actualizando por separado; el grupo solo las enseña juntas.
   ============================================================ */
const findGroup = id => state.groups.find(g => String(g.id) === String(id));
const groupOf = seriesId => state.groups.find(g => g.members.some(m => String(m) === String(seriesId)));

/** Nombre sin el año ni el volumen: «Fantastic Four: Incursions (2027) vol. 1» → «Fantastic Four: Incursions». */
const baseName = name => String(name).replace(/ vol\. \d+$/, '').replace(/ \(\d{4}\)$/, '');

function seriesUnit(s) {
  return {
    id: s.id, name: s.name, color: s.color, img: s.img, follow: s.follow, year: s.year,
    group: null, main: s, series: [s], issues: s.issues, total: 0,
    entries: s.issues.slice().sort(byNumber).map(issue => ({ series: s, issue })),
  };
}

function groupUnit(g) {
  const series = g.members.map(findSeries).filter(Boolean);
  const main = g.main != null ? findSeries(g.main) : null;
  // Por fecha de salida; lo que aún no tiene fecha va al final.
  const entries = series.flatMap(s => s.issues.map(issue => ({ series: s, issue })))
    .sort((a, b) => (a.issue.date || '9999').localeCompare(b.issue.date || '9999')
      || (b.series === main) - (a.series === main) || byNumber(a.issue, b.issue));
  const withCover = entries.find(e => e.issue.img);
  return {
    id: g.id, name: g.name, group: g, main, series, entries,
    color: (main || series[0]).color,
    img: (main && main.img) || (withCover ? withCover.issue.img : ''),
    follow: series.some(s => s.follow),
    year: main ? main.year : '',
    issues: entries.map(e => e.issue),
    total: g.total >= entries.length ? g.total : 0,
  };
}

/** Ficha por id de grupo o de serie (si la serie está en un grupo, la del grupo). */
function findUnit(id) {
  if (id == null) return null;
  const g = findGroup(id) || groupOf(id);
  if (g) return groupUnit(g);
  const s = findSeries(id);
  return s ? seriesUnit(s) : null;
}

/** Todas las fichas; un grupo ocupa el sitio de la última serie que se le añadió. */
function allUnits() {
  const last = new Map();
  state.series.forEach(s => { const g = groupOf(s.id); if (g) last.set(g, s); });
  return state.series.flatMap(s => {
    const g = groupOf(s.id);
    if (!g) return [seriesUnit(s)];
    return last.get(g) === s ? [groupUnit(g)] : [];
  });
}

/** «#5» en su propia serie; el nombre del especial dentro de un grupo. */
function entryLabel(unit, { series, issue }) {
  if (!unit.group || series === unit.main) return '#' + issue.n;
  return baseName(series.name) + (series.issues.length > 1 ? ' #' + issue.n : '');
}

/** Saca una serie de su grupo sin perder nada; si ya no queda nada que juntar, el grupo desaparece. */
function separate(group, seriesId) {
  group.members = group.members.filter(m => String(m) !== String(seriesId));
  group.seen = [...new Set([...group.seen, String(seriesId)])];       // no volver a proponerla
  state.groups = normalizeGroups(state.groups, state.series);
}

/** Si la ficha abierta ha cambiado de id (al agrupar o separar), se sigue en la misma pantalla. */
function moveOpenTo(id) {
  ui.openId = id;
  ui.lastOpened = id;
  history.replaceState(navSnapshot(), '');
}

const searchPath = q => '/series/?name=' + encodeURIComponent(q);

/** Busca especiales nuevos que encajen con el grupo. Solo propone: nunca los añade por su cuenta. */
async function checkGroup(g, auto) {
  if (!g.q) return;
  const data = await api(searchPath(g.q), undefined, auto);
  g.checked = Date.now();
  if (data.next) return;                            // búsqueda demasiado amplia para fiarse
  const since = Math.min(...g.members.map(findSeries).map(s => Number(s && s.year) || Infinity));
  const known = new Set([...g.seen, ...g.members.map(String)]);
  g.sugg = (data.results || [])
    .filter(r => !known.has(String(r.id)) && !groupOf(r.id) && !(r.year_began < since))
    .map(({ id, name, series, volume, year_began, issue_count }) => ({ id, name, series, volume, year_began, issue_count }));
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
  const groups = onlyFailed ? [] : state.groups.filter(g => g.q && groupUnit(g).follow
    && (!quiet || Date.now() - (g.checked || 0) >= AUTO_REFRESH_MS));
  if (!list.length && !groups.length) {
    if (!quiet) toast('No hay series seguidas que actualizar');
    return;
  }
  ui.refreshing = true;
  render();
  const errors = list.length ? await refreshMany(list) : [];
  if (!errors.some(e => [429, 'offline', 'config', 'skip'].includes(e.code))) {
    for (const g of groups) {
      if (!state.groups.includes(g)) continue;      // se ha deshecho mientras tanto
      try { await checkGroup(g, true); } catch (e) { break; }   // no es urgente: se mirará la próxima vez
    }
    saveState();
  }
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
    if ('openId' in changes || 'tab' in changes) { ui.picker = null; ui.edit = null; }
    if ('tab' in changes) ui.lib.q = '';       // al abrir una serie y volver, la búsqueda se conserva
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
    openId: st.openId && findUnit(st.openId) ? findUnit(st.openId).id : null,
    sheet: st.sheet && findIssue(st.sheet) ? st.sheet : null,
  };
  const wasOpen = ui.openId;
  const hadSheet = ui.sheet;
  const big = next.tab !== ui.tab || String(next.openId) !== String(ui.openId);
  const apply = () => {
    Object.assign(ui, next);
    if (big) { ui.picker = null; ui.edit = null; }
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
/** Sin tildes, mayúsculas ni signos: «Spider-Man: Año Uno» → «spider man ano uno». */
const plain = v => String(v).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Fichas cuyo nombre (o el de alguna de sus series) contiene todas las palabras escritas. */
function matchUnits(list, q) {
  const words = plain(q).split(' ');
  return list.filter(u => {
    const names = [u.name, ...u.series.map(s => s.name + ' ' + (s.year || ''))].map(plain);
    const joined = names.map(n => n.replace(/ /g, ''));          // «spiderman» encuentra «Spider-Man»
    return words.every(w => names.some(n => n.includes(w)) || (w.length > 3 && joined.some(n => n.includes(w))));
  });
}

/** Fichas en el orden elegido. Al buscar se mira en toda la biblioteca, sin aplicar el filtro. */
function sortedUnits() {
  let list = allUnits();
  if (plain(ui.lib.q)) list = matchUnits(list, ui.lib.q);
  else if (state.filter === 'follow') list = list.filter(s => s.follow);
  else if (state.filter === 'paused') list = list.filter(s => !s.follow);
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
  const units = new Map(allUnits().flatMap(u => u.series.map(s => [s, u])));
  buy.forEach(({ series, issue }) => {
    const unit = units.get(series);
    if (!groups.has(unit)) groups.set(unit, new Set());
    groups.get(unit).add(issue);
  });
  const intro = buy.length === 1 ? '1 número ya publicado que aún no tienes.' : `${buy.length} números ya publicados que aún no tienes.`;
  el.innerHTML = `<h1>Te faltan</h1><p class="mu" style="margin:-12px 0 20px">${intro}</p>` +
    [...groups].map(([u, list]) => `<div class="grp" style="--c:${esc(u.color)}">
      <button class="grp-h" data-action="open-series" data-id="${esc(u.id)}"><span class="t">${esc(u.name)}</span>
        <span class="mu">${list.size === 1 ? '1 número' : list.size + ' números'}${u.follow ? '' : ' · pausada'}</span></button>
      ${u.entries.filter(e => list.has(e.issue)).map(e => {
        const { series: s, issue } = e;
        const key = issueKey(s, issue);
        return `<div class="mrow"><button class="li" data-action="open-issue" data-issue="${esc(key)}">
          ${cover(issue.img || s.img, '#' + issue.n, s.color)}
          <span><span class="t">${esc(entryLabel(u, e))}</span><span class="mu blk">Salió ${issueDate(issue, true)}</span></span></button>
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
  const unit = findUnit(ui.openId);
  if (!unit) ui.openId = null;
  // Una actualización en segundo plano puede repintar mientras se escribe: se conserva el cursor.
  const typing = el.contains(document.activeElement) && document.activeElement.dataset.bind;
  const caret = typing && document.activeElement.selectionStart;
  el.innerHTML = unit ? renderSeriesDetail(unit) : renderShelf();
  if (!unit) paintShelf();
  const input = typing && el.querySelector(`[data-bind="${typing}"]`);
  if (input) {
    input.focus({ preventScroll: true });
    if (caret != null) input.setSelectionRange(caret, caret);
  }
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
  allUnits().forEach(unit => {
    const read = unit.issues.filter(i => i.read);
    if (!read.length) return;
    const released = unit.entries.filter(e => isReleased(e.issue));
    let lastRead = -1;
    released.forEach((e, k) => { if (e.issue.read) lastRead = k; });
    const next = released.slice(lastRead + 1).find(e => !e.issue.read) || released.find(e => !e.issue.read);
    if (!next) return;
    out.push({ unit, ...next, label: entryLabel(unit, next), last: Math.max(0, ...read.map(i => i.readAt || 0)) });
  });
  return out.sort((a, b) => b.last - a.last);
}

function readingStats() {
  const month = today().slice(0, 7);
  let total = 0, thisMonth = 0, upToDate = 0;
  allUnits().forEach(s => {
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
  // Al buscar, .home se oculta y los resultados quedan justo debajo del campo.
  const finder = `<div class="find"><input type="text" id="lib-q" data-bind="lib.q" value="${esc(ui.lib.q)}" placeholder="Buscar en tu biblioteca"
    aria-label="Buscar en tu biblioteca" enterkeyhint="search" autocomplete="off" autocorrect="off" spellcheck="false">
    <button data-action="clear-find" aria-label="Borrar búsqueda" hidden>×</button></div>`;
  let html = '';

  if (feat) {
    const { series: s, issue: i } = feat;
    const img = i.img || s.img;
    html += `<div class="feat-wrap">${backdrop(img, s.color)}<h1>Biblioteca</h1>${finder}
      <div class="feat home" style="--c:${esc(s.color)}">
        <button class="feat-cover" data-action="open-series" data-id="${esc(s.id)}" aria-label="Ver ${esc(s.name)}">${cover(img, s.name + ' #' + i.n, s.color)}</button>
        <div class="feat-info">
          <span class="bubble big">${countdown(i)}</span>
          <h2>${esc(s.name)} #${esc(i.n)}</h2>
          <p class="mu">${cap(fmtDay(i.date))}${i.approx ? ', fecha aproximada' : ''}</p>
          <button class="btn pri sm" data-action="open-series" data-id="${esc(s.id)}">Ver serie</button>
        </div>
      </div></div>`;
  } else {
    html += '<h1>Biblioteca</h1>' + finder;
  }
  html += '<div class="home">';

  if (ui.refreshing) html += `<p class="mu" style="margin:0 0 16px" data-progress>${progressText()}</p>`;
  html += renderFailures();

  if (stats.total) {
    html += `<div class="stats">
      <div><strong>${stats.total}</strong><span>leídos</span></div>
      <div><strong>${stats.thisMonth}</strong><span>este mes</span></div>
      <div><strong>${stats.upToDate}</strong><span>${stats.upToDate === 1 ? 'serie al día' : 'series al día'}</span></div></div>`;
  }

  if (cont.length) {
    html += `<h2>Continuar leyendo</h2><div class="rail">${cont.map(({ unit, series, issue, label }) =>
      `<button class="up" data-action="open-issue" data-issue="${esc(issueKey(series, issue))}">
        ${cover(issue.img || series.img, series.name + ' #' + issue.n, series.color)}
        <span class="n">${esc(unit.name)}</span><span class="mu blk">Siguiente: ${esc(label)}</span></button>`).join('')}</div>`;
  }

  html += `</div><h2 id="shelf-title" aria-live="polite" style="margin-top:${cont.length ? 4 : 22}px"></h2>`;

  const filters = { all: 'Todas', follow: 'Siguiendo', paused: 'Pausadas' };
  html += `<div class="tools home">
    ${Object.entries(filters).map(([k, v]) =>
      `<button class="chip ${state.filter === k ? 'on' : ''}" data-action="filter" data-filter="${k}" aria-pressed="${state.filter === k}">${v}</button>`).join('')}
    <select id="sort" aria-label="Ordenar">${Object.entries(SORTS).map(([k, v]) =>
      `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
  </div>`;

  return html + '<div id="shelf"></div>';
}

/** Pinta solo la lista de series: al escribir en el buscador, el campo no se toca y el teclado no se cierra. */
function paintShelf() {
  if (!$('#shelf')) return;                    // biblioteca vacía
  const searching = !!plain(ui.lib.q);
  const list = sortedUnits();
  $('#v-lib').querySelectorAll('.home').forEach(x => (x.hidden = searching));
  $('[data-action="clear-find"]').hidden = !ui.lib.q;
  $('#shelf-title').textContent = searching ? `Resultados (${list.length})` : `Series (${allUnits().length})`;
  $('#shelf').innerHTML = list.length ? shelfGrid(list)
    : searching ? `<p class="mu" style="margin-bottom:14px">No tienes ninguna serie que coincida con «${esc(ui.lib.q.trim())}».</p>
      <button class="btn" data-action="find-new">Buscarla para añadir</button>`
      : '<p class="mu">No hay series con este filtro.</p>';
}

function shelfGrid(list) {
  return `<div class="shelf">${list.map(s => {
    const st = seriesStats(s);
    const bubble = (st.next && s.follow ? `<span class="bubble">${countdown(st.next, true)}</span>` : '')
      + (s.series.some(x => x.follow && x.err) ? '<span class="err-dot" title="No se pudo actualizar">!</span>' : '');
    const sub = s.follow
      ? `${st.read} de ${st.released} leídos`
      : `Pausada, ${st.read} de ${st.released} leídos`;
    const vt = String(s.id) === String(ui.lastOpened) ? 'hero-cover' : '';
    return `<button class="bk${s.follow ? '' : ' paused'}" style="--c:${esc(s.color)}" data-action="open-series" data-id="${esc(s.id)}">
      ${cover(s.img, s.name, s.color, bubble, { vt })}
      <span class="t">${esc(s.name)}</span><span class="mu blk">${sub}</span>
      ${s.total > st.released ? `<span class="mu blk">${st.released} de ${s.total} publicados</span>` : ''}
      ${s.group && s.group.sugg.length ? '<span class="mu blk warn">Posible especial nuevo</span>' : ''}
      <span class="pg"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span></button>`;
  }).join('')}</div>`;
}

const resultName = r => r.series || r.name;
const resultMeta = r => [r.volume ? 'Vol. ' + r.volume : '', r.year_began || '',
  r.issue_count ? (r.issue_count === 1 ? '1 número' : r.issue_count + ' números') : ''].filter(Boolean).join(' · ');

/** Especiales que han aparecido en Metron y podrían ser de esta ficha. */
function renderSuggestions(u) {
  if (!u.group || !u.group.sugg.length) return '';
  return `<div class="panel left"><b>¿Van en esta ficha?</b>
    <p class="mu">Han aparecido en Metron con un nombre parecido.</p>
    ${u.group.sugg.map(r => `<div class="pick"><div><span class="t">${esc(resultName(r))}</span><span class="mu blk">${esc(resultMeta(r))}</span></div>
      <button class="btn sm" data-action="add-special" data-id="${esc(r.id)}">Añadir</button>
      <button class="btn sm" data-action="skip-special" data-id="${esc(r.id)}">No</button></div>`).join('')}</div>`;
}

/** Buscador de especiales para añadirlos a la ficha abierta. */
function renderPicker(u) {
  const p = ui.picker;
  if (!p) return '';
  let body = '';
  if (p.busy) body = '<p class="mu">Buscando…</p>';
  else if (p.results) {
    const list = p.results.filter(r => !u.series.some(s => String(s.id) === String(r.id)));
    body = list.map(r => {
      const other = groupOf(r.id);
      const meta = resultMeta(r) + (other ? ` · ya está en ${other.name}` : findSeries(r.id) ? ' · ya la sigues' : '');
      return `<div class="pick"><div><span class="t">${esc(resultName(r))}</span><span class="mu blk">${esc(meta)}</span></div>
        <button class="btn sm" data-action="add-special" data-id="${esc(r.id)}"${other ? ' disabled' : ''}>Añadir</button></div>`;
    }).join('') || '<p class="mu">No hay nada más con ese nombre. Prueba con otras palabras del título.</p>';
  }
  return `<div class="panel left"><b>Añadir especiales</b>
    <p class="mu">Se verán en esta ficha, ordenados por fecha de salida.</p>
    <div class="row nowrap"><input type="text" data-bind="picker.q" value="${esc(p.q)}" aria-label="Buscar especiales" enterkeyhint="search">
      <button class="btn" data-action="search-specials">Buscar</button></div>
    ${body}
    <button class="btn sm" data-action="toggle-picker">Cerrar</button></div>`;
}

/** Nombre, total y series de una ficha agrupada. */
function renderEdit(u) {
  const e = ui.edit;
  if (!e || !u.group) return '';
  return `<div class="panel left"><b>Editar ficha</b>
    <label class="field"><span class="mu">Nombre</span><input type="text" data-bind="edit.name" value="${esc(e.name)}"></label>
    <label class="field"><span class="mu">Cuántos números son en total, si lo sabes</span>
      <input type="text" inputmode="numeric" data-bind="edit.total" value="${esc(e.total)}"></label>
    <div class="row"><button class="btn pri" data-action="save-edit">Guardar</button>
      <button class="btn" data-action="toggle-edit">Cancelar</button></div>
    ${u.series.filter(s => s !== u.main).map(s => `<div class="pick"><div><span class="t">${esc(baseName(s.name))}</span></div>
      <button class="btn sm" data-action="separate" data-id="${esc(s.id)}">Separar</button></div>`).join('')}
    <p class="mu">Al separar, la serie vuelve a tener su propia ficha y conserva lo que tienes y has leído.</p></div>`;
}

function renderSeriesDetail(s) {
  const st = seriesStats(s);
  const entries = s.entries.slice().reverse();
  const nextEntry = st.next && s.entries.find(e => e.issue === st.next);
  const truncated = s.series.some(x => x.truncated);
  const tile = entry => {
    const i = entry.issue;
    const name = entryLabel(s, entry);
    const key = issueKey(entry.series, i);
    const pill = i.read ? '<em class="pill ok">Leído</em>' : i.own ? '<em class="pill">Tengo</em>' : '';
    const label = `${name}, ${i.read ? 'leído' : i.own ? 'lo tienes' : 'no lo tienes'}`;
    return `<button class="is${i.own ? '' : ' miss'}" data-action="issue-tile" data-issue="${esc(key)}" aria-label="${esc(label)}">
      ${cover(i.img, entry.series.name + ' #' + i.n, entry.series.color, pill, { pop: ui.pop === key })}<span class="n">${esc(name)}</span><span class="mu blk">${issueDate(i)}</span></button>`;
  };
  const facts = [
    s.year ? `Desde ${esc(s.year)}.` : '',
    `Tienes ${st.own} y has leído ${st.read} de ${st.released}.`,
    s.total ? `Publicados ${st.released} de ${s.total}.` : '',
  ].filter(Boolean).join(' ');
  const c = esc(s.color);
  return `<div class="series" style="--c:${c};--acc:${c}">${backdrop(s.img, s.color)}
    <button class="back" data-action="back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>Biblioteca</button>
    <div class="hero">
      ${cover(s.img, s.name, s.color, '', { vt: 'hero-cover' })}
      <h1>${esc(s.name)}</h1>
      <p class="mu">${facts}</p>
      <span class="pg"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span>
      ${st.next && s.follow ? `<span class="bubble big">${countdown(st.next)}${s.group && nextEntry.series !== s.main ? ': ' : ' el '}${esc(entryLabel(s, nextEntry))}</span>` : ''}
      <button class="switch" role="switch" aria-checked="${!!s.follow}" data-action="toggle-follow"><span class="tr"></span>Seguir novedades</button>
    </div>
    <div class="actions">
      <button class="btn" data-action="refresh-series">Actualizar</button>
      <button class="btn ${ui.quick ? 'on' : ''}" data-action="toggle-quick" aria-pressed="${ui.quick}">Modo rápido</button>
      <button class="btn ${ui.picker ? 'on' : ''}" data-action="toggle-picker" aria-expanded="${!!ui.picker}">Añadir especiales</button>
      ${s.group ? `<button class="btn ${ui.edit ? 'on' : ''}" data-action="toggle-edit" aria-expanded="${!!ui.edit}">Editar</button>` : ''}
      <button class="btn" data-action="remove-series">Quitar</button>
    </div>
    ${renderEdit(s)}${renderPicker(s)}${renderSuggestions(s)}
    ${s.series.filter(x => x.err).map(x => `<div class="alert open"><span class="t">No se pudo actualizar${s.group ? ' ' + esc(baseName(x.name)) : ''}</span><p>${esc(x.err.msg)}</p>
      <span class="mu blk">Falló ${ago(x.err.at)}${x.synced ? ' · última vez bien ' + ago(x.synced) : ''}</span></div>`).join('')}
    ${truncated ? '<p class="mu warn" style="margin-bottom:14px">Esta serie es muy larga y no se han cargado todos sus números.</p>' : ''}
    ${ui.quick ? '<p class="quickhint">Modo rápido: cada toque en una portada pasa de nada a «Tengo», luego a «Leído» y vuelta a empezar.</p>' : ''}
    ${entries.length ? `<div class="issues">${entries.map(tile).join('')}</div>` : '<p class="mu">Sin números cargados. Pulsa Actualizar.</p>'}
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
          <p class="mu">${groupOf(s.id) ? 'Todo lo que salió hasta este:' : `Todo hasta el #${esc(i.n)}:`}</p>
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
    const data = await api(searchPath(q));
    ui.searchResults = data.results || [];
    ui.picked.clear();
    ui.draft = { name: cap(q), total: '', q };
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
  const n = ui.picked.size;
  const hint = results.length > 1
    ? '<p class="mu" style="margin-bottom:12px">¿Son especiales de un mismo evento? Márcalos para juntarlos en una sola ficha.</p>' : '';
  box.innerHTML = hint + results.map((r, idx) => {
    const followed = !!findSeries(r.id);
    const other = groupOf(r.id);
    const on = ui.picked.has(idx);
    const meta = resultMeta(r) + (other ? ` · en ${other.name}` : '');
    return `<div class="panel res"><button class="check" role="checkbox" aria-checked="${on}" data-action="pick-result" data-idx="${idx}"
        aria-label="Marcar ${esc(resultName(r))}"${other ? ' disabled' : ''}></button>
      <div><h3>${esc(resultName(r))}</h3><p class="mu">${esc(meta)}</p></div>
      <button class="btn" data-action="follow-result" data-idx="${idx}" ${followed ? 'disabled' : ''}>${followed ? 'Ya la sigues' : 'Seguir'}</button></div>`;
  }).join('') + (n ? `<div class="panel join">
    <b>Juntar ${n === 1 ? '1 serie' : n + ' series'} en un evento</b>
    <div class="row nowrap">
      <label class="field"><span class="mu">Nombre</span><input type="text" data-bind="draft.name" value="${esc(ui.draft.name)}"></label>
      <label class="field short"><span class="mu">Total</span><input type="text" inputmode="numeric" data-bind="draft.total" value="${esc(ui.draft.total)}" placeholder="?" aria-label="Cuántos números son en total, si lo sabes"></label>
    </div>
    <button class="btn pri" data-action="create-event">Juntar</button></div>` : '');
}

/** Carga de Metron una serie elegida en una búsqueda y la añade. Si falla, no se añade a medias. */
async function addSeries(r, follow = true) {
  const existing = findSeries(r.id);
  if (existing) return existing;
  const series = {
    id: r.id,
    name: resultName(r) + (r.volume ? ' vol. ' + r.volume : ''),
    year: r.year_began || '',
    color: pickColor(),
    follow,
    issues: [],
    img: '',
    synced: 0,
  };
  await refreshSeries(series);
  if (findSeries(r.id)) return findSeries(r.id);
  state.series.push(series);
  saveState();
  persistStorage();
  return series;
}

async function followResult(btn) {
  const r = ui.searchResults[+btn.dataset.idx];
  if (!r || findSeries(r.id)) return;
  btn.disabled = true;
  btn.textContent = 'Cargando…';
  let series;
  try {
    series = await addSeries(r);
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = 'Seguir';
    return;
  }
  toast(series.truncated ? 'Serie añadida (es muy larga: faltan números)' : 'Serie añadida');
  renderSearch();
  navigate({ tab: 'lib', openId: series.id, sheet: null });
}

function newGroup(fields) {
  const g = { id: 'g' + Date.now(), main: null, total: 0, sugg: [], seen: [], checked: Date.now(), ...fields };
  state.groups.push(g);
  return g;
}

/** Junta en un evento los resultados marcados, añadiendo los que aún no se siguen. */
async function createEvent(btn) {
  const { name, total, q } = ui.draft;
  const results = ui.searchResults;
  const chosen = [...ui.picked].map(idx => results[idx]);
  const members = [];
  const failed = [];
  let reason = '';
  btn.disabled = true;
  for (const r of chosen) {
    btn.textContent = `Cargando ${members.length + failed.length + 1} de ${chosen.length}…`;
    try {
      members.push((await addSeries(r)).id);
    } catch (e) {
      failed.push(String(r.id));
      reason = e.message;
    }
  }
  const free = members.filter(id => findSeries(id) && !groupOf(id));
  if (!free.length) {
    toast(reason || 'Esas series ya están en otra ficha');
    btn.disabled = false;
    btn.textContent = 'Juntar';
    return;
  }
  const g = newGroup({
    name: name.trim() || cap(q), members: free, total: toTotal(total), q,
    seen: results.map(r => String(r.id)).filter(id => !failed.includes(id)),
  });
  saveState();
  if (ui.searchResults === results) { ui.picked.clear(); renderSearch(); }
  toast(failed.length ? `Evento creado, pero faltan ${failed.length} por cargar: ${reason}` : 'Evento creado');
  if (ui.tab === 'add') navigate({ tab: 'lib', openId: g.id, sheet: null });
  else render();
}

async function searchSpecials() {
  const p = ui.picker;
  const q = p.q.trim();
  if (!q || p.busy) return;
  p.busy = true;
  renderLibrary();
  try {
    p.results = (await api(searchPath(q))).results || [];
    p.found = q;
  } catch (e) {
    toast(e.message);
  }
  p.busy = false;
  if (ui.picker === p && ui.tab === 'lib') renderLibrary();
}

/** Añade un especial a la ficha abierta; si era una serie suelta, pasa a ser la principal del grupo. */
async function addSpecial(btn) {
  const unit = findUnit(ui.openId);
  const id = btn.dataset.id;
  const p = ui.picker;
  const r = [...((p && p.results) || []), ...(unit.group ? unit.group.sugg : [])].find(x => String(x.id) === id);
  if (!r) return;
  btn.disabled = true;
  btn.textContent = 'Cargando…';
  let special;
  try {
    special = await addSeries(r, unit.follow);
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
    btn.textContent = 'Añadir';
    return;
  }
  // Mientras cargaba, la ficha ha podido cambiar: se vuelve a buscar.
  const target = findUnit(unit.series[0].id);
  if (!target || groupOf(special.id)) { render(); return; }
  let g = target.group;
  if (!g) {
    g = newGroup({ name: target.name, main: target.id, members: [target.id], q: p.found });
    if (String(ui.openId) === String(target.id)) moveOpenTo(g.id);
  }
  g.members.push(special.id);
  g.sugg = g.sugg.filter(x => String(x.id) !== id);
  // Lo que ya se ha visto en esta búsqueda no se propondrá después como novedad.
  if (p && p.results) g.seen = [...new Set([...g.seen, ...p.results.map(x => String(x.id))])];
  saveState();
  render();
  toast(`${baseName(special.name)} añadido a ${g.name}`);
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
    const unit = findUnit(el.dataset.id);
    if (unit) navigate({ openId: unit.id, sheet: null }, from);
  },
  'go-add': () => navigate({ tab: 'add', openId: null, sheet: null }),
  'clear-find': () => { ui.lib.q = ''; $('#lib-q').value = ''; paintShelf(); $('#lib-q').focus(); },
  'find-new': () => {
    $('#q').value = ui.lib.q.trim();
    navigate({ tab: 'add', openId: null, sheet: null });
    search();
  },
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
    const unit = findUnit(ui.openId);
    unit.series.forEach(s => { s.follow = !unit.follow; });
    saveState();
    render();
  },
  'toggle-quick': () => { ui.quick = !ui.quick; renderLibrary(); },
  'refresh-series': async el => {
    const unit = findUnit(ui.openId);
    el.disabled = true;
    el.textContent = 'Actualizando…';
    try {
      for (const s of unit.series) await refreshSeries(s);
      if (unit.group) await checkGroup(unit.group);
      toast(unit.series.some(s => s.truncated) ? 'Actualizada (faltan números: serie muy larga)' : 'Serie actualizada');
    } catch (e) {
      toast(e.message);
    }
    saveState();
    render();
  },
  'remove-series': () => {
    const { name, series, group } = findUnit(ui.openId);
    const question = group && series.length > 1
      ? `¿Quitar “${name}” con sus ${series.length} series y su progreso? Si solo quieres dejar de juntarlas, usa Editar.`
      : `¿Quitar “${name}” y su progreso?`;
    if (!confirm(question)) return;
    const removed = state.series.map((s, index) => ({ s, index })).filter(x => series.includes(x.s));
    state.series = state.series.filter(s => !series.includes(s));
    state.groups = state.groups.filter(g => g !== group);
    saveState();
    ui.quick = false;
    goBack('series');
    toast('Serie quitada', { label: 'Deshacer', run: () => {
      removed.forEach(({ s, index }) => state.series.splice(index, 0, s));
      if (group) state.groups.push(group);
      saveState();
      render();
    } });
  },
  'pick-result': el => {
    const idx = +el.dataset.idx;
    if (!ui.picked.delete(idx)) ui.picked.add(idx);
    renderSearch();
    $(`#res [data-action="pick-result"][data-idx="${idx}"]`).focus({ preventScroll: true });
  },
  'create-event': el => createEvent(el),
  'toggle-picker': () => {
    const unit = findUnit(ui.openId);
    ui.edit = null;
    ui.picker = ui.picker ? null : { q: (unit.group && unit.group.q) || baseName(unit.name), results: null, busy: false };
    renderLibrary();
    if (ui.picker) searchSpecials();
  },
  'search-specials': () => searchSpecials(),
  'add-special': el => addSpecial(el),
  'skip-special': el => {
    const g = findGroup(ui.openId);
    g.seen.push(el.dataset.id);
    g.sugg = g.sugg.filter(r => String(r.id) !== el.dataset.id);
    saveState();
    renderLibrary();
  },
  'toggle-edit': () => {
    const g = findGroup(ui.openId);
    ui.picker = null;
    ui.edit = ui.edit ? null : { name: g.name, total: g.total || '' };
    renderLibrary();
  },
  'save-edit': () => {
    const g = findGroup(ui.openId);
    g.name = ui.edit.name.trim() || g.name;
    g.total = toTotal(ui.edit.total);
    ui.edit = null;
    saveState();
    renderLibrary();
  },
  'separate': el => {
    const unit = findUnit(ui.openId);
    separate(unit.group, el.dataset.id);
    if (!findGroup(unit.id)) {                       // ya no queda nada junto
      ui.edit = null;
      moveOpenTo(unit.main ? unit.main.id : el.dataset.id);
    }
    saveState();
    render();
    toast('Separada: vuelve a tener su propia ficha');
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
    const unit = findUnit(series.id);
    const snaps = unit.series.map(s => [s, snapshotIssues(s)]);
    const upTo = unit.group
      ? unit.issues.slice(0, unit.issues.indexOf(issue) + 1)            // en un grupo manda la fecha de salida
      : series.issues.filter(i => byNumber(i, issue) <= 0);
    const targets = upTo.filter(i => !i[field]);
    targets.forEach(i => setIssue(i, field, true));
    saveState();
    render();
    const word = field === 'read' ? 'leídos' : 'como “Tengo”';
    toast(targets.length ? `${targets.length} números marcados ${word}` : 'Ya estaban todos marcados',
      targets.length ? { label: 'Deshacer', run: () => { snaps.forEach(([s, snap]) => restoreIssues(s, snap)); saveState(); render(); } } : undefined);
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

// Los campos que se repintan guardan lo escrito en `ui` (data-bind="draft.name").
document.addEventListener('input', e => {
  const [obj, key] = (e.target.dataset.bind || '').split('.');
  if (key && ui[obj]) ui[obj][key] = e.target.value;
  if (e.target.id === 'lib-q') paintShelf();
});

document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.dataset.bind === 'picker.q') searchSpecials();
  if (e.key === 'Enter' && e.target.id === 'lib-q') e.target.blur();     // cierra el teclado del móvil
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
