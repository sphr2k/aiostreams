import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import sax from 'sax';

const source = process.env.EPG_SOURCE_URL ?? 'https://kaimandura.github.io/epg-de/DE-MASTER.xml.gz';
const hour = 3_600_000;
const day = 24 * hour;
const channels = new Map([
  ['DasErste.de@SD', 'ard', 'Das Erste', 1, 'https://daserste-live.ard-mcdn.de/daserste/live/hls/de/master.m3u8'],
  ['ZDF.de@SD', 'zdf', 'ZDF', 2, 'https://zdf-hls-15.akamaized.net/hls/live/2016498/de/veryhigh/master.m3u8'],
  ['arte.de@HD', 'arte', 'ARTE', 3, 'https://artesimulcast.akamaized.net/hls/live/2030993/artelive_de/index.m3u8'],
  ['3sat.de@HD', '3sat', '3sat', 4, 'https://zdf-hls-18.akamaized.net/hls/live/2016501/dach/veryhigh/master.m3u8'],
  ['phoenix.de@HD', 'phoenix', 'phoenix', 5, 'https://zdf-hls-19.akamaized.net/hls/live/2016502/de/veryhigh/master.m3u8'],
  ['ZDFneo.de@HD', 'zdfneo', 'ZDFneo', 6, 'https://zdf-hls-16.akamaized.net/hls/live/2016499/de/veryhigh/master.m3u8'],
  ['ZDFinfo.de@HD', 'zdfinfo', 'ZDFinfo', 7, 'https://zdf-hls-17.akamaized.net/hls/live/2016500/de/veryhigh/master.m3u8'],
  ['KiKA.de@HD', 'kika', 'KiKA', 8, 'https://kikageohls.akamaized.net/hls/live/2022693/livetvkika_de/master.m3u8'],
  ['One.de@HD', 'one', 'ONE', 9, 'https://mcdn-one.ard.de/ardone/hls/master.m3u8'],
  ['tagesschau24.de@SD', 'tagesschau24', 'tagesschau24', 10, 'https://tagesschau.akamaized.net/hls/live/2020115/tagesschau/tagesschau_1/master.m3u8'],
  ['ARDalpha.de@HD', 'ard-alpha', 'ARD alpha', 11, 'https://mcdn.br.de/br/fs/ard_alpha/hls/de/master.m3u8'],
  ['DW.de@English', 'dw', 'DW English', 12, 'https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8'],
  ['BRFernsehen.de@Sud', 'br-sued', 'BR Süd', 20, 'https://mcdn.br.de/br/fs/bfs_sued/hls/de/master.m3u8'],
  ['BRFernsehen.de@Nord', 'br-nord', 'BR Nord', 21, 'https://mcdn.br.de/br/fs/bfs_nord/hls/de/master.m3u8'],
  ['hrfernsehen.de@SD', 'hr', 'hr-fernsehen', 22, 'https://hrhls.akamaized.net/hls/live/2024525/hrhls/index.m3u8'],
  ['MDRFernsehen.de@Sachsen', 'mdr-sachsen', 'MDR Sachsen', 23, 'https://mdrtvsnhls.akamaized.net/hls/live/2016928/mdrtvsn/index.m3u8'],
  ['MDRFernsehen.de@SachsenAnhalt', 'mdr-sachsen-anhalt', 'MDR Sachsen-Anhalt', 24, 'https://mdrtvsahls.akamaized.net/hls/live/2016879/mdrtvsa/index.m3u8'],
  ['MDRFernsehen.de@Thuringen', 'mdr-thueringen', 'MDR Thüringen', 25, 'https://mdrtvthhls.akamaized.net/hls/live/2016880/mdrtvth/index.m3u8'],
  ['NDRFernsehen.de@Hamburg', 'ndr-hamburg', 'NDR Hamburg', 26, 'https://mcdn.ndr.de/ndr/hls/ndr_fs/ndr_hh/master.m3u8'],
  ['NDRFernsehen.de@MecklenburgVorpommern', 'ndr-mecklenburg-vorpommern', 'NDR Mecklenburg-Vorpommern', 27, 'https://mcdn.ndr.de/ndr/hls/ndr_fs/ndr_mv/master.m3u8'],
  ['NDRFernsehen.de@Niedersachsen', 'ndr-niedersachsen', 'NDR Niedersachsen', 28, 'https://mcdn.ndr.de/ndr/hls/ndr_fs/ndr_nds/master.m3u8'],
  ['NDRFernsehen.de@SchleswigHolstein', 'ndr-schleswig-holstein', 'NDR Schleswig-Holstein', 29, 'https://mcdn.ndr.de/ndr/hls/ndr_fs/ndr_sh/master.m3u8'],
  ['RadioBremenFernsehen.de@SD', 'radio-bremen', 'Radio Bremen TV', 30, 'https://rbhlslive.akamaized.net/hls/live/2020435/rbfs/master.m3u8'],
  ['rbbFernsehen.de@SD', 'rbb-berlin', 'rbb Berlin', 31, 'https://rbb-hls-berlin.akamaized.net/hls/live/2017824/rbb_berlin/index.m3u8'],
  ['rbbFernsehen.de@Brandenburg', 'rbb-brandenburg', 'rbb Brandenburg', 32, 'https://rbb-hls-brandenburg.akamaized.net/hls/live/2017825/rbb_brandenburg/master.m3u8'],
  ['SRFernsehen.de@SD', 'sr', 'SR Fernsehen', 33, 'https://srfs.akamaized.net/hls/live/689649/srfsgeo/index.m3u8'],
  ['SWRFernsehenBadenWurttemberg.de@SD', 'swr-bw', 'SWR Baden-Württemberg', 34, 'https://swrbwd-hls.akamaized.net/hls/live/2018672/swrbwd/master.m3u8'],
  ['SWRFernsehenRheinlandPfalz.de@SD', 'swr-rp', 'SWR Rheinland-Pfalz', 35, 'https://swrrpd-hls.akamaized.net/hls/live/2018676/swrrpd/master.m3u8'],
  ['WDRFernsehen.de@Koln', 'wdr-koeln', 'WDR Köln', 40, 'https://wdr-live.ard-mcdn.de/wdr/live/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Aachen', 'wdr-aachen', 'WDR Aachen', 41, 'https://wdr-live.ard-mcdn.de/wdr/aachen/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Bielefeld', 'wdr-bielefeld', 'WDR Bielefeld', 42, 'https://wdr-live.ard-mcdn.de/wdr/bielefeld/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Bonn', 'wdr-bonn', 'WDR Bonn', 43, 'https://wdr-live.ard-mcdn.de/wdr/bonn/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Dortmund', 'wdr-dortmund', 'WDR Dortmund', 44, 'https://wdr-live.ard-mcdn.de/wdr/dortmund/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Duisburg', 'wdr-duisburg', 'WDR Duisburg', 45, 'https://wdr-live.ard-mcdn.de/wdr/duisburg/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Dusseldorf', 'wdr-duesseldorf', 'WDR Düsseldorf', 46, 'https://wdr-live.ard-mcdn.de/wdr/duesseldorf/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Essen', 'wdr-essen', 'WDR Essen', 47, 'https://wdr-live.ard-mcdn.de/wdr/essen/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Munster', 'wdr-muenster', 'WDR Münsterland', 48, 'https://wdr-live.ard-mcdn.de/wdr/muensterland/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Siegen', 'wdr-siegen', 'WDR Siegen', 49, 'https://wdr-live.ard-mcdn.de/wdr/siegen/hls/de/master.m3u8'],
  ['WDRFernsehen.de@Wuppertal', 'wdr-wuppertal', 'WDR Wuppertal', 50, 'https://wdr-live.ard-mcdn.de/wdr/wuppertal/hls/de/master.m3u8'],
].map(([key, id, name, channelNumber, url]) => [key, { id: `publicde-${id}`, type: 'tv', name, channelNumber, url }]));
const requiredSchedules = ['DasErste.de@SD', 'ZDF.de@SD'];
const manifest = {
  id: 'de.janw.public-live-tv', version: '1.1.0', name: 'ÖRR Live',
  description: 'Öffentlich-rechtliches Live-TV mit Programmguide.',
  resources: ['catalog', 'meta', 'stream'], types: ['tv'], idPrefixes: ['publicde-'],
  behaviorHints: { epgProvider: true },
  catalogs: [{ type: 'tv', id: 'publicde', name: 'ÖRR Live', extra: [{ name: 'date' }] }],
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
    if (requiredSchedules.includes(key)
      && (!rows.some(row => row.start <= now && now < row.end) || rows.at(-1).end < midnight + day)) {
      throw new Error(`Feed lacks current schedule for ${channel.name}`);
    }
    return { meta: { ...channel, logo, behaviorHints: { isLive: true } }, url, rows };
  });
}

async function publish(directory, guide, now) {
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
      if (metasDetailed.some(meta => meta.videos.length)) {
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

export async function refreshGuide(directory) {
  for (;;) {
    const now = Date.now();
    try {
      const guide = await readGuide(now);
      await publish(directory, guide, now);
      console.log(`EPG refreshed: ${guide.filter(item => item.rows.length).length}/${guide.length} channels with listings`);
    } catch (error) {
      console.error(`EPG refresh failed: ${error.message}`);
      await delay(15 * 60_000);
      continue;
    }
    await delay(6 * hour);
  }
}
