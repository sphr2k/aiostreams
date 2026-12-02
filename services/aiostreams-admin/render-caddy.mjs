import { writeFileSync } from 'node:fs';

const { CADDY_CONFIG } = process.env;
if (!CADDY_CONFIG) throw new Error('Missing Caddy configuration');
const config = CADDY_CONFIG.replaceAll('\\n', '\n');
const publicListener = ':8080 {\n';
if (!config.startsWith(publicListener)) throw new Error('Unexpected public Caddy listener');
const publicRoutes = [
  ' @password_login path_regexp password_login (?i)^/+api/+v1/+auth/+login/*$',
  ' respond @password_login 404',
  ' handle_path /builtins/public-tv/* {',
  '  header Access-Control-Allow-Origin "*"',
  '  root * /data/epg/current',
  '  file_server',
  ' }',
].join('\n');
writeFileSync('/tmp/Caddyfile', publicListener + publicRoutes + '\n' + config.slice(publicListener.length), { mode: 0o600 });
