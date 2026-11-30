'use strict';

/* ============================================================
   Configuración
   ============================================================ */
const STORAGE_KEY = 'comics-pwa-v1';           // no cambiar: es donde ya están tus datos
const DATA_VERSION = 2;
const COLORS = ['#FFD23F', '#FF8FA3', '#7EE0C3', '#8FB8FF', '#C3A6FF', '#FFB36B'];
const MAX_PAGES = 50;                          // páginas de Metron por serie
const AUTO_REFRESH_MS = 12 * 60 * 60 * 1000;   // auto-actualizar series con más de 12 h
const FETCH_TIMEOUT_MS = 15000;
const PARALLEL_REFRESHES = 3;
const TABS = ['lib', 'cal', 'add', 'set'];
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
  libView: 'series',      // 'series' | 'buy'
  quick: false,           // modo rápido en la ficha de serie
  month: { y: now.getFullYear(), m: now.getMonth() },
  selectedDay: null,
  libScroll: 0,
  searchResults: [],
  refreshing: false,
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
  return {
    total: series.issues.length,
    released: released.length,
    own: series.issues.filter(i => i.own).length,
    read,
    unread: released.filter(i => !i.read).length,
    upcoming: upcoming.length,
    next: upcoming[0] || null,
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

function cover(img, name, color, inner = '') {
  let imgHtml = '';
  if (img) {
    imgHtml = loadedCovers.has(img)
      ? `<img src="${esc(img)}" alt="" decoding="sync" referrerpolicy="no-referrer">`
      : `<img src="${esc(img)}" alt="" loading="lazy" decoding="async" class="fade" referrerpolicy="no-referrer">`;
  }
  return `<span class="cv" style="--c:${esc(color)}"><b>${esc(name)}</b>${imgHtml}${inner}</span>`;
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

async function api(path, base = apiBase()) {
  if (!base) throw new Error('Falta la URL del Worker en Ajustes');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(base + path, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`Error ${res.status} al consultar Metron`);
    return await res.json();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('El Worker tarda demasiado en responder');
    if (e instanceof TypeError) throw new Error('No se pudo conectar con el Worker');
    if (e instanceof SyntaxError) throw new Error('El Worker devolvió una respuesta no válida');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllPages(path) {
  let items = [];
  let pages = 0;
  while (path && pages < MAX_PAGES) {
    const data = await api(path);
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

async function refreshSeries(series) {
  const { items, truncated } = await fetchAllPages(`/series/${series.id}/issue_list/`);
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

async function refreshMany(list) {
  const errors = [];
  let index = 0;
  async function worker() {
    while (index < list.length) {
      const series = list[index++];
      try { await refreshSeries(series); } catch (e) { errors.push(e); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_REFRESHES, list.length) }, worker));
  saveState();
  return errors;
}

async function refreshAll(quiet) {
  if (ui.refreshing) return;
  const list = state.series.filter(s => s.follow && (!quiet || Date.now() - (s.synced || 0) >= AUTO_REFRESH_MS));
  if (!list.length) {
    if (!quiet) toast('No hay series seguidas que actualizar');
    return;
  }
  ui.refreshing = true;
  renderSettings();
  const errors = await refreshMany(list);
  ui.refreshing = false;
  render();
  const truncated = list.filter(s => s.truncated).length;
  if (errors.length === list.length) toast('No se pudo actualizar: ' + errors[0].message);
  else if (errors.length) toast(`No se pudieron actualizar ${errors.length} de ${list.length} series`);
  else if (truncated) toast(`${truncated} serie(s) tienen tantos números que no se cargaron todos`);
  else if (!quiet) toast('Fechas actualizadas');
}

/* ============================================================
   Navegación (con historial: el botón atrás de Android funciona)
   ============================================================ */
const navSnapshot = () => ({ tab: ui.tab, openId: ui.openId, sheet: ui.sheet });

function navigate(changes) {
  const wasOpen = ui.openId;
  if (changes.openId && !wasOpen) ui.libScroll = window.scrollY;
  Object.assign(ui, changes);
  history.pushState(navSnapshot(), '');
  render();
  if ('tab' in changes || ('openId' in changes && changes.openId)) window.scrollTo(0, 0);
}

window.addEventListener('popstate', e => {
  const st = e.state || {};
  const wasOpen = ui.openId;
  const hadSheet = ui.sheet;
  ui.tab = TABS.includes(st.tab) ? st.tab : 'lib';
  ui.openId = st.openId && findSeries(st.openId) ? st.openId : null;
  ui.sheet = st.sheet && findIssue(st.sheet) ? st.sheet : null;
  if (!ui.openId) ui.quick = false;
  render();
  if (wasOpen && !ui.openId) window.scrollTo(0, ui.libScroll);
  if (hadSheet && !ui.sheet) restoreFocus(hadSheet);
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

function renderShelf() {
  if (!state.series.length) {
    return '<h1>Biblioteca</h1><p class="mu">Tu biblioteca está vacía. Busca una serie en la pestaña Añadir.</p>';
  }
  const buy = toBuy();
  let html = `<h1>Biblioteca</h1>
    <div class="seg" role="tablist">
      <button role="tab" data-action="lib-view" data-view="series" aria-selected="${ui.libView === 'series'}" class="${ui.libView === 'series' ? 'on' : ''}">Series (${state.series.length})</button>
      <button role="tab" data-action="lib-view" data-view="buy" aria-selected="${ui.libView === 'buy'}" class="${ui.libView === 'buy' ? 'on' : ''}">Por comprar (${buy.length})</button>
    </div>`;

  if (ui.libView === 'buy') {
    return html + (buy.length
      ? `<p class="mu" style="margin-bottom:6px">Números ya publicados que aún no tienes.</p>${buy.map(issueRow).join('')}`
      : '<p class="mu">Lo tienes todo al día. 🎉</p>');
  }

  const filters = { all: 'Todas', follow: 'Siguiendo', paused: 'Pausadas' };
  html += `<div class="tools">
    ${Object.entries(filters).map(([k, v]) =>
      `<button class="chip ${state.filter === k ? 'on' : ''}" data-action="filter" data-filter="${k}" aria-pressed="${state.filter === k}">${v}</button>`).join('')}
    <select id="sort" aria-label="Ordenar">${Object.entries(SORTS).map(([k, v]) =>
      `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
  </div>`;

  const list = sortedSeries();
  if (!list.length) return html + '<p class="mu">No hay series en este filtro.</p>';
  return html + `<div class="shelf">${list.map(s => {
    const st = seriesStats(s);
    const pill = st.next && s.follow ? `<em class="pill">Sale ${issueDate(st.next)}</em>` : '';
    const sub = `${st.read} de ${st.released} leídos${st.upcoming ? ` · ${st.upcoming} por salir` : ''}`;
    return `<button class="bk${s.follow ? '' : ' paused'}" data-action="open-series" data-id="${esc(s.id)}">
      ${cover(s.img, s.name, s.color, pill)}
      <span class="t">${esc(s.name)}</span><span class="mu blk">${sub}${s.follow ? '' : ' · pausada'}</span>
      <span class="pg"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span></button>`;
  }).join('')}</div>`;
}

function renderSeriesDetail(s) {
  const st = seriesStats(s);
  const issues = s.issues.slice().sort((a, b) => byNumber(b, a));
  const tile = i => {
    const pill = i.read ? '<em class="pill ok">Leído</em>' : i.own ? '<em class="pill">Tengo</em>' : '';
    const label = `#${i.n}, ${i.read ? 'leído' : i.own ? 'lo tienes' : 'no lo tienes'}`;
    return `<button class="is${i.own ? '' : ' miss'}" data-action="issue-tile" data-issue="${esc(issueKey(s, i))}" aria-label="${esc(label)}">
      ${cover(i.img, s.name + ' #' + i.n, s.color, pill)}<span class="n">#${esc(i.n)}</span><span class="mu blk">${issueDate(i)}</span></button>`;
  };
  return `<button class="back" data-action="back">‹ Biblioteca</button>
    <div class="hero">${cover(s.img, s.name, s.color)}<div>
      <h1 style="font-size:1.5rem;margin:0">${esc(s.name)}</h1>
      <p class="mu">${s.year ? esc(s.year) + ' · ' : ''}${st.own} obtenidos · ${st.read} leídos de ${st.released}${st.upcoming ? ` · ${st.upcoming} por salir` : ''}</p>
      <button class="switch" role="switch" aria-checked="${!!s.follow}" data-action="toggle-follow"><span class="tr"></span>Seguir novedades</button>
    </div></div>
    <div class="row" style="margin:12px 0 16px">
      <button class="btn" data-action="refresh-series">Actualizar</button>
      <button class="btn ${ui.quick ? 'on' : ''}" data-action="toggle-quick" aria-pressed="${ui.quick}">Modo rápido</button>
      <button class="btn" data-action="remove-series">Quitar</button>
    </div>
    ${s.truncated ? '<p class="mu warn" style="margin-bottom:12px">Esta serie es muy larga y no se han cargado todos sus números.</p>' : ''}
    ${ui.quick ? '<p class="quickhint">Modo rápido: toca una portada para pasar de “—” a “Tengo”, a “Leído” y vuelta a empezar.</p>' : ''}
    ${issues.length ? `<div class="issues">${issues.map(tile).join('')}</div>` : '<p class="mu">Sin números cargados. Pulsa Actualizar.</p>'}`;
}

function issueRow({ series, issue }) {
  return `<button class="li" data-action="open-issue" data-issue="${esc(issueKey(series, issue))}">
    ${cover(issue.img || series.img, '#' + issue.n, series.color)}
    <span><span class="t">${esc(series.name)} #${esc(issue.n)}</span><span class="mu blk">${issue.read ? 'Leído' : issue.own ? 'Lo tienes' : 'Pendiente'}</span></span>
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
        ${cover(issue.img || series.img, series.name + ' #' + issue.n, series.color, `<em class="pill">${issueDate(issue)}</em>`)}
        <span class="n">${esc(series.name)} #${esc(issue.n)}</span></button>`).join('')
    : '<p class="mu" style="padding:0 16px 8px">No hay lanzamientos próximos.</p>';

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
    el.hidden = true;
    el.innerHTML = '';
    document.body.classList.remove('lock');
    return;
  }
  const { series: s, issue: i } = found;
  const wasOpen = !el.hidden;
  el.hidden = false;
  document.body.classList.add('lock');
  el.innerHTML = `<div class="bd" data-action="sheet-close"></div>
    <div class="sh" role="dialog" aria-modal="true" aria-label="${esc(s.name)} #${esc(i.n)}">
      ${cover(i.img || s.img, s.name + ' #' + i.n, s.color)}
      <div>
        <div><h3>${esc(s.name)} #${esc(i.n)}</h3>
          <p class="mu">${i.date ? issueDate(i, true) + (i.approx ? ' (aprox.)' : '') : 'Sin fecha'}</p></div>
        <button class="btn ${i.own ? 'on' : ''}" data-action="sheet-toggle" data-field="own" aria-pressed="${i.own}">Lo tengo</button>
        <button class="btn ${i.read ? 'on' : ''}" data-action="sheet-toggle" data-field="read" aria-pressed="${i.read}">Leído</button>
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
  if (field === 'read' && value) issue.own = true;
  if (field === 'own' && !value) issue.read = false;
}

function snapshotIssues(series) {
  return series.issues.map(i => ({ id: i.id, own: i.own, read: i.read }));
}

function restoreIssues(series, snap) {
  const byId = new Map(snap.map(x => [String(x.id), x]));
  series.issues.forEach(i => {
    const x = byId.get(String(i.id));
    if (x) { i.own = x.own; i.read = x.read; }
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
  btn.textContent = ui.refreshing ? 'Actualizando…' : 'Actualizar todo';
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
  ui.libView = 'series';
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
  'open-series': el => navigate({ openId: el.dataset.id, sheet: null }),
  'back': () => goBack('series'),
  'lib-view': el => { ui.libView = el.dataset.view; renderLibrary(); },
  'filter': el => { state.filter = el.dataset.filter; saveState(); renderLibrary(); },
  'open-issue': el => navigate({ sheet: el.dataset.issue }),
  'issue-tile': el => {
    if (!ui.quick) return actions['open-issue'](el);
    const found = findIssue(el.dataset.issue);
    if (!found) return;
    const i = found.issue;
    if (i.read) { i.own = false; i.read = false; }   // leído → nada
    else if (i.own) i.read = true;                   // tengo → leído
    else i.own = true;                               // nada → tengo
    saveState();
    renderLibrary();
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
      saveState();
      toast(s.truncated ? 'Actualizada (faltan números: serie muy larga)' : 'Serie actualizada');
    } catch (e) {
      toast(e.message);
    }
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
    render();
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
  if (e.target.tagName === 'IMG' && e.target.closest('.cv')) e.target.remove();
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
  TABS.forEach(t => ($('#v-' + t).hidden = t !== ui.tab));
  document.querySelectorAll('nav [data-tab]').forEach(b => {
    const on = b.dataset.tab === ui.tab;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  // Solo se pinta la pestaña visible (menos trabajo y sin recrear portadas ocultas).
  if (ui.tab === 'lib') renderLibrary();
  if (ui.tab === 'cal') renderCalendar();
  renderSheet();
  renderSettings();
}

$('#api').value = state.api;
if (!state.api) ui.tab = 'set';
history.replaceState(navSnapshot(), '');
render();
if (state.api) refreshAll(true);
if (state.series.length) persistStorage();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
