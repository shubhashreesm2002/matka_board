// Admin-editable site settings, persisted to data/settings.json.
// These control presentation only. Result numbers always come from the source.
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SETTINGS = Object.freeze({
  site: {
    title: 'Matka Board',
    tagline: 'Welcome to Matka Board',
    footer: '',
    contactEmail: '',
    contactPhone: '',
    contactNote: 'Questions, corrections or takedown requests? Write to us and we will reply within 2 working days.',
  },
  announcement: { enabled: false, text: '', tone: 'info' },
  pollSeconds: 60,
  markets: { hidden: [], featured: {}, order: [] },
});

const TONES = ['info', 'warning', 'success'];

function str(v, max, field) {
  if (typeof v !== 'string') throw new Error(`${field} must be text`);
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (s.length > max) throw new Error(`${field} must be at most ${max} characters`);
  return s;
}
const slugList = (v, field) => {
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string' && /^[a-z0-9-]{1,60}$/.test(s))) {
    throw new Error(`${field} must be a list of market slugs`);
  }
  return [...new Set(v)];
};

/** Merge a partial update into current settings, validating every field. */
export function applyUpdate(current, patch) {
  const next = structuredClone(current);
  if (patch == null || typeof patch !== 'object') throw new Error('settings must be an object');

  if (patch.site) {
    if (patch.site.title !== undefined) {
      next.site.title = str(patch.site.title, 60, 'Title');
      if (!next.site.title) throw new Error('Title cannot be empty');
    }
    if (patch.site.tagline !== undefined) next.site.tagline = str(patch.site.tagline, 160, 'Tagline');
    if (patch.site.footer !== undefined) next.site.footer = str(patch.site.footer, 600, 'Footer');
    if (patch.site.contactEmail !== undefined) {
      const e = str(patch.site.contactEmail, 120, 'Contact email');
      if (e && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e)) throw new Error('Contact email is not a valid address');
      next.site.contactEmail = e;
    }
    if (patch.site.contactPhone !== undefined) {
      const p = str(patch.site.contactPhone, 30, 'Contact phone');
      if (p && !/^\+?[0-9][0-9 ()-]{5,}$/.test(p)) throw new Error('Contact phone may only contain digits, spaces, +, - and ()');
      next.site.contactPhone = p;
    }
    if (patch.site.contactNote !== undefined) next.site.contactNote = str(patch.site.contactNote, 600, 'Contact note');
  }
  if (patch.announcement) {
    const a = patch.announcement;
    if (a.enabled !== undefined) next.announcement.enabled = Boolean(a.enabled);
    if (a.text !== undefined) next.announcement.text = str(a.text, 300, 'Announcement');
    if (a.tone !== undefined) {
      if (!TONES.includes(a.tone)) throw new Error(`Tone must be one of ${TONES.join(', ')}`);
      next.announcement.tone = a.tone;
    }
    if (next.announcement.enabled && !next.announcement.text) throw new Error('Announcement text is empty');
  }
  if (patch.pollSeconds !== undefined) {
    const n = Number(patch.pollSeconds);
    if (!Number.isInteger(n) || n < 30 || n > 3600) throw new Error('Check interval must be 30–3600 seconds');
    next.pollSeconds = n;
  }
  if (patch.markets) {
    const m = patch.markets;
    if (m.hidden !== undefined) next.markets.hidden = slugList(m.hidden, 'hidden');
    if (m.order !== undefined) next.markets.order = slugList(m.order, 'order');
    if (m.featured !== undefined) {
      if (typeof m.featured !== 'object' || Array.isArray(m.featured)) throw new Error('featured must be an object');
      const f = {};
      for (const [k, v] of Object.entries(m.featured)) {
        if (!/^[a-z0-9-]{1,60}$/.test(k)) throw new Error(`bad market slug "${k}"`);
        if (v !== null) f[k] = Boolean(v); // null = use the source's choice
      }
      next.markets.featured = f;
    }
  }
  return next;
}

export class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.value = structuredClone(DEFAULT_SETTINGS);
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      // re-validate on load so a hand-edited file can't inject bad values
      this.value = applyUpdate(structuredClone(DEFAULT_SETTINGS), saved);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[settings] ignoring ${this.file}: ${err.message}`);
    }
    return this.value;
  }

  async update(patch) {
    const next = applyUpdate(this.value, patch);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify(next, null, 2));
    await fs.rename(`${this.file}.tmp`, this.file);
    this.value = next;
    return next;
  }

  /** The subset the public page needs. */
  publicSite() {
    const { site, announcement } = this.value;
    return { ...site, announcement: announcement.enabled ? { text: announcement.text, tone: announcement.tone } : null };
  }
}

/**
 * Apply visibility, featured overrides and ordering to a results payload.
 * Never touches result values.
 */
export function presentMarkets(markets, settings, { includeHidden = false } = {}) {
  const hidden = new Set(settings.markets.hidden);
  const order = settings.markets.order;
  const rank = new Map(order.map((s, i) => [s, i]));
  const out = markets
    .map((m, i) => ({
      ...m,
      sourceFeatured: m.featured,
      featured: settings.markets.featured[m.slug] ?? m.featured,
      hidden: hidden.has(m.slug),
      sourceIndex: i,
    }))
    .filter((m) => includeHidden || !m.hidden);
  // Custom order first (in the admin's sequence), then the rest in source order.
  out.sort((a, b) => (rank.get(a.slug) ?? order.length + a.sourceIndex) - (rank.get(b.slug) ?? order.length + b.sourceIndex));
  out.forEach((m, i) => (m.position = i));
  return out;
}
