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
const pushed = [];
let pulls = 0;
const addon = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const json = data => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  };
  if (path === '/manifest.json') return json({
    id: 'test.watch-state', version: '1.0.0', name: 'Upgrade fixture',
    types: ['movie'],
    resources: ['catalog', { name: 'meta', types: ['movie'], idPrefixes: ['tt'] },
      { name: 'watch_state', types: ['movie'], idPrefixes: ['tt'] }],
    catalogs: [{ type: 'movie', id: 'my-library', name: 'My Library', extra: [{ name: 'skip' }] }],
    watchState: { version: 2, push: { events: ['watchlisted', 'unwatchlisted'] },
      pull: { watched: true, items: true, watchlist: true, ttlSeconds: 30 } },
  });
  const catalog = /^\/catalog\/movie\/my-library(?:\/skip=(\d+))?\.json$/.exec(path);
  if (catalog) return json({ metas: fixture.slice(Number(catalog[1] ?? 0), Number(catalog[1] ?? 0) + 2) });
  if (path.startsWith('/meta/movie/')) return json({ meta: fixture.find(item => path.endsWith('/' + item.id + '.json')) });
  if (path === '/watch_state/pull.json') {
    pulls++;
    return json({
      version: 'fixture',
      watched: { movies: [fixture[1].id], episodes: [], watchedAt: { [fixture[1].id]: 1_700_000_000_000 } },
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
    '-e', 'WATCH_STATE_DELIVERY_INTERVAL=10', '-e', 'WATCH_STATE_ECHO_WINDOW=0', image);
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
  await until('AIOStreams startup', () => request('/jellyfin/System/Info/Public'));
  const password = randomBytes(16).toString('hex');
  const config = {
    formatter: { id: 'custom', definitions: { custom: { name: '{stream.resolution}', description: '' } } },
    sortCriteria: { global: [] },
    presets: [{ type: 'custom', enabled: true, instanceId: 'fixture', options: {
      name: 'Fixture', manifestUrl: 'http://host.docker.internal:' + addon.address().port + '/manifest.json',
      resources: ['catalog', 'meta', 'watch_state'],
    } }],
  };
  const { data: { uuid } } = await request('/api/v1/user', 'POST', { config, password });
  const auth = await request('/jellyfin/Users/AuthenticateByName', 'POST', { Username: uuid, Pw: password });
  headers['X-Emby-Token'] = auth.AccessToken;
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
  const route = '/jellyfin/UserFavoriteItems/' + ascending[1].Id;
  assert.equal((await request(route, 'POST')).IsFavorite, true);
  await until('favorite push', () => pushed.some(event => event.event === 'watchlisted' && event.metaId === fixture[2].id));
  assert.equal((await request(route, 'DELETE')).IsFavorite, false);
  await until('unfavorite push', () => pushed.some(event => event.event === 'unwatchlisted' && event.metaId === fixture[2].id));
  console.log('Candidate image passed Jellyfin catalog pagination and sorting, watched-state pull and both favorite writes.');
} catch (error) {
  if (container) console.error(docker('logs', '--tail', '30', container));
  throw error;
} finally {
  if (container) docker('rm', '-f', container);
  addon.close();
}
