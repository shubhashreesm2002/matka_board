// Serverless mode (Vercel and similar hosts).
//
// The full server (server.js) runs all the time, polls the source every minute,
// keeps charts on disk and pushes updates over Server-Sent Events. Serverless
// hosts can't do any of that: functions only run while answering a request,
// the disk is read-only, and long-lived connections are cut off.
//
// So here everything is fetched on demand and kept in memory briefly, and the
// CDN caches the public responses (s-maxage), so the source is read at most
// every few seconds no matter how many people are watching. Browsers poll
// /api/results instead of holding an SSE stream open (the results payload says
// `live: "poll"`). Nothing is written to disk; the admin panel is unavailable.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MatkaClient } from './client.js';
import { marketDay, isCarried, isSpecial, lastDayBefore } from './store.js';
import { createKv } from './kv.js';
import { classify, observe, fromChart } from './history.js';
import { computeStats } from './stats.js';
import { publicSchedule, SCHEDULE } from './markets.js';
import { DEFAULT_SETTINGS, applyUpdate, presentMarkets } from './settings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

const RESULTS_TTL_MS = 15_000; // reuse a results read for this long (per instance)
const CHART_TTL_MS = 30 * 60_000; // reuse a downloaded chart for this long
const CLIENT_POLL_SECONDS = 30; // how often browsers ask for new results
const MAX_CHARTS_IN_MEMORY = 20;
const HISTORY_KEY = 'mb:history:v1'; // Redis hash: market slug -> JSON [{ date, raw }]
const HISTORY_RELOAD_MS = 60_000; // re-read other instances' writes this often
const SEEDS_PER_REFRESH = 3; // markets with no history yet whose chart is read per refresh
const SEED_BUDGET_MS = 8_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY' };
const CDN_RESULTS = 'public, max-age=0, s-maxage=15, stale-while-revalidate=30';
const CDN_CHART = 'public, max-age=60, s-maxage=600, stale-while-revalidate=3600';

/**
 * Site text comes from environment variables here (there is no admin panel to
 * save it). Every value goes through the same validation as admin changes.
 */
export function settingsFromEnv(env = process.env) {
  const patch = { site: {}, announcement: {}, markets: {} };
  const pick = (key, target, field) => {
    if (env[key] !== undefined && env[key] !== '') target[field] = env[key];
  };
  pick('SITE_TITLE', patch.site, 'title');
  pick('SITE_TAGLINE', patch.site, 'tagline');
  pick('SITE_FOOTER', patch.site, 'footer');
  pick('CONTACT_EMAIL', patch.site, 'contactEmail');
  pick('CONTACT_PHONE', patch.site, 'contactPhone');
  pick('CONTACT_NOTE', patch.site, 'contactNote');
  if (env.ANNOUNCEMENT) {
    patch.announcement = { enabled: true, text: env.ANNOUNCEMENT, tone: env.ANNOUNCEMENT_TONE || 'info' };
  }
  if (env.HIDDEN_MARKETS) patch.markets.hidden = env.HIDDEN_MARKETS.split(',').map((s) => s.trim()).filter(Boolean);
  try {
    return applyUpdate(structuredClone(DEFAULT_SETTINGS), patch);
  } catch (err) {
    console.error(`[settings] ignoring environment settings: ${err.message}`);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function createServerlessHandler({ env = process.env, client: injected, kv: injectedKv } = {}) {
  const client =
    injected ??
    new MatkaClient({
      minIntervalMs: 300, // one visitor's request at a time; the CDN does the real rate limiting
      retries: 1,
      timeoutMs: 20_000,
      ...(env.SOURCE_USER_AGENT && { userAgent: env.SOURCE_USER_AGENT }),
      ...(env.SOURCE_URL && { baseUrl: env.SOURCE_URL }),
    });
  const settings = settingsFromEnv(env);
  // Optional Redis (Upstash): remembers each market's recent results so a result
  // still showing from an earlier day isn't mistaken for today's.
  const kv = injectedKv !== undefined ? injectedKv : createKv(env);
  const hist = { map: new Map(), loadedAt: 0, error: null };
  const site = {
    ...settings.site,
    announcement: settings.announcement.enabled ? { text: settings.announcement.text, tone: settings.announcement.tone } : null,
  };

  let latest = null; // { fetchedAt, day, markets, liveUpdates, lucky }
  let latestAt = 0;
  let inflight = null;
  let lastError = null;
  const charts = new Map(); // slug -> { chart, at }
  const chartFetches = new Map();

  function getResults({ force = false } = {}) {
    if (latest && !force && Date.now() - latestAt < RESULTS_TTL_MS) return Promise.resolve(latest);
    if (!inflight) {
      inflight = client
        .getResults()
        .then(async (res) => {
          const payload = { ...res, day: marketDay(new Date(res.fetchedAt)) };
          await syncHistory(payload).catch((err) => {
            hist.error = { message: err.message, at: new Date().toISOString() };
            console.error(`[history] ${err.message}`);
          });
          latest = payload;
          latestAt = Date.now();
          lastError = null;
          annotate(latest);
          return latest;
        })
        .catch((err) => {
          lastError = { message: err.message, at: new Date().toISOString() };
          if (latest) return latest; // serve the last good read rather than nothing
          throw Object.assign(new Error(`source unreachable: ${err.message}`), { status: 503 });
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  // ---------- recent-result history (Redis) ----------

  // Only the markets the site lists; anything else stored from earlier is ignored.
  const LISTED = new Set(SCHEDULE.filter((s) => s.source).map((s) => s.source));

  async function loadHistory() {
    if (!kv || Date.now() - hist.loadedAt < HISTORY_RELOAD_MS) return;
    const stored = await kv.hgetall(HISTORY_KEY);
    // delete history of markets the site no longer lists
    const unlisted = Object.keys(stored).filter((slug) => !LISTED.has(slug));
    if (unlisted.length) {
      await kv.hdel(HISTORY_KEY, unlisted);
      console.log(`[history] removed ${unlisted.length} unlisted markets from storage`);
    }
    hist.stored = Object.keys(stored).length - unlisted.length;
    for (const [slug, json] of Object.entries(stored)) {
      if (!LISTED.has(slug)) continue;
      try {
        hist.map.set(slug, JSON.parse(json));
      } catch {
        /* skip a corrupt entry; it is rewritten on the next change */
      }
    }
    hist.loadedAt = Date.now();
    hist.error = null;
  }

  async function saveHistory(slugs) {
    if (!kv || !slugs.length) return;
    await kv.hset(HISTORY_KEY, Object.fromEntries(slugs.map((s) => [s, JSON.stringify(hist.map.get(s))])));
  }

  /** Fold this read of the home page into each market's history; seed unknown markets from their charts. */
  async function syncHistory(payload) {
    if (!kv) return;
    await loadHistory();
    const changed = new Set();
    const unknown = [];
    const sighting = (m) => ({ day: payload.day, raw: m.result.raw, status: m.result.status, openTime: m.openTime });
    for (const m of payload.markets) {
      if (!LISTED.has(m.slug)) continue; // only the markets the site lists are stored
      const r = observe(hist.map.get(m.slug), sighting(m));
      if (r.list) {
        hist.map.set(m.slug, r.list);
        changed.add(m.slug);
      } else if (r.needsSeed) unknown.push(m);
    }
    // A market we know nothing about yet: read its chart once. A few per
    // refresh, so a fresh database fills up over a few minutes of visits.
    const t0 = Date.now();
    for (const m of unknown.slice(0, SEEDS_PER_REFRESH)) {
      if (Date.now() - t0 > SEED_BUDGET_MS) break;
      try {
        let list = fromChart(hist.map.get(m.slug), await fetchChart(m.slug));
        list = observe(list, sighting(m)).list ?? list;
        hist.map.set(m.slug, list);
        changed.add(m.slug);
      } catch (err) {
        console.error(`[history] seeding ${m.slug}: ${err.message}`);
      }
    }
    await saveHistory([...changed]);
  }

  /** Same fields the full server adds, from the stored history when there is one. */
  function annotate(payload) {
    const live = new Set((payload.liveUpdates ?? []).map((l) => l.slug));
    for (const m of payload.markets) {
      m.sourceLive = live.has(m.slug);
      const h = kv ? hist.map.get(m.slug) : null;
      if (h?.length) {
        const c = classify(h, payload.day, m.result.raw);
        m.previous = c.previous;
        m.carried = c.carried;
        m.hasChart = true; // "we know this market's recent results"
        m.chartDays = h.length;
        continue;
      }
      const chart = charts.get(m.slug)?.chart ?? null;
      const prev = chart ? lastDayBefore(chart, payload.day) : null;
      m.previous = prev?.result ? { date: prev.date, raw: prev.result.raw } : null;
      m.carried = Boolean(chart && isCarried(chart, payload.day, m.result.raw));
      m.sourceLive = live.has(m.slug);
      m.hasChart = Boolean(chart);
      m.chartDays = chart?.days.length ?? 0;
    }
  }

  function publicResults() {
    const hidden = settings.markets.hidden;
    return {
      fetchedAt: latest.fetchedAt,
      day: latest.day,
      lucky: latest.lucky,
      liveUpdates: (latest.liveUpdates ?? []).filter((l) => !hidden.includes(l.slug)),
      markets: presentMarkets(latest.markets, settings),
      site,
      error: lastError,
      pollSeconds: CLIENT_POLL_SECONDS,
      live: 'poll',
      schedule: publicSchedule(),
      storage: kv?.kind ?? null,
    };
  }

  async function getChart(slug) {
    const results = await getResults();
    if (!results.markets.some((m) => m.slug === slug) || settings.markets.hidden.includes(slug)) {
      throw Object.assign(new Error(`unknown market "${slug}"`), { status: 404 });
    }
    const fresh = !charts.has(slug) || Date.now() - charts.get(slug).at >= CHART_TTL_MS;
    const chart = await fetchChart(slug);
    if (fresh && kv) {
      // a downloaded chart is the authority on past days: correct the history with it
      const before = JSON.stringify(hist.map.get(slug) ?? []);
      hist.map.set(slug, fromChart(hist.map.get(slug), chart));
      if (JSON.stringify(hist.map.get(slug)) !== before) {
        saveHistory([slug]).catch((err) => console.error(`[history] ${slug}: ${err.message}`));
      }
    }
    annotate(results);
    return withToday(chart, results);
  }

  /** A market's panel chart: from memory when recent, otherwise downloaded (one download per market at a time). */
  async function fetchChart(slug) {
    const hit = charts.get(slug);
    if (hit && Date.now() - hit.at < CHART_TTL_MS) return hit.chart;
    if (!chartFetches.has(slug)) {
      chartFetches.set(
        slug,
        client
          .getPanelChart(slug)
          .then((chart) => {
            charts.set(slug, { chart, at: Date.now() });
            while (charts.size > MAX_CHARTS_IN_MEMORY) charts.delete(charts.keys().next().value);
            return chart;
          })
          .finally(() => chartFetches.delete(slug)),
      );
    }
    return chartFetches.get(slug);
  }

  /** Add today's home-page result to a chart the source hasn't updated yet (in memory only). */
  function withToday(chart, results) {
    const m = results.markets.find((x) => x.slug === chart.slug);
    if (!m || m.result.status === 'pending' || isCarried(chart, results.day, m.result.raw)) return chart;
    const existing = chart.days.find((d) => d.date === results.day);
    if (existing?.result?.raw === m.result.raw) return chart;
    const entry = {
      date: results.day,
      day: new Date(`${results.day}T00:00:00Z`).toUTCString().slice(0, 3).toUpperCase(),
      holiday: false,
      special: isSpecial(m.result.jodi),
      merged: true,
      result: m.result,
    };
    const days = chart.days.filter((d) => d.date !== results.day).concat(entry);
    days.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
    return { ...chart, days };
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
    res.end(JSON.stringify(body));
  }

  async function sendFile(res, file, status = 200) {
    const body = await fs.readFile(file);
    res.writeHead(status, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'public, max-age=0, must-revalidate', ...SECURITY_HEADERS });
    res.end(body);
  }

  async function serveStatic(res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
    const file = path.resolve(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'forbidden' });
    try {
      await sendFile(res, file);
    } catch {
      await sendFile(res, path.join(PUBLIC, 'index.html')); // hash-routed single page
    }
  }

  const ADMIN_OFF = {
    error:
      'The admin panel needs a server that keeps running and can save files, which serverless hosting (Vercel) does not provide. ' +
      'Set the site text with environment variables instead (see DEPLOY.md), or host on a VPS for the full admin panel.',
    serverless: true,
  };

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    // Vercel rewrites keep the original path in __path (see vercel.json)
    const p = url.searchParams.get('__path') || url.pathname;
    try {
      if (p === '/healthz') {
        try {
          await getResults();
          const storage = kv
            ? { kind: kv.kind, marketsKnown: [...hist.map.values()].filter((h) => h?.length).length, marketsStored: hist.stored ?? null, loadedAt: hist.loadedAt ? new Date(hist.loadedAt).toISOString() : null, error: hist.error }
            : null;
          return send(res, lastError ? 503 : 200, { ok: !lastError, mode: 'serverless', fetchedAt: latest?.fetchedAt ?? null, lastError, storage });
        } catch (err) {
          return send(res, 503, { ok: false, mode: 'serverless', lastError: { message: err.message } });
        }
      }
      if (p === '/admin' || p === '/admin/') return sendFile(res, path.join(PUBLIC, 'admin.html'));
      if (p.startsWith('/admin/api/')) return send(res, 503, ADMIN_OFF);

      if (p === '/api/results') {
        await getResults();
        return send(res, 200, publicResults(), { 'cache-control': CDN_RESULTS, 'cdn-cache-control': CDN_RESULTS });
      }
      if (p === '/api/refresh' && req.method === 'POST') {
        // A read younger than the TTL is reused, so clicks can't flood the source.
        const fresh = latest && Date.now() - latestAt < RESULTS_TTL_MS;
        await getResults({ force: !fresh });
        return send(res, 200, { ...publicResults(), cached: Boolean(fresh) });
      }
      let m;
      if ((m = /^\/api\/markets\/([a-z0-9-]+)\/chart$/.exec(p))) {
        return send(res, 200, await getChart(m[1]), { 'cache-control': CDN_CHART, 'cdn-cache-control': CDN_CHART });
      }
      if ((m = /^\/api\/markets\/([a-z0-9-]+)\/stats$/.exec(p))) {
        const chart = await getChart(m[1]);
        const days = url.searchParams.get('days');
        return send(res, 200, computeStats(chart, days === 'all' ? null : Number(days) || 365), {
          'cache-control': CDN_CHART,
          'cdn-cache-control': CDN_CHART,
        });
      }
      // No long-lived streams here. 204 tells an EventSource to stop reconnecting.
      if (p === '/api/events') {
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      return await serveStatic(res, p);
    } catch (err) {
      console.error(`[serverless] ${p}: ${err.message}`);
      if (!res.headersSent) send(res, err.status ?? 502, { error: err.message });
    }
  };
}
