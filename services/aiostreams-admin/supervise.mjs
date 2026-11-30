import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const { CADDY_CONFIG, AIOSTREAMS_AUTH, CF_ACCESS_ISSUER, CF_ACCESS_AUDIENCE, ...caddyEnv } = process.env;
if (!CADDY_CONFIG) throw new Error('Missing Caddy configuration');
const config = CADDY_CONFIG.replaceAll('\\n', '\n');
const publicListener = ':8080 {\n';
if (!config.startsWith(publicListener)) throw new Error('Unexpected public Caddy listener');
const passwordBlock = [
  ' @password_login path_regexp password_login (?i)^/+api/+v1/+auth/+login/*$',
  ' respond @password_login 404',
].join('\n');
writeFileSync('/tmp/Caddyfile', publicListener + passwordBlock + '\n' + config.slice(publicListener.length), { mode: 0o600 });

const caddy = spawn('/usr/bin/caddy', ['run', '--config', '/tmp/Caddyfile', '--adapter', 'caddyfile'], {
  env: caddyEnv, stdio: 'inherit',
});
const sidecar = spawn(process.execPath, ['/app/server.mjs'], {
  env: { ...process.env, PORT: '8790' }, stdio: 'inherit', uid: 1000, gid: 1000,
});

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  caddy.kill('SIGTERM');
  sidecar.kill('SIGTERM');
}
for (const child of [caddy, sidecar]) {
  child.on('error', () => stop(1));
  child.on('exit', () => stop(1));
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
