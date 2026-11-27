import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createGunzip, createGzip } from "node:zlib";
import { constants } from "node:os";

const { env } = process;
const port = Number(env.PORT ?? 3000);
const database = "/app/data/db.sqlite";
const cache = "/app/data/cache";
const nzbFiles = ["grab-nzb.index.json", "grab-nzb"];

function run(binary, args, options = {}) {
  const child = spawn(binary, args, { stdio: "inherit", ...options });
  return new Promise((resolve, reject) => {
    let spawnError;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, signal) => {
      if (spawnError) reject(spawnError);
      else if (code === 0) resolve();
      else reject(new Error(`${binary} exited with ${signal ?? code}`));
    });
  });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function start() {
  for (const key of ["STATE_BUCKET", "S3_ENDPOINT", "S3_REGION"]) {
    if (!env[key]) throw new Error(`${key} is required`);
  }
  const interval = Number(env.NZB_SYNC_SECONDS ?? 60);
  if (!Number.isFinite(interval) || interval <= 0 || interval * 1000 > 2147483647) {
    throw new Error("Invalid NZB_SYNC_SECONDS");
  }

  const remote = `:s3:${env.STATE_BUCKET}/nzb-v1/cache.tar.gz`;
  const replica = `s3://${env.STATE_BUCKET}/sqlite?endpoint=${env.S3_ENDPOINT}&region=${env.S3_REGION}`;
  const storageEnv = {
    ...env,
    AWS_REGION: env.S3_REGION,
    RCLONE_S3_PROVIDER: "Other",
    RCLONE_S3_ENV_AUTH: "true",
    RCLONE_S3_ENDPOINT: env.S3_ENDPOINT,
    RCLONE_S3_REGION: env.S3_REGION,
    RCLONE_S3_NO_CHECK_BUCKET: "true",
  };
  const work = await mkdtemp("/app/nzb-sync.");
  const archive = join(work, "cache.tar.gz");
  const tar = join(work, "cache.tar");
  const stop = new AbortController();
  let app;
  const shutdown = (signal) => {
    if (stop.signal.aborted) return;
    stop.abort();
    app?.kill(signal);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const options = { env: storageEnv, signal: stop.signal };
  const copy = (...args) =>
    run(
      "/usr/local/bin/rclone",
      [
        "--contimeout",
        "3s",
        "--timeout",
        "8s",
        "--retries",
        "1",
        "--low-level-retries",
        "1",
        "copyto",
        ...args,
      ],
      options,
    );
  const unpack = async () => {
    await copy(remote, archive);
    if (!(await exists(archive))) return;
    const restored = join(work, "restored");
    await mkdir(restored);
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(tar), {
      signal: stop.signal,
    });
    await run("/bin/busybox", ["tar", "-xf", tar, "-C", restored], options);
    for (const name of nzbFiles) {
      const source = join(restored, name);
      const destination = join(cache, name);
      if ((await exists(source)) && !(await exists(destination))) await rename(source, destination);
    }
    console.log("Restored NZB file cache");
  };
  const sync = async () => {
    while (!stop.signal.aborted) {
      await delay(interval * 1000, undefined, { signal: stop.signal });
      try {
        const index = join(cache, nzbFiles[0]);
        if (
          !(await exists(index)) ||
          !(await stat(index)).size ||
          !(await exists(join(cache, nzbFiles[1])))
        ) {
          continue;
        }
        await run("/bin/busybox", ["tar", "-cf", tar, "-C", cache, ...nzbFiles], options);
        await pipeline(createReadStream(tar), createGzip(), createWriteStream(archive), {
          signal: stop.signal,
        });
        await copy("--checksum", archive, remote);
      } catch (error) {
        if (!stop.signal.aborted) console.error("NZB cache upload failed:", error.message);
      }
    }
  };

  try {
    await mkdir(cache, { recursive: true });
    const restoreDatabase = async () => {
      if (await exists(database)) return;
      const started = performance.now();
      await run("/usr/local/bin/litestream", ["restore", "-o", database, replica], options);
      console.log(
        `Restored SQLite from Litestream for revision ${env.DEPLOYMENT_REVISION ?? "local"} in ${Math.round(performance.now() - started)}ms`,
      );
    };
    const [databaseRestore] = await Promise.allSettled([
      restoreDatabase(),
      unpack().catch((error) => {
        if (!stop.signal.aborted) console.error("NZB cache restore failed:", error.message);
      }),
    ]);
    if (databaseRestore.status === "rejected") throw databaseRestore.reason;
    stop.signal.throwIfAborted();

    // Litestream forwards signals to AIOStreams and performs its final SQLite sync.
    app = spawn(
      "/usr/local/bin/litestream",
      [
        "replicate",
        "-exec",
        "/nodejs/bin/node /app/packages/server/dist/server.js",
        database,
        replica,
      ],
      { env: storageEnv, stdio: "inherit" },
    );
    const syncTask = sync();
    try {
      const [code, signal] = await new Promise((resolve, reject) => {
        app.once("error", reject);
        app.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      });
      process.exitCode = code ?? 128 + constants.signals[signal];
    } finally {
      stop.abort();
      await syncTask.catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
    }
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  } finally {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    await rm(work, { recursive: true, force: true });
  }
}

if (env.MAINTENANCE === "true") {
  createServer((request, response) => {
    response.writeHead(request.url === "/wrapper-health" ? 200 : 503);
    response.end("maintenance");
  }).listen(port, "0.0.0.0");
} else {
  await start();
}
