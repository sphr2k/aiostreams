import assert from 'node:assert/strict';
import test from 'node:test';
import { createWatchedCache } from './watched-cache.mjs';

test('coalesces cold pulls and refreshes stale snapshots without blocking', async () => {
  let now = 0;
  let loads = 0;
  const cache = createWatchedCache({ ttl: 60_000, maxAge: 600_000, now: () => now });
  const first = { version: 'a', watched: { dropped: [] } };
  const second = { version: 'b', watched: { dropped: ['tt123'] } };
  const cold = async () => { loads++; return first; };
  assert.deepEqual(await Promise.all([cache.get('profile', cold), cache.get('profile', cold)]), [first, first]);
  assert.equal(loads, 1);
  now = 60_000;
  const refresh = Promise.withResolvers();
  assert.equal(await cache.get('profile', () => refresh.promise), first);
  assert.equal(await cache.get('profile', cold), first);
  refresh.resolve(second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await cache.get('profile', cold), second);
  assert.equal(loads, 1);
  assert.equal(await cache.get('different-profile', cold), first);
});

test('keeps only a complete snapshot, bounds stale fallback and invalidates after local writes', async () => {
  let now = 0;
  const cache = createWatchedCache({ ttl: 60_000, maxAge: 600_000, now: () => now });
  const first = { version: 'a', watched: { dropped: ['tt123'] } };
  await cache.get('profile', async () => first);
  now = 60_000;
  const partial = { version: 'b', watched: {} };
  assert.equal(await cache.get('profile', async () => partial), first);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await cache.get('profile', () => assert.fail('refresh backoff')), first);
  now = 600_000;
  await assert.rejects(cache.get('profile', async () => { throw new Error('offline'); }), /offline/);
  cache.invalidate('profile');
  assert.equal(await cache.get('profile', async () => partial), partial);
});
