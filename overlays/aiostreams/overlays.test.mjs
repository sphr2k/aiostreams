import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOverlay } from './overlays.mjs';

const original = `
class WatchStateRepository {
  static async listResume(scope, limit, kinds = ['movie', 'episode']) {
    const rows = await getDb().query(sql\`SELECT * FROM watch_state
      WHERE uuid = \${scope.uuid} AND persona = \${scope.profile} AND position_ms > 0
      ORDER BY sort_at DESC
      LIMIT \${Math.max(limit * 3, 30)}\`);
    return filterKinds(rows.map(toRow), kinds).slice(0, limit);
  }
  static async dropTimes(scope, keys) {
    return new Map(keys.filter(key => drops.has(key)).map(key => [key, 1]));
  }
}
`;

test('Resume hides dropped series by primary or matched ID and keeps paging', async () => {
  const scope = { uuid: 'jan', profile: 'default' };
  const direct = { kind: 'episode', seriesKey: 'show-a', positionMs: 5000 };
  const aliased = { kind: 'episode', seriesKey: 'other-id', matchKey: 'show-b', positionMs: 4500 };
  const movie = { kind: 'movie', positionMs: 2000 };
  const rows = [...Array(30).fill(direct), aliased, movie];
  const dropped = new Set(['show-a', 'show-b']);
  const getDb = () => ({
    query: async ([uuid, persona, limit, offset]) => {
      assert.deepEqual({ uuid, profile: persona }, scope);
      return rows.slice(offset, offset + limit);
    },
  });
  const sql = (_, ...values) => values;
  const filterKinds = (items, kinds) => items.filter(item => kinds.includes(item.kind));
  const identity = value => value;
  const repository = new Function(
    'getDb', 'sql', 'filterKinds', 'toRow', 'seriesKeyOfMatch', 'drops',
    applyOverlay('watch-state.js', original) + '\nreturn WatchStateRepository;',
  )(getDb, sql, filterKinds, identity, identity, dropped);
  assert.deepEqual(await repository.listResume(scope, 2), [movie]);
  assert.equal(direct.positionMs, 5000);
  dropped.delete('show-b');
  assert.deepEqual(await repository.listResume(scope, 2), [aliased, movie]);
});

test('Resume overlay rejects missing or ambiguous anchors', () => {
  assert.throws(() => applyOverlay('watch-state.js', original.replace('listResume', 'listProgress')), /found 0/);
  assert.throws(() => applyOverlay('watch-state.js', original + original.replace('WatchStateRepository', 'Other')), /found 2/);
});
