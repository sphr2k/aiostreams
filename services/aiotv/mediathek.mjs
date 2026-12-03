import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { searchMediathek } from './mediathek-client.mjs';

const catalogId = 'publicde-mediathek';
const idPrefix = 'publicmv-';
const pageSize = 100;
const catalogTTL = 5 * 60_000;
const month = 30 * 24 * 60 * 60_000;
const channels = new Map([
  ['Das Erste', 'ARD'], ['ZDF', 'ZDF'], ['ARTE', 'ARTE.DE'], ['3sat', '3Sat'],
  ['phoenix', 'PHOENIX'], ['KiKA', 'KiKA'], ['ZDFneo', 'ZDFneo'], ['ZDFinfo', 'ZDFinfo'],
  ['ZDFtivi', 'ZDF-tivi'], ['BR', 'BR'], ['hr', 'HR'], ['MDR', 'MDR'],
  ['NDR', 'NDR'], ['rbb', 'RBB'], ['Radio Bremen', 'rbtv'], ['SR', 'SR'],
  ['SWR', 'SWR'], ['WDR', 'WDR'], ['ONE', 'ONE'], ['ARD alpha', 'ARD-alpha'],
  ['tagesschau24', 'tagesschau24'], ['funk', 'Funk.net'], ['Deutsche Welle', 'DW'],
]);
const germanChannels = new Set([...channels.values(), 'Radio Bremen TV', 'RBTV']);
const manifest = {
  id: 'de.janw.aiotv-mediathek', version: '1.0.0', name: 'ÖRR Mediatheken',
  description: 'Sendungen aus den öffentlich-rechtlichen Mediatheken.',
  resources: ['catalog', 'meta', 'stream', 'subtitles'], types: ['movie'], idPrefixes: [idPrefix],
  catalogs: [{
    type: 'movie', id: catalogId, name: 'ÖRR Mediatheken',
    extra: [{ name: 'search' }, { name: 'skip' }, { name: 'genre', options: [...channels.keys()] }],
  }],
};
const catalogPath = /^\/mediathek\/catalog\/movie\/publicde-mediathek(?:\/([^/]+))?\.json$/;
const itemPath = /^\/mediathek\/(meta|stream)\/movie\/(publicmv-[A-Za-z0-9_-]{27})\.json$/;
const subtitlePath = /^\/mediathek\/(subtitles)\/movie\/(publicmv-[A-Za-z0-9_-]{27})(?:\/[^/]+)?\.json$/;
const variantTag = /\s*[([]\s*(Audiodeskription|Hörfassung|AD|Gebärdensprache|DGS|GS|Klare Sprache)\s*[)\]]/gi;

function httpsUrl(value) {
  const url = URL.parse(value ?? '');
  if (url?.protocol === 'https:' && !url.username && !url.password) return url.href;
}

function preview(item) {
  const { id, name, description, released, channel, runtime } = item;
  return {
    id, type: 'movie', name, description, released, runtime,
    genres: [channel], posterShape: 'landscape',
  };
}

function programme(row) {
  if (!germanChannels.has(row.channel) || !row.title || !Number.isSafeInteger(row.timestamp)) return;
  const tags = [...row.title.matchAll(variantTag)].map(([, tag]) => tag);
  const title = row.title.replace(variantTag, '').trim() || row.title;
  const date = new Date(row.timestamp * 1000);
  if (!Number.isFinite(date.getTime())) return;
  const id = idPrefix + createHash('sha256')
    .update(JSON.stringify([row.channel, row.topic, title, row.timestamp]))
    .digest('base64url').slice(0, 27);
  const videos = row.videos.flatMap(({ url: value, quality }) => {
    const url = httpsUrl(value);
    if (!url) return [];
    const label = { 3: 'HD', 2: 'Standard', 1: 'Niedrig' }[quality];
    return [{ url, quality, tags, label }];
  });
  if (!videos.length) return;
  const subtitles = row.subtitles.flatMap(({ url: value, format }) => {
    const url = httpsUrl(value);
    return url && ['WEBVTT', 'SRT'].includes(format) ? [{ url, lang: 'deu' }] : [];
  });
  const channel = [...channels].find(([, code]) => code === row.channel)?.[0] ?? 'Radio Bremen';
  return {
    id, channel, name: title,
    description: [row.topic === title ? '' : row.topic, row.description].filter(Boolean).join('\n\n'),
    released: date.toISOString(), runtime: row.duration > 0 ? `${Math.ceil(row.duration / 60)} min` : undefined,
    videos, subtitles,
  };
}

function addUnique(list, next) {
  return [...new Map([...list, ...next].map(entry => [entry.url, entry])).values()];
}

export function createMediathek(directory, search = searchMediathek) {
  const db = new DatabaseSync(join(directory, 'mediathek.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS programmes (id TEXT PRIMARY KEY, payload TEXT NOT NULL, seen INTEGER NOT NULL);
           CREATE INDEX IF NOT EXISTS programmes_seen ON programmes(seen);`);
  const get = db.prepare('SELECT payload FROM programmes WHERE id = ?');
  const save = db.prepare('INSERT OR REPLACE INTO programmes (id, payload, seen) VALUES (?, ?, ?)');
  const prune = db.prepare('DELETE FROM programmes WHERE seen < ?');
  const catalogs = new Map();
  let activeRequests = 0;
  let nextPrune = 0;

  function read(id) {
    const row = get.get(id);
    return row && JSON.parse(row.payload);
  }

  function store(items, now) {
    db.exec('BEGIN');
    try {
      for (const item of items) {
        const previous = read(item.id);
        if (previous) {
          item.videos = addUnique(previous.videos, item.videos);
          item.subtitles = addUnique(previous.subtitles, item.subtitles);
        }
        save.run(item.id, JSON.stringify(item), now);
      }
      if (now >= nextPrune) prune.run(now - 3 * month);
      db.exec('COMMIT');
      if (now >= nextPrune) nextPrune = now + 60 * 60_000;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function lineup(channel, query) {
    const key = JSON.stringify([channel, query]);
    const now = Date.now();
    const cached = catalogs.get(key);
    if (cached?.pending || cached?.until > now) return cached;
    if (catalogs.size >= 24) {
      const oldest = [...catalogs].find(([, entry]) => !entry.pending);
      if (oldest) catalogs.delete(oldest[0]);
    }
    const state = { ids: new Set(), offset: 0, done: false, until: now + catalogTTL };
    catalogs.set(key, state);
    return state;
  }

  async function loadPage(state, channel, query) {
    if (activeRequests >= 4) throw new Error('Mediathek is busy');
    activeRequests++;
    try {
      const { total, items: rows } = await search(channel, query, pageSize, state.offset);
      const items = rows.filter(row => !channel || row.channel === channel).map(programme).filter(Boolean);
      store(items, Date.now());
      for (const item of items) state.ids.add(item.id);
      state.offset += pageSize;
      state.done = rows.length === 0 || state.offset >= total;
    } finally {
      activeRequests--;
    }
  }

  return async function mediathek(path) {
    if (path === '/mediathek/manifest.json') return manifest;
    const catalog = catalogPath.exec(path);
    if (catalog) {
      const extra = new URLSearchParams(catalog[1]);
      const skip = Number(extra.get('skip') ?? 0);
      const genre = extra.get('genre');
      const query = (extra.get('search') ?? '').trim();
      const channel = genre ? channels.get(genre) : '';
      if (!Number.isSafeInteger(skip) || skip < 0 || skip > 900 || channel === undefined ||
          query.length > 120 || /[\p{Cc}]/u.test(query)) return { metas: [] };
      const state = lineup(channel, query);
      for (let attempt = 0; attempt < 8 && !state.done && state.ids.size < skip + pageSize; attempt++) {
        state.pending ??= loadPage(state, channel, query).finally(() => { state.pending = undefined; });
        await state.pending;
      }
      return { metas: [...state.ids].slice(skip, skip + pageSize).map(read).filter(Boolean).map(preview) };
    }

    const match = itemPath.exec(path) ?? subtitlePath.exec(path);
    if (!match) return;
    const [, resource, id] = match;
    const item = read(id);
    if (resource === 'meta') return item ? { meta: preview(item) } : undefined;
    const subtitles = (item?.subtitles ?? []).map((subtitle, index) => ({ id: `${id}-${index}`, ...subtitle }));
    if (resource === 'subtitles') return { subtitles };
    return {
      streams: (item?.videos ?? []).sort((a, b) => a.tags.length - b.tags.length || b.quality - a.quality)
        .map(({ url, tags, label }) => ({
          name: [item.channel, label].filter(Boolean).join(' · '),
          description: tags.join(' · ') || item.name,
          url,
          ...(subtitles.length ? { subtitles } : {}),
          behaviorHints: { notWebReady: !new URL(url).pathname.toLowerCase().endsWith('.mp4') },
        })),
    };
  };
}
