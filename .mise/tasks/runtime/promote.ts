#!/usr/bin/env bun
//MISE description="Plan or promote a CI runtime image to its existing Flux tag"

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const [selection, source, mode, recordPath, ...extra] = Bun.argv.slice(2);
const digest = /^sha256:[0-9a-f]{64}$/;
const assets = {
  aio: { image: "aio", tag: "aio-prod" },
  trakt: { image: "tracker", tag: "trakt-prod" },
  caddy: { image: "gateway", tag: "aio-admin-ingress-v1" },
} as const;

type Component = keyof typeof assets;

function isComponent(name: string | undefined): name is Component {
  return name !== undefined && Object.hasOwn(assets, name);
}

type Container = { id: string; ref: string; configDigest: string };
type Snapshot = { specHash: string; containers: Record<string, Container> };
type Image = { published: string; configDigest: string };
type Release = { ref: string; commit: string; images: Record<string, Image> };
type Promotion = {
  release: string;
  commit: string;
  component: Component;
  image: Image;
  targetTag: string;
  previous: string;
  before: Snapshot;
};
type Target = {
  app: string;
  node_tls_fingerprints: Record<string, string>;
  components: string[];
  health: Record<string, { url: string; status: number }>;
};

function command(args: string[], input?: object, capture = true): string {
  const result = Bun.spawnSync(args, {
    cwd: root,
    stdin: input ? Buffer.from(JSON.stringify(input)) : "ignore",
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  if (!result.success) throw new Error(`${args.slice(0, 3).join(" ")} failed`);
  return result.stdout?.toString().trim() ?? "";
}

function inspectManifest(ref: string): string {
  const manifest = JSON.parse(command(["docker", "buildx", "imagetools", "inspect", "--raw", ref]));
  const configDigest = manifest.config?.digest;
  if (!digest.test(configDigest)) throw new Error(`${ref} is not a single image manifest`);
  return configDigest;
}

function immutableTag(tag: string): string {
  const result = command(["docker", "buildx", "imagetools", "inspect", tag, "--format", "{{.Manifest.Digest}}"]);
  if (!digest.test(result)) throw new Error(`Could not inspect manifest digest for ${tag}`);
  return `${tag.slice(0, tag.lastIndexOf(":"))}@${result}`;
}

function flux(operation: "inspect" | "redeploy", request: object): Snapshot {
  return JSON.parse(command(["go", "-C", "providers/flux", "run", "./cmd/flux-rollout", operation], request));
}

async function verifyHTTP(health: { url: string; status: number }) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const result = await fetch(health.url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
      await result.body?.cancel();
      if (result.status === health.status) return;
    } catch {
      // The public ingress can take a moment to see the replacement container.
    }
    await Bun.sleep(5000);
  }
  throw new Error(`Public health check failed for ${health.url}`);
}

function releaseImage(component: Component, release: string) {
  if (!/^images-v[0-9][0-9.]*$/.test(release)) throw new Error("Expected an images-v release tag");
  const asset = assets[component].image;
  const manifest: Release = JSON.parse(command([
    "gh", "release", "download", release, "--repo", "sphr2k/aiostreams",
    "--pattern", "runtime-images.json", "--output", "-",
  ]));
  const image = manifest.images?.[asset];
  const source = `ghcr.io/sphr2k/aiostreams/${asset}@`;
  if (
    manifest.ref !== `refs/tags/${release}` ||
    !/^[0-9a-f]{40}$/.test(manifest.commit) ||
    !image?.published?.startsWith(source) ||
    !digest.test(image.published.slice(source.length)) ||
    !digest.test(image.configDigest) ||
    inspectManifest(image.published) !== image.configDigest
  ) {
    throw new Error("Runtime release does not match the published OCI image");
  }
  return { release, commit: manifest.commit, component, image };
}

function rollbackImage(file: string) {
  const record: Promotion = JSON.parse(readFileSync(file, "utf8"));
  const { component, targetTag, previous, before, image } = record;
  if (!isComponent(component)) throw new Error("Invalid rollback component");
  const scope = `${targetTag.slice(0, targetTag.lastIndexOf(":"))}@`;
  const old = before.containers[component];
  if (
    !old || old.ref !== targetTag || !previous.startsWith(scope) ||
    !digest.test(previous.slice(scope.length)) || inspectManifest(previous) !== old.configDigest
  ) {
    throw new Error("Rollout record does not contain a verified previous image");
  }
  return {
    release: record.release, commit: record.commit, component,
    image: { published: previous, configDigest: old.configDigest },
    rollback: { targetTag, promotedConfig: image.configDigest },
  };
}

async function main() {
  if (
    !source ||
    (!isComponent(selection) && selection !== "--rollback") ||
    (mode !== undefined && (mode !== "--apply" || !recordPath)) ||
    extra.length > 0
  ) {
    throw new Error("Usage: mise run runtime:promote {<aio|trakt|caddy> <images-release-tag>|--rollback <record.json>} [--apply <record.json>]");
  }
  const requested = selection === "--rollback" ? rollbackImage(source) : releaseImage(selection, source);
  const { component, image } = requested;

  const target: Target = JSON.parse(command(["scripts/tofu-flux", "output", "-json", "runtime_rollout_target"]));
  const before = flux("inspect", target);
  const old = before.containers[component];
  const rollingTag = assets[component].tag;
  if (!old || !old.ref.endsWith(`:${rollingTag}`)) {
    throw new Error(`Flux is not using the expected rolling tag for ${component}`);
  }

  const previous = immutableTag(old.ref);
  const tagConfig = inspectManifest(previous);
  if ("rollback" in requested && requested.rollback) {
    const permitted = new Set([requested.rollback.promotedConfig, image.configDigest]);
    if (old.ref !== requested.rollback.targetTag || !permitted.has(old.configDigest) || !permitted.has(tagConfig)) {
      throw new Error("Current deployment does not match the rollout being rolled back");
    }
  } else if (tagConfig !== old.configDigest) {
    throw new Error("The running image and registry tag differ. Recover the previous rollout from its record first.");
  }
  const report = { ...requested, targetTag: old.ref, previous, before };
  console.log(JSON.stringify(report, null, 2));
  if (mode !== "--apply") return;

  // Persist the original immutable reference before changing the rolling tag.
  const path = resolve(recordPath!);
  writeFileSync(path, JSON.stringify({ ...report, status: "pending" }, null, 2) + "\n", { flag: "wx" });
  if (tagConfig !== image.configDigest) {
    command(["docker", "pull", "--platform", "linux/amd64", image.published], undefined, false);
    command(["docker", "tag", image.published, old.ref], undefined, false);
    if (immutableTag(old.ref) !== previous) throw new Error("Rolling tag moved after inspection");
    command(["docker", "push", old.ref], undefined, false);
    if (inspectManifest(old.ref) !== image.configDigest) throw new Error("Registry does not serve the promoted digest");
  }
  const after = flux("redeploy", { ...target, before, component, configDigest: image.configDigest });
  const checks = component === "caddy" ? [target.health.aio, target.health.trakt] : [target.health[component]];
  await Promise.all(checks.map(verifyHTTP));
  writeFileSync(path, JSON.stringify({ ...report, after, status: "verified" }, null, 2) + "\n");
  console.log(`Verified ${component} at ${image.configDigest} with Flux spec ${after.specHash}.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
