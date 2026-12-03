import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { refreshGuide } from './epg-refresh.mjs';
import { createMediathek } from './mediathek.mjs';

const directory = process.env.AIOTV_DATA_DIR ?? '/app/data/aiotv';
const guidePath = /^\/(?:manifest|catalog\/tv\/publicde(?:\/date=\d{4}-\d{2}-\d{2})?|(?:meta|stream)\/tv\/publicde-[a-z0-9-]+)\.json$/;
let mediathek;

createServer(async ({ method, url }, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (method !== 'GET' && method !== 'HEAD') {
    return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  const path = url.split('?', 1)[0];
  try {
    let data;
    if (path.startsWith('/mediathek/')) {
      mediathek ??= createMediathek(directory);
      const result = await mediathek(path);
      if (result !== undefined) data = JSON.stringify(result);
    } else if (guidePath.test(path)) {
      data = await readFile(join(directory, 'current', path));
    }
    if (data === undefined) return response.writeHead(404).end();
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    }).end(method === 'HEAD' ? undefined : data);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('AIOTV request failed:', error.code ?? error.name);
    response.writeHead(error.code === 'ENOENT' ? 404 : 503).end();
  }
}).listen(8791, '0.0.0.0');

await refreshGuide(directory);
