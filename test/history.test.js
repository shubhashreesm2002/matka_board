import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observe, classify, fromChart, KEEP } from '../src/history.js';
import { createKv, createMemoryKv } from '../src/kv.js';
import { createServerlessHandler } from '../src/serverless.js';

// 06:30 UTC = 12:00 IST; 03:30 UTC = 09:00 IST
const NOON = new Date('2026-12-09T06:30:00Z');
const NINE_AM = new Date('2026-12-09T03:30:00Z');
const DAY = '2026-12-09';

test('history: yesterday\'s result still on the board is carried, a new one is today\'s', () => {
  const list = [{ date: '2026-12-07', raw: '111-33-111' }, { date: '2026-12-08', raw: '890-70-569' }];
  assert.deepEqual(observe(list, { day: DAY, raw: '890-70-569', status: 'closed', openTime: '11:00', now: NOON }), {});
  assert.equal(classify(list, DAY, '890-70-569').carried, true);
  const r = observe(list, { day: DAY, raw: '123-61-245', status: 'closed', openTime: '11:00', now: NOON });
  assert.deepEqual(r.list.at(-1), { date: DAY, raw: '123-61-245' });
  assert.equal(classify(r.list, DAY, '123-61-245').carried, false);
  assert.deepEqual(classify(r.list, DAY, '123-61-245').previous, { date: '2026-12-08', raw: '890-70-569' });
});

test('history: an idle market showing a weeks-old result stays carried', () => {
  const list = [{ date: '2026-11-21', raw: '890-77-368' }];
  assert.deepEqual(observe(list, { day: DAY, raw: '890-77-368', status: 'closed', openTime: '11:30', now: NOON }), {});
  assert.equal(classify(list, DAY, '890-77-368').carried, true);
});

test('history: open declared then close completes the same day\'s entry', () => {
  let list = [{ date: '2026-12-08', raw: '100-11-100' }];
  list = observe(list, { day: DAY, raw: '150-6', status: 'open', openTime: '11:00', now: NOON }).list;
  list = observe(list, { day: DAY, raw: '150-67-377', status: 'closed', openTime: '11:00', now: NOON }).list;
  assert.deepEqual(list.filter((h) => h.date === DAY), [{ date: DAY, raw: '150-67-377' }]);
  // a later "150-6" snapshot (stale CDN copy) doesn't undo it
  assert.deepEqual(observe(list, { day: DAY, raw: '150-6', status: 'open', openTime: '11:00', now: NOON }), {});
});

test('history: empty history uses the clock, or asks for the chart', () => {
  const before = observe(null, { day: DAY, raw: '222-44-222', status: 'closed', openTime: '11:00', now: NINE_AM });
  assert.deepEqual(before.list, [{ date: '2026-12-08', raw: '222-44-222' }]);
  assert.deepEqual(observe([], { day: DAY, raw: '222-44-222', status: 'closed', openTime: '11:00', now: NOON }), { needsSeed: true });
  assert.deepEqual(observe([], { day: DAY, raw: '', status: 'pending', openTime: '11:00', now: NOON }), {});
});

test('history: a result first seen before open after a missed day belongs to yesterday', () => {
  const list = [{ date: '2026-12-06', raw: '333-99-333' }];
  const r = observe(list, { day: DAY, raw: '444-22-444', status: 'closed', openTime: '11:00', now: NINE_AM });
  assert.deepEqual(r.list.at(-1), { date: '2026-12-08', raw: '444-22-444' });
});

test('history: chart data wins for its dates and the list stays short', () => {
  const chart = { days: Array.from({ length: 12 }, (_, i) => ({ date: `2026-11-${String(10 + i).padStart(2, '0')}`, holiday: i === 3, result: i === 3 ? null : { raw: `${100 + i}-00-${100 + i}` } })) };
  const list = fromChart([{ date: '2026-11-21', raw: 'wrong' }, { date: '2026-11-22', raw: '555-55-555' }], chart);
  assert.equal(list.length, KEEP);
  assert.equal(list.find((h) => h.date === '2026-11-21').raw, '111-00-111');
  assert.equal(list.at(-1).date, '2026-11-22');
});

test('kv: no variables means no store; Upstash REST calls are well formed', async () => {
  assert.equal(createKv({}), null);
  const sent = [];
  const kv = createKv({ KV_REST_API_URL: 'https://x.upstash.io', KV_REST_API_TOKEN: 't' }, {
    fetchImpl: async (url, opts) => {
      sent.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({ result: sent.length === 1 ? ['a', '1', 'b', '2'] : 'OK' }) };
    },
  });
  assert.deepEqual(await kv.hgetall('h'), { a: '1', b: '2' });
  await kv.hset('h', { c: '3' });
  assert.deepEqual(sent.map((s) => s.body), [['HGETALL', 'h'], ['HSET', 'h', 'c', '3']]);
  assert.equal(sent[0].auth, 'Bearer t');
});

test('serverless + store: history is saved and used for carried/previous', async () => {
  const kv = createMemoryKv();
  await kv.hset('mb:history:v1', { kalyan: JSON.stringify([{ date: '2026-12-08', raw: '150-67-377' }]) });
  const client = {
    async getResults() {
      return {
        fetchedAt: '2026-12-09T06:30:00Z', // noon IST
        liveUpdates: [],
        markets: [
          { name: 'KALYAN', slug: 'kalyan', openTime: '15:45', closeTime: '17:45', result: { raw: '150-67-377', status: 'closed', jodi: '67' } },
          { name: 'SRIDEVI', slug: 'sridevi', openTime: '11:00', closeTime: '12:00', result: { raw: '578-01-380', status: 'closed', jodi: '01' } },
        ],
      };
    },
    async getPanelChart(slug) {
      return { slug, days: [{ date: '2026-12-08', holiday: false, result: { raw: '578-01-380' } }] };
    },
  };
  const handle = createServerlessHandler({ env: {}, client, kv });
  const res = { writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
  await handle({ url: '/api/results', method: 'GET', headers: {} }, res);
  const j = JSON.parse(res.body);
  const by = Object.fromEntries(j.markets.map((m) => [m.slug, m]));
  assert.equal(j.storage, 'memory');
  assert.equal(by.kalyan.carried, true, 'yesterday\'s Kalyan result is not today\'s');
  // "sridevi" had no history: seeded from its chart, which shows the same result yesterday
  assert.equal(by.sridevi.carried, true);
  assert.equal(by.sridevi.previous.date, '2026-12-08');
  const saved = await kv.hgetall('mb:history:v1');
  assert.ok(saved['sridevi'], 'seeded history is written to the store');
});

test('history: a night market\'s close after midnight completes yesterday, not today', () => {
  const list = [{ date: '2026-12-08', raw: '468-8' }];
  const r = observe(list, { day: DAY, raw: '468-83-256', status: 'closed', openTime: '21:35', now: NOON });
  assert.deepEqual(r.list, [{ date: '2026-12-08', raw: '468-83-256' }]);
  assert.equal(classify(r.list, DAY, '468-83-256').carried, true);
  assert.equal(classify(list, DAY, '468-83-256').carried, true, 'even before the entry is completed');
});
