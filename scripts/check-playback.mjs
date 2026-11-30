import { readFile } from "node:fs/promises";

const [profileName, episodeId = "--manifest-only", playbackOriginArgument] = process.argv.slice(2);
if (!profileName) {
  throw new Error("Usage: node scripts/check-playback.mjs <doppler-profile|profile.json> [episode-id|--manifest-only] [playback-origin]");
}

const saved = /^[a-z0-9_-]+$/.test(profileName)
  ? process.env[`AIOSTREAMS_PROFILE_${profileName.toUpperCase()}_JSON`]
  : await readFile(profileName, "utf8");
if (!saved) throw new Error("Run with Doppler or pass a profile JSON file");
const profile = JSON.parse(saved);
const stored = new URL(profile.manifestUrl);
const base = new URL(process.env.BASE_URL ?? "https://streams.janw.eu");
const manifest = new URL(base.origin);
manifest.pathname = stored.pathname;
manifest.search = stored.search;
const playbackOrigin = new URL(playbackOriginArgument ?? manifest.origin).origin;
const streamEndpoint = new URL(`stream/series/${encodeURIComponent(episodeId)}.json`, manifest);
async function get(url, headers = {}) {
  return fetch(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(45_000),
  }).catch(() => {
    throw new Error(`Request to ${url.origin} failed`);
  });
}

const manifestStarted = performance.now();
const response = await get(manifest);
const descriptor = response.ok && await response.json().catch(() => null);
if (!descriptor?.id) throw new Error(`Invalid add-on manifest (HTTP ${response.status})`);
console.log(`Manifest HTTP 200 in ${Math.round(performance.now() - manifestStarted)}ms`);
if (episodeId === "--manifest-only") process.exit(0);

const started = performance.now();
const search = await get(streamEndpoint);
if (!search.ok) {
  await search.body?.cancel();
  throw new Error(`Stream endpoint returned HTTP ${search.status}`);
}
const payload = await search.json().catch(() => {
  throw new Error("Stream endpoint returned invalid JSON");
});
const elapsedMs = performance.now() - started;
const streams = Array.isArray(payload?.streams)
  ? payload.streams.filter((stream) => typeof stream?.url === "string" && stream.url.length > 0)
  : [];
const first = streams.find(({ url }) => URL.parse(url, manifest)?.origin === playbackOrigin);
if (!first) throw new Error("No stream link matched the expected playback origin");
console.log(`First stream response in ${Math.round(elapsedMs)}ms with ${streams.length} links`);
const timing = search.headers.get("Server-Timing");
if (timing) console.log(`Server-Timing ${timing}`);

async function verifyRange(offset) {
  const started = performance.now();
  let url = new URL(first.url, manifest);
  const range = `${offset}-${offset + 1023}`;
  for (let redirects = 0; redirects < 8; redirects++) {
    if (url.origin !== playbackOrigin) throw new Error("Playback redirected outside its origin");
    const response = await get(url, { Range: `bytes=${range}` });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    const total = response.headers.get("content-range")?.match(/^bytes (\d+-\d+)\/(\d+)$/);
    const format = response.headers.get("content-type") ?? "";
    if (response.status !== 206 || total?.[1] !== range || !format.startsWith("video/")) {
      await response.body?.cancel();
      throw new Error(`Playback returned an unexpected range response (HTTP ${response.status})`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      bytes.length !== 1024 ||
      (offset === 0 && format.includes("matroska") && bytes.readUInt32BE(0) !== 0x1a45dfa3)
    ) {
      throw new Error("Playback returned unexpected video bytes");
    }
    console.log(`Video range ${range} HTTP 206 in ${Math.round(performance.now() - started)}ms`);
    return total[2];
  }
  throw new Error("Playback exceeded the redirect limit");
}

const startLength = await verifyRange(0);
if (startLength !== (await verifyRange(1_048_576))) {
  throw new Error("The seek changed the reported video length");
}
