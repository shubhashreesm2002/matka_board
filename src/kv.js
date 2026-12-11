// Tiny key-value store for serverless hosting: Upstash Redis over its REST API
// (plain fetch, no extra dependency). Vercel's Upstash integration sets
// KV_REST_API_URL / KV_REST_API_TOKEN; Upstash's own names work too.
// Without those variables there is no store and callers fall back to memory.

export function createKv(env = process.env, { fetchImpl = fetch } = {}) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  async function cmd(...args) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error(`redis ${args[0]}: ${body.error ?? `HTTP ${res.status}`}`);
    return body.result;
  }

  return {
    kind: 'redis',
    /** All fields of a hash as an object of strings. */
    async hgetall(key) {
      const flat = (await cmd('HGETALL', key)) ?? [];
      const out = {};
      for (let i = 0; i < flat.length; i += 2) out[flat[i]] = flat[i + 1];
      return out;
    },
    /** Set several fields of a hash at once. */
    async hset(key, fields) {
      const pairs = Object.entries(fields).flat();
      if (pairs.length) await cmd('HSET', key, ...pairs);
    },
    /** Remove fields from a hash. */
    async hdel(key, fields) {
      if (fields.length) await cmd('HDEL', key, ...fields);
    },
  };
}

/** Same interface in memory, for tests and local runs. */
export function createMemoryKv() {
  const hashes = new Map();
  return {
    kind: 'memory',
    calls: 0,
    async hgetall(key) {
      this.calls++;
      return { ...(hashes.get(key) ?? {}) };
    },
    async hset(key, fields) {
      this.calls++;
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
    },
    async hdel(key, fields) {
      this.calls++;
      const h = { ...(hashes.get(key) ?? {}) };
      for (const f of fields) delete h[f];
      hashes.set(key, h);
    },
  };
}
