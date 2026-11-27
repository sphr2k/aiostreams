import { readFile } from "node:fs/promises";

const [profile, id = "tt7631058:1:1"] = process.argv.slice(2);
if (!profile)
  throw new Error(
    "Usage: node scripts/check-manifest.mjs <profile.json> [episode-id|--manifest-only]",
  );
const { manifestUrl } = JSON.parse(await readFile(profile, "utf8"));
const options = { signal: AbortSignal.timeout(90_000) };
const started = performance.now();
const manifest = await fetch(manifestUrl, options);
if (!manifest.ok || !(await manifest.json()).id) {
  throw new Error(`Invalid add-on manifest (HTTP ${manifest.status})`);
}
if (id === "--manifest-only") {
  console.log(`Manifest HTTP 200 in ${Math.round(performance.now() - started)}ms`);
  process.exit(0);
}
const streamUrl = new URL(`stream/series/${encodeURIComponent(id)}.json`, manifestUrl);
const response = await fetch(streamUrl, options);
if (!response.ok) throw new Error(`Stream endpoint HTTP ${response.status}`);
const { streams } = await response.json();
const available = streams?.filter(({ url }) => Boolean(url)).length ?? 0;
if (!available) throw new Error("Add-on returned zero playable stream links");
console.log(
  `Manifest HTTP 200, ${id}: ${available} stream links in ${Math.round(performance.now() - started)}ms`,
);
