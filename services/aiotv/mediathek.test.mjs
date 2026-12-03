import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMediathek } from './mediathek.mjs';

test('filters by broadcaster, combines variants and remembers playback IDs across instances', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aiotv-mv-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(directory, { recursive: true, force: true });
  });
  const episode = {
    title: 'Taxi nach Leipzig', topic: 'Tatort', channel: 'WDR', description: 'Krimi',
    timestamp: 1_700_000_000, duration: 5400,
    videos: [{ quality: 3, url: 'https://media.example/tatort.mp4' }],
    subtitles: [{ url: 'https://media.example/tatort.vtt', format: 'WEBVTT' }],
  };
  const request = async (channel, search, limit, skip) => {
    assert.deepEqual([channel, search, limit, skip], ['WDR', 'Tatort', 100, 0]);
    return {
      total: 3,
      items: [
        episode,
        { ...episode, title: episode.title + ' (Audiodeskription)', videos: [{ quality: 3, url: 'https://media.example/ad.mp4' }] },
        { ...episode, channel: 'ARD' },
      ],
    };
  };
  const mediathek = createMediathek(directory, request);
  const { metas } = await mediathek('/mediathek/catalog/movie/publicde-mediathek/genre=WDR&search=Tatort.json');
  assert.equal(metas.length, 1);
  const [meta] = metas;
  assert.equal(meta.name, episode.title);
  assert.deepEqual(meta.genres, ['WDR']);

  const restarted = createMediathek(directory, () => assert.fail('known items must not require a new search'));
  const get = kind => restarted(`/mediathek/${kind}/movie/${meta.id}.json`);
  assert.deepEqual((await get('meta')).meta, meta);
  const { streams } = await get('stream');
  assert.deepEqual(streams.map(stream => stream.url), [episode.videos[0].url, 'https://media.example/ad.mp4']);
  assert.equal(streams[1].description, 'Audiodeskription');
  const { subtitles } = await get('subtitles');
  assert.equal(subtitles[0].url, episode.subtitles[0].url);
  assert.deepEqual(streams.map(stream => stream.subtitles), [subtitles, subtitles]);
  assert.deepEqual(
    await restarted(`/mediathek/subtitles/movie/${meta.id}/filename=tatort.mp4&videoSize=42.json`),
    { subtitles },
  );
});
