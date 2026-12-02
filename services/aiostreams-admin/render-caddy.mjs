import { writeFileSync } from 'node:fs';

const { CADDY_CONFIG } = process.env;
if (!CADDY_CONFIG) throw new Error('Missing Caddy configuration');
const config = CADDY_CONFIG.replaceAll('\\n', '\n');
const publicListener = ':8080 {\n';
if (!config.startsWith(publicListener)) throw new Error('Unexpected public Caddy listener');
const passwordBlock = [
  ' @password_login path_regexp password_login (?i)^/+api/+v1/+auth/+login/*$',
  ' respond @password_login 404',
].join('\n');
writeFileSync('/tmp/Caddyfile', publicListener + passwordBlock + '\n' + config.slice(publicListener.length), { mode: 0o600 });
