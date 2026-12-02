import assert from 'node:assert/strict';
import { test } from 'node:test';
import edge from './edge.mjs';

test('authorization exposes only the TLS origin on the intended route', async () => {
  const env = {
    ADMIN_HOST: 'admin.example.com',
    FLUX_ORIGIN: 'https://app_31303.app.runonflux.io',
  };
  const authorized = { headers: { 'Cf-Access-Jwt-Assertion': 'synthetic.jwt.assertion' } };
  const path = '/api/v1/dashboard/authorize';
  const base = `https://${env.ADMIN_HOST}`;

  assert.equal(edge.fetch(new Request(base + path), env).status, 401);
  assert.equal(edge.fetch(new Request('https://other.example.com' + path, authorized), env).status, 404);
  assert.equal(edge.fetch(new Request(base + path + '?next=elsewhere', authorized), env).status, 404);
  assert.equal(edge.fetch(new Request(base + '/api/v1/dashboard/settings', authorized), env).status, 404);

  const response = edge.fetch(new Request(base + path, authorized), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.deepEqual(await response.json(), { origin: env.FLUX_ORIGIN });
});
