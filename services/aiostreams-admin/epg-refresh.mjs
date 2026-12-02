import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import sax from 'sax';

const source = process.env.EPG_SOURCE_URL ?? 'https://kaimandura.github.io/epg-de/DE-MASTER.xml.gz';
const directory = '/data/epg';
const hour = 3_600_000;
const day = 24 * hour;
const channels = new Map([
  ['DasErste.de@SD', { id: 'publicde-ard', type: 'tv', name: 'Das Erste', channelNumber: 1, url: 'https://daserste-live.ard-mcdn.de/daserste/live/hls/de/master.m3u8' }],
  ['ZDF.de@SD', { id: 'publicde-zdf', type: 'tv', name: 'ZDF', channelNumber: 2, url: 'https://zdf-hls-15.akamaized.net/hls/live/2016498/de/veryhigh/master.m3u8' }],
]);
const manifest = {
  id: 'de.janw.public-live-tv', version: '1.0.2', name: 'ARD & ZDF Live',
  description: 'Die öffentlichen Live-Sender Das Erste und ZDF.',
  resources: ['catalog', 'meta', 'stream'], types: ['tv'], idPrefixes: ['publicde-'],
  behaviorHints: { epgProvider: true },
  catalogs: [{ type: 'tv', id: 'publicde', name: 'ARD & ZDF', extra: [{ name: 'date' }] }],
};

function xmltvTime(value) {
  const parts = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d) ([+-]\d\d)(\d\d)$/.exec(value ?? '');
  if (!parts) return NaN;
  const [, y, m, d, h, min, s, zone, offset] = parts;
  return Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}${zone}:${offset}`);
}

function imageUrl(value) {
  const url = URL.parse(value ?? '');
  if (!url || url.username || url.password) return undefined;
  if (url.protocol === 'http:' && url.hostname === 'ngiss.t-online.de') url.protocol = 'https:';
  return url.protocol === 'https:' ? url.href : undefined;
}

async function readGuide(now) {
  const response = await fetch(source, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw new Error(`XMLTV returned HTTP ${response.status}`);

  const guide = new Map([...channels.keys()].map(id => [id, { programmes: new Map() }]));
  const midnight = Math.floor(now / day) * day;
  const parser = sax.parser(true);
  let channel, programme, readingTitle = false;
  parser.onopentag = ({ name, attributes }) => {
    if (name === 'channel') channel = guide.get(attributes.id);
    if (name === 'programme' && guide.has(attributes.channel)) {
      const start = xmltvTime(attributes.start);
      const end = xmltvTime(attributes.stop);
      if (end > start && end > midnight && start < midnight + 7 * day) {
        programme = { channel: attributes.channel, start, end, title: '' };
      }
    }
    if (name === 'title' && programme && !programme.title) readingTitle = true;
    if (name === 'icon') {
      if (channel) channel.logo ??= imageUrl(attributes.src);
      if (programme) programme.thumbnail ??= imageUrl(attributes.src);
    }
  };
  parser.ontext = parser.oncdata = value => {
    if (readingTitle) programme.title += value;
  };
  parser.onclosetag = name => {
    if (name === 'channel') channel = undefined;
    if (name === 'title') readingTitle = false;
    if (name === 'programme' && programme) {
      if (programme.title.trim()) guide.get(programme.channel).programmes.set(programme.start, programme);
      programme = undefined;
    }
  };
  let bytes = 0;
  const decoder = new StringDecoder('utf8');
  const sink = new Writable({
    write(chunk, _, done) {
      try {
        bytes += chunk.length;
        if (bytes > 160 * 1024 * 1024) throw new Error('Uncompressed XMLTV feed exceeds 160 MiB');
        parser.write(decoder.write(chunk));
        done();
      } catch (error) {
        done(error);
      }
    },
  });
  await pipeline(Readable.fromWeb(response.body), createGunzip(), sink);
  parser.write(decoder.end()).close();

  return [...channels].map(([key, { url, ...channel }]) => {
    const { programmes, logo } = guide.get(key);
    const rows = [...programmes.values()].sort((a, b) => a.start - b.start);
    if (!rows.some(row => row.start <= now && now < row.end) || rows.at(-1).end < midnight + day) {
      throw new Error(`Feed lacks current schedule for ${channel.name}`);
    }
    return { meta: { ...channel, logo, behaviorHints: { isLive: true } }, url, rows };
  });
}

async function publish(guide, now) {
  const generation = await mkdtemp(join(directory, 'guide-'));
  const current = join(directory, 'current');
  const next = join(directory, 'next');
  async function file(path, data) {
    const destination = join(generation, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, JSON.stringify(data));
  }
  try {
    await file('manifest.json', manifest);
    await file('catalog/tv/publicde.json', { metas: guide.map(({ meta }) => meta) });
    for (const { meta, url } of guide) {
      await file(`meta/tv/${meta.id}.json`, { meta });
      await file(`stream/tv/${meta.id}.json`, { streams: [{ name: meta.name, url, behaviorHints: { notWebReady: false } }] });
    }
    const midnight = Math.floor(now / day) * day;
    for (let start = midnight; start < midnight + 7 * day; start += day) {
      const date = new Date(start).toISOString().slice(0, 10);
      const metasDetailed = guide.map(({ meta, rows }) => ({
        ...meta,
        videos: rows.filter(row => row.end > start && row.start < start + day).map(row => ({
          id: `${meta.id}:${row.start / 1000}`, title: row.title.trim(), thumbnail: row.thumbnail,
          startTime: new Date(row.start).toISOString(), endTime: new Date(row.end).toISOString(),
        })),
      }));
      if (metasDetailed.every(meta => meta.videos.length)) {
        await file(`catalog/tv/publicde/date=${date}.json`, { metasDetailed });
      }
    }
    await rm(next, { force: true });
    await symlink(basename(generation), next);
    await rename(next, current);
  } catch (error) {
    await rm(generation, { recursive: true, force: true });
    throw error;
  }
  for (const entry of await readdir(directory)) {
    if (entry.startsWith('guide-') && entry !== basename(generation)) {
      await rm(join(directory, entry), { recursive: true, force: true });
    }
  }
}

for (;;) {
  const now = Date.now();
  try {
    const guide = await readGuide(now);
    await publish(guide, now);
    console.log(`EPG refreshed for ${guide.map(item => item.meta.name).join(' and ')}`);
  } catch (error) {
    console.error(`EPG refresh failed: ${error.message}`);
    await delay(15 * 60_000);
    continue;
  }
  await delay(6 * hour);
}
