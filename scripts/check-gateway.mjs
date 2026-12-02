import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const [image] = process.argv.slice(2);
if (!image) throw new Error('Usage: node scripts/check-gateway.mjs <built gateway image>');
const network = 'gateway-test-' + randomBytes(8).toString('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const config = [
  ':8080 {\n reverse_proxy upstream:3000\n}',
  ':8788 {\n reverse_proxy upstream:8787\n}',
  ':8789 {\n reverse_proxy 127.0.0.1:8790\n}',
].join('\n').replaceAll('\n', '\\n');

async function until(description, check) {
  const end = Date.now() + 40_000;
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
  return JSON.parse(docker('exec', container, 'node', '-e', `
    const fs = require('node:fs');
    const processes = {};
    for (const pid of fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name))) {
      try {
        const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
        const name = args.includes('/usr/bin/caddy') && args.includes('run') ? 'caddy' :
          args.includes('/app/server.mjs') ? 'admin' : null;
        if (!name) continue;
        const { uid } = fs.statSync('/proc/' + pid);
        const hasAuth = name === 'caddy' && fs.readFileSync('/proc/' + pid + '/environ', 'utf8')
          .split('\\0').some(line => line.startsWith('AIOSTREAMS_AUTH='));
        processes[name] = { pid, uid, hasAuth };
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    console.log(JSON.stringify(processes));
  `));
}

const fixtures = [];
let gateway;
docker('network', 'create', network);
try {
  fixtures.push(docker('run', '-d', '--network', network, '--network-alias', 'upstream',
    '--entrypoint', 'node', image, '-e', `
      const { createServer } = require('node:http');
      createServer((_, res) => res.end('AIO fixture')).listen(3000, '0.0.0.0');
      createServer((_, res) => { res.writeHead(400); res.end(); }).listen(8787, '0.0.0.0');
    `));
  gateway = docker('run', '-d', '--network', network, '--memory', '200m', '--cpus', '0.1',
    '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8788', '-p', '127.0.0.1::8789',
    '-e', 'CADDY_CONFIG=' + config, '-e', 'AIO_ORIGIN=http://upstream:3000',
    '-e', 'CF_ACCESS_ISSUER=https://issuer.example', '-e', 'CF_ACCESS_AUDIENCE=gateway-test',
    '-e', 'AIOSTREAMS_AUTH=operator:fixture',
    image, 'node', '/app/supervise.mjs');
  fixtures.push(gateway);
  const [app, trakt, admin] = [8080, 8788, 8789].map(port => 'http://' + docker('port', gateway, port + '/tcp'));
  async function status(url, options) {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'manual', ...options });
    await res.body?.cancel();
    return res.status;
  }
  const settings = admin + '/api/v1/dashboard/settings';
  await until('gateway listeners', async () => await status(app) === 200 && await status(settings) === 401);
  assert.equal(docker('exec', gateway, 'cat', '/proc/1/comm'), 'pebble');
  assert.equal(await status(trakt + '/oauth/callback'), 400);
  assert.equal(await status(app + '/api/v1/auth/login', { method: 'POST' }), 404);
  assert.equal(await status(settings, { headers: { 'Cf-Access-Jwt-Assertion': 'bad.jwt.value' } }), 401);
  const before = processes(gateway);
  assert.equal(before.caddy.hasAuth, false);
  assert.equal(before.admin.uid, 1000);

  docker('exec', gateway, 'pebble', 'signal', 'SIGKILL', 'admin');
  await until('Admin restart without restarting Caddy', async () => {
    assert.equal(await status(app), 200);
    const now = processes(gateway);
    assert.equal(now.caddy.pid, before.caddy.pid);
    return now.admin && now.admin.pid !== before.admin.pid && await status(settings) === 401;
  });
  docker('exec', gateway, 'pebble', 'signal', 'SIGKILL', 'caddy');
  await until('container shutdown after Caddy exits', () =>
    docker('inspect', '--format', '{{.State.Running}}', gateway) === 'false');
  console.log('Gateway passed Flux command compatibility, Pebble PID 1, ingress, auth isolation and restart policy checks.');
} catch (error) {
  if (gateway) console.error(docker('logs', '--tail', '30', gateway));
  throw error;
} finally {
  if (fixtures.length) docker('rm', '-f', ...fixtures);
  docker('network', 'rm', network);
}
