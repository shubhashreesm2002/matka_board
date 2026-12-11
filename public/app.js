// Matka Board front end: vanilla JS, hash routing, live updates over SSE.

const $app = document.getElementById('app');
const state = {
  results: null,
  connected: false,
  favs: new Set(JSON.parse(localStorage.getItem('mb.favs') || '[]')),
  charts: new Map(), // slug -> chart
  stats: new Map(), // `${slug}:${days}` -> stats
  detail: { tab: 'chart', weeks: 26, jodiWeeks: 104, year: '' },
  digits: { slug: localStorage.getItem('mb.digits.slug') || '', side: localStorage.getItem('mb.digits.side') || 'open' },
};

// ---------- utils ----------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** India time: minutes into the market day (00:00–02:59 count as after midnight). */
function clockMin(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return null;
  const v = +m[1] * 60 + +m[2];
  return v < 180 ? v + 1440 : v;
}
function istNow() {
  const d = new Date(Date.now() + 5.5 * 3600e3);
  return { hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds() };
}
function nowMin() {
  const { hh, mm, ss } = istNow();
  const v = hh * 60 + mm + ss / 60;
  return v < 180 ? v + 1440 : v;
}
function fmt12(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) return '--';
  const h = +m[1];
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}
function fmtDur(min) {
  min = Math.max(0, Math.round(min));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
function fmtDate(iso, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  if (!iso) return '';
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { ...opts, timeZone: 'UTC' });
}
function ago(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}
const isSpecial = (j) => j?.length === 2 && (j[0] === j[1] || Math.abs(j[0] - j[1]) === 5);

const icons = {
  star: (on) =>
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>`,
  back: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>`,
};

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ---------- market state ----------

/**
 * Status follows the source's data, not its listed times: the source often
 * publishes well before (or after) the times it prints.
 *
 * live      – open declared and waiting for close, or in the source's LIVE UPDATE box
 * declared  – full result out today
 * upcoming  – nothing out today yet, listed open time still ahead
 * awaiting  – nothing out today yet, listed open time has passed
 * nores     – nothing out today and the listed close was over an hour ago (holiday/off day)
 */
function marketState(m) {
  const now = nowMin();
  const o = clockMin(m.openTime);
  const c = clockMin(m.closeTime);
  const r = m.result;
  // With a stored history the server knows whether this is still yesterday's
  // result. Without one, fall back to the clock.
  const carried = m.hasChart ? m.carried : o != null && now < o && r.status !== 'pending';
  const today = carried || r.status === 'pending' ? null : r;

  let kind;
  if (!today) {
    if (o != null && now < o) kind = 'upcoming';
    else if (c != null && now > c + 60) kind = 'nores';
    else kind = 'awaiting';
  } else if (today.status === 'open' || m.sourceLive) kind = 'live';
  else kind = 'declared';

  let note = '';
  let progress = null;
  if (kind === 'upcoming') note = `Opens in <span class="cd">${fmtDur(o - now)}</span>`;
  else if (kind === 'awaiting') note = `Open due ${fmt12(m.openTime)}`;
  else if (kind === 'nores') note = 'No result today';
  else if (kind === 'live' && today.status === 'open') {
    note = c != null && now < c ? `Close in <span class="cd">${fmtDur(c - now)}</span>` : 'Close result due';
    if (o != null && c != null && now >= o && now <= c) progress = ((now - o) / (c - o)) * 100;
  } else if (kind === 'live') note = 'Result just declared';
  else note = 'Result declared';

  return { kind, today, carried, note, progress };
}

const BADGE = {
  live: '<span class="badge b-live"><i></i>Live</span>',
  declared: '<span class="badge b-declared">Declared</span>',
  upcoming: '<span class="badge b-upcoming">Upcoming</span>',
  awaiting: '<span class="badge b-awaiting"><i></i>Awaiting</span>',
  nores: '<span class="badge b-nores">No result</span>',
};

function resultHtml(r) {
  const digits = (p) =>
    p ? `<span class="panna">${[...p].map((d) => `<span>${d}</span>`).join('')}</span>` : `<span class="panna empty"><span>·</span><span>·</span><span>·</span></span>`;
  let jodi;
  if (r?.jodi) jodi = `<span class="jodi${isSpecial(r.jodi) ? ' special' : ''}">${r.jodi}</span>`;
  else if (r?.openAnk != null) jodi = `<span class="jodi">${r.openAnk}<span style="color:var(--faint)">·</span></span>`;
  else jodi = `<span class="jodi empty">··</span>`;
  return `<div class="result">${digits(r?.openPanna)}${jodi}${digits(r?.closePanna)}</div>`;
}

// ---------- home ----------

/**
 * A market's next open draw: later today if it hasn't opened yet, otherwise
 * tomorrow at its listed open time. Live markets are mid-session: null.
 */
function nextOpen(m, s, now = nowMin()) {
  const o = clockMin(m.openTime);
  if (o == null || s.kind === 'live') return null;
  if (s.kind === 'upcoming') return { mins: o - now, tomorrow: false };
  if (s.kind === 'awaiting') return { mins: 0, tomorrow: false, due: true };
  return { mins: o + 1440 - now, tomorrow: true }; // declared / no result today
}

function renderHome() {
  const R = state.results;
  if (!R) return;
  const now = nowMin();
  const enriched = R.markets.map((m) => {
    const s = marketState(m);
    return { m, s, next: nextOpen(m, s, now) };
  });
  const counts = { all: enriched.length, live: 0, declared: 0, upcoming: 0 };
  for (const { m, s, next } of enriched) {
    if (s.kind === 'live') counts.live++;
    if (s.kind === 'declared') counts.declared++;
    if (next) counts.upcoming++;
  }

  // the next markets to close or open, for the "nothing live" message
  const upNext = enriched
    .flatMap(({ m, s, next }) => {
      if (s.kind === 'live') {
        const c = clockMin(m.closeTime);
        return c != null && c > now ? [{ m, mins: c - now, label: `Close at ${fmt12(m.closeTime)}` }] : [];
      }
      if (!next || next.due) return [];
      return [{ m, mins: next.mins, label: `Open ${next.tomorrow ? 'tomorrow ' : ''}at ${fmt12(m.openTime)}` }];
    })
    .sort((a, b) => a.mins - b.mins)
    .slice(0, 4);

  // build the page frame once; later renders only fill its parts
  if (!document.getElementById('home')) {
    $app.innerHTML = `
      <section id="home">
        <div class="hero" id="hero"></div>
        <div id="liveupd"></div>
        <div class="toolbar">
          <h2 class="live-h" id="live-h"></h2>
        </div>
        <div class="grid" id="grid"></div>
        <section class="digits" id="digits" aria-labelledby="digits-h"></section>
      </section>`;
  }

  document.getElementById('hero').innerHTML = `
    <div class="intro">
      <h1>${esc(R.site?.tagline || 'Welcome to Matka Board')}</h1>
      <p>Matka Board is an online platform for fast Matka result updates. It is connected with Matka platforms to show the fastest results.</p>
    </div>
    <div class="timings rates">
      <table>
        <thead><tr><th colspan="2">Rate Figure</th></tr></thead>
        <tbody>
          <tr><td>Open / Close</td><td>10/- RS = 900/- RS</td></tr>
          <tr><td>Pana</td><td>10/- RS = 900/- RS</td></tr>
          <tr><td>Jackpot</td><td>10/- RS = 81000/- RS</td></tr>
        </tbody>
      </table>
    </div>
    <div class="timings">
      <table>
        <thead><tr><th>Market</th><th>Open</th><th>Close</th></tr></thead>
        <tbody>${(R.schedule ?? [])
          .map((t) => {
            const cells = `<td>${esc(t.name)}</td><td>${fmt12(t.openTime)}</td><td>${fmt12(t.closeTime)}</td>`;
            const cls = [t.featured && 'hl', !t.slug && 'nosrc'].filter(Boolean).join(' ');
            return t.slug && R.markets.some((m) => m.slug === t.slug)
              ? `<tr class="${cls}" data-href="#/m/${t.slug}/panel" tabindex="0">${cells}</tr>`
              : `<tr class="${cls}" title="No live results for this market">${cells}</tr>`;
          })
          .join('')}</tbody>
      </table>
    </div>`;

  // Live Matka Results: always shown. The source's own "LIVE UPDATE" picks first, then any of our
  // markets that are live by their timings; a short note when nothing is live.
  const lu = (R.liveUpdates ?? []).filter((l) => R.markets.some((m) => m.slug === l.slug));
  for (const { m, s } of enriched) {
    if (s.kind === 'live' && !lu.some((l) => l.slug === m.slug)) lu.push({ slug: m.slug, name: m.name, raw: s.today?.raw ?? '***-**-***' });
  }
  const nextUp = upNext.find((u) => u.label.startsWith('Open'));
  document.getElementById('liveupd').innerHTML = `<div class="liveupd"><span class="liveupd-h"><i></i>Live Matka Results</span>${
    lu.length
      ? lu.map((l) => `<a href="#/m/${l.slug}"><b>${esc(l.name)}</b><span>${esc(l.raw)}</span></a>`).join('')
      : `<p class="liveupd-none">No market is live right now.${nextUp ? ` Next: <b>${esc(nextUp.m.name)}</b>, ${esc(nextUp.label.toLowerCase())}.` : ''}</p>`
  }</div>`;

  document.getElementById('live-h').innerHTML = `<span class="chev">❰❰❰</span><i></i><u>MATKA RESULTS BY MARKET</u><span class="c">${counts.live}</span><span class="chev">❱❱❱</span>`;

  // only markets that are live right now: starred first, then the admin-defined order
  const shown = enriched
    .filter(({ s }) => s.kind === 'live')
    .sort((a, b) => (state.favs.has(b.m.slug) - state.favs.has(a.m.slug)) || (a.m.position ?? 0) - (b.m.position ?? 0));

  const soonest = upNext.find((u) => u.label.startsWith('Open'));
  document.getElementById('grid').innerHTML = shown.length
    ? `<div class="rlist">${shown.map(({ m, s }, i) => rowHtml(m, s, i)).join('')}</div>`
    : `<div class="empty-state">No market is live right now.${soonest ? ` Next: <a href="#/m/${soonest.m.slug}">${esc(soonest.m.name)}</a>, ${soonest.label.toLowerCase()}.` : ''}</div>`;
  renderDigits();
}

/** One market as a result row: Jodi chart · name, result, time · Panel chart. */
function rowHtml(m, s, i) {
  const r = s.today;
  const num = !r ? '***-**-***' : r.raw;
  const tone = ['t-green', 't-blue', 't-ink'][i % 3];
  return `
    <div class="rrow${m.featured ? ' featured' : ''}" data-slug="${m.slug}">
      <a class="rbtn" href="#/m/${m.slug}/jodi" aria-label="${esc(m.name)} jodi chart">Jodi</a>
      <a class="rmid" href="#/m/${m.slug}/panel" title="${esc(s.note.replace(/<[^>]+>/g, ''))}">
        <span class="rname ${tone}">${esc(m.name)}</span>
        <span class="rnum">${esc(num)}</span>
        <span class="rtime">(${fmt12(m.openTime)} - ${fmt12(m.closeTime)})</span>
      </a>
      <a class="rbtn" href="#/m/${m.slug}/panel" aria-label="${esc(m.name)} panel chart">Panel</a>
    </div>`;
}

// ---------- detail ----------

async function renderDetail(slug) {
  const m = state.results?.markets.find((x) => x.slug === slug);
  if (!m) {
    $app.innerHTML = `<div class="error-box">Unknown market “${esc(slug)}”. <a href="#/" style="color:var(--gold)">Back to all markets</a></div>`;
    return;
  }
  const s = marketState(m);
  const fav = state.favs.has(slug);
  $app.innerHTML = `
    <a class="back" href="#/">${icons.back} All markets</a>
    <section class="detail-head">
      <div>
        ${BADGE[s.kind]}
        <h1>${esc(m.name)} <button class="star${fav ? ' on' : ''}" data-star="${slug}" aria-label="Star">${icons.star(fav)}</button></h1>
        <div class="meta">
          <span>Open ${fmt12(m.openTime)}</span><span>Close ${fmt12(m.closeTime)}</span>
          <span>${s.note}</span>
          ${s.carried && m.previous ? `<span>Previous (${fmtDate(m.previous.date)}): <b style="font-family:var(--mono)">${esc(m.previous.raw)}</b></span>` : ''}
        </div>
      </div>
      ${resultHtml(s.today)}
    </section>
    <nav class="tabs" id="tabs">
      ${[['chart', 'Panel chart'], ['jodi', 'Jodi chart']]
        .map(([k, l]) => `<button data-tab="${k}" class="${state.detail.tab === k ? 'on' : ''}">${l}</button>`)
        .join('')}
    </nav>
    <div id="tab-body"><div class="loading"><div class="spinner"></div>Loading history…</div></div>`;

  try {
    await renderChart(slug, state.detail.tab);
  } catch (err) {
    const body = document.getElementById('tab-body');
    if (body) body.innerHTML = `<div class="error-box">Couldn't load history: ${esc(err.message)}</div>`;
  }
}

async function loadChart(slug) {
  if (!state.charts.has(slug)) state.charts.set(slug, await api(`/api/markets/${slug}/chart`));
  return state.charts.get(slug);
}

/** Group days into rows keyed by the Monday of their week. */
function toWeeks(chart) {
  const cols = chart.dayNames?.length ? chart.dayNames : ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const weeks = new Map();
  for (const d of chart.days) {
    if (!d.date) continue;
    const dt = new Date(`${d.date}T00:00:00Z`);
    const dow = dt.getUTCDay();
    const monday = new Date(dt.getTime() - ((dow + 6) % 7) * 86400e3).toISOString().slice(0, 10);
    if (!weeks.has(monday)) weeks.set(monday, { start: monday, cells: {} });
    weeks.get(monday).cells[NAMES[dow]] = d;
  }
  return { cols, weeks: [...weeks.values()].sort((a, b) => b.start.localeCompare(a.start)) };
}

async function renderChart(slug, kind) {
  const chart = await loadChart(slug);
  const body = document.getElementById('tab-body');
  if (!body || currentSlug() !== slug) return;
  const { cols, weeks } = toWeeks(chart);
  const today = state.results.day;
  const years = [...new Set(weeks.map((w) => w.start.slice(0, 4)))];
  const filtered = state.detail.year ? weeks.filter((w) => w.start.startsWith(state.detail.year)) : weeks;
  const limit = kind === 'chart' ? state.detail.weeks : state.detail.jodiWeeks;
  const shown = filtered.slice(0, limit);
  const fixedCount = chart.days.filter((d) => d.dateFixed).length;

  const tools = `
    <div class="panel-tools">
      <span>${chart.days.length.toLocaleString('en-IN')} draws since ${fmtDate(chart.days[0]?.date, { month: 'short', year: 'numeric' })}
        · newest first ${fixedCount ? `· <span class="tag tag-fixed">${fixedCount} dates fixed</span>` : ''}</span>
      <label>Year <select id="year"><option value="">All</option>${years.map((y) => `<option ${y === state.detail.year ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
    </div>`;

  let table;
  if (kind === 'chart') {
    table = `<div class="table-wrap"><table class="chart">
      <thead><tr><th style="text-align:left;padding-left:12px">WEEK</th>${cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
      <tbody>${shown
        .map((w) => {
          const end = new Date(Date.parse(w.start) + (cols.length - 1) * 86400e3).toISOString().slice(0, 10);
          const anyFixed = Object.values(w.cells).some((d) => d.dateFixed);
          return `<tr><th>${fmtDate(w.start, { day: 'numeric', month: 'short' })} – ${fmtDate(end, { day: 'numeric', month: 'short' })}<small>${w.start.slice(0, 4)}${
            anyFixed ? ` <span class="tag tag-fixed" title="Source label: ${esc(Object.values(w.cells).find((d) => d.sourceRange)?.sourceRange)}">date fixed</span>` : ''
          }</small></th>${cols.map((c) => `<td>${chartCell(w.cells[c], today)}</td>`).join('')}</tr>`;
        })
        .join('')}</tbody></table></div>`;
  } else {
    table = `<div class="table-wrap"><div class="jodi-grid" style="--cols:${cols.length}">
      <div class="h" style="text-align:left;padding-left:12px">WEEK</div>${cols.map((c) => `<div class="h">${c}</div>`).join('')}
      ${shown
        .map(
          (w) =>
            `<div class="w">${fmtDate(w.start, { day: 'numeric', month: 'short', year: '2-digit' })}</div>` +
            cols
              .map((c) => {
                const d = w.cells[c];
                if (!d) return '<div class="x"></div>';
                if (d.holiday || !d.result) return '<div class="x">**</div>';
                const j = d.result.jodi ?? (d.result.openAnk != null ? `${d.result.openAnk}·` : '··');
                return `<div class="${d.special ? 's' : ''}" title="${esc(d.date)} ${esc(d.result.raw)}">${j}</div>`;
              })
              .join(''),
        )
        .join('')}
    </div></div>`;
  }

  const keep = body.querySelector('.table-wrap')?.scrollLeft ?? null; // "show more" and the year filter keep your place
  body.innerHTML = tools + table + HSCROLL + (filtered.length > limit ? `<button class="more" id="more">Show ${Math.min(52, filtered.length - limit)} more weeks</button>` : '');
  setupHScroll(body.querySelector('.table-wrap'), keep);
}

// ---------- sideways scrolling for the wide charts ----------
// Phones show the native scrollbar as a non-draggable indicator only, so the
// charts get their own slider with step buttons, plus drag-to-pan for mice.

const HSCROLL = `
  <div class="hscroll" hidden>
    <button class="hs-btn" type="button" data-step="-1" aria-label="Scroll chart left">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button>
    <input class="hs-range" type="range" min="0" max="1000" step="1" value="0" aria-label="Scroll chart sideways">
    <button class="hs-btn" type="button" data-step="1" aria-label="Scroll chart right">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button>
  </div>`;

let hscrollCleanup = null;
function setupHScroll(wrap, keepLeft = null) {
  hscrollCleanup?.(); // listeners from the chart this one replaced
  hscrollCleanup = null;
  const bar = wrap?.nextElementSibling;
  if (!bar?.classList.contains('hscroll')) return;
  const range = bar.querySelector('.hs-range');
  const [prev, next] = bar.querySelectorAll('.hs-btn');
  const max = () => Math.max(0, wrap.scrollWidth - wrap.clientWidth);
  // width of the sticky week column, so steps land on whole day columns
  const stickyW = () => wrap.querySelector('tbody th, .jodi-grid .w')?.offsetWidth ?? 0;
  const colW = () => wrap.querySelector('tbody td, .jodi-grid > div:not(.h):not(.w)')?.offsetWidth || 120;

  const sync = () => {
    const m = max();
    bar.hidden = m < 4;
    wrap.classList.toggle('can-left', wrap.scrollLeft > 2);
    wrap.classList.toggle('can-right', wrap.scrollLeft < m - 2);
    if (m < 4) return;
    range.value = String(Math.round((wrap.scrollLeft / m) * 1000));
    range.style.setProperty('--fill', `${(wrap.scrollLeft / m) * 100}%`);
    prev.disabled = wrap.scrollLeft <= 2;
    next.disabled = wrap.scrollLeft >= m - 2;
  };

  range.addEventListener('input', () => { wrap.scrollLeft = (Number(range.value) / 1000) * max(); });
  for (const b of [prev, next]) {
    b.addEventListener('click', () => {
      const w = colW();
      // snap to the next whole column in that direction
      const col = Math.round(wrap.scrollLeft / w) + Number(b.dataset.step);
      wrap.scrollTo({ left: Math.min(max(), Math.max(0, col * w)), behavior: 'smooth' });
    });
  }
  wrap.addEventListener('scroll', sync, { passive: true });
  const ro = new ResizeObserver(sync);
  ro.observe(wrap);
  const ac = new AbortController();
  hscrollCleanup = () => { ro.disconnect(); ac.abort(); };

  // drag to pan with a mouse (touch already swipes natively)
  let drag = null;
  wrap.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || max() < 4) return;
    drag = { x: e.clientX, left: wrap.scrollLeft, moved: false };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 4) return;
    drag.moved = true;
    wrap.classList.add('dragging');
    wrap.scrollLeft = drag.left - dx;
  }, { signal: ac.signal });
  window.addEventListener('pointerup', () => {
    if (drag?.moved) wrap.addEventListener('click', (ev) => ev.preventDefault(), { capture: true, once: true });
    drag = null;
    wrap.classList.remove('dragging');
  }, { signal: ac.signal });

  // keep the reader's position on re-render; otherwise start where today is
  requestAnimationFrame(() => {
    if (keepLeft != null) wrap.scrollLeft = keepLeft;
    else {
      const t = wrap.querySelector('.cell.today')?.closest('td');
      if (t && t.offsetLeft + t.offsetWidth > wrap.clientWidth) wrap.scrollLeft = t.offsetLeft - stickyW() - 8;
    }
    sync();
  });
}

function chartCell(d, today) {
  if (!d) return '';
  if (d.holiday || !d.result) return `<div class="cell holiday">—</div>`;
  const r = d.result;
  const p = (x) => `<span class="p">${x ? [...x].map((c) => `<span>${c}</span>`).join('') : '<span>·</span><span>·</span><span>·</span>'}</span>`;
  const j = r.jodi ?? (r.openAnk != null ? `${r.openAnk}·` : '··');
  const cls = ['cell', d.special && 'special', d.date === today && 'today', r.valid === false && 'invalid'].filter(Boolean).join(' ');
  const title = `${d.date} · ${r.raw}${r.valid === false ? ' · ank does not match panna (source error)' : ''}`;
  return `<div class="${cls}" title="${esc(title)}">${p(r.openPanna)}<span class="j">${j}</span>${p(r.closePanna)}</div>`;
}

// ---------- home: digit frequency ----------

const DIGIT_ORDER = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];
const DIGITS_DAYS = '365';

/** Which market the digit chart shows: the visitor's last pick, else Kalyan, else the first market. */
function digitsSlug() {
  const ms = state.results?.markets ?? [];
  const has = (slug) => ms.some((m) => m.slug === slug);
  if (has(state.digits.slug)) return state.digits.slug;
  return has('kalyan') ? 'kalyan' : ms[0]?.slug;
}

/** Bottom of the home screen: how often each digit came up as the open or close ank. */
async function renderDigits() {
  const box = document.getElementById('digits');
  const R = state.results;
  if (!box || !R?.markets.length) return;
  const slug = digitsSlug();
  const side = state.digits.side === 'close' ? 'close' : 'open';
  const markets = [...R.markets].sort((x, y) => x.name.localeCompare(y.name));

  if (!box.querySelector('#digits-game')) {
    box.innerHTML = `
      <h2 id="digits-h">Number frequency</h2>
      <p class="digits-note">How often each digit came up in the last year. Past results only, not predictions.</p>
      <div class="digits-pick">
        <label><span>Select game</span><select id="digits-game"></select></label>
        <label><span>Open / Close</span><select id="digits-side">
          <option value="open">Open</option><option value="close">Close</option></select></label>
      </div>
      <div class="digits-chart" id="digits-chart"></div>`;
  }
  const sel = box.querySelector('#digits-game');
  const opts = markets.map((m) => `<option value="${m.slug}">${esc(m.name)}</option>`).join('');
  if (sel.dataset.opts !== opts) {
    sel.innerHTML = opts;
    sel.dataset.opts = opts;
  }
  sel.value = slug;
  box.querySelector('#digits-side').value = side;

  const chart = box.querySelector('#digits-chart');
  const key = `${slug}:${DIGITS_DAYS}`;
  let st = state.stats.get(key);
  if (!st) {
    if (!chart.innerHTML.trim()) chart.innerHTML = '<div class="loading"><div class="spinner"></div>Loading…</div>';
    chart.classList.add('busy');
    try {
      st = await api(`/api/markets/${slug}/stats?days=${DIGITS_DAYS}`);
      state.stats.set(key, st);
    } catch (err) {
      if (digitsSlug() === slug) chart.innerHTML = `<div class="error-box">Couldn't load ${esc(slug)}: ${esc(err.message)}</div>`;
      return;
    } finally {
      chart.classList.remove('busy');
    }
    // the visitor may have picked something else while this loaded
    if (digitsSlug() !== slug || (state.digits.side === 'close' ? 'close' : 'open') !== side || !document.getElementById('digits-chart')) return renderDigits();
  }

  if (chart._st === st && chart._side === side) return; // already showing this
  chart._st = st;
  chart._side = side;
  const counts = side === 'close' ? st.closeAnk : st.openAnk;
  const total = counts.reduce((n, v) => n + v, 0);
  if (!total) {
    chart.innerHTML = '<div class="digits-empty">No results recorded for this market in the last year.</div>';
    return;
  }
  const pct = counts.map((v) => (v / total) * 100);
  const max = Math.max(...pct);
  chart.innerHTML = DIGIT_ORDER.map((d) => {
    const p = pct[d];
    return `<div class="dcol d${d}" title="${d}: ${counts[d]} of ${total} results (${p.toFixed(1)}%)">
      <div class="dtrack"><span class="dpct">${Math.round(p)}%</span><div class="dfill" style="height:${(p / max) * 82}%"></div></div>
      <span class="dk">${d}</span></div>`;
  }).join('') + `<p class="digits-foot">${total.toLocaleString('en-IN')} ${side} results · ${fmtDate(st.from, { day: 'numeric', month: 'short', year: 'numeric' })} – ${fmtDate(st.to, { day: 'numeric', month: 'short', year: 'numeric' })}</p>`;
}

// ---------- events ----------

// timings table: a market with results opens its panel chart
document.addEventListener('keydown', (e) => {
  const tr = e.key === 'Enter' && e.target.closest?.('tr[data-href]');
  if (tr) location.hash = tr.dataset.href;
});

document.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-href]');
  if (tr) {
    location.hash = tr.dataset.href;
    return;
  }
  const star = e.target.closest('[data-star]');
  if (star) {
    e.preventDefault();
    e.stopPropagation();
    const slug = star.dataset.star;
    state.favs.has(slug) ? state.favs.delete(slug) : state.favs.add(slug);
    localStorage.setItem('mb.favs', JSON.stringify([...state.favs]));
    route();
    return;
  }
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    state.detail.tab = tab.dataset.tab;
    history.replaceState(null, '', `#/m/${currentSlug()}/${tab.dataset.tab === 'jodi' ? 'jodi' : 'panel'}`);
    route();
    return;
  }
  if (e.target.id === 'more') {
    if (state.detail.tab === 'chart') state.detail.weeks += 52;
    else state.detail.jodiWeeks += 52;
    renderChart(currentSlug(), state.detail.tab);
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'year') {
    state.detail.year = e.target.value;
    renderChart(currentSlug(), state.detail.tab);
  } else if (e.target.id === 'digits-game' || e.target.id === 'digits-side') {
    const k = e.target.id === 'digits-game' ? 'slug' : 'side';
    state.digits[k] = e.target.value;
    localStorage.setItem(`mb.digits.${k}`, e.target.value);
    renderDigits();
  }
});

const PAGES = { '#/how-to-play': () => renderGuide(), '#/privacy': () => renderPrivacy(), '#/contact': () => renderContact() };
const isHome = () => !currentSlug() && !PAGES[location.hash];
const currentSlug = () => /^#\/m\/([a-z0-9-]+)/.exec(location.hash)?.[1];

function route() {
  const slug = currentSlug();
  const sub = /^#\/m\/[a-z0-9-]+\/(jodi|panel)$/.exec(location.hash)?.[1];
  if (sub) state.detail.tab = sub === 'jodi' ? 'jodi' : 'chart';
  markActiveLink();
  if (PAGES[location.hash]) {
    PAGES[location.hash]();
  } else if (slug) {
    renderDetail(slug);
  } else {
    if (!document.getElementById('home')) $app.innerHTML = '';
    renderHome();
  }
}

let lastSlug = null;
window.addEventListener('hashchange', () => {
  const slug = currentSlug();
  if (slug !== lastSlug) {
    Object.assign(state.detail, { weeks: 26, jodiWeeks: 104, year: '' });
    lastSlug = slug;
  }
  window.scrollTo(0, 0);
  route();
});

/** Title, footer and announcement from the admin's settings (always as text). */
function applySite(site) {
  if (!site) return;
  const contactChanged = ['contactEmail', 'contactPhone', 'contactNote'].some((k) => state.site?.[k] !== site[k]);
  state.site = site;
  if (contactChanged && (location.hash === '#/contact' || location.hash === '#/privacy')) PAGES[location.hash]();
  const brand = document.getElementById('brand-name');
  const words = site.title.trim().split(/\s+/);
  brand.textContent = words.length > 1 ? words.slice(0, -1).join(' ') + ' ' : '';
  const b = document.createElement('b');
  b.textContent = words.at(-1);
  brand.append(b);
  document.title = `${site.title} · Live results & charts`;
  const foot = document.getElementById('footer-text');
  foot.textContent = site.footer || '';
  foot.hidden = !site.footer;
  const ann = document.getElementById('announcement');
  ann.textContent = '';
  if (site.announcement?.text) {
    const div = document.createElement('div');
    div.className = `notice ${['info', 'warning', 'success'].includes(site.announcement.tone) ? site.announcement.tone : 'info'}`;
    div.setAttribute('role', 'status');
    div.textContent = site.announcement.text;
    ann.append(div);
  }
}

// ---------- refresh button ----------

async function refreshNow() {
  const btn = document.getElementById('fab-refresh');
  if (btn.classList.contains('busy')) return;
  btn.classList.add('busy');
  btn.setAttribute('aria-busy', 'true');
  const before = new Map((state.results?.markets ?? []).map((m) => [m.slug, m.result.raw]));
  try {
    const res = await fetch('/api/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const changed = data.markets.filter((m) => before.has(m.slug) && before.get(m.slug) !== m.result.raw).length;
    state.results = { ...state.results, ...data };
    applySite(data.site);
    route();
    toast(changed ? `<span>${changed} new result${changed > 1 ? 's' : ''}</span>` : '<span>Up to date</span><b>✓</b>');
  } catch (err) {
    toast(`<span style="color:var(--red)">Refresh failed: ${esc(err.message)}</span>`);
  } finally {
    btn.classList.remove('busy');
    btn.removeAttribute('aria-busy');
  }
}
document.getElementById('fab-refresh').addEventListener('click', refreshNow);

// ---------- hamburger menu (slide-in drawer) ----------

const drawer = document.getElementById('drawer');
const backdrop = document.getElementById('drawer-backdrop');
const menuBtn = document.getElementById('menu-btn');

function setMenu(open) {
  if (open === document.body.classList.contains('menu-open')) return;
  if (open) backdrop.hidden = false;
  document.body.classList.toggle('menu-open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
  menuBtn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  drawer.setAttribute('aria-hidden', String(!open));
  drawer.inert = !open;
  if (open) {
    markActiveLink();
    (drawer.querySelector('.drawer-link.active') ?? drawer.querySelector('.drawer-link')).focus();
  } else {
    setTimeout(() => { if (!document.body.classList.contains('menu-open')) backdrop.hidden = true; }, 280);
    if (drawer.contains(document.activeElement)) menuBtn.focus();
  }
}
menuBtn.addEventListener('click', () => setMenu(!document.body.classList.contains('menu-open')));
document.getElementById('drawer-close').addEventListener('click', () => setMenu(false));
backdrop.addEventListener('click', () => setMenu(false));
drawer.addEventListener('click', (e) => { if (e.target.closest('.drawer-link')) setMenu(false); });
document.addEventListener('keydown', (e) => {
  if (!document.body.classList.contains('menu-open')) return;
  if (e.key === 'Escape') setMenu(false);
  if (e.key === 'Tab') { // keep focus inside the open drawer
    const items = [...drawer.querySelectorAll('a, button')];
    const [first, last] = [items[0], items.at(-1)];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

function markActiveLink() {
  const current = location.hash === '#/privacy' ? 'privacy' : location.hash === '#/contact' ? 'contact' : location.hash === '#/how-to-play' ? 'guide' : isHome() ? 'home' : '';
  for (const a of drawer.querySelectorAll('.drawer-link')) {
    const on = a.dataset.route === current;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

// ---------- privacy policy + contact us ----------

const siteName = () => state.site?.title || 'Matka Board';

function contactLine() {
  const e = state.site?.contactEmail;
  return e ? `email us at <a class="link" href="mailto:${esc(e)}">${esc(e)}</a>` : 'use the details on our <a class="link" href="#/contact">Contact Us</a> page';
}

function renderPrivacy() {
  const name = esc(siteName());
  $app.innerHTML = `
    <a class="back" href="#/">${icons.back} All markets</a>
    <article class="guide">
      <h1>Privacy Policy</h1>
      <p class="updated">Last updated: 8 December 2026</p>
      <p>This policy explains what information ${name} handles when you visit this website. In short: we don't ask who you are,
        we don't use tracking or advertising cookies, and we don't sell or share your data.</p>

      <h2>What we collect</h2>
      <ul>
        <li><b>Nothing you have to enter.</b> The board needs no account, sign-up or personal details.</li>
        <li><b>Server logs.</b> Like most websites, our server and hosting provider may record your IP address, browser type,
          the pages requested and the time of each request. These logs are used only to keep the site running and secure,
          and are deleted on a rolling basis.</li>
        <li><b>Messages you send us.</b> If you contact us, we keep your message and contact details only to reply to you.</li>
      </ul>

      <h2>Stored on your device</h2>
      <p>Your starred markets and your last chosen filter are saved in your browser's local storage, so they are still there next time.
        This data stays on your device and is never sent to us. You can clear it at any time in your browser settings.</p>

      <h2>Cookies</h2>
      <p>Visitors get no cookies. A single sign-in cookie is used only on the site's private administration pages.</p>

      <h2>Third parties</h2>
      <p>The page loads no third-party scripts, analytics, ads or fonts. Results are read by our server from public sources;
        your browser never connects to those sources through this site.</p>

      <h2>Age</h2>
      <p>This site is intended for adults aged 18 and over. It provides results for information only and does not offer,
        take or link to bets of any kind.</p>

      <h2>Changes to this policy</h2>
      <p>If we change this policy, we will update the date at the top of this page.</p>

      <h2>Contact</h2>
      <p>For any question about this policy or your data, ${contactLine()}.</p>
    </article>`;
}

function renderContact() {
  const s = state.site ?? {};
  const email = s.contactEmail, phone = s.contactPhone;
  const tel = phone ? phone.replace(/[^\d+]/g, '') : '';
  const cards = [
    email && `<a class="contact-card" href="mailto:${esc(email)}">
        <span class="ic"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg></span>
        <span><small>Email</small><b>${esc(email)}</b></span></a>`,
    phone && `<a class="contact-card" href="tel:${esc(tel)}">
        <span class="ic"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg></span>
        <span><small>Phone</small><b>${esc(phone)}</b></span></a>`,
  ].filter(Boolean);
  $app.innerHTML = `
    <a class="back" href="#/">${icons.back} All markets</a>
    <article class="guide">
      <h1>Contact Us</h1>
      ${s.contactNote ? `<p style="white-space:pre-line">${esc(s.contactNote)}</p>` : ''}
      ${cards.length ? `<div class="contact-cards">${cards.join('')}</div>`
        : '<p class="contact-empty">Contact details will be added here soon.</p>'}
      <div class="notice info" style="margin-top:28px">We can help with questions about the site, missing or incorrect results, and removal requests.
        We do not take bets, give tips or share "fixed" numbers, and nobody contacting you on our behalf will ask for money.</div>
    </article>`;
}

// ---------- how to play (rules explainer; no betting links) ----------

function renderGuide() {
  const ex = { openPanna: '368', jodi: '78', closePanna: '288', openAnk: 7, closeAnk: 8 };
  $app.innerHTML = `
    <a class="back" href="#/">${icons.back} All markets</a>
    <article class="guide">
      <h1>How Matka works</h1>
      <p>Every market has two draws a day: the <b>open</b> and the <b>close</b>. Each draw produces a three-digit
        number called a <b>panna</b>. The results on this board are written as <code>open panna – jodi – close panna</code>.</p>
      <div class="example">${resultHtml(ex)}<div><b>368-78-288</b><br><span style="color:var(--muted);font-size:13px">open panna 368 · jodi 78 · close panna 288</span></div></div>

      <h2>1. The open draw</h2>
      <p>A panna is drawn, e.g. <code>368</code>. The last digit of its digit sum is the <b>open ank</b>:
        3 + 6 + 8 = 17 → <b>7</b>. The board then shows <code>368-7</code> and the market is live.</p>
      <h2>2. The close draw</h2>
      <p>Later a second panna is drawn, e.g. <code>288</code>: 2 + 8 + 8 = 18 → close ank <b>8</b>.</p>
      <h2>3. The jodi</h2>
      <p>The open ank and close ank side by side make the <b>jodi</b>: 7 and 8 → <b>78</b>. The full result is <code>368-78-288</code>.
        Jodis shown in red have two equal digits (33) or digits five apart (50, 16).</p>

      <h2>Terms you'll see</h2>
      <table>
        <thead><tr><th>Term</th><th>Meaning</th><th>Example</th></tr></thead>
        <tbody>
          <tr><td>Ank / single</td><td>One digit 0–9: the last digit of a panna's sum</td><td><code>7</code></td></tr>
          <tr><td>Jodi</td><td>Open ank + close ank</td><td><code>78</code></td></tr>
          <tr><td>Single panna</td><td>Three different digits</td><td><code>368</code></td></tr>
          <tr><td>Double panna</td><td>Two digits the same</td><td><code>288</code></td></tr>
          <tr><td>Triple panna</td><td>All three the same</td><td><code>777</code></td></tr>
          <tr><td>Half sangam</td><td>A panna from one draw with the ank of the other</td><td><code>368 + 8</code></td></tr>
          <tr><td>Full sangam</td><td>Both pannas</td><td><code>368 + 288</code></td></tr>
        </tbody>
      </table>

      <h2>Reading the board</h2>
      <p><b>Upcoming</b>: the market's next open, later today or tomorrow · <b>Live</b>: open declared and waiting for the close, or just updated at the source ·
        <b>Declared</b>: full result out · <b>No result</b>: nothing published today (often a holiday).
        Times are the source's listed windows; it often publishes earlier or later than them.</p>

      <div class="notice warning warn">This board shows results for information only and does not take or link to bets.
        Betting on Matka is illegal in most of India, and the payouts bookies offer are far below the true odds, so players lose money over time.</div>
    </article>`;
}

function toast(html) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = html;
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), 6000);
}

function setConn(on) {
  state.connected = on;
  const el = document.getElementById('conn');
  if (!el) return; // indicator removed from the header
  el.className = `conn ${on ? 'on' : 'off'}`;
  el.querySelector('span').textContent = on ? 'Live' : 'Reconnecting';
}

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  es.addEventListener('results', (e) => applyLiveUpdate(JSON.parse(e.data)));
}

/** Apply a new results payload (from the SSE stream or a poll): update, toast, flash. */
function applyLiveUpdate(data) {
  state.results = { ...state.results, ...data };
  applySite(data.site);
  // a market the admin just hid: leave its page
  if (currentSlug() && !data.markets.some((m) => m.slug === currentSlug())) location.hash = '#/';
  for (const c of data.changes ?? []) {
    state.charts.delete(c.slug);
    for (const k of [...state.stats.keys()]) if (k.startsWith(`${c.slug}:`)) state.stats.delete(k);
    if (c.to) toast(`<span>${esc(c.name)}</span><b>${esc(c.to)}</b>`);
  }
  const slug = currentSlug();
  if (slug) {
    if (data.changes?.some((c) => c.slug === slug)) renderDetail(slug);
  } else if (isHome()) {
    renderHome();
    for (const c of data.changes ?? []) document.querySelector(`.rrow[data-slug="${c.slug}"]`)?.classList.add('flash');
  }
}

/**
 * Live updates on serverless hosting (Vercel): no stream there, so ask for the
 * results every pollSeconds and work out what changed. The CDN caches the
 * answer, so the source is read at most every few seconds however many visitors.
 */
function startPolling(seconds = 30) {
  let busy = false;
  let lastAt = Date.now(); // the page has just loaded the results
  const check = async () => {
    // one check at a time, none while the tab is hidden, and at most one per
    // 10 s however often the tab is switched back to
    if (busy || document.hidden || Date.now() - lastAt < 10_000) return;
    busy = true;
    lastAt = Date.now();
    try {
      const data = await api('/api/results');
      const before = new Map((state.results?.markets ?? []).map((m) => [m.slug, m.result.raw]));
      const changes = data.markets
        .filter((m) => before.has(m.slug) && before.get(m.slug) !== m.result.raw)
        .map((m) => ({ slug: m.slug, name: m.name, from: before.get(m.slug), to: m.result.raw, status: m.result.status }));
      setConn(true);
      applyLiveUpdate({ ...data, changes });
    } catch {
      setConn(false);
    } finally {
      busy = false;
    }
  };
  setInterval(check, Math.max(15, seconds) * 1000);
  // catch up straight away when the visitor comes back to the tab
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
}

function tick() {
  const { hh, mm, ss } = istNow();
  document.getElementById('clock').textContent =
    `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'} IST`;
  for (const el of document.querySelectorAll('[data-ago]')) el.textContent = ago(el.dataset.ago);
  if (state.results?.fetchedAt) document.getElementById('fab-ago').textContent = `updated ${ago(state.results.fetchedAt)}`;
}

async function init() {
  setInterval(tick, 1000);
  tick();
  try {
    state.results = await api('/api/results');
  } catch (err) {
    $app.innerHTML = `<div class="error-box">Couldn't load results: ${esc(err.message)}. Is the server running?</div>`;
    return;
  }
  applySite(state.results.site);
  lastSlug = currentSlug();
  route();
  if (state.results.live === 'poll') startPolling(state.results.pollSeconds);
  else connect();
  // refresh countdowns / statuses on the home view
  setInterval(() => {
    if (isHome()) renderHome();
  }, 20000);
}

init();
