#!/usr/bin/env bun
//MISE description="Print the production stream URL and Jellyfin login per profile"
//MISE raw=true

const profiles = ["jan", "menno"];
const names = profiles.map(name => `AIOSTREAMS_PROFILE_${name.toUpperCase()}_JSON`);
const result = Bun.spawnSync([
  "doppler", "secrets", "get", "-p", "aiostreams", "-c", "prd", "--json", ...names,
], { stderr: "inherit" });
if (!result.success) throw new Error("Could not read profiles from Doppler");

const secrets: Record<string, { computed: string }> = JSON.parse(result.stdout.toString());
const base = new URL(process.env.BASE_URL || "https://streams.janw.eu");
const jellyfinUrl = new URL("/jellyfin", base).href;
const urls = profiles.map((profile, index) => {
  try {
    const { manifestUrl, uuid, password } = JSON.parse(secrets[names[index]].computed);
    if (typeof uuid !== "string" || !uuid || typeof password !== "string" || !password) {
      throw new Error("Missing Jellyfin credentials");
    }
    const stored = new URL(manifestUrl);
    const manifest = new URL(base.origin);
    manifest.pathname = stored.pathname;
    manifest.search = stored.search;
    return { profile, url: manifest.href, uuid, password };
  } catch {
    throw new Error(`Invalid configuration for profile ${profile}`);
  }
});
const useColor = process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
const sections = urls.map(({ profile, url, uuid, password }) => {
  const label = profile[0].toUpperCase() + profile.slice(1);
  const heading = useColor ? `\x1b[1m${label}\x1b[0m` : label;
  return [
    heading,
    `Stream URL: ${url}`,
    `Jellyfin URL: ${jellyfinUrl}`,
    `Jellyfin Username: ${uuid}`,
    `Jellyfin Password: ${password}`,
  ].join("\n");
});
console.log(sections.join("\n\n"));
