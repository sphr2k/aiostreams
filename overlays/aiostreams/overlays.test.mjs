import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOverlay } from './overlays.mjs';

const original = `
class WatchStateRepository {
  static async listResume(scope, limit, kinds = ['movie', 'episode']) {
    const rows = await getDb().query(sql\`SELECT * FROM watch_state
      WHERE uuid = \${scope.uuid} AND persona = \${scope.persona} AND position_ms > 0
      ORDER BY sort_at DESC
      LIMIT \${Math.max(limit * 3, 30)}\`);
    return filterKinds(rows.map(toRow), kinds).slice(0, limit);
  }
  static async dropTimes(scope, keys) {
    return new Map(keys.filter(key => drops.has(key)).map(key => [key, 1]));
  }
  static async *recentSeries(scope, page) {
    const records = await getDb().query(sql\`SELECT * FROM watch_state
      WHERE uuid = \${scope.uuid} AND persona = \${scope.persona} LIMIT \${page} OFFSET 0\`);
    const showOf = row => row.matchKey;
    const droppedAt = await this.dropTimes(scope, records.flatMap(row => [row.seriesKey, showOf(row)]));
    const kept = records.filter(row => ![row.seriesKey, showOf(row)]
      .some(key => key && (droppedAt.get(key) ?? 0) > row.sortAt));
    yield* kept;
  }
}
`;

test('Resume requires a played episode, hides dropped series and keeps paging', async () => {
  const scope = { uuid: 'jan', persona: 'default' };
  const direct = { kind: 'episode', seriesKey: 'show-a', positionMs: 5000, sortAt: 2 };
  const aliased = { kind: 'episode', seriesKey: 'other-id', matchKey: 'show-b', positionMs: 4500 };
  const firstEpisode = { kind: 'episode', seriesKey: 'new-show', positionMs: 3000 };
  const movie = { kind: 'movie', positionMs: 2000 };
  const rows = [...Array(30).fill(direct), aliased, firstEpisode, movie];
  const dropped = new Set(['show-a', 'show-b']);
  const getDb = () => ({
    query: async ({ text, values: [uuid, persona, limit, offset] }) => {
      assert.deepEqual({ uuid, persona }, scope);
      if (text.includes('SELECT DISTINCT')) {
        assert.match(text, /kind = 'episode' AND played = 1/);
        return [
          { series_key: 'show-a' },
          { series_key: 'third-id', match_key: 'show-b' },
        ];
      }
      const start = offset ?? 0;
      return rows.slice(start, start + limit);
    },
  });
  const sql = (parts, ...values) => ({ text: parts.join('?'), values });
  const filterKinds = (items, kinds) => items.filter(item => kinds.includes(item.kind));
  const identity = value => value;
  const repository = new Function(
    'getDb', 'sql', 'filterKinds', 'toRow', 'seriesKeyOfMatch', 'drops',
    applyOverlay('watch-state.js', original) + '\nreturn WatchStateRepository;',
  )(getDb, sql, filterKinds, identity, identity, dropped);
  assert.deepEqual(await repository.listResume(scope, 2), [movie]);
  assert.equal(direct.positionMs, 5000);
  assert.equal(firstEpisode.positionMs, 3000);
  assert.deepEqual(await Array.fromAsync(repository.recentSeries(scope, 40)), [firstEpisode, movie]);
  dropped.delete('show-b');
  assert.deepEqual(await repository.listResume(scope, 2), [aliased, movie]);
});

test('Resume overlay rejects missing or ambiguous anchors', () => {
  assert.throws(() => applyOverlay('watch-state.js', original.replace('listResume', 'listProgress')), /found 0/);
  assert.throws(() => applyOverlay('watch-state.js', original + original.replace('WatchStateRepository', 'Other')), /found 2/);
});

test('Trakt library name sort runs before pagination in either direction', async () => {
  const original = `
async function browse(req, catalog, startIndex, limit) {
  const res = {};
  const engine = {};
  const page = await getCatalogPage(engine, catalog, {
    startIndex,
    limit,
    signal: untilClosed(res),
  });
  return page;
}
`;
  const source = applyOverlay('library.js', original);
  const items = ['Zulu', 'alpha', 'Beta'].map(name => ({ name, id: name }));
  const browse = new Function('qlist', 'sortDescending', 'untilClosed', 'getCatalogPage', source + '\nreturn browse;')(
    () => ['SortName'],
    req => req.descending,
    () => undefined,
    async (_engine, _catalog, { startIndex, limit }) => ({
      items: items.slice(startIndex, startIndex + limit), total: items.length,
    }),
  );
  for (const [descending, first] of [[false, 'alpha'], [true, 'Zulu']]) {
    const catalog = { id: 'tracker.my-library' };
    assert.deepEqual(await browse({ descending }, catalog, 0, 1),
      { items: items.filter(item => item.name === first), total: 3 });
    assert.deepEqual((await browse({ descending }, catalog, 1, 1)).items, [items[2]]);
  }
  assert.deepEqual((await browse({}, { id: 'addon.other' }, 0, 1)).items, [items[0]]);
});
