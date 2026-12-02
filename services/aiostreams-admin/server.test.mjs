import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

test('only signed Access requests can reach the limited settings API', async (t) => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' };
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));

  const fetchHTTP = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetchHTTP; });
  let loginCount = 0;
  let settingsCount = 0;
  globalThis.fetch = async (url, options) => {
    const host = new URL(url).hostname;
    if (host === 'issuer.example') return Response.json({ keys: [key] });
    assert.equal(host, 'aio.test');
    if (new URL(url).pathname === '/api/v1/auth/login') {
      loginCount++;
      assert.deepEqual(JSON.parse(options.body), { username: 'operator', password: 'example' });
      return Response.json({ data: { isAdmin: true } }, { headers: { 'Set-Cookie': 'aiostreams.session=internal; HttpOnly' } });
    }
    settingsCount++;
    assert.equal(options.headers.Cookie, 'aiostreams.session=internal');
    return Response.json({ success: true });
  };

  Object.assign(process.env, {
    AIO_ORIGIN: 'http://aio.test',
    AIOSTREAMS_AUTH: 'operator:example',
    CF_ACCESS_AUDIENCE: 'admin-api',
    CF_ACCESS_ISSUER: 'https://issuer.example',
    PORT: String(port),
  });
  const { server } = await import('./server.mjs');
  t.after(() => new Promise(resolve => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');
  const settings = '/api/v1/dashboard/settings';
  const base = 'http://127.0.0.1:' + port;
  const jwt = audience => new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer('https://issuer.example').setAudience(audience)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);

  const token = await jwt('admin-api');
  const request = (path, token, options = {}) => fetchHTTP(base + path, {
    ...options, headers: token ? { 'CF-Access-Jwt-Assertion': token } : {},
  });
  assert.equal((await request(settings)).status, 401);
  assert.equal((await request(settings, await jwt('other-api'))).status, 401);
  assert.equal((await request('/api/v1/auth/login', token, { method: 'POST' })).status, 404);
  assert.equal((await request(settings, token, { method: 'PATCH', body: '{"oidc.allowLocalLogin":false}' })).status, 400);
  assert.equal((await request(settings, token)).status, 200);
  assert.equal((await request(settings, token)).status, 200);
  assert.equal(loginCount, 1);
  assert.equal(settingsCount, 2);
});
