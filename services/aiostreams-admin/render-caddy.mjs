import { writeFileSync } from 'node:fs';

const { CADDY_CONFIG } = process.env;
if (!CADDY_CONFIG) throw new Error('Missing Caddy configuration');
const config = CADDY_CONFIG.replaceAll('\\n', '\n');
const publicListener = ':8080 {\n';
const traktListener = ':8788 {\n';
if (!config.startsWith(publicListener)) throw new Error('Unexpected public Caddy listener');
if (!config.includes(traktListener)) throw new Error('Missing Trakt Caddy listener');
const passwordBlock = [
  ' @password_login path_regexp password_login (?i)^/+api/+v1/+auth/+login/*$',
  ' respond @password_login 404',
].join('\n');
const guideRoute = [
  ' handle_path /addons/public-tv/* {',
  '  header Access-Control-Allow-Origin "*"',
  '  root * /data/epg/current',
  '  file_server',
  ' }',
].join('\n');
const rendered = config.replace(publicListener, publicListener + passwordBlock + '\n')
  .replace(traktListener, traktListener + guideRoute + '\n');
writeFileSync('/tmp/Caddyfile', rendered, { mode: 0o600 });
