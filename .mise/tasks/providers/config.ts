#!/usr/bin/env bun
//MISE description="Write the OpenTofu filesystem mirror configuration"

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const providersDir = resolve(import.meta.dir, "../../..", "providers");
const mirror = resolve(providersDir, process.env.MIRROR || ".mirror");
mkdirSync(mirror, { recursive: true });

await Bun.write(join(mirror, "tofu.rc"), `provider_installation {
  filesystem_mirror {
    path = ${JSON.stringify(mirror)}
    include = ["registry.opentofu.org/local/flux", "registry.opentofu.org/local/aiostreams"]
  }
  direct {
    exclude = ["registry.opentofu.org/local/flux", "registry.opentofu.org/local/aiostreams"]
  }
}
`);
