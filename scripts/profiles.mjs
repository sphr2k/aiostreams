import { readFile } from "node:fs/promises";

for (const name of ["jan", "menno"]) {
  const path = new URL(`../.profiles/${name}.json`, import.meta.url);
  const { manifestUrl } = JSON.parse(await readFile(path, "utf8"));
  console.log(`${name}: ${manifestUrl}`);
}
