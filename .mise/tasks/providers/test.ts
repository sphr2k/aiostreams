#!/usr/bin/env bun
//MISE description="Run Go tests and vet for both OpenTofu providers"

import { resolve } from "node:path";

const providersDir = resolve(import.meta.dir, "../../..", "providers");
for (const provider of ["flux", "aiostreams"]) {
  for (const command of ["test", "vet"]) {
    const result = Bun.spawnSync(["go", command, "./..."], {
      cwd: resolve(providersDir, provider),
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!result.success) throw new Error(`go ${command} failed for ${provider}`);
  }
}
