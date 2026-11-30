import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createClient } from '@libsql/client';

const [profile, before, ...selected] = process.argv.slice(2);
const cutoff = Date.parse(before);
if (!/^[a-z0-9_-]+$/.test(profile ?? '') || !Number.isFinite(cutoff)) {
  throw new Error('Usage: node reconcile.mjs PROFILE CONNECTION_DATE [ITEM_ID ...]');
}
const { uuid } = JSON.parse(process.env[`AIOSTREAMS_PROFILE_${profile.toUpperCase()}_JSON`] ??
  await readFile(`.profiles/${profile}.json`, 'utf8'));
const keys = JSON.parse(process.env.TRAKT_PROFILE_KEYS_JSON ?? '{}');
const key = keys[profile];
if (!uuid || !/^[a-zA-Z0-9_-]{32,128}$/.test(key ?? '') ||
    Object.values(keys).filter(value => value === key).length !== 1) {
  throw new Error('Expected one tracker key for this AIOStreams profile');
}
const origin = new URL(process.env.TRACKER_ORIGIN ?? 'https://trakt.streams.janw.eu');
if (origin.protocol !== 'https:' || origin.username || origin.password) {
  throw new Error('Expected an HTTPS tracker origin');
}

async function tracker(path, event) {
  const response = await fetch(new URL(`/${key}/watch_state/${path}`, origin), {
    method: event ? 'POST' : 'GET',
    headers: event ? { 'Content-Type': 'application/json' } : {},
    body: event && JSON.stringify(event),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new Error('Tracker unreachable'); });
  if (!response.ok) throw new Error(`Tracker HTTP ${response.status}`);
  return event ? undefined : response.json();
}

const db = createClient({ url: process.env.DATABASE_URI, authToken: process.env.TURSO_AUTH_TOKEN });
let rows;
try {
  ({ rows } = await db.execute({
    sql: `SELECT base_id, kind, season, episode, last_played_at
          FROM watch_state WHERE uuid = ? AND persona = '' AND origin = 'local'
            AND played = 1 AND last_played_at > 0 AND last_played_at < ?
          ORDER BY last_played_at, item_key`,
    args: [uuid, cutoff],
  }));
} finally {
  db.close();
}
const { watched } = await tracker('pull.json');
if (!Array.isArray(watched?.movies) || !Array.isArray(watched?.episodes)) {
  throw new Error('Tracker did not return a complete snapshot');
}
const present = new Set([...watched.movies, ...watched.episodes]);
const eligible = new Map(rows.filter(row => /^tt\d+$/.test(row.base_id) &&
  (row.kind === 'movie' || (row.kind === 'episode' && Number.isInteger(row.season) &&
    row.season >= 0 && Number.isInteger(row.episode) && row.episode > 0)))
  .map(row => [row.kind === 'movie' ? row.base_id : `${row.base_id}:${row.season}:${row.episode}`, row]));

if (!selected.length) {
  console.log(JSON.stringify([...eligible].filter(([id]) => !present.has(id))
    .map(([id, row]) => ({ id, playedAt: new Date(row.last_played_at).toISOString() })), null, 2));
} else {
  for (const id of selected) {
    if (!eligible.has(id) && !present.has(id)) throw new Error(`Item is not eligible: ${id}`);
  }
  for (const id of new Set(selected)) {
    if (present.has(id)) {
      console.log(`${id}: already watched in Trakt`);
      continue;
    }
    const row = eligible.get(id);
    const at = Math.floor(row.last_played_at / 1000);
    const movie = row.kind === 'movie';
    const deliveryId = createHash('sha256').update(`reconcile:${id}:${at}`).digest('hex');
    await tracker(`push/${movie ? 'movie' : 'series'}/${id}.json`, {
      id: deliveryId, event: 'played', at, metaId: row.base_id,
      scope: movie ? 'movie' : 'episode', season: row.season, episode: row.episode,
    });
    console.log(`${id}: delivered`);
    await new Promise(resolve => setTimeout(resolve, 1100));
  }
}
