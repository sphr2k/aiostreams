import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

test('syncs Trakt watch state, refreshes OAuth, and isolates two profiles', async () => {
  const fixture = `
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    let movies = ['tt123'];
    const episodes = new Map([2, 3, 4].map(number => [number, [new Date(Date.UTC(2024, 0, number)).toISOString()]]));
    const movie = { ids: { imdb: 'tt123' } };
    const show = { ids: { imdb: 'tt456' } };
    let playback = [];
    let favorites = [];
    let ratings = [];
    globalThis.fetch = async (url, request) => {
      const body = request.body && JSON.parse(request.body);
      const reply = (data, status = 200, headers) => Response.json(data, { status, headers });
      if (url.pathname.startsWith('/oauth/')) assert.equal(url.host, 'auth.trakt.tv');
      if (url.pathname === '/oauth/token') {
        assert.equal(request.headers.Accept, 'application/json');
        assert.equal(request.headers['User-Agent'], 'AIOStreams-Trakt-Tracker/1.0 (https://github.com/sphr2k/aiostreams)');
        assert.equal(body.client_secret, undefined);
        assert.equal(body.redirect_uri, 'https://tracker.example.com/oauth/callback');
        if (body.grant_type === 'authorization_code') {
          const [profile, challenge] = body.code.split('.');
          assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
          return reply(profile === 'second'
            ? { access_token: 'second', refresh_token: 'second-refresh' }
            : { access_token: 'expired', refresh_token: 'old' });
        }
        assert.equal(body.grant_type, 'refresh_token');
        assert.equal(body.refresh_token, 'old');
        return reply({ access_token: 'fresh', refresh_token: 'new' });
      }
      assert.equal(url.host, 'api.trakt.tv');
      if (request.headers.Authorization === 'Bearer second') {
        if (url.pathname === '/users/me/lists') return reply([{ ids: { trakt: 22 }, name: 'Other profile' }]);
        if (url.pathname === '/sync/watched/movies') {
          return reply([{ movie: { ids: { imdb: 'tt999' } } }]);
        }
        if (['/sync/history/episodes', '/sync/watched/shows', '/users/hidden/dropped', '/sync/playback', '/sync/favorites', '/sync/ratings'].includes(url.pathname)) return reply([]);
        if (url.pathname === '/sync/history') {
          assert.equal(body.shows[0].seasons[0].episodes[0].number, 5);
          return reply({ added: { episodes: 1 }, not_found: {} });
        }
      }
      if (request.headers.Authorization !== 'Bearer fresh') return reply({}, 401);
      if (url.pathname === '/users/me/lists') {
        return reply([{ ids: { trakt: 11 }, name: 'Personal list' }]);
      }
      if (url.pathname === '/users/me/lists/11/items/movie') return reply([]);
      if (url.pathname === '/users/me/lists/11/items/show') {
        const page = Number(url.searchParams.get('page'));
        const items = page === 1
          ? Array.from({ length: 250 }, (_, i) => ({ show: { title: "Show " + i, ids: { imdb: "tt" + (i + 1000) } } }))
          : [{ show: { title: 'Last show', ids: { imdb: 'tt9000' } } }];
        return reply(items, 200, { 'x-pagination-page-count': '2' });
      }
      if (!body && url.pathname === '/sync/playback') {
        assert.equal(url.searchParams.get('extended'), 'full');
        return reply(playback);
      }
      if (!body && url.pathname === '/sync/favorites') {
        if (existsSync(join(process.env.DATA_DIR, 'favorites-unavailable'))) return reply([], 503);
        return reply(favorites);
      }
      if (!body && url.pathname === '/sync/ratings') return reply(ratings);
      if (url.pathname === '/scrobble/start' || url.pathname === '/scrobble/pause') {
        assert.deepEqual(body.show, show);
        assert.deepEqual(body.episode, { season: 2, number: 5 });
        assert.equal(body.progress, 25);
        playback = url.pathname.endsWith('/pause')
          ? [{ type: 'episode', show, episode: { ...body.episode, runtime: 42 }, progress: body.progress, paused_at: new Date().toISOString() }]
          : [];
        return reply({}, 201);
      }
      if (url.pathname === '/sync/favorites') {
        assert.deepEqual(body, { movies: [movie] });
        favorites = [{ type: 'movie', movie, listed_at: new Date().toISOString() }];
        return reply({ not_found: {} });
      }
      if (url.pathname === '/sync/favorites/remove') {
        assert.deepEqual(body, { movies: [movie] });
        favorites = [];
        return reply({ not_found: {} });
      }
      if (url.pathname === '/sync/ratings') {
        assert.deepEqual(body.shows[0].ids, show.ids);
        const season = body.shows[0].seasons[0];
        assert.equal(season.number, 2);
        assert.equal(season.rating, 9);
        ratings = [{ type: 'season', show, season: { number: 2 }, rating: season.rating, rated_at: season.rated_at }];
        return reply({ not_found: {} });
      }
      if (url.pathname === '/sync/ratings/remove') {
        assert.deepEqual(body, { shows: [{ ...show, seasons: [{ number: 2 }] }] });
        ratings = [];
        return reply({ not_found: {} });
      }
      if (url.pathname === '/users/hidden/dropped') {
        if (existsSync(join(process.env.DATA_DIR, 'undropped'))) return reply([]);
        const headers = { 'X-Pagination-Page-Count': '2' };
        if (url.searchParams.get('page') === '1') {
          return reply([{ type: 'show', show: { ids: { imdb: 'tt456', tmdb: 42, tvdb: 43 } } }], 200, headers);
        }
        assert.equal(url.searchParams.get('page'), '2');
        if (existsSync(join(process.env.DATA_DIR, 'partial-dropped'))) return reply([], 503);
        return reply([{ type: 'show', show: { ids: { imdb: 'tt789', tvdb: 43 } } }], 200, headers);
      }
      if (url.pathname === '/sync/watched/shows') return reply([
        { show: { title: 'Dropped show', ids: { imdb: 'tt456' } } },
        { show: { title: 'Dropped by TVDB', ids: { imdb: 'tt987', tvdb: 43 } } },
        { show: { title: 'Watched show', ids: { imdb: 'tt654' } } },
      ]);
      if (url.pathname === '/sync/watched/movies') {
        return reply(movies.map(imdb => ({ movie: { title: 'Watched movie', ids: { imdb } }, last_watched_at: '2024-01-01T00:00:00Z' })));
      }
      if (url.pathname === '/sync/history/episodes') {
        const page = Number(url.searchParams.get('page'));
        const headers = { 'X-Pagination-Page-Count': '2' };
        if (page === 1) return reply([{ show: { ids: { imdb: null } }, episode: { season: 2, number: 4 } }], 200, headers);
        assert.equal(page, 2);
        if (existsSync(join(process.env.DATA_DIR, 'partial'))) return reply([], 200, { 'X-Pagination-Page-Count': '1' });
        const corrected = existsSync(join(process.env.DATA_DIR, 'corrected'));
        const knownEpisodes = [...episodes].flatMap(([number, dates]) => dates.map(date => ({
          show, episode: { season: 2, number },
          watched_at: corrected && number === 4 ? '2024-01-05T00:00:00.000Z' : date,
        })));
        return reply([...knownEpisodes, knownEpisodes[0]], 200, headers);
      }
      if (url.pathname === '/sync/history') {
        assert.equal(body.shows[0].ids.imdb, 'tt456');
        const episode = body.shows[0].seasons[0].episodes[0];
        if (existsSync(join(process.env.DATA_DIR, 'retryable-write'))) return reply({}, 503);
        const dates = episodes.get(episode.number) ?? [];
        assert.equal(Date.parse(episode.watched_at) % 60000, 0, 'Trakt stores history at minute precision');
        assert.ok(!dates.includes(episode.watched_at), 'history must not get a duplicate timestamp');
        episodes.set(episode.number, [...dates, episode.watched_at]);
        if (episode.number === 6) assert.equal(episode.watched_at, '2024-01-06T05:45:00.000Z');
        return reply({ added: { episodes: 1 }, not_found: {} });
      }
      if (url.pathname === '/sync/history/remove') {
        movies = movies.filter(id => id !== body.movies[0].ids.imdb);
        return reply({ deleted: { movies: 1 }, not_found: {} });
      }
      throw new Error('Unexpected Trakt path');
    };
  `;
  const directory = mkdtempSync(join(tmpdir(), 'trakt-watch-state-'));
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const key = 'x'.repeat(32);
  const databaseUrl = process.env.TEST_POSTGRES_URL;
  async function readRows(sql) {
    if (databaseUrl) {
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try { return (await client.query(sql)).rows; }
      finally { await client.end(); }
    }
    const database = new DatabaseSync(join(directory, 'tracker.sqlite'), { readOnly: true });
    try { return database.prepare(sql).all(); }
    finally { database.close(); }
  }
  const env = {
    ...process.env, TRAKT_CLIENT_ID: 'test', TRAKT_REDIRECT_URI: 'https://tracker.example.com/oauth/callback',
    WATCHED_SNAPSHOT_TTL_MS: '0', ADDON_KEY: key, DATA_DIR: directory, PORT: String(port), DATABASE_URI: databaseUrl ?? "",
  };
  const start = (extraEnv, ...args) => spawn(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(fixture),
    fileURLToPath(new URL('./server.mjs', import.meta.url)), ...args,
  ], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'inherit'] });
  let server;
  try {
    async function authorize(addonKey) {
      const child = start({ ADDON_KEY: addonKey }, 'authorize');
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      assert.deepEqual(await once(child, 'close'), [0, null]);
      const url = new URL(output.trim());
      assert.equal(url.origin, 'https://auth.trakt.tv');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      return url.searchParams;
    }
    const secondKey = 'y'.repeat(32);
    const firstLogin = await authorize(key);
    const secondLogin = await authorize(secondKey);
    server = start({ ADDON_KEY: '' });
    const origin = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await fetch(`${origin}/missing`).catch(() => null);
      if (result) break;
      await delay(50);
    }
    const callback = (state, code) => fetch(`${origin}/oauth/callback?${new URLSearchParams({ state, code })}`);
    assert.equal((await callback('z'.repeat(43), 'unexpected')).status, 400);
    for (const [label, login] of [['first', firstLogin], ['second', secondLogin]]) {
      const state = login.get('state');
      const code = `${label}.${login.get('code_challenge')}`;
      assert.equal((await callback(state, code)).status, 200);
      assert.equal((await callback(state, code)).status, 400);
    }
    const base = `${origin}/${key}`;
    const secondBase = `${origin}/${secondKey}`;
    const pull = (since = '') => fetch(`${base}/watch_state/pull.json?since=${since}`);
    let manifest;
    for (let attempt = 0; attempt < 30; attempt++) {
      manifest = await fetch(`${base}/manifest.json`).catch(() => null);
      if (manifest) break;
      await delay(50);
    }
    assert.equal(manifest?.status, 200);
    const manifestData = await manifest.json();
    assert.equal(manifestData.watchState.version, 2);
    assert.deepEqual(manifestData.catalogs.map(({ type, id }) => [type, id]),
      [['other', 'my-library'], ['series', 'trakt-list-11']]);
    const library = await (await fetch(`${base}/catalog/other/my-library.json`)).json();
    assert.deepEqual(library.metas.map(({ id, type }) => [id, type]), [['tt123', 'movie'], ['tt654', 'series']]);
    assert.deepEqual((await (await fetch(`${base}/lists/off/manifest.json`)).json()).catalogs, []);
    assert.deepEqual((await (await fetch(`${base}/lists/22/manifest.json`)).json()).catalogs.map(({ id }) => id), ['my-library']);
    assert.equal((await fetch(`${secondBase}/catalog/series/trakt-list-11.json`)).status, 404);
    assert.equal((await fetch(`${base}/lists/off/catalog/series/trakt-list-11.json`)).status, 404);
    const catalog = await (await fetch(`${base}/lists/11/catalog/series/trakt-list-11/skip=250.json`)).json();
    assert.deepEqual(catalog.metas, [{ id: 'tt9000', name: 'Last show', type: 'series', poster: 'https://images.metahub.space/poster/medium/tt9000/img' }]);
    assert.equal((await fetch(`${origin}/bad/manifest.json`)).status, 404);
    const unknown = `${origin}/${'z'.repeat(32)}`;
    assert.equal((await fetch(`${unknown}/manifest.json`)).status, 404);
    assert.equal((await fetch(`${unknown}/watch_state/pull.json`)).status, 401);
    const first = await (await pull()).json();
    const tokens = (await readRows('SELECT data FROM trakt_tracker_oauth'))
      .map(({ data }) => JSON.parse(data).refresh_token).sort();
    assert.deepEqual(tokens, ['new', 'second-refresh']);
    const secondPull = await (await fetch(`${secondBase}/watch_state/pull.json`)).json();
    assert.deepEqual(secondPull.watched, { movies: ['tt999'], episodes: [], dropped: [] });
    assert.deepEqual(first.watched.dropped, ['tmdb:42', 'tt456', 'tt789', 'tvdb:43']);
    assert.deepEqual(first.watched.episodes, ['tt456:2:2', 'tt456:2:3', 'tt456:2:4']);
    assert.equal(first.watched.watchedAt['tt456:2:4'], Date.UTC(2024, 0, 4));
    assert.equal(first.watched.watchedAt.tt123, Date.UTC(2024, 0, 1));
    const emptyExtras = { items: [], watchlist: [], ratings: [] };
    assert.deepEqual(await (await pull(first.version)).json(), { version: first.version, ...emptyExtras });
    writeFileSync(join(directory, 'partial-dropped'), '');
    const { dropped, ...history } = first.watched;
    const unavailable = await pull(first.version);
    assert.equal(unavailable.status, 200);
    assert.deepEqual((await unavailable.json()).watched, history);
    rmSync(join(directory, 'partial-dropped'));
    writeFileSync(join(directory, 'undropped'), '');
    const cleared = await (await pull(first.version)).json();
    assert.notEqual(cleared.version, first.version);
    assert.deepEqual(cleared.watched, { ...history, dropped: [] });
    assert.deepEqual(await (await pull(cleared.version)).json(), { version: cleared.version, ...emptyExtras });
    rmSync(join(directory, 'undropped'));
    writeFileSync(join(directory, 'partial'), '');
    assert.equal((await pull(first.version)).status, 502);
    rmSync(join(directory, 'partial'));
    assert.deepEqual(await (await pull(first.version)).json(), { version: first.version, ...emptyExtras });
    writeFileSync(join(directory, 'corrected'), '');
    const corrected = await (await pull(first.version)).json();
    assert.notEqual(corrected.version, first.version);
    assert.deepEqual(corrected.watched.episodes, first.watched.episodes);
    assert.equal(corrected.watched.watchedAt['tt456:2:4'], Date.UTC(2024, 0, 5));
    const push = (type, videoId, payload, target = base) => fetch(`${target}/watch_state/push/${type}/${videoId}.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: Math.floor(Date.now() / 1000), ...payload }),
    });
    const event = { id: 'episode-stop', metaId: 'tt456', season: 2, episode: 5, event: 'stop', played: true };
    const completed = { ...event, at: Math.floor(Date.now() / 60000) * 60 - 43 };
    writeFileSync(join(directory, 'retryable-write'), '');
    assert.ok((await push('series', 'tt456:2:5', completed)).status >= 500);
    assert.equal(Number((await readRows("SELECT count(*) AS n FROM trakt_tracker_delivered WHERE id = 'episode-stop'"))[0].n), 0);
    rmSync(join(directory, 'retryable-write'));
    await delay(1100);
    assert.equal((await push('series', 'tt456:2:5', completed)).status, 204);
    assert.equal((await push('series', 'tt456:2:5', completed)).status, 204);
    assert.deepEqual((await (await pull(first.version)).json()).watched.episodes, ['tt456:2:2', 'tt456:2:3', 'tt456:2:4', 'tt456:2:5']);
    await delay(1100);
    assert.equal((await push('movie', 'tt123', { id: 'remove', metaId: 'tt123', event: 'unplayed' })).status, 204);
    assert.deepEqual((await (await pull()).json()).watched.movies, []);
    await delay(1100);
    assert.equal((await push('series', 'tt456:2:5', event, secondBase)).status, 204);
    await delay(1100);
    const localPath = join(directory, 'aiostreams.sqlite');
    const local = new DatabaseSync(localPath);
    local.exec(`CREATE TABLE watch_state (
      uuid TEXT, persona TEXT, origin TEXT, played INTEGER, item_key TEXT, base_id TEXT,
      kind TEXT, season INTEGER, episode INTEGER, last_played_at INTEGER
    )`);
    const seed = local.prepare("INSERT INTO watch_state VALUES (?, '', ?, 1, ?, 'tt456', 'episode', 2, ?, ?)");
    seed.run('primary', 'local', 'already-watched', 3, Date.UTC(2024, 0, 3));
    seed.run('primary', 'local', 'before-connection', 6, Date.UTC(2024, 0, 6, 5, 45, 37));
    seed.run('primary', 'import', 'imported', 7, Date.UTC(2024, 0, 7));
    seed.run('primary', 'local', 'undated', 8, null);
    seed.run('secondary', 'local', 'different-profile', 9, Date.UTC(2024, 0, 9));
    seed.run('primary', 'local', 'after-connection', 10, Date.UTC(2024, 1, 10));
    local.close();
    const useTracker = `
      const request = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (new URL(url).origin !== 'https://tracker.example.com') throw new Error('Unexpected tracker origin');
        return request(new URL(new URL(url).pathname, ${JSON.stringify(origin)}), options);
      };
    `;
    const reconcile = async (...selected) => (await promisify(execFile)(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(useTracker),
      fileURLToPath(new URL('./reconcile.mjs', import.meta.url)), 'jan', '2024-02-01T00:00:00Z', ...selected,
    ], { env: {
      ...process.env, DATABASE_URI: pathToFileURL(localPath).href, TRACKER_ORIGIN: 'https://tracker.example.com',
      AIOSTREAMS_PROFILE_JAN_JSON: '{"uuid":"primary"}', TRAKT_PROFILE_KEYS_JSON: JSON.stringify({ jan: key }),
    } })).stdout.trim();
    assert.deepEqual(JSON.parse(await reconcile()), [
      { id: 'tt456:2:6', playedAt: '2024-01-06T05:45:37.000Z' },
    ]);
    assert.match(await reconcile('tt456:2:6'), /delivered/);
    assert.match(await reconcile('tt456:2:6'), /already watched in Trakt/);
    assert.deepEqual(JSON.parse(await reconcile()), []);
    const synced = await (await pull()).json();
    assert.equal(synced.watched.watchedAt['tt456:2:6'], Date.UTC(2024, 0, 6, 5, 45));
    assert.deepEqual(synced.watched.episodes, ['tt456:2:2', 'tt456:2:3', 'tt456:2:4', 'tt456:2:5', 'tt456:2:6']);
    assert.deepEqual(await (await pull(synced.version)).json(), { version: synced.version, ...emptyExtras });
    const [{ n }] = await readRows("SELECT count(*) AS n FROM trakt_tracker_delivered WHERE id = 'episode-stop'");
    assert.equal(Number(n), 2);

    const send = async (type, path, payload) => {
      await delay(1100);
      assert.equal((await push(type, path, payload)).status, 204);
    };
    const progress = { ...event, positionMs: 2500, durationMs: 10000, played: false };
    await send('series', 'tt456:2:5', { ...progress, event: 'stop', id: 'rewatch-pause' });
    const paused = await (await pull(synced.version)).json();
    assert.equal(paused.items[0].videoId, 'tt456:2:5');
    assert.equal(paused.items[0].progressPercent, 25);
    assert.equal(paused.items[0].durationMs, 42 * 60000);
    assert.equal(paused.version, synced.version);
    await send('series', 'tt456:2:5', { ...progress, event: 'start', id: 'rewatch-start' });
    assert.deepEqual((await (await pull(synced.version)).json()).items, []);
    const rewatchMinute = Math.floor(Date.now() / 60000) * 60000 + 60000;
    const rewatch = { ...event, id: 'rewatch-stop', at: rewatchMinute / 1000 + 17 };
    await send('series', 'tt456:2:5', rewatch);
    assert.equal((await push('series', 'tt456:2:5', { ...rewatch, id: 'retried-rewatch', at: rewatch.at + 15 })).status, 204);
    const rewound = await (await pull(synced.version)).json();
    assert.equal(rewound.watched.watchedAt['tt456:2:5'], rewatchMinute);
    assert.deepEqual(rewound.watched.episodes, synced.watched.episodes);

    const favorite = { scope: 'movie', metaId: 'tt123' };
    await send('movie', 'tt123', { ...favorite, event: 'watchlisted', id: 'favorite' });
    const added = await (await pull(rewound.version)).json();
    assert.equal(added.watched, undefined);
    assert.equal(added.watchlist[0].metaId, 'tt123');
    writeFileSync(join(directory, 'favorites-unavailable'), '');
    assert.equal((await (await pull(rewound.version)).json()).watchlist, undefined);
    rmSync(join(directory, 'favorites-unavailable'));
    await send('movie', 'tt123', { ...favorite, event: 'unwatchlisted', id: 'unfavorite' });
    assert.deepEqual((await (await pull(rewound.version)).json()).watchlist, []);
    assert.equal((await push('movie', 'tt123', { ...favorite, event: 'watchlisted', id: 'stale-favorite', at: added.watchlist[0].at - 1 })).status, 204);
    assert.deepEqual((await (await pull(rewound.version)).json()).watchlist, []);

    const season = { scope: 'season', season: 2, metaId: 'tt456' };
    await send('series', 'tt456', { ...season, event: 'rated', id: 'rate-season', rating: 8.5 });
    const rated = await (await pull(rewound.version)).json();
    assert.deepEqual(rated.ratings.map(({ at, ...item }) => item), [{ type: 'series', metaId: 'tt456', season: 2, rating: 9 }]);
    await send('series', 'tt456', { ...season, event: 'unrated', id: 'unrate-season' });
    assert.deepEqual((await (await pull(rewound.version)).json()).ratings, []);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
