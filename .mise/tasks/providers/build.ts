#!/usr/bin/env bun
//MISE description="Build both OpenTofu providers into the filesystem mirror"

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const providersDir = resolve(import.meta.dir, "../../..", "providers");
const mirror = resolve(providersDir, process.env.MIRROR || ".mirror");
const version = process.env.AIOSTREAMS_PROVIDER_VERSION;
if (!version) throw new Error("Missing AIOSTREAMS_PROVIDER_VERSION");

function goEnv(key: string) {
  const result = Bun.spawnSync(["go", "env", key], { stderr: "inherit" });
  if (!result.success) throw new Error(`go env ${key} failed`);
  return result.stdout.toString().trim();
}

const GOOS = process.env.TARGET_OS || goEnv("GOOS");
const GOARCH = process.env.TARGET_ARCH || goEnv("GOARCH");
const stage = mkdtempSync(join(tmpdir(), "aiostreams-providers-"));
try {
  for (const provider of ["flux", "aiostreams"]) {
    const directory = join(mirror, "registry.opentofu.org", "local", provider, version, `${GOOS}_${GOARCH}`);
    const name = `terraform-provider-${provider}`;
    const binary = join(directory, `${name}_v${version}`);
    const staged = join(stage, name);
    const build = Bun.spawnSync([
      "go", "build", "-trimpath", "-buildvcs=false", `-ldflags=-X main.version=${version}`,
      "-o", staged, `./cmd/${name}`,
    ], {
      cwd: join(providersDir, provider),
      env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: "0" },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!build.success) throw new Error(`Build failed for ${provider} on ${GOOS}_${GOARCH}`);

    mkdirSync(directory, { recursive: true });
    if (await Bun.file(binary).exists()) {
      const installed = await Bun.file(binary).bytes();
      const built = await Bun.file(staged).bytes();
      if (!Buffer.from(installed).equals(Buffer.from(built))) {
        throw new Error(`Provider ${provider} ${version} already exists with a different checksum. Bump the version.`);
      }
    } else {
      const install = Bun.spawnSync(["install", "-m", "755", staged, binary], { stderr: "inherit" });
      if (!install.success) throw new Error(`Install failed for ${provider}`);
    }
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
