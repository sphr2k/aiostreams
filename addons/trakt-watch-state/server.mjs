import { createWatchedCache } from './watched-cache.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import pg from 'pg';
import { getSyncHistoryByType } from './openapi/history.gen.mjs';

process.umask(0o077);
const { TRAKT_CLIENT_ID, TRAKT_REDIRECT_URI, ADDON_KEY, DATA_DIR = './data' } = process.env;
if (!TRAKT_CLIENT_ID) throw new Error('Set TRAKT_CLIENT_ID');
const redirect = new URL(TRAKT_REDIRECT_URI);
if (redirect.protocol !== 'https:' || redirect.pathname !== '/oauth/callback' ||
    redirect.username || redirect.password || redirect.search || redirect.hash) {
  throw new Error('Set TRAKT_REDIRECT_URI to the HTTPS /oauth/callback URL');
}
const authorize = process.argv[2] === 'authorize';
const keyPattern = /^[a-zA-Z0-9_-]{32,128}$/;
const profileId = (key) => createHash('sha256').update(key).digest('hex');
if (authorize && !keyPattern.test(ADDON_KEY ?? '')) {
  throw new Error('Set ADDON_KEY to a random URL-safe secret of at least 32 characters');
}
const { DATABASE_URI, TURSO_AUTH_TOKEN_FILE } = process.env;
const postgres = /^postgres(?:ql)?:\/\//.test(DATABASE_URI ?? '');
let db;
if (postgres) {
  const pool = new pg.Pool({ connectionString: DATABASE_URI, max: 2, connectionTimeoutMillis: 10000 });
  pool.on('error', () => console.error('Idle PostgreSQL connection closed unexpectedly'));
  function execute(client, statement) {
    const { sql, args = [] } = typeof statement === 'string' ? { sql: statement } : statement;
    let index = 0;
    return client.query(sql.replaceAll('?', () => `$${++index}`), args);
  }
  db = {
    execute: (statement) => execute(pool, statement),
    async batch(statements) {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        for (const statement of statements) await execute(connection, statement);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
    close: () => pool.end(),
  };
} else {
  const authToken = process.env.TURSO_AUTH_TOKEN ??
    (TURSO_AUTH_TOKEN_FILE && readFileSync(TURSO_AUTH_TOKEN_FILE, 'utf8'));
  if (DATABASE_URI && !authToken) throw new Error('Set TURSO_AUTH_TOKEN');
  if (!DATABASE_URI) mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  db = createClient({
    url: DATABASE_URI || pathToFileURL(resolve(join(DATA_DIR, 'tracker.sqlite'))).href,
    authToken,
  });
}
await db.batch([
  'CREATE TABLE IF NOT EXISTS trakt_tracker_pkce (state TEXT PRIMARY KEY, profile TEXT NOT NULL, verifier TEXT NOT NULL, expires BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS trakt_tracker_oauth (profile TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS trakt_tracker_delivered (profile TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (profile, id))',
  'CREATE TABLE IF NOT EXISTS trakt_tracker_latest (profile TEXT NOT NULL, media TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (profile, media))',
], 'write');

async function readToken(profile) {
  const { rows } = await db.execute({
    sql: 'SELECT data FROM trakt_tracker_oauth WHERE profile = ?',
    args: [profile],
  });
  return rows[0];
}

let nextWriteAt = 0;

class HttpError extends Error {
  constructor(status, retryAfter) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function traktResponse(path, body, token) {
  const origin = path.startsWith('/oauth/') ? 'https://auth.trakt.tv' : 'https://api.trakt.tv';
  const response = await fetch(new URL(path, origin), {
    redirect: 'error',
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'AIOStreams-Trakt-Tracker/1.0 (https://github.com/sphr2k/aiostreams)',
      'trakt-api-version': '2',
      'trakt-api-key': TRAKT_CLIENT_ID,
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) {
    console.error('Trakt request failed', {
      path: new URL(path, origin).pathname,
      status: response.status,
      ray: response.headers.get('cf-ray'),
    });
    throw new HttpError(response.status, response.headers.get('retry-after'));
  }
  return response;
}

async function trakt(path, body, token) {
  return (await traktResponse(path, body, token)).json();
}

async function* traktPages(path, token, options = {}) {
  let lastPage = 1;
  for (let page = 1; page <= lastPage; page += 1) {
    const query = { page, limit: 250, ...options };
    let response;
    let rows;
    if (path === '/sync/history/episodes') {
      const result = await getSyncHistoryByType({
        baseUrl: 'https://api.trakt.tv',
        path: { type: 'episodes' },
        query,
        throwOnError: true,
        fetch(request) {
          const url = new URL(request.url);
          return traktResponse(url.pathname + url.search, undefined, token);
        },
      });
      ({ data: rows, response } = result);
    } else {
      response = await traktResponse(`${path}?${new URLSearchParams(query)}`, undefined, token);
      rows = await response.json();
    }
    if (!Array.isArray(rows)) throw new Error('Invalid Trakt page');
    const pageCount = response.headers.get('x-pagination-page-count');
    if (page > 1 && pageCount === null) throw new Error('Missing Trakt pagination metadata');
    if (pageCount !== null) {
      const count = Number(pageCount);
      if (!Number.isSafeInteger(count) || count < 0 || (count < page && rows.length)) {
        throw new Error('Invalid Trakt page count');
      }
      if (page > 1 && (count !== lastPage || !rows.length)) throw new Error('Incomplete Trakt snapshot');
      lastPage = count;
    }
    yield rows;
  }
}

async function saveToken(profile, token) {
  if (!token.access_token || !token.refresh_token) throw new Error('Incomplete Trakt OAuth response');
  await db.execute({
    sql: 'INSERT INTO trakt_tracker_oauth VALUES (?, ?) ON CONFLICT (profile) DO UPDATE SET data = excluded.data',
    args: [profile, JSON.stringify(token)],
  });
  return token.access_token;
}

if (authorize) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const now = Date.now();
  await db.batch([
    { sql: 'DELETE FROM trakt_tracker_pkce WHERE expires <= ? OR profile = ?', args: [now, profileId(ADDON_KEY)] },
    { sql: 'INSERT INTO trakt_tracker_pkce VALUES (?, ?, ?, ?)', args: [profileId(state), profileId(ADDON_KEY), verifier, now + 600_000] },
  ], 'write');
  const url = new URL('https://auth.trakt.tv/oauth/authorize');
  url.search = new URLSearchParams({
    response_type: 'code', client_id: TRAKT_CLIENT_ID, redirect_uri: redirect.href, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  console.log(url.href);
  await db.close();
  process.exit(0);
}

async function completeAuthorization(url) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!state || !keyPattern.test(state) || !code || code.length > 2048) throw new HttpError(400);
  const { rows: [attempt] } = await db.execute({
    sql: 'DELETE FROM trakt_tracker_pkce WHERE state = ? AND expires > ? RETURNING profile, verifier',
    args: [profileId(state), Date.now()],
  });
  if (!attempt) throw new HttpError(400);
  return withProfileLock(attempt.profile, async () => {
    const token = await trakt('/oauth/token', {
      grant_type: 'authorization_code', client_id: TRAKT_CLIENT_ID,
      redirect_uri: redirect.href, code, code_verifier: attempt.verifier,
    });
    await saveToken(attempt.profile, token);
    watchedCache.invalidate(attempt.profile);
    for (const key of listCache.keys()) {
      if (key === attempt.profile || key.startsWith(`${attempt.profile}/`)) listCache.delete(key);
    }
  });
}

const tokenRefreshes = new Map();

async function withToken(profile, operation) {
  const row = await readToken(profile);
  if (!row) throw new HttpError(401);
  const token = JSON.parse(row.data);
  try {
    return await operation(token.access_token);
  } catch (error) {
    if (error.status !== 401) throw error;
  }
  let refresh = tokenRefreshes.get(profile);
  if (!refresh) {
    refresh = refreshToken(profile, token).finally(() => tokenRefreshes.delete(profile));
    tokenRefreshes.set(profile, refresh);
  }
  return operation(await refresh);
}

async function refreshToken(profile, token) {
  const current = JSON.parse((await readToken(profile)).data);
  if (current.access_token !== token.access_token) return current.access_token;
  let refreshed;
  try {
    refreshed = await trakt('/oauth/token', {
      refresh_token: token.refresh_token,
      client_id: TRAKT_CLIENT_ID,
      grant_type: 'refresh_token',
      redirect_uri: redirect.href,
    });
  } catch (error) {
    if ([400, 401, 403].includes(error.status)) throw new HttpError(401);
    throw error;
  }
  if (!refreshed.access_token || !refreshed.refresh_token) throw new Error('Incomplete Trakt OAuth response');
  const { rows } = await db.execute({
    sql: 'UPDATE trakt_tracker_oauth SET data = ? WHERE profile = ? AND data = ? RETURNING data',
    args: [JSON.stringify(refreshed), profile, JSON.stringify(current)],
  });
  const saved = rows[0] ?? await readToken(profile);
  if (!saved) throw new HttpError(401);
  return JSON.parse(saved.data).access_token;
}

const imdbPattern = /^tt\d+$/;
const types = ['movie', 'series'];
const playbackEvents = ['start', 'pause', 'stop'];
const watchlistEvents = ['watchlisted', 'unwatchlisted'];
const ratingEvents = ['rated', 'unrated'];
const manifest = {
  id: 'local.trakt-watch-state',
  version: '1.0.0',
  name: 'Trakt Watch State',
  description: 'Sync history, playback progress, favourites and ratings with Trakt',
  types,
  catalogs: [],
  resources: [{ name: 'watch_state', types, idPrefixes: ['tt'] }],
  watchState: {
    version: 2,
    push: { events: [...playbackEvents, 'played', 'unplayed', ...watchlistEvents, ...ratingEvents] },
    pull: { items: true, watched: true, watchlist: true, ratings: true, ttlSeconds: 60 },
  },
};

const listCache = new Map();
const listTtl = 5 * 60 * 1000;
const catalogPageSize = 100;
const catalogTypes = { movie: 'movie', series: 'show' };

async function cachedListData(key, load) {
  const prior = listCache.get(key);
  if (prior?.pending) return prior.pending;
  if (prior?.until > Date.now()) return prior.value;
  const pending = Promise.resolve().then(load).then((value) => {
    if (listCache.get(key)?.pending !== pending) return value;
    listCache.set(key, { value, until: Date.now() + listTtl });
    if (listCache.size > 512) listCache.delete(listCache.keys().next().value);
    return value;
  }, (error) => {
    if (listCache.get(key)?.pending !== pending) throw error;
    if (prior?.value && ![401, 403, 404].includes(error.status)) {
      listCache.set(key, { value: prior.value, until: Date.now() + 30000 });
      return prior.value;
    }
    listCache.delete(key);
    throw error;
  });
  listCache.set(key, { pending });
  return pending;
}

async function ownLists(profile) {
  return cachedListData(profile, () => withToken(profile, async (token) => {
    const lists = new Map();
    for await (const page of traktPages('/users/me/lists', token)) {
      for (const list of page) {
        const id = list.ids?.trakt;
        if (Number.isSafeInteger(id) && id > 0 && typeof list.name === 'string') lists.set(String(id), list.name);
      }
    }
    return lists;
  }));
}

function catalogMeta(id, type, media) {
  return {
    id, type, name: media.title,
    poster: `https://images.metahub.space/poster/medium/${id}/img`,
    ...(media.year && { releaseInfo: String(media.year) }),
  };
}

async function listItems(profile, id, type) {
  return cachedListData(`${profile}/${id}/${type}`, () => withToken(profile, async (token) => {
    const items = new Map();
    const kind = catalogTypes[type];
    for await (const page of traktPages(`/users/me/lists/${id}/items/${kind}`, token)) {
      for (const item of page) {
        const media = item[kind];
        const imdb = media?.ids?.imdb;
        if (imdbPattern.test(imdb) && typeof media.title === 'string' && !items.has(imdb)) {
          items.set(imdb, catalogMeta(imdb, type, media));
        }
      }
    }
    return [...items.values()];
  }));
}

const myLibrary = { type: 'other', id: 'my-library', name: 'My Library', extra: [{ name: 'skip' }] };

function libraryEntries(profile) {
  return cachedListData(`${profile}/my-library`, () => withToken(profile, async (token) => {
    const dropped = await droppedShows(token);
    if (!dropped) throw new HttpError(503);
    const excluded = new Set(dropped);
    const entries = new Map();
    for (const [type, kind, path] of [
      ['movie', 'movie', '/sync/watched/movies'],
      ['series', 'show', '/sync/watched/shows'],
    ]) {
      for await (const page of traktPages(path, token)) {
        for (const row of page) {
          const media = row[kind];
          const { imdb, tmdb, tvdb } = media?.ids ?? {};
          if (!imdbPattern.test(imdb) || typeof media.title !== 'string') continue;
          if (type === 'series' && [imdb, `tmdb:${tmdb}`, `tvdb:${tvdb}`].some(id => excluded.has(id))) continue;
          const at = Date.parse(row.last_watched_at) || 0;
          const key = `${type}/${imdb}`;
          if ((entries.get(key)?.at ?? -Infinity) >= at) continue;
          entries.set(key, {
            at, meta: catalogMeta(imdb, type, media),
          });
        }
      }
    }
    return [...entries.values()].sort((a, b) => b.at - a.at || a.meta.id.localeCompare(b.meta.id))
      .map(({ meta }) => meta);
  }));
}

function noteWatch(items, id, date) {
  const at = typeof date === 'string' ? Date.parse(date) : NaN;
  items.set(id, Math.max(items.get(id) ?? 0, Number.isFinite(at) ? at : 0));
}

async function watchedMovies(token) {
  const movieIds = new Map();
  for await (const movies of traktPages('/sync/watched/movies', token)) {
    for (const { movie, last_watched_at } of movies) {
      const imdb = movie?.ids?.imdb;
      if (imdbPattern.test(imdb)) noteWatch(movieIds, imdb, last_watched_at);
    }
  }
  return movieIds;
}

async function watchedEpisodes(token) {
  const episodeIds = new Map();
  for await (const history of traktPages('/sync/history/episodes', token)) {
    for (const { show, episode, watched_at } of history) {
      const imdb = show?.ids?.imdb;
      if (imdbPattern.test(imdb) && Number.isInteger(episode?.season) && Number.isInteger(episode?.number)) {
        noteWatch(episodeIds, `${imdb}:${episode.season}:${episode.number}`, watched_at);
      }
    }
  }
  return episodeIds;
}

async function droppedShows(token) {
  try {
    const ids = new Set();
    for await (const shows of traktPages('/users/hidden/dropped', token)) {
      for (const item of shows) {
        const { imdb, tmdb, tvdb } = item?.show?.ids ?? {};
        const aliases = [];
        if (typeof imdb === 'string' && imdbPattern.test(imdb)) aliases.push(imdb);
        if (Number.isSafeInteger(tmdb) && tmdb > 0) aliases.push(`tmdb:${tmdb}`);
        if (Number.isSafeInteger(tvdb) && tvdb > 0) aliases.push(`tvdb:${tvdb}`);
        if (!aliases.length) throw new Error('Dropped show has no supported ID');
        for (const id of aliases) ids.add(id);
      }
    }
    return [...ids].sort();
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) throw error;
    console.error('Trakt dropped shows snapshot unavailable');
    return undefined;
  }
}

function mediaFromTrakt(row) {
  const { type, movie, show, season, episode } = row;
  if (!['movie', 'show', 'season', 'episode'].includes(type)) throw new Error('Unknown Trakt media type');
  const metaId = (type === 'movie' ? movie : show)?.ids?.imdb;
  if (typeof metaId !== 'string' || !imdbPattern.test(metaId)) return undefined;
  const media = { type: type === 'movie' ? 'movie' : 'series', metaId };
  if (type === 'season') {
    if (!Number.isSafeInteger(season?.number) || season.number < 0) throw new Error('Invalid Trakt season');
    media.season = season.number;
  }
  if (type === 'episode') {
    if (!Number.isSafeInteger(episode?.season) || episode.season < 0 ||
        !Number.isSafeInteger(episode?.number) || episode.number < 1) throw new Error('Invalid Trakt episode');
    media.season = episode.season;
    media.episode = episode.number;
    media.videoId = `${metaId}:${media.season}:${media.episode}`;
  }
  return media;
}

async function readTraktState(path, token, map, options) {
  try {
    const entries = new Map();
    for await (const page of traktPages(path, token, options)) {
      for (const row of page) {
        const media = mediaFromTrakt(row);
        if (!media) continue;
        const entry = map(row, media);
        if (!entry) continue;
        const key = entry.videoId ?? `${entry.metaId}:${entry.season ?? ''}`;
        if (entry.at > (entries.get(key)?.at ?? 0)) entries.set(key, entry);
      }
    }
    return [...entries.values()].sort((a, b) => b.at - a.at);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) throw error;
    console.error('Trakt state snapshot unavailable', { path });
    return undefined;
  }
}

function stateTime(value) {
  const at = Math.floor(Date.parse(value) / 1000);
  if (!(at > 0)) throw new Error('Invalid Trakt state timestamp');
  return at;
}

async function pullExtras(token) {
  return Promise.all([
    readTraktState('/sync/playback', token, (row, media) => {
      if (!Number.isFinite(row.progress) || row.progress < 0 || row.progress > 100 ||
          !['movie', 'episode'].includes(row.type)) throw new Error('Invalid Trakt playback');
      const runtime = row[row.type]?.runtime;
      const durationMs = Number.isFinite(runtime) && runtime > 0 ? Math.round(runtime * 60000) : undefined;
      return { ...media, videoId: media.videoId ?? media.metaId, progressPercent: row.progress,
        durationMs, played: false, at: stateTime(row.paused_at) };
    }, { extended: 'full' }),
    // The handoff calls this field watchlist. AIOStreams applies it as favourites.
    readTraktState('/sync/favorites', token, (row, media) =>
      ['movie', 'show'].includes(row.type) ? { ...media, at: stateTime(row.listed_at) } : undefined),
    readTraktState('/sync/ratings', token, (row, media) => {
      if (!Number.isInteger(row.rating) || row.rating < 1 || row.rating > 10) throw new Error('Invalid Trakt rating');
      return { ...media, rating: row.rating, at: stateTime(row.rated_at) };
    }),
  ]);
}

const snapshotTtl = Number(process.env.WATCHED_SNAPSHOT_TTL_MS ?? 60_000);
if (!Number.isSafeInteger(snapshotTtl) || snapshotTtl < 0 || snapshotTtl >= 600_000) {
  throw new Error('Invalid WATCHED_SNAPSHOT_TTL_MS');
}
const watchedCache = createWatchedCache({
  ttl: snapshotTtl,
  maxAge: 600_000,
  report: metrics => console.log(JSON.stringify({ event: 'watched_snapshot', ...metrics })),
});

async function pullState(profile, since) {
  if (!await readToken(profile)) throw new HttpError(401);
  const [{ version, watched }, [playback, watchlist, ratings]] = await Promise.all([
    watchedCache.get(profile, () => withToken(profile, watchedSnapshot)),
    withToken(profile, pullExtras),
  ]);
  const items = playback?.filter(item => item.at * 1000 > (watched.watchedAt?.[item.videoId] ?? 0)).slice(0, 100);
  return { version, watched: since === version ? undefined : watched, items, watchlist, ratings };
}

async function watchedSnapshot(token) {
  const [movieIds, episodeIds, dropped] = await Promise.all([
    watchedMovies(token), watchedEpisodes(token), droppedShows(token),
  ]);
  const movies = [...movieIds.keys()].sort();
  const episodes = [...episodeIds.keys()].sort();
  const watchedAt = Object.fromEntries(
    [...movies.map(id => [id, movieIds.get(id)]), ...episodes.map(id => [id, episodeIds.get(id)])]
      .filter(([, at]) => at > 0),
  );
  const watched = { movies, episodes, watchedAt: Object.keys(watchedAt).length ? watchedAt : undefined, dropped };
  const version = createHash('sha256').update(JSON.stringify(watched)).digest('hex');
  return { version, watched };
}

async function push(profile, type, event, token) {
  const { id, at, season, episode } = event;
  if (typeof id !== 'string' || !id || id.length > 1024 ||
      !Number.isSafeInteger(at) || at <= 0 || at * 1000 > Date.now() + 300_000) {
    throw new HttpError(400);
  }
  if (!manifest.watchState.push.events.includes(event.event)) throw new HttpError(400);
  const imdb = event.ids?.imdb ?? event.metaId;
  if (typeof imdb !== 'string' || !imdbPattern.test(imdb)) throw new HttpError(400);
  const movie = type === 'movie';
  const watchlist = watchlistEvents.includes(event.event);
  const rating = ratingEvents.includes(event.event);
  const scope = event.scope ?? (movie ? 'movie' : 'episode');
  if (movie ? scope !== 'movie' : !['series', 'season', 'episode'].includes(scope)) throw new HttpError(400);
  if (watchlist ? !['movie', 'series'].includes(scope) : !rating && !['movie', 'episode'].includes(scope)) throw new HttpError(400);
  if (['season', 'episode'].includes(scope) && (!Number.isSafeInteger(season) || season < 0)) throw new HttpError(400);
  if (scope === 'episode' && (!Number.isSafeInteger(episode) || episode < 1)) throw new HttpError(400);
  const title = scope === 'episode' ? `${imdb}:${season}:${episode}` : scope === 'season' ? `${imdb}:${season}` : imdb;
  const media = watchlist ? `watchlist:${title}` : rating ? `rating:${title}` : title;
  const { rows: [previous] } = await db.execute({
    sql: `SELECT id, at FROM trakt_tracker_latest WHERE profile = ? AND media = ?
          UNION ALL SELECT id, at FROM trakt_tracker_delivered WHERE profile = ? AND id = ?
          ORDER BY at DESC LIMIT 1`,
    args: [profile, media, profile, id],
  });
  if (previous?.id === id || previous?.at > at) return;

  const write = await traktWriteFor(event, scope, imdb, title, token);
  if (write) {
    if (Date.now() < nextWriteAt) throw new HttpError(429, '1');
    nextWriteAt = Date.now() + 1050;
    const result = await trakt(write.path, write.body, token);
    if (write.path === '/sync/history' || write.path === '/sync/history/remove') watchedCache.invalidate(profile);
    if (Object.values(result.not_found ?? {}).some((items) => items.length)) {
      console.error('Trakt rejected watched-state delivery', { type, event: event.event, reason: 'item not found' });
      throw new HttpError(422);
    }
  }
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    { sql: 'INSERT INTO trakt_tracker_latest VALUES (?, ?, ?, ?) ON CONFLICT (profile, media) DO UPDATE SET id = excluded.id, at = excluded.at', args: [profile, media, id, at] },
    { sql: 'INSERT INTO trakt_tracker_delivered VALUES (?, ?, ?) ON CONFLICT (profile, id) DO UPDATE SET at = excluded.at', args: [profile, id, now] },
    { sql: 'DELETE FROM trakt_tracker_delivered WHERE profile = ? AND at < ?', args: [profile, now - 7 * 86400] },
  ], 'write');
}

async function traktWriteFor(event, scope, imdb, title, token) {
  const movie = scope === 'movie';
  const ids = { imdb };
  const payload = (fields = {}) => {
    if (movie) return { movies: [{ ids, ...fields }] };
    if (scope === 'series') return { shows: [{ ids, ...fields }] };
    const season = { number: event.season };
    if (scope === 'episode') season.episodes = [{ number: event.episode, ...fields }];
    else Object.assign(season, fields);
    return { shows: [{ ids, seasons: [season] }] };
  };
  if (watchlistEvents.includes(event.event)) {
    return { path: event.event === 'watchlisted' ? '/sync/favorites' : '/sync/favorites/remove', body: payload() };
  }
  if (ratingEvents.includes(event.event)) {
    if (event.event === 'unrated') return { path: '/sync/ratings/remove', body: payload() };
    if (!Number.isFinite(event.rating) || event.rating < 0 || event.rating > 10) throw new HttpError(400);
    return { path: '/sync/ratings', body: payload({
      rating: Math.max(1, Math.round(event.rating)),
      rated_at: new Date(event.at * 1000).toISOString(),
    }) };
  }
  if (playbackEvents.includes(event.event) && !(event.event === 'stop' && event.played === true)) {
    const { positionMs, durationMs } = event;
    if (!Number.isFinite(positionMs) || positionMs < 0 || !Number.isFinite(durationMs) || durationMs <= 0) return;
    const progress = Math.min(100, positionMs / durationMs * 100);
    if (progress < 1 && event.event !== 'start') return;
    const item = movie ? { movie: { ids } } : {
      show: { ids }, episode: { season: event.season, number: event.episode },
    };
    const action = event.event === 'start' ? 'start' : 'pause';
    return { path: `/scrobble/${action}`, body: { ...item, progress } };
  }

  const watched = await (movie ? watchedMovies(token) : watchedEpisodes(token));
  if (event.event === 'unplayed') {
    return watched.has(title) ? { path: '/sync/history/remove', body: payload() } : undefined;
  }
  // Trakt stores history at minute precision. Compare the same timestamp we
  // send so a retry after a successful write can detect it before dedup state is saved.
  const watchedAt = Math.floor(event.at / 60) * 60_000;
  if (watched.has(title) && (event.event === 'played' || watched.get(title) >= watchedAt)) return;
  return { path: '/sync/history', body: payload({ watched_at: new Date(watchedAt).toISOString() }) };
}

async function readEvent(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16384) throw new HttpError(413);
    chunks.push(chunk);
  }
  try {
    const event = JSON.parse(Buffer.concat(chunks));
    if (event && typeof event === 'object' && !Array.isArray(event)) return event;
  } catch {}
  throw new HttpError(400);
}

function json(response, status, data, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  response.end(data === undefined ? undefined : JSON.stringify(data));
}

const activeProfiles = new Set();
async function withProfileLock(profile, operation) {
  if (activeProfiles.has(profile)) throw new HttpError(429, '2');
  activeProfiles.add(profile);
  try {
    return await operation();
  } finally {
    activeProfiles.delete(profile);
  }
}

const syncStats = { pull: { total: 0, rateLimited: 0 }, push: { total: 0, rateLimited: 0 } };

createServer(async (request, response) => {
  let operation;
  const started = performance.now();
  try {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === redirect.pathname) {
      await completeAuthorization(url);
      return json(response, 200, { message: 'Trakt account connected. You can close this page.' },
        { 'Referrer-Policy': 'no-referrer' });
    }
    const [, supplied, ...parts] = url.pathname.split('/');
    if (!keyPattern.test(supplied ?? '')) return json(response, 404);
    const profile = profileId(supplied);
    const selection = parts[0] === 'lists' ? parts.splice(0, 2)[1] : undefined;
    if (selection !== undefined && !/^(?:off|[1-9]\d*(?:,[1-9]\d*)*)$/.test(selection)) {
      return json(response, 404);
    }
    const selected = selection === undefined ? null : new Set(selection.split(','));
    const path = parts.join('/');
    if (request.method === 'GET' && path === 'manifest.json') {
      if (!await readToken(profile)) return json(response, 404);
      if (selection === 'off') return json(response, 200, manifest);
      const lists = await ownLists(profile).catch(() => new Map());
      const candidates = [...lists].filter(([id]) => !selected || selected.has(id))
        .flatMap(([id, name]) => types.map((type) => ({ id, name, type })));
      const [library, ...contents] = await Promise.allSettled([
        libraryEntries(profile),
        ...candidates.map(({ id, type }) => listItems(profile, id, type)),
      ]);
      const catalogs = candidates.flatMap(({ id, name, type }, index) => {
        const result = contents[index];
        return result.status === 'fulfilled' && result.value.length
          ? [{ type, id: `trakt-list-${id}`, name, extra: [{ name: 'skip' }] }]
          : [];
      });
      if (library.status === 'fulfilled' && library.value.length) catalogs.unshift(myLibrary);
      return json(response, 200, {
        ...manifest, catalogs,
        resources: catalogs.length ? [...manifest.resources, 'catalog'] : manifest.resources,
      });
    }
    const library = /^catalog\/other\/my-library(?:\/skip=(\d+))?\.json$/.exec(path);
    if (request.method === 'GET' && library) {
      if (selection === 'off' || !await readToken(profile)) return json(response, 404);
      const skip = Number(library[1] ?? 0);
      if (!Number.isSafeInteger(skip)) throw new HttpError(400);
      const metas = await libraryEntries(profile);
      return json(response, 200, { metas: metas.slice(skip, skip + catalogPageSize) });
    }
    const catalog = /^catalog\/(movie|series)\/trakt-list-([1-9]\d*)(?:\/skip=(\d+))?\.json$/.exec(path);
    if (request.method === 'GET' && catalog) {
      const [, type, id, offset] = catalog;
      if ((selected && !selected.has(id)) || !await readToken(profile) || !(await ownLists(profile)).has(id)) {
        return json(response, 404);
      }
      const skip = Number(offset ?? 0);
      if (!Number.isSafeInteger(skip)) throw new HttpError(400);
      const metas = await listItems(profile, id, type);
      return json(response, 200, { metas: metas.slice(skip, skip + catalogPageSize) });
    }
    if (request.method === 'GET' && path === 'watch_state/pull.json') {
      const since = url.searchParams.get('since');
      operation = "pull";
      const state = await pullState(profile, since);
      return json(response, 200, state);
    }
    const match = /^watch_state\/push\/(movie|series)\/[^/]+\.json$/.exec(path);
    if (request.method === 'POST' && match) {
      operation = "push";
      const event = await readEvent(request);
      await withProfileLock(profile, () => withToken(profile, (token) => push(profile, match[1], event, token)));
      return json(response, 204);
    }
    return json(response, 404);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 502;
    json(response, status, undefined, error.retryAfter ? { 'Retry-After': error.retryAfter } : {});
  } finally {
    if (operation) {
      const stats = syncStats[operation];
      stats.total++;
      if (response.statusCode === 429) stats.rateLimited++;
      console.log(JSON.stringify({
        event: 'watch_state_request', operation, ...stats,
        status: response.statusCode, durationMs: Math.round(performance.now() - started),
      }));
    }
  }
}).listen(Number(process.env.PORT ?? 8787), process.env.BIND_HOST ?? '127.0.0.1');
