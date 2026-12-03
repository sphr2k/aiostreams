import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { refreshGuide } from './epg-refresh.mjs';

const directory = process.env.AIOTV_DATA_DIR ?? '/app/data/aiotv';
const guidePath = /^\/(?:manifest|catalog\/tv\/publicde(?:\/date=\d{4}-\d{2}-\d{2})?|(?:meta|stream)\/tv\/publicde-[a-z0-9-]+)\.json$/;

createServer(async ({ method, url }, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (method !== 'GET' && method !== 'HEAD') {
    return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  const path = url.split('?', 1)[0];
  if (!guidePath.test(path)) return response.writeHead(404).end();
  try {
    const data = await readFile(join(directory, 'current', path));
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': data.length,
    }).end(method === 'HEAD' ? undefined : data);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Guide read failed:', error.code);
    response.writeHead(error.code === 'ENOENT' ? 404 : 503).end();
  }
}).listen(8791, '0.0.0.0');

await refreshGuide(directory);
