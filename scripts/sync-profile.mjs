import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

const name = process.argv[2];
if (!["jan", "menno"].includes(name)) throw new Error("Expected jan or menno");
const path = new URL(`../.profiles/${name}.json`, import.meta.url);
const base = new URL(process.env.BASE_URL);
const { newznab } = JSON.parse(await readFile(process.env.NEWZNAB_CONFIG, "utf8"));
const settings = JSON.parse(process.env.PROFILE_SETTINGS);
const id = "imported-newznab";

async function api(method, profile, body, query = "") {
  const headers = { "Content-Type": "application/json", Origin: base.origin };
  if (profile) {
    headers.Authorization =
      "Basic " + Buffer.from(`${profile.uuid}:${profile.password}`).toString("base64");
  }
  const response = await fetch(new URL("/api/v1/user" + query, base), {
    method,
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(75_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(`${method} user: HTTP ${response.status} ${result?.error?.code ?? ""}`);
  return result.data;
}

function desired(current = {}) {
  const preset = current.presets?.find((p) => p.type === "newznab" && p.instanceId === id);
  return {
    ...current,
    ...settings,
    presets: [
      ...(current.presets ?? []).filter((p) => p !== preset),
      {
        type: "newznab",
        instanceId: id,
        enabled: true,
        options: {
          ...preset?.options,
          name: "Treasure Maps",
          api: { url: newznab.apiUrl, apiKey: newznab.apiKey },
          services: ["aiostreams"],
        },
      },
    ],
    services: [
      ...(current.services ?? []).filter((s) => s.id !== "aiostreams"),
      {
        id: "aiostreams",
        enabled: true,
        credentials: { aiostreamsAuth: process.env.AIOSTREAMS_AUTH },
      },
    ],
  };
}

let profile;
try {
  profile = JSON.parse(await readFile(path, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT" || name !== "menno") throw error;
}
if (profile) {
  const { userData } = await api("GET", profile, undefined, "?raw=true");
  const result = await api("PUT", profile, { config: desired(userData) });
  if (result.uuid !== profile.uuid) throw new Error("Profile UUID changed");
} else {
  await mkdir(new URL("../.profiles/", import.meta.url), { recursive: true, mode: 0o700 });
  const password = randomBytes(24).toString("base64url");
  const { uuid, encryptedPassword } = await api("POST", undefined, { config: desired(), password });
  profile = {
    uuid,
    password,
    manifestUrl: new URL(`/stremio/${uuid}/${encryptedPassword}/manifest.json`, base).href,
  };
  const temp = new URL(path.href + ".new");
  await writeFile(temp, JSON.stringify(profile, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}
const response = await fetch(profile.manifestUrl, { signal: AbortSignal.timeout(75_000) });
if (!response.ok || !(await response.json()).id) throw new Error("Manifest verification failed");
console.log(`${name}: manifest verified`);
