// ─── Constants ───
const GIST_API = 'https://api.github.com/gists';
const DEBOUNCE_MS = 750;
const LS_TOKEN = 'cy_token';
const LS_GIST_ID = 'cy_gist_id';
const LS_LAST_SYNCED = 'cy_last_synced';

// ─── Storage ───
function getCreds() {
  return {
    token: localStorage.getItem(LS_TOKEN),
    gistId: localStorage.getItem(LS_GIST_ID),
  };
}
function saveCreds(token, gistId) {
  localStorage.setItem(LS_TOKEN, token);
  localStorage.setItem(LS_GIST_ID, gistId);
}
function clearCreds() {
  localStorage.removeItem(LS_TOKEN);
  localStorage.removeItem(LS_GIST_ID);
  localStorage.removeItem(LS_LAST_SYNCED);
}

// ─── Gist API ───
async function fetchState() {
  const { token, gistId } = getCreds();
  const res = await fetch(`${GIST_API}/${gistId}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw Object.assign(new Error('fetch_failed'), { status: res.status });
  const data = await res.json();
  const file = data.files?.['state.json'];
  if (!file) throw new Error('no_state_file');
  let parsed;
  try { parsed = JSON.parse(file.content || '{}'); } catch { throw new Error('malformed'); }
  if (!parsed || typeof parsed !== 'object') throw new Error('malformed');
  return { version: parsed.version ?? 1, watched: parsed.watched ?? {}, lastUpdated: parsed.lastUpdated ?? null };
}

async function pushState(state) {
  const { token, gistId } = getCreds();
  const body = JSON.stringify({
    files: { 'state.json': { content: JSON.stringify(state, null, 2) } },
  });
  const res = await fetch(`${GIST_API}/${gistId}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body,
  });
  if (!res.ok) throw Object.assign(new Error('push_failed'), { status: res.status });
}

// ─── State management ───
const state = {
  watched: {},      // { "1": true, ... }
  syncStatus: 'idle', // idle | pending | syncing | error
  lastSynced: null,
  filter: 'all',    // all | unwatched | watched
  search: '',
  collapseAll: false,
  weekCollapsed: {}, // { weekNum: bool }
  movies: null,     // loaded from movies.json
  lastPushedWatched: null, // snapshot of what's on the gist
};

function setWatched(day, value) {
  const key = String(day);
  if (value) state.watched[key] = true;
  else delete state.watched[key];
}
function isWatched(day) { return !!state.watched[String(day)]; }
function watchedCount() { return Object.keys(state.watched).length; }

// ─── IMDb URL ───
function imdbUrl(film) {
  if (film.imdb_id) return `https://www.imdb.com/title/${film.imdb_id}/`;
  const q = encodeURIComponent(`${film.title} ${film.year}`);
  return `https://www.imdb.com/find/?q=${q}`;
}

// ─── Sync engine ───
let debounceTimer = null;
let retryTimer = null;
let retryCount = 0;
const MAX_RETRY_DELAY = 30000;

function setSyncStatus(s, msg) {
  state.syncStatus = s;
  updateSyncIndicator(s, msg);
}

function scheduleSync() {
  setSyncStatus('pending');
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(doSync, DEBOUNCE_MS);
}

async function doSync() {
  if (!navigator.onLine) {
    setSyncStatus('error', 'Offline — will sync when reconnected');
    return;
  }
  // Safety check: don't push empty over non-empty
  const isEmpty = Object.keys(state.watched).length === 0;
  const wasNonEmpty = state.lastPushedWatched && Object.keys(state.lastPushedWatched).length > 0;
  if (isEmpty && wasNonEmpty) {
    setSyncStatus('error', 'Refusing to push empty state over existing data');
    return;
  }

  setSyncStatus('syncing');
  try {
    const payload = { version: 1, watched: state.watched, lastUpdated: new Date().toISOString() };
    await pushState(payload);
    state.lastPushedWatched = { ...state.watched };
    state.lastSynced = Date.now();
    localStorage.setItem(LS_LAST_SYNCED, String(state.lastSynced));
    retryCount = 0;
    clearTimeout(retryTimer);
    setSyncStatus('idle');
    startSyncTimestampTick();
  } catch (err) {
    if (err.status === 401) {
      setSyncStatus('error', 'Token invalid — reconnect in Settings');
      return;
    }
    if (err.status === 404) {
      setSyncStatus('error', 'Gist not found — reconnect in Settings');
      return;
    }
    if (err.status === 429) {
      setSyncStatus('error', 'Rate limited — backing off 1 minute');
      retryTimer = setTimeout(doSync, 60000);
      return;
    }
    const delay = Math.min(1000 * Math.pow(2, retryCount), MAX_RETRY_DELAY);
    retryCount++;
    setSyncStatus('error', `Sync failed — retrying in ${Math.round(delay / 1000)}s`);
    retryTimer = setTimeout(doSync, delay);
  }
}

function retryNow() {
  clearTimeout(retryTimer);
  retryCount = 0;
  doSync();
}

let timestampInterval = null;
function startSyncTimestampTick() {
  clearInterval(timestampInterval);
  timestampInterval = setInterval(() => {
    if (state.syncStatus === 'idle') updateSyncIndicator('idle');
  }, 15000);
}

window.addEventListener('online', () => {
  if (state.syncStatus === 'error') retryNow();
});

// ─── Relative time ───
function relativeTime(ts) {
  if (!ts) return '';
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 10) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

// ─── Filtering / search ───
function matchesSearch(film, weekTitle, q) {
  if (!q) return true;
  const lq = q.toLowerCase();
  return (
    film.title.toLowerCase().includes(lq) ||
    film.director.toLowerCase().includes(lq) ||
    film.country.toLowerCase().includes(lq) ||
    String(film.year).includes(lq) ||
    weekTitle.toLowerCase().includes(lq)
  );
}

function applyFilters(week) {
  const q = state.search.trim();
  return week.films.filter(film => {
    const watched = isWatched(film.day);
    if (state.filter === 'unwatched' && watched) return false;
    if (state.filter === 'watched' && !watched) return false;
    return matchesSearch(film, week.title, q);
  });
}

// ─── Rendering ───
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const child of children) {
    if (child == null) continue;
    e.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return e;
}

function renderFilm(film) {
  const watched = isWatched(film.day);
  const row = el('div', { class: `film-row${watched ? ' watched' : ''}`, 'data-day': film.day });

  const check = el('div', { class: 'film-check' }, watched ? '☑' : '☐');
  const body = el('div', { class: 'film-body' });

  const link = el('a', {
    class: 'film-imdb',
    href: imdbUrl(film),
    target: '_blank',
    rel: 'noopener noreferrer',
    title: 'Open on IMDb',
    onclick: e => e.stopPropagation(),
  }, '↗');

  const titleLine = el('div', { class: 'film-title-line' },
    el('span', { class: 'film-day' }, `Day ${film.day}`),
    el('span', { class: 'film-title' }, film.title),
    el('span', { class: 'film-year' }, `(${film.year})`),
    link,
  );

  const meta = el('div', { class: 'film-meta' }, `${film.director}, ${film.country}. ${film.recognition}`);
  body.appendChild(titleLine);
  body.appendChild(meta);

  row.appendChild(check);
  row.appendChild(body);

  row.addEventListener('click', e => {
    // Don't toggle if the click was on the IMDb link
    if (e.target.closest('.film-imdb')) return;
    const newVal = !isWatched(film.day);
    setWatched(film.day, newVal);
    // Update this row in place
    row.classList.toggle('watched', newVal);
    check.textContent = newVal ? '☑' : '☐';
    // Update week progress
    const weekSection = row.closest('.week-section');
    if (weekSection) {
      const weekNum = parseInt(weekSection.dataset.week);
      updateWeekProgress(weekNum, weekSection);
    }
    updateProgress();
    updateStatsPanel();
    scheduleSync();
  });

  return row;
}

function updateWeekProgress(weekNum, weekSection) {
  const week = state.movies.weeks.find(w => w.number === weekNum);
  if (!week) return;
  const visibleFilms = applyFilters(week);
  const watched = visibleFilms.filter(f => isWatched(f.day)).length;
  const total = visibleFilms.length;
  const prog = weekSection.querySelector('.week-progress');
  if (prog) prog.textContent = `${watched}/${total}`;
}

function renderWeek(week) {
  const visibleFilms = applyFilters(week);
  if (visibleFilms.length === 0) return null;

  const hasActiveFilter = state.search.trim() !== '' || state.filter !== 'all';
  const collapsed = hasActiveFilter ? false : (state.weekCollapsed[week.number] ?? false);
  const section = el('div', {
    class: `week-section${collapsed ? ' collapsed' : ''}`,
    'data-week': week.number,
  });

  const watchedInVisible = visibleFilms.filter(f => isWatched(f.day)).length;

  const heading = el('div', { class: 'week-heading' },
    el('span', { class: 'week-chevron' }, '▼'),
    el('span', { class: 'week-title-text' }, `Week ${week.number} — ${week.title}`),
    el('span', { class: 'week-progress' }, `${watchedInVisible}/${visibleFilms.length}`),
  );

  heading.addEventListener('click', () => {
    const isCollapsed = section.classList.toggle('collapsed');
    state.weekCollapsed[week.number] = isCollapsed;
  });

  const filmsContainer = el('div', { class: 'week-films' });
  for (const film of visibleFilms) {
    filmsContainer.appendChild(renderFilm(film));
  }

  section.appendChild(heading);
  section.appendChild(filmsContainer);
  return section;
}

function renderStats() {
  const section = el('div', { class: 'stats-section collapsed' });
  const heading = el('div', { class: 'stats-heading' },
    el('span', { class: 'stats-chevron' }, '▼'),
    el('span', {}, 'Stats'),
  );
  heading.addEventListener('click', () => section.classList.toggle('collapsed'));

  const body = el('div', { class: 'stats-body' });
  body.appendChild(buildStatsContent());

  section.appendChild(heading);
  section.appendChild(body);
  return section;
}

function buildStatsContent() {
  const allFilms = state.movies.weeks.flatMap(w => w.films);
  const total = allFilms.length;
  const watchedDays = Object.keys(state.watched).map(Number).filter(d => d >= 1 && d <= 365);
  const count = watchedDays.length;
  const pct = total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';

  // Weeks fully complete
  const weeksComplete = state.movies.weeks.filter(w => w.films.every(f => isWatched(f.day))).length;
  const totalWeeks = state.movies.weeks.length;

  // Streak: longest contiguous block of sorted watched days
  const sorted = [...watchedDays].sort((a, b) => a - b);
  let streak = 0, best = 0, cur = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] === sorted[i - 1] + 1) { cur++; best = Math.max(best, cur); }
    else { cur = 1; }
  }
  streak = best;

  const frag = document.createDocumentFragment();

  // Overview
  const ov = el('div', { class: 'stats-overview' });
  ov.innerHTML = `
    <p><span class="stats-label">Total watched:</span> <strong>${count} / ${total}</strong> (${pct}%)</p>
    <p><span class="stats-label">Weeks complete:</span> <strong>${weeksComplete} of ${totalWeeks}</strong></p>
    <p><span class="stats-label">Best streak:</span> <strong>${streak}</strong> consecutive days</p>
  `;
  frag.appendChild(ov);

  // By decade
  const decadeHeading = el('div', { class: 'stats-subheading' }, 'By Decade');
  frag.appendChild(decadeHeading);

  const decades = {};
  for (const film of allFilms) {
    const d = Math.floor(film.year / 10) * 10;
    if (!decades[d]) decades[d] = { total: 0, watched: 0 };
    decades[d].total++;
    if (isWatched(film.day)) decades[d].watched++;
  }
  const maxDecadeTotal = Math.max(...Object.values(decades).map(d => d.total));
  for (const decade of Object.keys(decades).sort()) {
    const { total: dt, watched: dw } = decades[decade];
    const fillPct = dt > 0 ? (dw / dt) * 100 : 0;
    const row = el('div', { class: 'decade-row' },
      el('span', { class: 'decade-label' }, `${decade}s`),
      el('div', { class: 'decade-bar-track' },
        el('div', { class: 'decade-bar-fill', style: `width:${fillPct.toFixed(1)}%` }),
      ),
      el('span', { class: 'decade-count' }, `${dw}/${dt}`),
    );
    frag.appendChild(row);
  }

  // By region
  const regionHeading = el('div', { class: 'stats-subheading' }, 'By Region');
  frag.appendChild(regionHeading);

  const regionMap = {
    'North America': ['US', 'Canada', 'USA'],
    'Europe': ['Germany', 'France', 'Italy', 'Spain', 'UK', 'Sweden', 'Denmark', 'Norway', 'Finland', 'Austria', 'Switzerland', 'Netherlands', 'Belgium', 'Portugal', 'Poland', 'Czech', 'Hungary', 'Romania', 'Yugoslavia', 'Greece', 'Ireland', 'USSR', 'Russia', 'W. Germany', 'East Germany', 'Czechoslovakia', 'Bosnia', 'Serbia', 'Croatia', 'Slovenia', 'Slovakia', 'Lithuania', 'Latvia', 'Estonia', 'Ukraine', 'Bulgaria', 'Albania', 'Iceland'],
    'East Asia': ['Japan', 'China', 'Hong Kong', 'Taiwan', 'South Korea', 'S. Korea', 'Korea'],
    'South / SE Asia': ['India', 'Thailand', 'Vietnam', 'Philippines', 'Indonesia', 'Malaysia', 'Singapore', 'Bangladesh', 'Sri Lanka'],
    'Middle East': ['Iran', 'Israel', 'Turkey', 'Lebanon', 'Palestine', 'Iraq', 'Egypt'],
    'Latin America': ['Mexico', 'Brazil', 'Argentina', 'Colombia', 'Chile', 'Cuba', 'Venezuela', 'Peru', 'Bolivia', 'Uruguay', 'Paraguay'],
    'Africa': ['Senegal', 'Mali', 'Mauritania', 'South Africa', 'S. Africa', 'Algeria', 'Morocco', 'Tunisia', 'Nigeria', 'Ethiopia', 'Kenya'],
  };

  function getRegion(country) {
    const first = country.split('/')[0].trim();
    for (const [region, countries] of Object.entries(regionMap)) {
      if (countries.some(c => first.toLowerCase().includes(c.toLowerCase()) || c.toLowerCase().includes(first.toLowerCase()))) {
        return region;
      }
    }
    return 'Other / Multi';
  }

  const regions = {};
  for (const [r] of Object.entries(regionMap)) regions[r] = { total: 0, watched: 0 };
  regions['Other / Multi'] = { total: 0, watched: 0 };

  for (const film of allFilms) {
    const r = getRegion(film.country);
    regions[r].total++;
    if (isWatched(film.day)) regions[r].watched++;
  }

  const maxRegTotal = Math.max(...Object.values(regions).map(r => r.total));
  for (const [region, { total: rt, watched: rw }] of Object.entries(regions)) {
    if (rt === 0) continue;
    const fillPct = maxRegTotal > 0 ? (rt / maxRegTotal) * 100 : 0;
    const row = el('div', { class: 'region-row' },
      el('span', { class: 'region-label' }, region),
      el('div', { class: 'region-bar-track' },
        el('div', { class: 'region-bar-fill', style: `width:${fillPct.toFixed(1)}%` }),
      ),
      el('span', { class: 'region-count' }, `${rw}/${rt}`),
    );
    frag.appendChild(row);
  }

  // Oldest / newest watched
  const extremes = el('div', { class: 'stats-extremes' });
  if (watchedDays.length > 0) {
    const watchedFilms = allFilms.filter(f => isWatched(f.day));
    const oldest = watchedFilms.reduce((a, b) => a.year < b.year ? a : b);
    const newest = watchedFilms.reduce((a, b) => a.year > b.year ? a : b);
    extremes.innerHTML = `
      <p><span class="stats-label">Oldest watched:</span> ${oldest.title} (${oldest.year})</p>
      <p><span class="stats-label">Most recent watched:</span> ${newest.title} (${newest.year})</p>
    `;
  } else {
    extremes.innerHTML = `<p class="stats-label">No films watched yet.</p>`;
  }
  frag.appendChild(extremes);

  return frag;
}

function updateProgress() {
  const total = state.movies?.weeks.flatMap(w => w.films).length ?? 365;
  const count = watchedCount();
  const pct = total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';
  const fill = document.querySelector('.progress-bar-fill');
  const text = document.querySelector('.progress-text');
  if (fill) fill.style.width = `${pct}%`;
  if (text) text.textContent = `${count} / ${total} watched (${pct}%)`;
}

function updateStatsPanel() {
  const statsBody = document.querySelector('.stats-body');
  if (!statsBody) return;
  statsBody.innerHTML = '';
  statsBody.appendChild(buildStatsContent());
}

function updateSyncIndicator(status, msg) {
  const dot = document.querySelector('.sync-dot');
  const label = document.querySelector('.sync-label');
  const retryBtn = document.querySelector('.sync-retry-btn');
  if (!dot || !label) return;

  dot.className = `sync-dot ${status}`;
  if (status === 'idle') {
    const ts = state.lastSynced || parseInt(localStorage.getItem(LS_LAST_SYNCED) || '0') || null;
    label.textContent = ts ? `Synced ${relativeTime(ts)}` : 'Synced';
    if (retryBtn) retryBtn.style.display = 'none';
  } else if (status === 'pending' || status === 'syncing') {
    label.textContent = 'Saving…';
    if (retryBtn) retryBtn.style.display = 'none';
  } else {
    label.textContent = msg || 'Sync failed';
    if (retryBtn) retryBtn.style.display = 'inline-block';
  }
}

function renderApp() {
  const appEl = document.getElementById('app');
  appEl.innerHTML = '';

  // Header
  const header = el('div', { id: 'header' });
  const headerRow = el('div', { class: 'header-row' });

  const title = el('h1', { class: 'app-title' }, 'Cinema Year');

  const ts = state.lastSynced || parseInt(localStorage.getItem(LS_LAST_SYNCED) || '0') || null;
  const syncLabel = ts ? `Synced ${relativeTime(ts)}` : 'Synced';
  const retryBtn = el('button', { class: 'sync-retry-btn', style: 'display:none', onclick: retryNow }, 'Retry');
  const syncInd = el('div', { class: 'sync-indicator' },
    el('div', { class: `sync-dot ${state.syncStatus}` }),
    el('span', { class: 'sync-label' }, syncLabel),
    retryBtn,
  );
  const settingsBtn = el('button', { class: 'settings-btn', title: 'Settings', onclick: openSettings }, '⚙');

  const headerRight = el('div', { class: 'header-right' }, syncInd, settingsBtn);
  headerRow.appendChild(title);
  headerRow.appendChild(headerRight);

  const total = state.movies?.weeks.flatMap(w => w.films).length ?? 365;
  const count = watchedCount();
  const pct = total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';

  const progressRow = el('div', { class: 'progress-row' },
    el('div', { class: 'progress-bar-wrap' },
      el('div', { class: 'progress-bar-fill', style: `width:${pct}%` }),
    ),
    el('div', { class: 'progress-text' }, `${count} / ${total} watched (${pct}%)`),
  );

  header.appendChild(headerRow);
  header.appendChild(progressRow);
  appEl.appendChild(header);

  // Controls
  const controls = el('div', { id: 'controls' });
  const inner = el('div', { class: 'controls-inner' });

  const chips = el('div', { class: 'filter-chips' });
  for (const [label, val] of [['All', 'all'], ['Unwatched', 'unwatched'], ['Watched', 'watched']]) {
    const chip = el('button', {
      class: `chip${state.filter === val ? ' active' : ''}`,
      onclick: () => {
        state.filter = val;
        document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        reRenderFilmList();
      },
    }, label);
    chips.appendChild(chip);
  }

  const searchInput = el('input', {
    class: 'search-input',
    type: 'search',
    placeholder: '🔍 Search films…',
    value: state.search,
    oninput: e => { state.search = e.target.value; reRenderFilmList(); },
  });

  const collapseBtns = el('div', { class: 'collapse-btns' },
    el('button', { class: 'text-btn', onclick: () => { collapseAll(true); } }, 'Collapse all'),
    el('button', { class: 'text-btn', onclick: () => { collapseAll(false); } }, 'Expand all'),
  );

  inner.appendChild(chips);
  inner.appendChild(el('div', { class: 'search-wrap' }, searchInput));
  inner.appendChild(collapseBtns);
  controls.appendChild(inner);
  appEl.appendChild(controls);

  // Sticky offset for controls
  requestAnimationFrame(() => {
    const h = header.getBoundingClientRect().height;
    controls.style.top = `${h}px`;
  });

  // Main film list
  const main = el('div', { id: 'film-list-container' });
  renderFilmList(main);
  appEl.appendChild(main);

  // Settings modal (hidden)
  appEl.appendChild(renderSettingsModal());
}

function renderFilmList(container) {
  container.innerHTML = '';
  let anyVisible = false;
  for (const week of state.movies.weeks) {
    const weekEl = renderWeek(week);
    if (weekEl) { container.appendChild(weekEl); anyVisible = true; }
  }
  if (!anyVisible) {
    container.appendChild(el('div', { class: 'empty-state' }, 'No films match your filters.'));
  }
  container.appendChild(renderStats());
}

function reRenderFilmList() {
  const container = document.getElementById('film-list-container');
  if (!container) return;
  renderFilmList(container);
}

function collapseAll(collapsed) {
  for (const week of state.movies.weeks) {
    state.weekCollapsed[week.number] = collapsed;
  }
  reRenderFilmList();
}

// ─── Setup flow ───
function showSetup(errorMsg) {
  const appEl = document.getElementById('app');
  appEl.innerHTML = '';

  const card = el('div', { id: 'setup-card' });
  card.innerHTML = `
    <h1 class="setup-title">Cinema Year — Setup</h1>
    <p class="setup-subtitle">Your watch state lives in a private GitHub Gist you own. Your token never leaves this browser.</p>

    <div class="setup-step">
      <div class="setup-step-label">Step 1 — Create a private Gist</div>
      <ol>
        <li>Go to <a href="https://gist.github.com" target="_blank" rel="noopener noreferrer">gist.github.com</a></li>
        <li>Create a <strong>secret</strong> gist with one file named <code>state.json</code></li>
        <li>Initial contents: <code>{}</code></li>
        <li>Copy the Gist ID from the URL (long hash after your username)</li>
      </ol>
    </div>

    <div class="setup-step">
      <div class="setup-step-label">Step 2 — Create a Personal Access Token</div>
      <ol>
        <li>Go to <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener noreferrer">github.com/settings/personal-access-tokens</a></li>
        <li>Generate a fine-grained token</li>
        <li>Permissions: only <strong>Gists → Read and Write</strong></li>
        <li>Copy the token (starts with <code>github_pat_</code>)</li>
      </ol>
    </div>

    <div class="setup-step">
      <div class="setup-step-label">Step 3 — Connect</div>
      <div class="setup-fields">
        <div>
          <div class="field-label">Gist ID</div>
          <input id="setup-gist-id" class="field-input" type="text" placeholder="abc123def456…" autocomplete="off" spellcheck="false">
        </div>
        <div>
          <div class="field-label">Token</div>
          <input id="setup-token" class="field-input" type="password" placeholder="github_pat_…" autocomplete="off" spellcheck="false">
        </div>
      </div>
      <div id="setup-error" class="setup-error${errorMsg ? ' visible' : ''}">${errorMsg || ''}</div>
      <button id="setup-connect" class="btn-primary">Connect</button>
    </div>
  `;

  appEl.appendChild(card);

  document.getElementById('setup-connect').addEventListener('click', validateAndSaveCreds);
  document.getElementById('setup-token').addEventListener('keydown', e => {
    if (e.key === 'Enter') validateAndSaveCreds();
  });
  document.getElementById('setup-gist-id').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('setup-token').focus();
  });
}

async function validateAndSaveCreds() {
  const gistIdInput = document.getElementById('setup-gist-id');
  const tokenInput = document.getElementById('setup-token');
  const errorEl = document.getElementById('setup-error');
  const btn = document.getElementById('setup-connect');

  const gistId = gistIdInput.value.trim();
  const token = tokenInput.value.trim();

  errorEl.className = 'setup-error';
  gistIdInput.classList.remove('error');
  tokenInput.classList.remove('error');

  if (!gistId) { gistIdInput.classList.add('error'); showSetupError('Gist ID is required.'); return; }
  if (!token)  { tokenInput.classList.add('error');  showSetupError('Token is required.'); return; }

  btn.disabled = true;
  btn.textContent = 'Connecting…';

  try {
    const res = await fetch(`${GIST_API}/${gistId}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });

    if (res.status === 401) { showSetupError('Invalid token — check it and try again.'); return; }
    if (res.status === 404) { showSetupError('Gist not found — check the ID.'); return; }
    if (!res.ok) { showSetupError(`GitHub returned ${res.status}. Try again.`); return; }

    const data = await res.json();
    if (!data.files?.['state.json']) {
      showSetupError('Gist must contain a file named state.json — create it with {} and try again.');
      return;
    }

    saveCreds(token, gistId);
    await init();
  } catch {
    showSetupError('Network error — check your connection and try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect';
  }
}

function showSetupError(msg) {
  const el = document.getElementById('setup-error');
  if (el) { el.textContent = msg; el.className = 'setup-error visible'; }
}

// ─── Settings panel ───
function renderSettingsModal() {
  const overlay = el('div', { id: 'settings-overlay' });
  const panel = el('div', { id: 'settings-panel' });

  const { gistId } = getCreds();
  const maskedId = gistId ? `${gistId.slice(0, 6)}…${gistId.slice(-4)}` : '—';

  panel.innerHTML = `
    <div class="settings-title">
      Settings
      <button class="settings-close" id="settings-close-btn">✕</button>
    </div>

    <div class="settings-row">
      <div class="settings-row-label">Gist ID</div>
      <div class="settings-gist-id">${maskedId}</div>
      <button class="btn-secondary" id="settings-change-creds" style="margin-top:8px">Change credentials</button>
    </div>

    <hr class="settings-divider">

    <div class="settings-row">
      <div class="settings-row-label">Export watched state</div>
      <button class="btn-secondary" id="settings-export">Export JSON</button>
    </div>

    <div class="settings-row">
      <div class="settings-row-label">Import watched state</div>
      <input type="file" id="settings-import-file" accept=".json" style="display:none">
      <button class="btn-secondary" id="settings-import">Import JSON</button>
    </div>

    <hr class="settings-divider">

    <div class="settings-row">
      <div class="settings-row-label">Clear all local data (does not touch the Gist)</div>
      <button class="btn-danger" id="settings-clear">Clear local data</button>
    </div>
  `;

  overlay.appendChild(panel);

  overlay.addEventListener('click', e => { if (e.target === overlay) closeSettings(); });

  // Wire up after appended
  setTimeout(() => {
    document.getElementById('settings-close-btn')?.addEventListener('click', closeSettings);
    document.getElementById('settings-change-creds')?.addEventListener('click', () => {
      closeSettings();
      clearCreds();
      showSetup();
    });
    document.getElementById('settings-export')?.addEventListener('click', exportState);
    document.getElementById('settings-import')?.addEventListener('click', () => {
      document.getElementById('settings-import-file')?.click();
    });
    document.getElementById('settings-import-file')?.addEventListener('change', importState);
    document.getElementById('settings-clear')?.addEventListener('click', () => {
      if (confirm('Clear all local data? You will need to reconnect. Your Gist is not affected.')) {
        clearCreds();
        location.reload();
      }
    });
  }, 0);

  return overlay;
}

function openSettings() {
  const overlay = document.getElementById('settings-overlay');
  if (overlay) overlay.classList.add('open');
}

function closeSettings() {
  const overlay = document.getElementById('settings-overlay');
  if (overlay) overlay.classList.remove('open');
}

function exportState() {
  const payload = { version: 1, watched: state.watched, lastUpdated: new Date().toISOString() };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const date = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `cinema-year-state-${date}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function importState(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async ev => {
    let parsed;
    try { parsed = JSON.parse(ev.target.result); } catch {
      alert('Invalid JSON file.'); return;
    }
    if (!parsed || typeof parsed.watched !== 'object') {
      alert('Invalid state file — expected { watched: {...} }.'); return;
    }
    if (!confirm('This will overwrite your current state. Continue?')) return;

    state.watched = parsed.watched;
    state.lastPushedWatched = null;
    closeSettings();
    renderApp();
    scheduleSync();
  };
  reader.readAsText(file);
  e.target.value = '';
}

// ─── Bootstrap ───
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSettings(); });

async function init() {
  // Load movies
  if (!state.movies) {
    const res = await fetch('./movies.json');
    state.movies = await res.json();
  }

  const { token, gistId } = getCreds();
  if (!token || !gistId) { showSetup(); return; }

  // Show loading state
  const appEl = document.getElementById('app');
  appEl.innerHTML = `<div style="text-align:center;padding:80px 20px;color:var(--text-muted)"><div class="spinner"></div><p style="margin-top:16px">Loading your watchlist…</p></div>`;

  try {
    const loaded = await fetchState();
    state.watched = loaded.watched;
    state.lastPushedWatched = { ...loaded.watched };
    const stored = parseInt(localStorage.getItem(LS_LAST_SYNCED) || '0');
    state.lastSynced = stored || Date.now();
    if (!stored) localStorage.setItem(LS_LAST_SYNCED, String(state.lastSynced));
    renderApp();
    setSyncStatus('idle');
    startSyncTimestampTick();
  } catch (err) {
    if (err.message === 'malformed') {
      appEl.innerHTML = `<div class="banner error" style="max-width:560px;margin:60px auto">Could not parse state.json — fix the Gist or import a backup. <button class="btn-secondary" onclick="window.location.reload()" style="margin-left:auto">Retry</button></div>`;
      return;
    }
    if (err.status === 401) { showSetup('Token invalid or expired — re-enter your credentials.'); return; }
    if (err.status === 404) { showSetup('Gist not found — check the ID.'); return; }
    appEl.innerHTML = `<div class="banner error" style="max-width:560px;margin:60px auto">Failed to load state: ${err.message}. <button class="btn-secondary" onclick="window.location.reload()" style="margin-left:auto">Retry</button></div>`;
  }
}

init();
