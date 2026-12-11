import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { parseHome } from '../src/parse.js';
import { createServerlessHandler, settingsFromEnv } from '../src/serverless.js';

const html = await fs.readFile(new URL('./fixtures/home.html', import.meta.url), 'utf8');
const home = parseHome(html);

function fakeClient() {
  const calls = { results: 0 };
  return {
    calls,
    async getResults() {
      calls.results++;
      return { fetchedAt: new Date().toISOString(), ...home };
    },
    async getPanelChart(slug) {
      return { slug, market: slug, days: [{ date: '2026-01-05', day: 'MON', holiday: false, result: { raw: '123-61-245', jodi: '61', status: 'closed' } }] };
    },
  };
}

/** Minimal req/res pair for calling the handler without a network. */
async function call(handle, url, method = 'GET') {
  const res = {
    status: 0, headers: {}, body: '',
    writeHead(s, h = {}) { this.status = s; this.headers = h; this.headersSent = true; },
    end(b = '') { this.body = String(b); },
  };
  await handle({ url, method, headers: {} }, res);
  return { ...res, json: () => JSON.parse(res.body) };
}

test('serverless: results for every market, in polling mode, cached for the CDN', async () => {
  const client = fakeClient();
  const handle = createServerlessHandler({ env: {}, client });
  const r = await call(handle, '/api/results');
  assert.equal(r.status, 200);
  const j = r.json();
  assert.equal(j.markets.length, home.markets.length);
  assert.equal(j.live, 'poll');
  assert.match(r.headers['cache-control'], /s-maxage=/);
  await call(handle, '/api/results');
  assert.equal(client.calls.results, 1, 'second request within the TTL reuses the read');
});

test('serverless: Vercel rewrite path, charts, stats, no SSE, no admin', async () => {
  const handle = createServerlessHandler({ env: {}, client: fakeClient() });
  const slug = home.markets[0].slug;
  assert.equal((await call(handle, '/api/handler?__path=/api/results')).status, 200);
  assert.equal((await call(handle, `/api/markets/${slug}/chart`)).json().slug, slug);
  assert.equal((await call(handle, `/api/markets/${slug}/stats?days=all`)).status, 200);
  assert.equal((await call(handle, '/api/markets/no-such-market/chart')).status, 404);
  assert.equal((await call(handle, '/api/events')).status, 204);
  const admin = await call(handle, '/admin/api/me');
  assert.equal(admin.status, 503);
  assert.equal(admin.json().serverless, true);
});

test('serverless: site text from environment variables, validated', () => {
  const s = settingsFromEnv({ SITE_TITLE: 'My Board', CONTACT_EMAIL: 'help@example.com', ANNOUNCEMENT: 'Hello', HIDDEN_MARKETS: 'kalyan, milan-day' });
  assert.equal(s.site.title, 'My Board');
  assert.equal(s.site.contactEmail, 'help@example.com');
  assert.equal(s.announcement.enabled, true);
  assert.deepEqual(s.markets.hidden, ['kalyan', 'milan-day']);
  // an invalid value falls back to the defaults instead of crashing the function
  assert.equal(settingsFromEnv({ CONTACT_EMAIL: 'not-an-email' }).site.contactEmail, '');
});

test('serverless: stored history of markets the site does not list is deleted', async () => {
  const { createMemoryKv } = await import('../src/kv.js');
  const { SCHEDULE } = await import('../src/markets.js');
  const kv = createMemoryKv();
  const listed = SCHEDULE.find((s) => s.source).source;
  await kv.hset('mb:history:v1', { [listed]: '[]', 'rajdhani-day': '[]', 'madhur-night': '[]' });
  const handle = createServerlessHandler({ env: {}, client: fakeClient(), kv });
  await call(handle, '/api/results');
  const left = Object.keys(await kv.hgetall('mb:history:v1'));
  assert.ok(left.includes(listed), 'listed market kept');
  assert.ok(!left.includes('rajdhani-day') && !left.includes('madhur-night'), 'unlisted markets removed');
});
