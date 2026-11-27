import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const args = process.argv.slice(2);
const env = { ...process.env };

async function loadSecrets(filename, variables) {
  const missing = Object.entries(variables).filter(([name]) => !env[name]);
  if (!missing.length) return;
  let secrets;
  try {
    secrets = JSON.parse(await readFile(new URL(`.profiles/${filename}`, root), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const [name, key] of missing) {
    if (typeof secrets[key] === "string" && secrets[key]) env[name] = secrets[key];
  }
}

if (
  !env.AWS_PROFILE &&
  !env.AWS_DEFAULT_PROFILE &&
  !env.AWS_ACCESS_KEY_ID &&
  !env.AWS_SECRET_ACCESS_KEY
) {
  await loadSecrets("tofu-backend.json", {
    AWS_ACCESS_KEY_ID: "access_key",
    AWS_SECRET_ACCESS_KEY: "secret_key",
  });
}
await loadSecrets("deployment-secrets.json", {
  TF_VAR_secret_key: "SECRET_KEY",
  TF_VAR_aiostreams_auth: "AIOSTREAMS_AUTH",
});

const result = spawnSync("tofu", ["-chdir=tofu", ...args], {
  cwd: fileURLToPath(root),
  env,
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
else process.exitCode = result.status;
