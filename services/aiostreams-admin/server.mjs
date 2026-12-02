import { createServer } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const { AIO_ORIGIN, AIOSTREAMS_AUTH, CF_ACCESS_AUDIENCE, CF_ACCESS_ISSUER,
  BIND_HOST = '127.0.0.1', PORT = '8789' } = process.env;
const upstream = new URL(AIO_ORIGIN);
const issuer = new URL(CF_ACCESS_ISSUER);
if (issuer.protocol !== 'https:' || issuer.pathname !== '/' || issuer.search || issuer.hash ||
    issuer.username || issuer.password || !CF_ACCESS_AUDIENCE) throw new Error('Invalid Access configuration');

const operator = AIOSTREAMS_AUTH?.split(',').map(entry => entry.trim()).find(entry => entry.startsWith('operator:'));
const password = operator?.slice('operator:'.length);
if (!password) throw new Error('Missing operator credentials');
const jwks = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
const settings = '/api/v1/dashboard/settings';
const usenet = '/api/v1/dashboard/usenet/providers';
const allowed = new Set([`GET ${settings}`, `PATCH ${settings}`, `POST ${settings}/reset`, `GET ${usenet}`, `PUT ${usenet}`]);
const protectedSettings = new Set(['oidc.allowLocalLogin']);
let session;

function send(response, status, body = '') {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(body);
}

function aio(path, options) {
  return fetch(new URL(path, upstream), {
    ...options, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
}

async function login() {
  const response = await aio('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: upstream.origin },
    body: JSON.stringify({ username: 'operator', password }),
  });
  const { data } = await response.json();
  const result = response.headers.getSetCookie().find(line => line.startsWith('aiostreams.session='))?.split(';', 1)[0];
  if (!response.ok || !data?.isAdmin || !result) {
    throw Object.assign(new Error('AIOStreams admin login failed'), { code: 'ADMIN_LOGIN', status: response.status });
  }
  return result;
}

async function callUpstream(path, method, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pending = session ??= login();
    let cookie;
    try {
      cookie = await pending;
    } catch (error) {
      if (session === pending) session = undefined;
      throw error;
    }
    const response = await aio(path, {
      method, body,
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: upstream.origin },
    });
    if (response.status !== 401 || attempt === 1) return response;
    await response.body?.cancel();
    if (session === pending) session = undefined;
  }
}

export const server = createServer(async (request, response) => {
  const { url, method } = request;
  if (!allowed.has(`${method} ${url}`)) return send(response, 404);
  try {
    const token = request.headers['cf-access-jwt-assertion'];
    if (typeof token !== 'string') return send(response, 401);
    await jwtVerify(token, jwks, {
      issuer: issuer.origin,
      audience: CF_ACCESS_AUDIENCE,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat'],
    });
  } catch {
    return send(response, 401);
  }

  try {
    let body;
    if (method !== 'GET') {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 65536) return send(response, 413);
        chunks.push(chunk);
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks));
        if (!value || typeof value !== 'object' || Array.isArray(value)) return send(response, 400);
        const keys = method === 'PATCH' ? Object.keys(value) : method === 'PUT' ? Object.keys(value) : value.keys;
        if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string' || protectedSettings.has(key))) {
          return send(response, 400);
        }
        body = JSON.stringify(value);
      } catch {
        return send(response, 400);
      }
    }
    const result = await callUpstream(url, method, body);
    send(response, result.status, await result.text());
  } catch (error) {
    console.warn('AIOStreams dashboard upstream failed', {
      method, path: url, status: error.status, code: error.cause?.code ?? error.code ?? error.name,
    });
    send(response, 502);
  }
}).listen(Number(PORT), BIND_HOST);
