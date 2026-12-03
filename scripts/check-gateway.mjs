import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [gatewayImage, aioImage] = process.argv.slice(2);
if (!gatewayImage || !aioImage) throw new Error('Usage: node scripts/check-gateway.mjs <gateway image> <AIOStreams image>');
const network = 'gateway-test-' + randomBytes(8).toString('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const template = readFileSync(new URL('../tofu/Caddyfile.tftpl', import.meta.url), 'utf8');
const config = template.replace(/^%\{.*\n/gm, '').replace(/\$\{(\w+)\}/g, (_, key) => ({
  app_name: 'fixture', app_port: 3000, trakt_port: 8787,
  app_proxy_port: 8080, trakt_proxy_port: 8788, admin_proxy_port: 8789,
})[key]).replaceAll('\n', '\\n');
const node = '/nodejs/bin/node';
const pebble = '/usr/local/bin/pebble';

async function until(description, check, timeout = 40_000) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error('Timed out waiting for ' + description, { cause: lastError });
}

function processes(container) {
  return JSON.parse(docker('exec', container, node, '-e', `
    const fs = require('node:fs');
    const processes = {};
    for (const pid of fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name))) {
      try {
        const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
        const name = args.includes('/app/packages/server/dist/server.js') ? 'aio' :
          args.includes('/app/runtime/admin/server.mjs') ? 'admin' :
          args.includes('/app/runtime/aiotv/server.mjs') ? 'aiotv' : null;
        if (!name) continue;
        const { uid } = fs.statSync('/proc/' + pid);
        processes[name] = { pid, uid };
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    console.log(JSON.stringify(processes));
  `));
}

const fixtures = [];
let gateway;
let aio;
docker('network', 'create', network);
try {
  fixtures.push(docker('run', '-d', '--platform', 'linux/amd64', '--network', network, '--network-alias', 'fluxtrakt_fixture',
    '--entrypoint', node, aioImage, '-e', `
      const { createServer } = require('node:http');
      const { gzipSync } = require('node:zlib');
      const utc = ms => new Date(ms).toISOString().slice(0, 19).replace(/[-T:]/g, '') + ' +0000';
      const now = Math.floor(Date.now() / 1000) * 1000;
      const start = utc(now - 3600000);
      const stop = utc(now + 172800000);
      const channels = [['DasErste.de@SD', 'Das Erste'], ['ZDF.de@SD', 'ZDF'], ['arte.de@HD', 'ARTE'],
        ['WDRFernsehen.de@Koln', 'WDR Köln'], ['WDRFernsehen.de@Bonn', 'WDR Bonn']];
      const entries = channels.map(([id, title]) =>
        '<channel id="' + id + '"><icon src="https://example.com/logo.png"/></channel>' +
        '<programme channel="' + id + '" start="' + start + '" stop="' + stop +
        '"><title>' + title + ' – Vorschau</title><icon src="https://example.com/programme.jpg"/></programme>'
      );
      const guide = gzipSync('<tv>' + entries.join('') + '</tv>');
      createServer((_, res) => { res.writeHead(400); res.end(); }).listen(8787, '0.0.0.0');
      createServer((_, res) => res.end(guide)).listen(8081, '0.0.0.0');
    `));
  aio = docker('run', '-d', '--platform', 'linux/amd64', '--network', network, '--network-alias', 'fluxaio_fixture',
    '--memory', '1600m', '--cpus', '0.8', '-e', 'BASE_URL=https://streams.example',
    '-e', 'SECRET_KEY=' + randomBytes(32).toString('hex'),
    '-e', 'CF_ACCESS_ISSUER=https://issuer.example', '-e', 'CF_ACCESS_AUDIENCE=gateway-test',
    '-e', 'AIOSTREAMS_AUTH=operator:fixture',
    '-e', 'EPG_SOURCE_URL=http://fluxtrakt_fixture:8081/guide.xml.gz', aioImage);
  fixtures.push(aio);
  gateway = docker('run', '-d', '--platform', 'linux/amd64', '--network', network, '--memory', '200m', '--cpus', '0.1',
    '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8788', '-p', '127.0.0.1::8789',
    '-e', 'CADDY_CONFIG=' + config, gatewayImage);
  fixtures.push(gateway);
  const [app, trakt, admin] = [8080, 8788, 8789].map(port => 'http://' + docker('port', gateway, port + '/tcp'));
  async function status(url, options) {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'manual', ...options });
    await res.body?.cancel();
    return res.status;
  }
  const settings = admin + '/api/v1/dashboard/settings';
  const publicInfo = app + '/jellyfin/System/Info/Public';
  await until('gateway listeners', async () => await status(publicInfo) === 200 && await status(settings) === 401, 150_000);
  const discovery = execFileSync('curl', ['-fsS', '--max-time', '5', '-H', 'Host: streams.example', publicInfo], { encoding: 'utf8' });
  assert.equal(JSON.parse(discovery).LocalAddress, 'https://streams.example/jellyfin');
  assert.equal(docker('exec', gateway, 'cat', '/proc/1/comm'), 'caddy');
  docker('exec', gateway, 'sh', '-ec', '! command -v node && ! command -v pebble');
  assert.equal(docker('exec', aio, node, '-e', 'console.log(require("node:fs").readFileSync("/proc/1/comm", "utf8"))'), 'pebble');
  assert.equal(await status(trakt + '/oauth/callback'), 400);
  assert.equal(await status(app + '/api/v1/auth/login', { method: 'POST' }), 404);
  assert.equal(await status(settings, { headers: { 'Cf-Access-Jwt-Assertion': 'bad.jwt.value' } }), 401);
  const addon = trakt + '/addons/public-tv';
  await until('public EPG addon', async () => await status(addon + '/manifest.json') === 200);
  const manifest = await (await fetch(addon + '/manifest.json')).json();
  assert.equal(manifest.id, 'de.janw.public-live-tv');
  assert.equal(manifest.catalogs[0].name, 'ÖRR Live');
  const mediathek = await (await fetch(addon + '/mediathek/manifest.json')).json();
  assert.equal(mediathek.id, 'de.janw.aiotv-mediathek');
  const date = new Date().toISOString().slice(0, 10);
  const guide = await fetch(addon + '/catalog/tv/publicde/date=' + date + '.json');
  assert.equal(guide.headers.get('access-control-allow-origin'), '*');
  const { metasDetailed } = await guide.json();
  const withSchedule = metasDetailed.filter(meta => meta.videos.length);
  assert.deepEqual(withSchedule.map(meta => meta.videos[0].title),
    ['Das Erste – Vorschau', 'ZDF – Vorschau', 'ARTE – Vorschau', 'WDR Bonn – Vorschau']);
  assert(withSchedule.every(meta => meta.logo && meta.videos[0].thumbnail));
  assert.deepEqual(metasDetailed.find(meta => meta.id === 'publicde-kika').videos, []);
  const { metas } = await (await fetch(addon + '/catalog/tv/publicde.json')).json();
  assert.deepEqual(metas.map(meta => meta.id), metasDetailed.map(meta => meta.id));
  assert.deepEqual(
    metas.filter(meta => /^publicde-(br|mdr|ndr|rbb|swr|wdr)-/.test(meta.id)).map(meta => meta.name),
    ['BR Süd', 'MDR Sachsen', 'NDR Hamburg', 'rbb Berlin', 'SWR Baden-Württemberg', 'WDR Bonn'],
  );
  assert.equal(new Set(metas.map(meta => meta.id)).size, metas.length);
  assert.equal(new Set(metas.map(meta => meta.channelNumber)).size, metas.length);
  for (const id of ['zdf', 'arte', 'wdr-bonn', 'kika']) {
    const { streams } = await (await fetch(addon + '/stream/tv/publicde-' + id + '.json')).json();
    assert.match(streams[0].url, /^https:\/\/.*\.m3u8$/);
  }
  assert.equal(await status(app + '/addons/public-tv/manifest.json'), 404);
  const before = processes(aio);
  assert.equal(before.admin.uid, 1000);
  assert.equal(before.aiotv.uid, 1001);
  const aiotvEnv = docker('exec', '--user', '1001:1001', aio, node, '-e',
    'console.log(require("node:fs").readFileSync("/proc/" + process.argv[1] + "/environ", "utf8").split("\\0").map(x => x.split("=")[0]).join(" "))',
    before.aiotv.pid);
  const guideEnvKeys = aiotvEnv.split(' ').filter(key => key && key !== 'UV_USE_IO_URING');
  assert.deepEqual(guideEnvKeys.sort(), ['AIOTV_DATA_DIR', 'DOTNET_ROOT', 'EPG_SOURCE_URL', 'HOME', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE']);

  for (const [service, probe, expected] of [['admin', settings, 401], ['aiotv', addon + '/manifest.json', 200]]) {
    const previous = processes(aio);
    docker('exec', aio, pebble, 'signal', 'SIGKILL', service);
    await until(`${service} restarts independently`, async () => {
      const current = processes(aio);
      assert.equal(current.aio.pid, before.aio.pid);
      return current[service]?.pid !== previous[service].pid && await status(probe) === expected;
    });
  }
  docker('exec', aio, pebble, 'signal', 'SIGKILL', 'aio');
  await until('container shutdown after AIOStreams exits', () =>
    docker('inspect', '--format', '{{.State.Running}}', aio) === 'false');
  assert.equal(await status(trakt + '/oauth/callback'), 400);
  console.log('Verified Caddy-only ingress and Pebble supervision for AIOStreams, admin and AIOTV.');
} catch (error) {
  if (gateway) console.error(docker('logs', '--tail', '30', gateway));
  if (aio) console.error(docker('logs', '--tail', '30', aio));
  throw error;
} finally {
  if (fixtures.length) docker('rm', '-f', ...fixtures);
  docker('network', 'rm', network);
}
