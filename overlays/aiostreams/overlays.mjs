import { parse, Lang } from '@ast-grep/napi';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function editor(file, input) {
  let source = input;
  let root = parse(Lang.JavaScript, source).root();
  function one(rule, scope = root) {
    const matches = scope.findAll({ rule: typeof rule === 'string' ? { pattern: rule } : rule });
    if (matches.length !== 1) {
      throw new Error(`${file}: expected one match for ${JSON.stringify(rule)}, found ${matches.length}`);
    }
    return matches[0];
  }

  function edit(start, end, replacement) {
    source = source.slice(0, start) + replacement + source.slice(end);
    root = parse(Lang.JavaScript, source).root();
    if (root.find({ rule: { kind: 'ERROR' } })) throw new Error(`${file}: invalid JavaScript after rewrite`);
  }

  return {
    method(name) {
      return one({ kind: 'method_definition', has: { field: 'name', regex: `^${name}$` } });
    },
    one,
    replace(rule, replacement, scope) {
      const node = typeof rule?.range === 'function' ? rule : one(rule, scope);
      const { start, end } = node.range();
      edit(start.index, end.index, typeof replacement === 'function' ? replacement(node.text()) : replacement);
    },
    replaceSpan(first, last, replacement) {
      edit(first.range().start.index, last.range().end.index, replacement);
    },
    output() { return source; },
  };
}

function profileApi(e) {
  e.replace('UserRepository.getRawUser(uuid, password)', 'UserRepository.getRawUser(uuid, password, revision => res.setHeader("X-AIOStreams-Config-Revision", revision))');
  e.replace('UserRepository.updateUser(uuid, password, config)', 'UserRepository.updateUser(uuid, password, config, req.get("If-Match"))');
  const updateTry = e.one({
    kind: 'try_statement',
    has: { pattern: 'syncTrackersAfterSave(req, uuid, password)', stopBy: 'end' },
  });
  const catchBody = updateTry.field('handler').field('body');
  e.replace(catchBody, body => `{
    if (error?.name === "ProfileRevisionConflict") {
      res.status(412).json({ success: false, detail: "Profile configuration has changed" });
      return;
    }
    ${body.slice(1)}`);
}

function profileRepository(e) {
  e.replace('const APIError = constants.APIError;', `
import { createHash } from "node:crypto";
const APIError = constants.APIError;
function profileRevision(config) {
  return '"' + createHash("sha256").update(config).digest("hex") + '"';
}
function profileConflict() {
  const error = new Error("Profile changed since it was read");
  error.name = "ProfileRevisionConflict";
  return error;
}`);
  e.replace(e.method('getRawUser').field('parameters'), '(uuid, password, reportRevision)');
  e.replace('this.loadRawUser(uuid, password)', 'this.loadRawUser(uuid, password, reportRevision)', e.method('getRawUser'));
  e.replace(e.method('loadRawUser').field('parameters'), '(uuid, password, reportRevision)');
  e.replace('const decryptedConfig = this.decryptConfigWithKey(row.config, key);', node => node + '\nreportRevision?.(profileRevision(row.config));', e.method('loadRawUser'));
  e.replace(e.method('updateUser').field('parameters'), '(uuid, password, config, expectedRevision)');
  const oldQuery = 'SELECT config_salt, password_hash FROM users WHERE uuid';
  e.replace('const current = await db.maybeOne($QUERY);', node => {
    if (!node.includes(oldQuery)) throw new Error('Unexpected profile update query');
    return node.replace(oldQuery, 'SELECT config, config_salt, password_hash FROM users WHERE uuid');
  }, e.method('updateUser'));
  e.replace('let configToValidate = config;', node => `
if (expectedRevision !== undefined && expectedRevision !== profileRevision(current.config)) {
  throw profileConflict();
}
${node}`, e.method('updateUser'));
  const write = 'await tx.exec($QUERY);';
  e.replace(write, node => {
    if (!node.includes('UPDATE users SET config =')) throw new Error('Unexpected profile write query');
    return `
const update = expectedRevision === undefined
  ? sql \`UPDATE users SET config = \${encryptedConfig}, updated_at = CURRENT_TIMESTAMP WHERE uuid = \${uuid}\`
  : sql \`UPDATE users SET config = \${encryptedConfig}, updated_at = CURRENT_TIMESTAMP
         WHERE uuid = \${uuid} AND config = \${current.config} AND password_hash = \${current.password_hash}\`;
const result = await tx.exec(update);
if (expectedRevision !== undefined && result.rowCount !== 1) throw profileConflict();`;
  }, e.method('updateUser'));
  e.replace('logger.error(`Failed to update user ${uuid}: ${msg}`);', node =>
    'if (error?.name === "ProfileRevisionConflict") throw error;\n' + node,
  e.method('updateUser'));
}

function watchDates(e) {
  const schema = e.one('const StateWatchedSchema = z.looseObject($FIELDS);');
  const movies = e.one({ pattern: { context: '({ movies: z.array(z.string()).optional() })', selector: 'pair' } }, schema);
  e.replace(movies, node => node + ',\nwatchedAt: z.record(z.string(), z.number().int().positive().catch(0)).optional()');
  const start = e.one('const showAt = watchedAt.get(identity.baseId) ?? 0;');
  const write = e.one({
    kind: 'arrow_function',
    has: { pattern: 'const showAt = watchedAt.get(identity.baseId) ?? 0;', stopBy: 'end' },
  });
  const last = e.one('if (!mayImport(existing, now, now)) { $$$BODY }', write);
  const guard = e.one("if (existing?.played && (existing.positionMs > 0 || (existing.origin === 'import' && existing.sinkId === sink.id))) { $$$BODY }", write);
  const between = write.field('body').children().filter(node =>
    !['comment', '{', '}'].includes(node.kind()) &&
    node.range().start.index > start.range().start.index &&
    node.range().start.index < last.range().start.index
  );
  if (between.length !== 1 || between[0].range().start.index !== guard.range().start.index) {
    throw new Error('Unexpected watched-state guards');
  }
  e.replaceSpan(start, last, `
const showAt = watchedAt.get(identity.baseId) ?? 0;
const playbackAt = atMs(watched.watchedAt?.[identity.videoId], 0);
const sameImport = existing?.played && existing.origin === 'import' && existing.sinkId === sink.id;
const dateChanged = playbackAt > 0 && existing?.lastPlayedAt !== playbackAt;
if ((sameImport && !dateChanged) ||
    (existing?.played && existing.positionMs > 0 && !sameImport) ||
    (!sameImport && !mayImport(existing, playbackAt || now, now))) {
  if (existing) listed.push(key);
  skipped++;
  return;
}`);
  const properties = [
    ['positionMs: 0', 'positionMs: sameImport ? existing.positionMs : 0'],
    ['lastPlayedAt: existing?.lastPlayedAt ?? null', 'lastPlayedAt: playbackAt || existing?.lastPlayedAt || null'],
    ['sortAt: Math.max(existing?.sortAt ?? 0, showAt)', 'sortAt: playbackAt || Math.max(existing?.sortAt ?? 0, showAt)'],
  ];
  for (const [before, after] of properties) {
    const writeScope = e.one({
      kind: 'arrow_function',
      has: { pattern: 'const playbackAt = atMs(watched.watchedAt?.[identity.videoId], 0);', stopBy: 'end' },
    });
    const values = e.one('WatchStateRepository.importValues(scope, identity, $FIELDS)', writeScope);
    e.replace({ pattern: { context: `({ ${before} })`, selector: 'pair' } }, after, values);
  }
}

function resume(e) {
  const method = e.method('listResume');
  e.one('const rows = await getDb().query($QUERY);', method);
  e.one('return filterKinds(rows.map(toRow), kinds).slice(0, limit);', method);
  const statements = method.field('body').children().filter(node => !['comment', '{', '}'].includes(node.kind()));
  if (statements.length !== 2) throw new Error('Unexpected statements in the resume query');
  e.replace(method.field('body'), `{
    const pageSize = Math.max(limit * 3, 30);
    const results = [];
    const seriesKeys = row => [
      row.seriesKey,
      row.matchKey ? seriesKeyOfMatch(row.matchKey, row.mediaType) : null,
    ].filter(Boolean);
    let startedSeries;
    for (let offset = 0; results.length < limit; offset += pageSize) {
      const rows = await getDb().query(sql\`SELECT * FROM watch_state
        WHERE uuid = \${scope.uuid} AND persona = \${scope.persona} AND position_ms > 0
        ORDER BY sort_at DESC, item_key
        LIMIT \${pageSize} OFFSET \${offset}\`);
      const candidates = filterKinds(rows.map(toRow), kinds);
      if (!startedSeries && candidates.some(row => row.kind === 'episode'))
        startedSeries = await this.startedSeriesKeys(scope);
      const eligible = candidates.filter(row =>
        row.kind !== 'episode' || seriesKeys(row).some(key => startedSeries.has(key)));
      const dropped = await this.dropTimes(scope, [...new Set(eligible.flatMap(seriesKeys))]);
      results.push(...eligible.filter(row => !seriesKeys(row).some(key => dropped.has(key))));
      if (rows.length < pageSize) break;
    }
    return results.slice(0, limit);
  }
  static async startedSeriesKeys(scope) {
    const played = await getDb().query(sql\`SELECT DISTINCT series_key, match_key, media_type
      FROM watch_state
      WHERE uuid = \${scope.uuid} AND persona = \${scope.persona} AND kind = 'episode' AND played = 1\`);
    return new Set(played.flatMap(row => [
      row.series_key,
      row.match_key ? seriesKeyOfMatch(row.match_key, row.media_type) : null,
    ].filter(Boolean)));
  }`);
  e.replace(
    '(droppedAt.get(key) ?? 0) > row.sortAt',
    'droppedAt.has(key)',
    e.method('recentSeries'),
  );
}

function librarySort(e) {
  const page = e.one({
    kind: 'lexical_declaration',
    all: [
      { has: { pattern: 'getCatalogPage(engine, catalog, $OPTIONS)', stopBy: 'end' } },
      { has: { pattern: 'untilClosed(res)', stopBy: 'end' } },
    ],
  });
  const pagination = /\bstartIndex,\s*limit,/;
  if (!pagination.test(page.text())) {
    throw new Error('Unexpected Jellyfin catalog pagination');
  }
  e.replace(page, node => `
const sortKey = qlist(req, 'SortBy')[0]?.toLowerCase();
const sortTraktByName =
  /\\.(?:my-library|trakt-list-[1-9]\\d*)$/.test(catalog.id) &&
  (sortKey === 'name' || sortKey === 'sortname');
${node.replace(pagination, 'startIndex: sortTraktByName ? 0 : startIndex, limit: sortTraktByName ? Infinity : limit,')}
if (sortTraktByName) {
  const direction = sortDescending(req) ? -1 : 1;
  const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  page.items = [...page.items].sort((a, b) => direction * (
    collator.compare(a.name ?? a.id, b.name ?? b.id) || a.id.localeCompare(b.id)
  )).slice(startIndex, startIndex + limit);
}
`);
}

function directLivePlayback(e) {
  e.replace({ kind: 'import_specifier', regex: '^jfOptional$' }, 'jf, jfOptional, qb');
  e.replace('res.json({ MediaSources: sources, PlaySessionId: memo.psid });', node => `
if ((bodyField(req, 'AutoOpenLiveStream') ?? qb(req, 'AutoOpenLiveStream')) === true) {
  for (const source of sources) {
    if (!source.IsInfiniteStream || !source.IsRemote || !source.SupportsDirectPlay ||
        source.SupportsDirectStream || source.LiveStreamId) continue;
    const url = URL.parse(source.Path ?? '');
    if (url && (url.protocol === 'https:' || url.protocol === 'http:') &&
        (source.Container === 'hls' || url.pathname.toLowerCase().endsWith('.m3u8'))) {
      // Clients expect an open stream ID even when they play HLS directly from the broadcaster.
      source.Container = 'hls';
      source.LiveStreamId = 'direct-' + memo.psid;
    }
  }
}
${node}`);
  e.replace("router.post('/Items/:itemId/PlaybackInfo', jfOptional(playbackInfo));", node => `${node}
router.post('/LiveStreams/Close', jf((req, res) => {
  // Direct HLS opens no tuner, transcoder or proxy on this server.
  const id = qs(req, 'LiveStreamId');
  res.sendStatus(/^direct-[0-9a-f]{32}$/.test(id ?? '') ? 204 : 404);
}));`);
}

function publicJellyfinOrigin(e) {
  const origin = e.one({
    kind: 'function_declaration',
    has: { field: 'name', regex: '^requestOrigin$' },
  });
  e.replace("const host = req.get('host');", node => `${node}
const publicUrl = URL.parse(appConfig.bootstrap.baseUrl ?? '');
// The configured public origin preserves HTTPS across the internal HTTP proxy.
if (publicUrl && publicUrl.host.toLowerCase() === host?.toLowerCase()) {
  return publicUrl.origin;
}`, origin);
}

const overlays = {
  'user.js': profileApi,
  'users.js': profileRepository,
  'pull.js': watchDates,
  'watch-state.js': resume,
  'library.js': librarySort,
  'playback.js': directLivePlayback,
  'context.js': publicJellyfinOrigin,
};

export function applyOverlay(file, source) {
  const apply = overlays[file];
  if (!apply) throw new Error(`Unknown overlay target ${file}`);
  const e = editor(file, source);
  apply(e);
  return e.output();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const directory = process.argv[2];
  if (!directory) throw new Error('Usage: node overlays.mjs <directory>');
  const outputs = Object.keys(overlays).map(file => {
    const target = join(directory, file);
    return [target, applyOverlay(file, readFileSync(target, 'utf8'))];
  });
  for (const [target, output] of outputs) writeFileSync(target, output);
}
