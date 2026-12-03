import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const [image] = process.argv.slice(2);
if (!image) throw new Error('Usage: node scripts/check-upgrade.mjs <built AIOStreams image>');

const fixture = [
  { id: 'tt0076759', type: 'movie', name: 'Zulu' },
  { id: 'tt0080684', type: 'movie', name: 'Alpha' },
  { id: 'tt0086190', type: 'movie', name: 'Beta' },
];
const show = { id: 'tt0944947', type: 'series', name: 'Acceptance series' };
const liveChannel = { id: 'live-check-channel', type: 'tv', name: 'Live HLS fixture' };
const liveUrl = 'https://media.example/live/master.m3u8';
const episodes = Array.from({ length: 6 }, (_, index) => ({
  id: `${show.id}:1:${index + 1}`, season: 1, episode: index + 1,
  title: `Acceptance episode ${index + 1}`, released: '2024-01-01T00:00:00Z',
}));
const movieDate = 1_700_000_000_000;
let watched = {
  movies: [fixture[1].id], episodes: episodes.slice(0, 3).map(episode => episode.id),
  watchedAt: { [fixture[1].id]: movieDate },
};
const pushed = [];
let pulls = 0;
let version = 1;
let failPull = false;
const addon = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const json = data => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  };
  if (path === '/manifest.json') return json({
    id: 'test.watch-state', version: '1.0.0', name: 'Upgrade fixture',
    types: ['movie', 'series', 'tv'],
    resources: ['catalog', { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] },
      { name: 'meta', types: ['tv'], idPrefixes: ['live-check-'] },
      { name: 'stream', types: ['tv'], idPrefixes: ['live-check-'] },
      { name: 'watch_state', types: ['movie', 'series'], idPrefixes: ['tt'] }],
    catalogs: [{ type: 'movie', id: 'my-library', name: 'My Library', extra: [{ name: 'skip' }] },
      { type: 'series', id: 'acceptance', name: 'Acceptance Series' },
      { type: 'tv', id: 'live-check', name: 'Live HLS fixture' }],
    watchState: { version: 2, push: { events: ['start', 'stop', 'played', 'watchlisted', 'unwatchlisted'] },
      pull: { watched: true, items: true, watchlist: true, ttlSeconds: 30 } },
  });
  const catalog = /^\/catalog\/movie\/my-library(?:\/skip=(\d+))?\.json$/.exec(path);
  if (catalog) return json({ metas: fixture.slice(Number(catalog[1] ?? 0), Number(catalog[1] ?? 0) + 2) });
  if (path === '/catalog/series/acceptance.json') return json({ metas: [show] });
  if (path === '/catalog/tv/live-check.json') return json({ metas: [liveChannel] });
  if (path === `/meta/tv/${liveChannel.id}.json`) return json({ meta: liveChannel });
  if (path === `/stream/tv/${liveChannel.id}.json`) return json({ streams: [{ url: liveUrl }] });
  if (path === `/meta/series/${show.id}.json`) return json({ meta: { ...show, videos: episodes } });
  if (path.startsWith('/meta/movie/')) return json({ meta: fixture.find(item => path.endsWith('/' + item.id + '.json')) });
  if (path === '/watch_state/pull.json') {
    pulls++;
    if (failPull) return res.writeHead(502).end();
    return json({
      version: String(version), watched,
      watchlist: [{ type: 'movie', metaId: fixture[1].id, at: 1_700_000_000 }],
      items: [],
    });
  }
  if (req.method === 'POST' && path.startsWith('/watch_state/push/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    pushed.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(204).end();
    return;
  }
  res.writeHead(404).end();
});
addon.listen(0, '0.0.0.0');
await once(addon, 'listening');

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
async function until(description, check, timeout = 60_000) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error('Timed out waiting for ' + description, { cause: lastError });
}

let container;
try {
  container = docker('run', '-d', '--platform', 'linux/amd64', '--add-host', 'host.docker.internal:host-gateway',
    '-p', '127.0.0.1::3000', '-e', 'BASE_URL=http://127.0.0.1:3000',
    '-e', 'SECRET_KEY=' + randomBytes(32).toString('hex'), '-e', 'ALLOW_PRIVATE_URLS=true',
    '-e', 'WATCH_STATE_DELIVERY_INTERVAL=10', '-e', 'WATCH_STATE_ECHO_WINDOW=0',
    '-e', 'WATCH_STATE_PULL_TTL=1', image);
  const origin = 'http://' + docker('port', container, '3000/tcp');
  const device = 'MediaBrowser Client="Upgrade Check", Device="CI", DeviceId="upgrade-check", Version="1"';
  const headers = { 'Content-Type': 'application/json', 'X-Emby-Authorization': device, Origin: origin };
  async function request(path, method = 'GET', body) {
    const response = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' HTTP ' + response.status + ': ' + (await response.text()).slice(0, 800));
    return response.status === 204 ? undefined : response.json();
  }
  await until('AIOStreams startup', () => request('/jellyfin/System/Info/Public'), 150_000);
  const password = randomBytes(16).toString('hex');
  const config = {
    formatter: { id: 'custom', definitions: { custom: { name: '{stream.resolution}', description: '' } } },
    sortCriteria: { global: [] },
    presets: [{ type: 'custom', enabled: true, instanceId: 'fixture', options: {
      name: 'Fixture', manifestUrl: 'http://host.docker.internal:' + addon.address().port + '/manifest.json',
      resources: ['catalog', 'meta', 'stream', 'watch_state'],
    } }],
  };
  const { data: { uuid } } = await request('/api/v1/user', 'POST', { config, password });
  const auth = await request('/jellyfin/Users/AuthenticateByName', 'POST', { Username: uuid, Pw: password });
  headers['X-Emby-Token'] = auth.AccessToken;
  const { Items: channels } = await request('/jellyfin/LiveTv/Channels');
  const channel = channels.find(item => item.Name === liveChannel.name);
  assert.ok(channel, 'Jellyfin live channel missing');
  const playbackPath = '/jellyfin/Items/' + channel.Id + '/PlaybackInfo';
  const regular = (await request(playbackPath)).MediaSources[0];
  assert.equal(regular.Path, liveUrl);
  assert.equal(regular.LiveStreamId, undefined);
  const opened = await request(playbackPath, 'POST', {
    userId: auth.User.Id, autoOpenLiveStream: true, enableDirectPlay: true, enableDirectStream: true,
  });
  const [direct] = opened.MediaSources;
  assert.equal(direct.Container, 'hls');
  assert.equal(direct.Path, liveUrl);
  assert.equal(direct.SupportsDirectPlay, true);
  assert.equal(direct.SupportsDirectStream, false);
  assert.equal(direct.LiveStreamId, 'direct-' + opened.PlaySessionId);
  const closePath = '/jellyfin/LiveStreams/Close?liveStreamId=' + direct.LiveStreamId;
  assert.equal(await request(closePath, 'POST'), undefined);
  assert.equal(await request(closePath, 'POST'), undefined);
  const views = await request('/jellyfin/Users/' + auth.User.Id + '/Views');
  const library = views.Items.find(item => item.Name === 'My Library');
  assert.ok(library, 'Jellyfin view missing');
  const items = (start, limit, order = 'Ascending') => request('/jellyfin/Items?' + new URLSearchParams({
    ParentId: library.Id, StartIndex: String(start), Limit: String(limit), SortBy: 'SortName', SortOrder: order,
  }));
  const ascending = (await items(0, 1)).Items.concat((await items(1, 2)).Items);
  assert.deepEqual(ascending.map(i => i.Name), ['Alpha', 'Beta', 'Zulu']);
  assert.deepEqual((await items(0, 3, 'Descending')).Items.map(i => i.Name), ['Zulu', 'Beta', 'Alpha']);
  await until('watched state and favorite pulled into Jellyfin', async () => {
    const { Items } = await request('/jellyfin/Items?Filters=IsFavorite&IncludeItemTypes=Movie');
    const item = Items.find(item => item.Name === 'Alpha');
    return pulls && item?.UserData?.Played && item?.UserData?.IsFavorite;
  });

  const history = () => request('/jellyfin/AIOStreams/History');
  const episodeHistory = async () => (await history()).items.filter(row => row.kind === 'episode');
  await until('three imported episodes, with original dates unknown', async () => {
    const rows = await episodeHistory();
    return rows.length === 3 && rows.every(row => row.origin === 'import' && !row.lastPlayedAt);
  });
  assert.equal((await history()).items.find(row => row.kind === 'movie')?.lastPlayedAt, movieDate);

  async function refreshed(description, check) {
    await until(description, async () => {
      await request('/jellyfin/UserItems/Resume');
      return check();
    }, 90_000);
  }
  const firstDate = Date.UTC(2024, 0, 1);
  const secondDate = Date.UTC(2024, 0, 2);
  watched.watchedAt = { ...watched.watchedAt, [episodes[0].id]: firstDate, [episodes[1].id]: secondDate };
  version++;
  await refreshed('dated backfill and History ordering', async () => {
    const rows = (await episodeHistory()).filter(row => row.lastPlayedAt);
    return rows.map(row => row.lastPlayedAt).join(',') === [secondDate, firstDate].join(',') &&
      (await episodeHistory()).filter(row => !row.lastPlayedAt).length === 1;
  });
  const beforeFailure = pulls;
  failPull = true;
  await refreshed('a failed incremental pull', () => pulls > beforeFailure);
  assert.equal((await episodeHistory()).length, 3);
  failPull = false;
  const correctedDate = Date.UTC(2024, 0, 3);
  watched.watchedAt[episodes[0].id] = correctedDate;
  version++;
  await refreshed('date-only correction of the first episode', async () => {
    const rows = (await episodeHistory()).filter(row => row.lastPlayedAt);
    return rows.map(row => row.lastPlayedAt).join(',') === [correctedDate, secondDate].join(',');
  });
  assert.equal(pushed.length, 0, 'tracker imports must not publish playback events');

  const seriesView = views.Items.find(item => item.Name === 'Acceptance Series');
  assert.ok(seriesView, 'series fixture view missing');
  const { Items: [series] } = await request('/jellyfin/Items?' + new URLSearchParams({ ParentId: seriesView.Id }));
  const { Items: playable } = await request(`/jellyfin/Shows/${series.Id}/Episodes`);
  const manual = playable.find(item => item.IndexNumber === 4);
  const completed = playable.find(item => item.IndexNumber === 5);
  assert.ok(manual && completed, 'playback fixtures missing');
  assert.equal((await request('/jellyfin/UserPlayedItems/' + manual.Id, 'POST')).Played, true);
  const playback = { ItemId: completed.Id, PlaySessionId: 'acceptance', RunTimeTicks: 1_000_000_000 };
  await request('/jellyfin/Sessions/Playing', 'POST', { ...playback, PositionTicks: 0 });
  await request('/jellyfin/Sessions/Playing/Stopped', 'POST', { ...playback, PositionTicks: playback.RunTimeTicks });
  await until('manual played and completed stop sent from AIOStreams', () =>
    pushed.some(event => event.event === 'played' && event.episode === 4) &&
    pushed.some(event => event.event === 'stop' && event.episode === 5 && event.played));
  const local = (await episodeHistory()).find(row => row.item.IndexNumber === 4);
  assert.equal(local.origin, 'local');
  watched.episodes.push(episodes[3].id, episodes[5].id);
  watched.watchedAt[episodes[3].id] = firstDate;
  watched.watchedAt[episodes[5].id] = secondDate;
  version++;
  await refreshed('a new tracker episode imported with its date', async () =>
    (await episodeHistory()).some(row => row.item.IndexNumber === 6 && row.origin === 'import' &&
      row.lastPlayedAt === secondDate));
  const preserved = (await episodeHistory()).find(row => row.item.IndexNumber === 4);
  assert.equal(preserved.lastPlayedAt, local.lastPlayedAt);
  assert.equal(preserved.origin, 'local');
  const route = '/jellyfin/UserFavoriteItems/' + ascending[1].Id;
  assert.equal((await request(route, 'POST')).IsFavorite, true);
  await until('favorite push', () => pushed.some(event => event.event === 'watchlisted' && event.metaId === fixture[2].id));
  assert.equal((await request(route, 'DELETE')).IsFavorite, false);
  await until('unfavorite push', () => pushed.some(event => event.event === 'unwatchlisted' && event.metaId === fixture[2].id));
  console.log('Candidate image passed catalog sorting, watch date backfill and correction, playback delivery and favorite writes.');
} catch (error) {
  if (container) console.error(docker('logs', '--tail', '30', container));
  throw error;
} finally {
  if (container) docker('rm', '-f', container);
  addon.close();
}
